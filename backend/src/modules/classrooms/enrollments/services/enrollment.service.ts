import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  assertRecordVersion,
  nextRecordVersion,
  recordVersionFilter,
  requirePersistedRecordVersion,
} from '../../../../common/persistence/record-version';
import type {
  ClassroomReadSnapshot,
  ClassroomTaskTransaction,
} from '../../../../lib/classroom-task-transaction';
import {
  Enrollment,
  EnrollmentRole,
  EnrollmentStatus,
} from '../schemas/enrollment.schema';

// Active memberships store null. Historical rows may omit the removal time.
type StoredEnrollment = Omit<Enrollment, 'removedAt'> & {
  removedAt?: Date | null;
};
type EnrollmentStudentRow = {
  userId: Types.ObjectId;
};
type EnrollmentClassroomRow = {
  classroomId: Types.ObjectId;
};
type EnrollmentClassroomStudentRow = {
  classroomId: Types.ObjectId;
  userId: Types.ObjectId;
};
export type ActiveStudentEnrollmentRow = {
  userId: Types.ObjectId;
  joinedAt: Date;
};
export type ClassroomStudentEnrollmentRow = {
  userId: Types.ObjectId;
  joinedAt: Date;
  __v?: unknown;
  status: EnrollmentStatus;
};
type Membership = Pick<Enrollment, 'userId' | 'status'> & {
  _id: Types.ObjectId;
  __v?: unknown;
};
const membershipProjection = { _id: 1, userId: 1, status: 1, __v: 1 };

function membershipReceipt(row: Pick<Membership, 'userId' | 'status' | '__v'>) {
  return {
    userId: row.userId.toHexString(),
    status: row.status,
    version: requirePersistedRecordVersion(row.__v),
  };
}

@Injectable()
export class EnrollmentService {
  constructor(
    @InjectModel(Enrollment.name)
    private readonly enrollmentModel: Model<StoredEnrollment>,
  ) {}

  async enrollStudent(
    classroomId: Types.ObjectId,
    userId: string,
    transaction: ClassroomTaskTransaction,
    expectedVersion?: number,
  ) {
    const student = this.parseObjectId(userId, 'userId');
    const current = await this.readStudent(classroomId, student, transaction);
    if (!current) {
      if (expectedVersion !== undefined) {
        throw new NotFoundException('Enrollment not found');
      }
      const model = transaction.model(this.enrollmentModel);
      transaction.remainingMs();
      const [created] = await model.create(
        [
          {
            classroomId,
            userId: student,
            role: EnrollmentRole.Student,
            status: EnrollmentStatus.Active,
            joinedAt: new Date(),
            removedAt: null,
          },
        ],
        { session: transaction.session },
      );
      return membershipReceipt(created);
    }

    const receipt = membershipReceipt(current);
    if (expectedVersion !== undefined) {
      assertRecordVersion(receipt.version, expectedVersion);
    }
    if (current.status === EnrollmentStatus.Active) return receipt;
    if (current.status !== EnrollmentStatus.Removed) {
      throw new InternalServerErrorException();
    }
    if (expectedVersion === undefined) {
      throw new ConflictException({
        code: 'ENROLLMENT_REJOIN_REQUIRED',
        message: '你曾被移出该班级，请确认是否重新加入。',
        classroomId: classroomId.toHexString(),
        enrollmentVersion: receipt.version,
      });
    }
    return this.changeStatus(
      classroomId,
      current,
      EnrollmentStatus.Active,
      expectedVersion,
      transaction,
    );
  }

  async removeStudent(
    classroomId: Types.ObjectId,
    userId: string,
    transaction: ClassroomTaskTransaction,
    expectedVersion: number,
  ) {
    const student = this.parseObjectId(userId, 'userId');
    const current = await this.readStudent(classroomId, student, transaction);
    if (!current) throw new NotFoundException('Enrollment not found');
    const receipt = membershipReceipt(current);
    assertRecordVersion(receipt.version, expectedVersion);
    if (current.status === EnrollmentStatus.Removed) return receipt;
    if (current.status !== EnrollmentStatus.Active) {
      throw new InternalServerErrorException();
    }
    return this.changeStatus(
      classroomId,
      current,
      EnrollmentStatus.Removed,
      expectedVersion,
      transaction,
    );
  }

  private readStudent(
    classroomId: Types.ObjectId,
    userId: Types.ObjectId,
    transaction: ClassroomTaskTransaction,
  ) {
    return transaction
      .model(this.enrollmentModel)
      .findOne({ classroomId, userId, role: EnrollmentRole.Student })
      .select(membershipProjection)
      .session(transaction.session)
      .setOptions(transaction.readOptions())
      .lean<Membership>()
      .exec();
  }

  private async changeStatus(
    classroomId: Types.ObjectId,
    current: Membership,
    status: EnrollmentStatus,
    expectedVersion: number,
    transaction: ClassroomTaskTransaction,
  ) {
    nextRecordVersion(expectedVersion);
    const updated = await transaction
      .model(this.enrollmentModel)
      .findOneAndUpdate(
        {
          _id: current._id,
          classroomId,
          userId: current.userId,
          role: EnrollmentRole.Student,
          status: current.status,
          ...recordVersionFilter(expectedVersion),
        },
        {
          $set: {
            status,
            removedAt: status === EnrollmentStatus.Removed ? new Date() : null,
          },
          $inc: { __v: 1 },
        },
        {
          session: transaction.session,
          maxTimeMS: transaction.remainingMs(),
          returnDocument: 'after',
          runValidators: true,
        },
      )
      .select(membershipProjection)
      .lean<Membership>()
      .exec();
    // A concurrent write aborts the transaction. A miss in this snapshot
    // cannot establish a new version or a successful transition.
    if (!updated) throw new InternalServerErrorException();
    return membershipReceipt(updated);
  }

  async listStudents(classroomId: string) {
    return this.listActiveStudentIds(classroomId);
  }

  async listActiveStudentIdsByClassroomPage(
    classroomId: string | Types.ObjectId,
    page: number,
    limit: number,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const classroomObjectId = this.toObjectId(classroomId, 'classroomId');
    const safePage = page < 1 ? 1 : page;
    const safeLimit = limit < 1 ? 1 : limit;
    const model = snapshot
      ? snapshot.model(this.enrollmentModel)
      : this.enrollmentModel;
    const query = model
      .find({
        classroomId: classroomObjectId,
        role: EnrollmentRole.Student,
        status: EnrollmentStatus.Active,
      })
      .sort({ userId: 1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .select({ _id: 0, userId: 1 })
      .lean<EnrollmentStudentRow[]>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const rows = await query.exec();
    return rows.map((row) => row.userId.toString());
  }

  async listActiveStudentsByClassroomPage(
    classroomId: string | Types.ObjectId,
    page: number,
    limit: number,
  ): Promise<ActiveStudentEnrollmentRow[]> {
    const classroomObjectId = this.toObjectId(classroomId, 'classroomId');
    const safePage = page < 1 ? 1 : page;
    const safeLimit = limit < 1 ? 1 : limit;

    return this.enrollmentModel
      .find({
        classroomId: classroomObjectId,
        role: EnrollmentRole.Student,
        status: EnrollmentStatus.Active,
      })
      .sort({ joinedAt: -1, _id: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .select({ _id: 0, userId: 1, joinedAt: 1 })
      .lean<ActiveStudentEnrollmentRow[]>()
      .exec();
  }

  async listStudentsByClassroomPage(
    classroomId: string | Types.ObjectId,
    page: number,
    limit: number,
    includeRemoved = false,
  ): Promise<ClassroomStudentEnrollmentRow[]> {
    const classroomObjectId = this.toObjectId(classroomId, 'classroomId');
    const safePage = page < 1 ? 1 : page;
    const safeLimit = limit < 1 ? 1 : limit;
    const statuses = includeRemoved
      ? [EnrollmentStatus.Active, EnrollmentStatus.Removed]
      : [EnrollmentStatus.Active];

    return this.enrollmentModel
      .find({
        classroomId: classroomObjectId,
        role: EnrollmentRole.Student,
        status: { $in: statuses },
      })
      .sort({ joinedAt: -1, _id: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .select({ _id: 0, userId: 1, joinedAt: 1, status: 1, __v: 1 })
      .lean<ClassroomStudentEnrollmentRow[]>()
      .exec();
  }

  async listActiveStudentIds(
    classroomId: string | Types.ObjectId,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const classroomObjectId = this.toObjectId(classroomId, 'classroomId');

    const model = snapshot
      ? snapshot.model(this.enrollmentModel)
      : this.enrollmentModel;
    const query = model
      .find({
        classroomId: classroomObjectId,
        role: EnrollmentRole.Student,
        status: EnrollmentStatus.Active,
      })
      .select({ _id: 0, userId: 1 })
      .lean<EnrollmentStudentRow[]>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const rows = await query.exec();

    return rows.map((row) => row.userId.toString());
  }

  async countStudents(
    classroomId: string,
    includeRemoved = false,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const statuses = includeRemoved
      ? [EnrollmentStatus.Active, EnrollmentStatus.Removed]
      : [EnrollmentStatus.Active];

    const model = snapshot
      ? snapshot.model(this.enrollmentModel)
      : this.enrollmentModel;
    const query = model.countDocuments({
      classroomId: classroomObjectId,
      role: EnrollmentRole.Student,
      status: { $in: statuses },
    });
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    return query.exec();
  }

  async listActiveStudentIdsGroupedByClassroomIds(
    classroomIds: Types.ObjectId[],
    snapshot?: ClassroomReadSnapshot,
  ) {
    const result = new Map<string, Set<string>>();
    if (classroomIds.length === 0) {
      return result;
    }

    const model = snapshot
      ? snapshot.model(this.enrollmentModel)
      : this.enrollmentModel;
    const query = model
      .find({
        classroomId: { $in: classroomIds },
        role: EnrollmentRole.Student,
        status: EnrollmentStatus.Active,
      })
      .select({ _id: 0, classroomId: 1, userId: 1 })
      .lean<EnrollmentClassroomStudentRow[]>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const rows = await query.exec();

    for (const row of rows) {
      const classroomId = row.classroomId.toString();
      const students = result.get(classroomId) ?? new Set<string>();
      students.add(row.userId.toString());
      result.set(classroomId, students);
    }
    return result;
  }

  async listActiveClassroomIdsByUser(
    userId: string | Types.ObjectId,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const userObjectId = this.toObjectId(userId, 'userId');
    const model = snapshot
      ? snapshot.model(this.enrollmentModel)
      : this.enrollmentModel;
    const query = model
      .find({
        userId: userObjectId,
        role: EnrollmentRole.Student,
        status: EnrollmentStatus.Active,
      })
      .select({ _id: 0, classroomId: 1 })
      .lean<EnrollmentClassroomRow[]>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const rows = await query.exec();
    return rows.map((row) => row.classroomId);
  }

  async isStudentActiveInClassroom(
    classroomId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const classroomObjectId = this.toObjectId(classroomId, 'classroomId');
    const userObjectId = this.toObjectId(userId, 'userId');

    const model = snapshot
      ? snapshot.model(this.enrollmentModel)
      : this.enrollmentModel;
    const query = model
      .findOne({
        classroomId: classroomObjectId,
        userId: userObjectId,
        role: EnrollmentRole.Student,
        status: EnrollmentStatus.Active,
      })
      .select('_id')
      .lean<{ _id: Types.ObjectId }>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const activeMembership = await query.exec();
    return !!activeMembership;
  }

  private parseObjectId(value: string, fieldName: string) {
    if (!Types.ObjectId.isValid(value)) {
      throw new BadRequestException(`${fieldName} must be a valid ObjectId`);
    }
    return new Types.ObjectId(value);
  }

  private toObjectId(value: string | Types.ObjectId, fieldName: string) {
    if (value instanceof Types.ObjectId) {
      return value;
    }
    return this.parseObjectId(value, fieldName);
  }
}

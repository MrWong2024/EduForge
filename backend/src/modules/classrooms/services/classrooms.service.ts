import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Model, Types, mongo, type Connection } from 'mongoose';
import { isDeepStrictEqual } from 'node:util';
import { requirePersistedDate } from '../../../common/persistence/persisted-date';
import {
  assertRecordVersion,
  nextRecordVersion,
  recordVersionFilter,
  requirePersistedRecordVersion,
} from '../../../common/persistence/record-version';
import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  type ClassroomReadSnapshot,
  type ClassroomTaskTransaction,
  runClassroomReadSnapshot,
  runClassroomTaskTransaction,
} from '../../../lib/classroom-task-transaction';
import {
  courseSummaryProjection,
  requireCourseLabel,
} from '../../courses/course-persisted-label';
import {
  Classroom,
  ClassroomStatus,
  isClassroomStatus,
} from '../schemas/classroom.schema';
import { CreateClassroomDto } from '../dto/create-classroom.dto';
import { UpdateClassroomDto } from '../dto/update-classroom.dto';
import { QueryClassroomDto } from '../dto/query-classroom.dto';
import { JoinClassroomDto } from '../dto/join-classroom.dto';
import { QueryClassroomWeeklyReportDto } from '../dto/query-classroom-weekly-report.dto';
import {
  QueryProcessAssessmentCsvDto,
  QueryProcessAssessmentDto,
} from '../dto/query-process-assessment.dto';
import { QueryClassroomExportSnapshotDto } from '../dto/query-classroom-export-snapshot.dto';
import { QueryClassroomStudentsDto } from '../dto/query-classroom-students.dto';
import {
  QueryAiLearningAnalyticsDto,
  QueryAiLearningAnalyticsStudentsDto,
} from '../dto/query-ai-learning-analytics.dto';
import {
  ClassroomCourseSummaryDto,
  ClassroomMembershipResponseDto,
  ClassroomResponseDto,
} from '../dto/classroom-response.dto';
import { Course, isCourseStatus } from '../../courses/schemas/course.schema';
import { User } from '../../users/schemas/user.schema';
import { TeacherClassroomDashboardService } from './teacher-classroom-dashboard.service';
import { TeacherClassroomWeeklyReportService } from './teacher-classroom-weekly-report.service';
import { StudentLearningDashboardService } from './student-learning-dashboard.service';
import { ProcessAssessmentService } from './process-assessment.service';
import { ClassroomExportSnapshotService } from './classroom-export-snapshot.service';
import {
  ClassroomStudentEnrollmentRow,
  EnrollmentService,
} from '../enrollments/services/enrollment.service';
import { ClassroomTask } from '../classroom-tasks/schemas/classroom-task.schema';
import { Enrollment } from '../enrollments/schemas/enrollment.schema';
import {
  STUDENT_ROLES,
  TEACHER_ROLES,
  hasAnyRole,
  type UserRole,
} from '../../users/schemas/user-roles.constants';
import { requireUserRoles } from '../../users/schemas/user-roles.persistence';
import { WithId } from '../../../common/types/with-id.type';
import { WithTimestamps } from '../../../common/types/with-timestamps.type';
import { AiLearningAnalyticsService } from './ai-learning-analytics.service';

type ClassroomWithMeta = Classroom &
  WithId &
  WithTimestamps & { __v?: unknown };
type ClassroomRead = ClassroomWithMeta & Required<WithTimestamps>;
type ClassroomOwnerLean = Pick<Classroom, 'teacherId'> & WithId;
type CourseSummaryLean = Pick<
  Course,
  'code' | 'name' | 'term' | 'status' | 'courseLabel'
> &
  WithId;
type StudentUserLean = Pick<
  User,
  'email' | 'roles' | 'status' | 'name' | 'studentNo' | 'employeeNo'
> &
  WithId;
type ClassroomStudentItem = {
  id: string;
  email: string;
  roles: UserRole[];
  status: string;
  name: string | null;
  studentNo: string | null;
  employeeNo: string | null;
  joinedAt: Date;
  enrollmentVersion: number;
};
type ListClassroomStudentsResponse = {
  items: ClassroomStudentItem[];
  total: number;
  page: number;
  limit: number;
};

class ClassroomJoinCodeCollision extends Error {
  constructor(error: mongo.MongoServerError) {
    super('Classroom join code collision', { cause: error });
  }
}

@Injectable()
export class ClassroomsService {
  private static readonly JOIN_CODE_ATTEMPTS = 8;
  private static readonly JOIN_CODE_MIN_LENGTH = 6;
  private static readonly JOIN_CODE_MAX_LENGTH = 8;
  private static readonly JOIN_CODE_CHARS =
    'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  private static readonly CLASSROOM_NOT_EMPTY_CODE = 'CLASSROOM_NOT_EMPTY';
  private static readonly CLASSROOM_NOT_EMPTY_MESSAGE =
    '该班级已有成员或任务记录，不能删除，只能归档';

  constructor(
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Enrollment.name)
    private readonly enrollmentModel: Model<Enrollment>,
    @InjectModel(Course.name) private readonly courseModel: Model<Course>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly enrollmentService: EnrollmentService,
    private readonly teacherClassroomDashboardService: TeacherClassroomDashboardService,
    private readonly teacherClassroomWeeklyReportService: TeacherClassroomWeeklyReportService,
    private readonly studentLearningDashboardService: StudentLearningDashboardService,
    private readonly processAssessmentService: ProcessAssessmentService,
    private readonly classroomExportSnapshotService: ClassroomExportSnapshotService,
    private readonly aiLearningAnalyticsService: AiLearningAnalyticsService,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly classroomTaskTransactionConnection: Connection,
  ) {}

  async createClassroom(dto: CreateClassroomDto, userId: string) {
    await this.ensureTeacher(userId);
    const teacherId = new Types.ObjectId(userId);

    for (
      let attempt = 0;
      attempt < ClassroomsService.JOIN_CODE_ATTEMPTS;
      attempt += 1
    ) {
      const joinCode = this.generateJoinCode();
      try {
        const { classroom, courseSummary } = await runClassroomTaskTransaction(
          this.classroomTaskTransactionConnection,
          async (transaction) => {
            const { session } = transaction;
            // Coordinate with course deletion without changing business timestamps.
            const course = await transaction
              .model(this.courseModel)
              .findOneAndUpdate(
                {
                  _id: dto.courseId,
                  createdBy: teacherId,
                },
                { $inc: { coordinationSeq: 1 } },
                {
                  session,
                  maxTimeMS: transaction.remainingMs(),
                  timestamps: false,
                  returnDocument: 'after',
                },
              )
              .select(courseSummaryProjection)
              .lean<CourseSummaryLean>()
              .exec();
            if (!course) {
              throw new NotFoundException('Course not found');
            }
            const courseSummary = this.toCourseWriteSummary(course);

            const classroomModel = transaction.model(this.classroomModel);
            transaction.remainingMs();
            try {
              const [classroom] = await classroomModel.create(
                [
                  {
                    courseId: course._id,
                    name: dto.name,
                    teacherId,
                    joinCode,
                    status: ClassroomStatus.Active,
                  },
                ],
                { session },
              );
              return { classroom, courseSummary };
            } catch (error) {
              if (this.isJoinCodeCollision(error)) {
                throw new ClassroomJoinCodeCollision(error);
              }
              throw error;
            }
          },
        );
        return this.toClassroomWriteResponse(classroom, courseSummary);
      } catch (error) {
        if (!(error instanceof ClassroomJoinCodeCollision)) throw error;
        if (attempt === ClassroomsService.JOIN_CODE_ATTEMPTS - 1) {
          throw error.cause;
        }
      }
    }

    throw new BadRequestException('Unable to allocate join code');
  }

  async updateClassroom(id: string, dto: UpdateClassroomDto, userId: string) {
    await this.ensureTeacher(userId);
    const scope = { _id: id, teacherId: new Types.ObjectId(userId) };
    const { name, status, expectedVersion } = dto;
    const hasName = name !== undefined;

    const readClassroom = async () => {
      const classroom = await this.classroomModel
        .findOne(scope)
        .read('primary')
        .lean<ClassroomWithMeta>()
        .exec();
      if (!classroom) {
        throw new NotFoundException('Classroom not found');
      }
      requirePersistedField(
        'Classroom.status',
        classroom.status,
        isClassroomStatus,
      );
      if (classroom.status === ClassroomStatus.Archived && hasName) {
        throw new BadRequestException('Archived classrooms cannot be updated');
      }
      requirePersistedDate(classroom.createdAt, 'Classroom.createdAt');
      const version = requirePersistedRecordVersion(classroom.__v);
      assertRecordVersion(version, expectedVersion);
      return { classroom, version };
    };

    const { classroom, version } = await readClassroom();
    const course = this.toCourseWriteSummary(
      await this.findCourseForSummary(classroom.courseId),
    );
    const $set = {
      ...(hasName && name !== classroom.name && { name }),
      ...(status !== undefined && status !== classroom.status && { status }),
    };
    if (Object.keys($set).length === 0) {
      return this.toClassroomWriteResponse(classroom, course);
    }

    nextRecordVersion(version);
    const updated = await this.classroomModel
      .findOneAndUpdate(
        {
          ...scope,
          status: {
            $in: hasName
              ? [ClassroomStatus.Active]
              : [ClassroomStatus.Active, ClassroomStatus.Archived],
          },
          ...recordVersionFilter(expectedVersion),
        },
        { $set, $inc: { __v: 1 } },
        { returnDocument: 'after', runValidators: true },
      )
      .lean<ClassroomRead>()
      .exec();
    if (updated) {
      return this.toClassroomResponse(updated, course, {
        status: updated.status,
        createdAt: updated.createdAt,
        updatedAt: requirePersistedDate(
          updated.updatedAt,
          'Classroom.updatedAt',
        ),
      });
    }

    await readClassroom();
    throw new InternalServerErrorException();
  }

  async deleteClassroom(id: string, userId: string, expectedVersion: number) {
    await this.ensureTeacher(userId);
    return runClassroomTaskTransaction(
      this.classroomTaskTransactionConnection,
      async (transaction) => {
        const { session } = transaction;
        const model = transaction.model(this.classroomModel);
        const owner = { _id: id, teacherId: new Types.ObjectId(userId) };
        const target = await model
          .findOne(owner)
          .select('_id __v')
          .session(session)
          .setOptions(transaction.readOptions())
          .lean<WithId & { __v?: unknown }>()
          .exec();
        if (!target) throw new NotFoundException('Classroom not found');
        const version = requirePersistedRecordVersion(target.__v);
        assertRecordVersion(version, expectedVersion);

        // Compete with the parent writes made by joining and publishing.
        const result = await model
          .deleteOne(
            { ...owner, ...recordVersionFilter(expectedVersion) },
            { session, maxTimeMS: transaction.remainingMs() },
          )
          .exec();
        if (!result.acknowledged || result.deletedCount !== 1) {
          throw new InternalServerErrorException();
        }

        const scope = { classroomId: target._id };
        const enrollment = await transaction
          .model(this.enrollmentModel)
          .exists(scope)
          .session(session)
          .setOptions(transaction.readOptions())
          .exec();
        const classroomTask = await transaction
          .model(this.classroomTaskModel)
          .exists(scope)
          .session(session)
          .setOptions(transaction.readOptions())
          .exec();
        if (enrollment || classroomTask) {
          throw new ConflictException({
            statusCode: 409,
            code: ClassroomsService.CLASSROOM_NOT_EMPTY_CODE,
            message: ClassroomsService.CLASSROOM_NOT_EMPTY_MESSAGE,
          });
        }
        return { ok: true, id: target._id.toHexString(), version };
      },
    );
  }

  async listClassrooms(query: QueryClassroomDto, userId: string) {
    await this.ensureTeacher(userId);
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const filter: Record<string, unknown> = {
      teacherId: new Types.ObjectId(userId),
    };
    if (query.courseId) {
      filter.courseId = new Types.ObjectId(query.courseId);
    }
    if (query.status) {
      filter.status = query.status;
    }

    const [items, [count]] = await Promise.all([
      this.classroomModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean<ClassroomRead[]>()
        .exec(),
      this.classroomModel
        .aggregate<{ total: number }>([{ $match: filter }, { $count: 'total' }])
        .exec(),
    ]);

    const courseMap = await this.getCourseSummaryMap(
      items.map((classroom) => classroom.courseId),
    );

    return {
      items: items.map((classroom) =>
        this.toClassroomResponse(
          classroom,
          courseMap.get(classroom.courseId.toString()),
          classroom,
        ),
      ),
      total: count?.total ?? 0,
      page,
      limit,
    };
  }

  async getClassroom(id: string, userId: string) {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) => this.readClassroom(id, userId, snapshot),
    );
  }

  private async readClassroom(
    id: string,
    userId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const classroom = await snapshot
      .model(this.classroomModel)
      .findById(id)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<ClassroomRead>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    const roles = await this.getUserRoles(userId, snapshot);
    const isTeacher = hasAnyRole(roles, TEACHER_ROLES);
    const isStudent = hasAnyRole(roles, STUDENT_ROLES);
    const isOwner = classroom.teacherId.toString() === userId;

    if (!(isTeacher && isOwner)) {
      if (!isStudent) {
        throw new ForbiddenException('Not allowed to view classroom');
      }
      await this.assertStudentInClassroomActive(
        classroom._id,
        userId,
        snapshot,
      );
    }
    const course = this.toCourseSummary(
      await this.findCourseForSummary(classroom.courseId, snapshot),
    );
    return this.toClassroomResponse(classroom, course, classroom);
  }

  async getDashboard(id: string, userId: string, includeClosedTasks = false) {
    await this.ensureTeacher(userId);
    return this.teacherClassroomDashboardService.getDashboard(
      id,
      userId,
      includeClosedTasks,
    );
  }

  async listStudents(
    classroomId: string,
    query: QueryClassroomStudentsDto,
    userId: string,
  ): Promise<ListClassroomStudentsResponse> {
    await this.ensureTeacher(userId);

    const classroom = await this.classroomModel
      .findOne({
        _id: classroomId,
        teacherId: new Types.ObjectId(userId),
      })
      .select('_id teacherId')
      .lean<ClassroomOwnerLean>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const includeRemoved = this.parseBooleanQuery(query.includeRemoved, false);

    const [memberships, total] = await Promise.all([
      this.enrollmentService.listStudentsByClassroomPage(
        classroom._id,
        page,
        limit,
        includeRemoved,
      ),
      this.enrollmentService.countStudents(
        classroom._id.toString(),
        includeRemoved,
      ),
    ]);

    if (memberships.length === 0) {
      return { items: [], total, page, limit };
    }

    const users = await this.userModel
      .find({
        _id: { $in: memberships.map((membership) => membership.userId) },
      })
      .select('email roles status name studentNo employeeNo')
      .lean<StudentUserLean[]>()
      .exec();

    const userMap = new Map<string, StudentUserLean>();
    for (const user of users) {
      userMap.set(user._id.toString(), user);
    }

    const items = this.toClassroomStudentItems(memberships, userMap);
    return { items, total, page, limit };
  }

  async getWeeklyReport(
    classroomId: string,
    query: QueryClassroomWeeklyReportDto,
    userId: string,
  ) {
    return this.teacherClassroomWeeklyReportService.getWeeklyReport(
      classroomId,
      query.window,
      query.includeRiskStudentIds,
      userId,
    );
  }

  async getMyLearningDashboard(
    query: QueryClassroomDto,
    userId: string,
    includeHistorical = false,
  ) {
    return this.studentLearningDashboardService.getMyLearningDashboard(
      query,
      userId,
      includeHistorical,
    );
  }

  async getProcessAssessment(
    classroomId: string,
    query: QueryProcessAssessmentDto,
    userId: string,
  ) {
    await this.ensureTeacher(userId);
    return this.processAssessmentService.getProcessAssessment(
      classroomId,
      query,
      userId,
    );
  }

  async getAiLearningAnalytics(
    classroomId: string,
    query: QueryAiLearningAnalyticsDto,
    userId: string,
  ) {
    return this.aiLearningAnalyticsService.getOverview(
      classroomId,
      query,
      userId,
    );
  }

  async getAiLearningAnalyticsReport(
    classroomId: string,
    query: QueryAiLearningAnalyticsStudentsDto,
    userId: string,
  ) {
    return this.aiLearningAnalyticsService.getReport(
      classroomId,
      query,
      userId,
    );
  }

  async getAiLearningAnalyticsStudents(
    classroomId: string,
    query: QueryAiLearningAnalyticsStudentsDto,
    userId: string,
  ) {
    return this.aiLearningAnalyticsService.getStudents(
      classroomId,
      query,
      userId,
    );
  }

  async getAiLearningAnalyticsStudentDetail(
    classroomId: string,
    studentId: string,
    query: QueryAiLearningAnalyticsDto,
    userId: string,
  ) {
    return this.aiLearningAnalyticsService.getStudentDetail(
      classroomId,
      studentId,
      query,
      userId,
    );
  }

  async exportProcessAssessmentCsv(
    classroomId: string,
    query: QueryProcessAssessmentCsvDto,
    userId: string,
  ) {
    await this.ensureTeacher(userId);
    return this.processAssessmentService.exportProcessAssessmentCsv(
      classroomId,
      query,
      userId,
    );
  }

  async exportSnapshot(
    classroomId: string,
    query: QueryClassroomExportSnapshotDto,
    userId: string,
  ) {
    await this.ensureTeacher(userId);
    return this.classroomExportSnapshotService.getSnapshot(
      classroomId,
      query,
      userId,
    );
  }

  async archiveClassroom(id: string, userId: string, expectedVersion: number) {
    return this.updateClassroom(
      id,
      { status: ClassroomStatus.Archived, expectedVersion },
      userId,
    );
  }

  async joinClassroom(
    dto: JoinClassroomDto,
    userId: string,
  ): Promise<ClassroomMembershipResponseDto> {
    await this.ensureStudent(userId);
    const target = await this.classroomModel
      .findOne({
        joinCode: dto.joinCode,
        ...(dto.classroomId !== undefined && { _id: dto.classroomId }),
      })
      .select('_id')
      .lean<WithId>()
      .exec();
    if (!target) {
      throw new NotFoundException('Classroom not found');
    }
    // Keep retries bound to this classroom even if its join code is reused.
    const scope = { _id: target._id, joinCode: dto.joinCode };
    return runClassroomTaskTransaction(
      this.classroomTaskTransactionConnection,
      async (transaction) => {
        const { session } = transaction;
        const classroomModel = transaction.model(this.classroomModel);
        const joinedClassroom = await classroomModel
          .findOneAndUpdate(
            {
              ...scope,
              $expr: { $eq: ['$status', ClassroomStatus.Active] },
            },
            { $inc: { coordinationSeq: 1 } },
            {
              session,
              maxTimeMS: transaction.remainingMs(),
              timestamps: false,
              returnDocument: 'after',
            },
          )
          .lean<ClassroomWithMeta>()
          .exec();
        if (!joinedClassroom) {
          const current = await classroomModel
            .findOne(scope)
            .select('status')
            .session(session)
            .setOptions(transaction.readOptions())
            .lean<Pick<Classroom, 'status'>>()
            .exec();
          if (
            current &&
            requirePersistedField(
              'Classroom.status',
              current.status,
              isClassroomStatus,
            ) === ClassroomStatus.Archived
          ) {
            throw new BadRequestException('Classroom is archived');
          }
          throw new NotFoundException('Classroom not found');
        }

        const course = this.toCourseWriteSummary(
          await this.findCourseForSummary(
            joinedClassroom.courseId,
            transaction,
          ),
        );
        const response = this.toClassroomWriteResponse(joinedClassroom, course);
        const enrollment = await this.enrollmentService.enrollStudent(
          joinedClassroom._id,
          userId,
          transaction,
          dto.expectedVersion,
        );
        return { ...response, enrollment };
      },
    );
  }

  async removeStudent(
    id: string,
    studentId: string,
    userId: string,
    expectedVersion: number,
  ): Promise<ClassroomMembershipResponseDto> {
    await this.ensureTeacher(userId);
    return runClassroomTaskTransaction(
      this.classroomTaskTransactionConnection,
      async (transaction) => {
        const classroom = await transaction
          .model(this.classroomModel)
          .findOne({ _id: id, teacherId: new Types.ObjectId(userId) })
          .session(transaction.session)
          .setOptions(transaction.readOptions())
          .lean<ClassroomWithMeta>()
          .exec();
        if (!classroom) throw new NotFoundException('Classroom not found');
        const course = this.toCourseWriteSummary(
          await this.findCourseForSummary(classroom.courseId, transaction),
        );
        const response = this.toClassroomWriteResponse(classroom, course);
        const enrollment = await this.enrollmentService.removeStudent(
          classroom._id,
          studentId,
          transaction,
          expectedVersion,
        );
        return { ...response, enrollment };
      },
      { snapshot: true },
    );
  }

  private async ensureTeacher(userId: string) {
    const roles = await this.getUserRoles(userId);
    if (!hasAnyRole(roles, TEACHER_ROLES)) {
      throw new ForbiddenException('Not allowed to manage classrooms');
    }
  }

  private async ensureStudent(userId: string) {
    const roles = await this.getUserRoles(userId);
    if (!hasAnyRole(roles, STUDENT_ROLES)) {
      throw new ForbiddenException('Not allowed to join classrooms');
    }
  }

  private async getUserRoles(userId: string, snapshot?: ClassroomReadSnapshot) {
    const model = snapshot ? snapshot.model(this.userModel) : this.userModel;
    const query = model
      .findById(userId)
      .select('roles')
      .lean<{ roles?: unknown }>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const user = await query.exec();
    if (!user) {
      throw new ForbiddenException('Not allowed');
    }
    return requireUserRoles(user.roles);
  }

  private generateJoinCode() {
    const length =
      Math.floor(
        Math.random() *
          (ClassroomsService.JOIN_CODE_MAX_LENGTH -
            ClassroomsService.JOIN_CODE_MIN_LENGTH +
            1),
      ) + ClassroomsService.JOIN_CODE_MIN_LENGTH;
    let code = '';
    for (let i = 0; i < length; i += 1) {
      const index = Math.floor(
        Math.random() * ClassroomsService.JOIN_CODE_CHARS.length,
      );
      code += ClassroomsService.JOIN_CODE_CHARS[index];
    }
    return code;
  }

  private isJoinCodeCollision(error: unknown): error is mongo.MongoServerError {
    return (
      error instanceof mongo.MongoServerError &&
      error.code === 11000 &&
      !error.hasErrorLabel(
        mongo.MongoErrorLabel.UnknownTransactionCommitResult,
      ) &&
      error.writeConcernError === undefined &&
      isDeepStrictEqual(error.keyPattern, { joinCode: 1 })
    );
  }

  private toClassroomWriteResponse(
    classroom: ClassroomWithMeta,
    course: ClassroomCourseSummaryDto | undefined,
  ) {
    return this.toClassroomResponse(classroom, course, {
      status: requirePersistedField(
        'Classroom.status',
        classroom.status,
        isClassroomStatus,
      ),
      createdAt: requirePersistedDate(
        classroom.createdAt,
        'Classroom.createdAt',
      ),
      updatedAt: requirePersistedDate(
        classroom.updatedAt,
        'Classroom.updatedAt',
      ),
    });
  }

  private toClassroomResponse(
    classroom: ClassroomWithMeta,
    course: ClassroomCourseSummaryDto | undefined,
    {
      status,
      createdAt,
      updatedAt,
    }: Pick<ClassroomResponseDto, 'status' | 'createdAt' | 'updatedAt'>,
  ): ClassroomResponseDto {
    return {
      id: classroom._id.toString(),
      version: requirePersistedRecordVersion(classroom.__v),
      courseId: classroom.courseId.toString(),
      course,
      name: classroom.name,
      teacherId: classroom.teacherId.toString(),
      joinCode: classroom.joinCode,
      status,
      createdAt,
      updatedAt,
    };
  }

  private findCourseForSummary(
    courseId: Types.ObjectId,
    snapshot?: ClassroomTaskTransaction,
  ): Promise<CourseSummaryLean | null> {
    const model = snapshot
      ? snapshot.model(this.courseModel)
      : this.courseModel;
    const query = model
      .findById(courseId)
      .select(courseSummaryProjection)
      .lean<CourseSummaryLean>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    return query.exec();
  }

  private async getCourseSummaryMap(
    courseIds: Types.ObjectId[],
  ): Promise<Map<string, ClassroomCourseSummaryDto>> {
    const uniqueCourseMap = new Map(
      courseIds.map((courseId) => [courseId.toString(), courseId]),
    );
    const uniqueCourseIds = Array.from(uniqueCourseMap.values());
    const result = new Map<string, ClassroomCourseSummaryDto>();
    if (uniqueCourseIds.length === 0) {
      return result;
    }

    const courses = await this.courseModel
      .find({ _id: { $in: uniqueCourseIds } })
      .select(courseSummaryProjection)
      .lean<CourseSummaryLean[]>()
      .exec();

    for (const course of courses) {
      const summary = this.toCourseSummary(course);
      if (summary) {
        result.set(summary.id, summary);
      }
    }
    return result;
  }

  private toCourseSummary(
    course: CourseSummaryLean | null | undefined,
  ): ClassroomCourseSummaryDto | undefined {
    if (!course) {
      return undefined;
    }
    return {
      id: course._id.toString(),
      code: course.code,
      name: course.name,
      term: course.term,
      courseLabel: course.courseLabel,
      status: course.status,
    };
  }

  private toCourseWriteSummary(course: CourseSummaryLean | null) {
    if (!course) return undefined;
    return this.toCourseSummary({
      ...course,
      courseLabel: requireCourseLabel(course.courseLabel),
      status: requirePersistedField(
        'Course.status',
        course.status,
        isCourseStatus,
      ),
    });
  }

  private async assertStudentInClassroomActive(
    classroomId: string | Types.ObjectId,
    studentId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const isMember = await this.enrollmentService.isStudentActiveInClassroom(
      classroomId,
      studentId,
      snapshot,
    );
    if (!isMember) {
      throw new ForbiddenException('Not allowed to view classroom');
    }
  }

  private toClassroomStudentItems(
    memberships: ClassroomStudentEnrollmentRow[],
    userMap: Map<string, StudentUserLean>,
  ): ClassroomStudentItem[] {
    const items: ClassroomStudentItem[] = [];
    for (const membership of memberships) {
      const user = userMap.get(membership.userId.toString());
      if (!user) {
        continue;
      }
      items.push({
        id: user._id.toString(),
        email: user.email,
        roles: user.roles,
        status: membership.status,
        name: user.name ?? null,
        studentNo: user.studentNo ?? null,
        employeeNo: user.employeeNo ?? null,
        joinedAt: membership.joinedAt,
        enrollmentVersion: requirePersistedRecordVersion(membership.__v),
      });
    }
    return items;
  }

  private parseBooleanQuery(value: string | undefined, defaultValue: boolean) {
    if (value === undefined) {
      return defaultValue;
    }
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'true';
  }
}

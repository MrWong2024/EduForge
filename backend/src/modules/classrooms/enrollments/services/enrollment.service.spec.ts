import { type Model, Types } from 'mongoose';
import type {
  ClassroomReadSnapshot,
  ClassroomTaskTransaction,
} from '../../../../lib/classroom-task-transaction';
import {
  Enrollment,
  EnrollmentRole,
  EnrollmentStatus,
} from '../schemas/enrollment.schema';
import { EnrollmentService } from './enrollment.service';

describe('EnrollmentService membership writes', () => {
  const classroomId = new Types.ObjectId();
  const userId = new Types.ObjectId();
  const student = userId.toHexString();
  const identity = { classroomId, userId, role: EnrollmentRole.Student };
  const current = {
    _id: new Types.ObjectId(),
    userId,
    status: EnrollmentStatus.Removed,
    __v: 11,
  };

  function fixture(row: typeof current | null) {
    const read = {
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      setOptions: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(row),
    };
    const write = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(null),
    };
    const model = {
      findOne: jest.fn().mockReturnValue(read),
      findOneAndUpdate: jest.fn().mockReturnValue(write),
      create: jest.fn(),
    };
    const transaction: ClassroomTaskTransaction = {
      session: {} as ClassroomTaskTransaction['session'],
      remainingMs: () => 700,
      readOptions: () => ({
        maxTimeMS: 800,
        signal: new AbortController().signal,
      }),
      model: jest.fn().mockReturnValue(model),
    };
    const service = new EnrollmentService({} as Model<Enrollment>);
    return { service, transaction, model, read, write };
  }

  it('binds a reactivation to its original identity, source and version', async () => {
    const { service, transaction, model, read, write } = fixture(current);
    write.exec.mockResolvedValue({
      ...current,
      status: EnrollmentStatus.Active,
      __v: 12,
    });
    await expect(
      service.enrollStudent(classroomId, student, transaction, 11),
    ).resolves.toEqual({ userId: student, status: 'ACTIVE', version: 12 });
    expect(model.findOne).toHaveBeenCalledWith(identity);
    expect(read.session).toHaveBeenCalledWith(transaction.session);
    expect(read.setOptions).toHaveBeenCalledWith(
      expect.objectContaining({ maxTimeMS: 800 }),
    );
    expect(model.findOneAndUpdate).toHaveBeenCalledWith(
      {
        ...identity,
        _id: current._id,
        status: EnrollmentStatus.Removed,
        $expr: { $eq: ['$__v', 11] },
      },
      {
        $set: { status: EnrollmentStatus.Active, removedAt: null },
        $inc: { __v: 1 },
      },
      {
        session: transaction.session,
        maxTimeMS: 700,
        returnDocument: 'after',
        runValidators: true,
      },
    );
    expect(model.create).not.toHaveBeenCalled();
  });

  it('never inserts on a missing confirmation or an unexplained conditional miss', async () => {
    const absent = fixture(null);
    await expect(
      absent.service.enrollStudent(
        classroomId,
        student,
        absent.transaction,
        11,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(absent.model.create).not.toHaveBeenCalled();
    const { service, transaction, model } = fixture(current);
    await expect(
      service.enrollStudent(classroomId, student, transaction, 11),
    ).rejects.toMatchObject({ status: 500 });
    expect(model.create).not.toHaveBeenCalled();
    expect(model.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('propagates a failed first insert instead of assuming an ACTIVE membership', async () => {
    const { service, transaction, model } = fixture(null);
    const duplicate = Object.assign(new Error('duplicate key'), {
      code: 11000,
    });
    model.create.mockRejectedValueOnce(duplicate);
    await expect(
      service.enrollStudent(classroomId, student, transaction),
    ).rejects.toBe(duplicate);
    expect(model.create).toHaveBeenCalledTimes(1);
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('EnrollmentService.listActiveStudentIdsGroupedByClassroomIds', () => {
  const classroomA = new Types.ObjectId();
  const classroomB = new Types.ObjectId();
  const emptyClassroom = new Types.ObjectId();
  const studentA = new Types.ObjectId();
  const studentB = new Types.ObjectId();
  const classroomIds = [classroomA, classroomB, emptyClassroom];
  const expectedFilter = {
    classroomId: { $in: classroomIds },
    role: EnrollmentRole.Student,
    status: EnrollmentStatus.Active,
  };
  const expectedGroups = new Map([
    [
      classroomA.toString(),
      new Set([studentA.toString(), studentB.toString()]),
    ],
    [classroomB.toString(), new Set([studentA.toString()])],
  ]);

  function createFixture() {
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      setOptions: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([
        { classroomId: classroomA, userId: studentA },
        { classroomId: classroomA, userId: studentB },
        { classroomId: classroomB, userId: studentA },
      ]),
    };
    const defaultFind = jest.fn().mockReturnValue(query);
    const namedFind = jest.fn().mockReturnValue(query);
    const defaultModel = { find: defaultFind } as unknown as Model<Enrollment>;
    const namedModel = { find: namedFind } as unknown as Model<Enrollment>;
    const model = jest.fn().mockReturnValue(namedModel);
    const readOptions = jest.fn(() => ({
      maxTimeMS: 900,
      signal: new AbortController().signal,
    }));
    const snapshot: ClassroomReadSnapshot = {
      model,
      readOptions,
      session: {} as ClassroomReadSnapshot['session'],
      remainingMs: jest.fn(),
      referenceTime: new Date(),
    };
    return {
      service: new EnrollmentService(defaultModel),
      defaultFind,
      defaultModel,
      namedFind,
      query,
      model,
      readOptions,
      snapshot,
    };
  }

  it('groups active student IDs by classroom using the default model', async () => {
    const { service, defaultFind, namedFind, query } = createFixture();

    await expect(
      service.listActiveStudentIdsGroupedByClassroomIds(classroomIds),
    ).resolves.toEqual(expectedGroups);
    expect(defaultFind).toHaveBeenCalledWith(expectedFilter);
    expect(namedFind).not.toHaveBeenCalled();
    expect(query.session).not.toHaveBeenCalled();
    expect(query.setOptions).not.toHaveBeenCalled();
    expect(query.exec).toHaveBeenCalledTimes(1);
  });

  it('uses the snapshot model, session and read options for the same grouping', async () => {
    const {
      service,
      defaultFind,
      defaultModel,
      namedFind,
      query,
      model,
      readOptions,
      snapshot,
    } = createFixture();

    await expect(
      service.listActiveStudentIdsGroupedByClassroomIds(classroomIds, snapshot),
    ).resolves.toEqual(expectedGroups);
    expect(model).toHaveBeenCalledWith(defaultModel);
    expect(namedFind).toHaveBeenCalledWith(expectedFilter);
    expect(defaultFind).not.toHaveBeenCalled();
    expect(query.session).toHaveBeenCalledWith(snapshot.session);
    expect(readOptions).toHaveBeenCalledTimes(1);
    expect(query.setOptions).toHaveBeenCalledWith(
      readOptions.mock.results[0].value,
    );
    expect(query.exec).toHaveBeenCalledTimes(1);
  });

  it('returns an empty grouping without querying either model for an empty page', async () => {
    const { service, defaultFind, model, snapshot } = createFixture();

    await expect(
      service.listActiveStudentIdsGroupedByClassroomIds([], snapshot),
    ).resolves.toEqual(new Map());
    expect(defaultFind).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
  });
});

import { mongo, Mongoose, Types } from 'mongoose';
import { courseSummaryProjection } from '../../courses/course-persisted-label';
import { Course, CourseStatus } from '../../courses/schemas/course.schema';
import { User } from '../../users/schemas/user.schema';
import {
  Classroom,
  ClassroomSchema,
  ClassroomStatus,
} from '../schemas/classroom.schema';
import { ClassroomsService } from './classrooms.service';

const objectId = () => new Types.ObjectId();

const makeQuery = <T>(result: T) => {
  const chain = {
    select: jest.fn(),
    sort: jest.fn(),
    skip: jest.fn(),
    limit: jest.fn(),
    lean: jest.fn(),
    read: jest.fn(),
    session: jest.fn(),
    setOptions: jest.fn(),
    exec: jest.fn().mockResolvedValue(result),
  };
  chain.select.mockReturnValue(chain);
  chain.sort.mockReturnValue(chain);
  chain.skip.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  chain.lean.mockReturnValue(chain);
  chain.read.mockReturnValue(chain);
  chain.session.mockReturnValue(chain);
  chain.setOptions.mockReturnValue(chain);
  return chain;
};

const createService = ({
  classrooms = [],
  courses = [],
  userRoles = ['teacher'],
  transactionConnection,
}: {
  classrooms?: Array<Record<string, unknown>>;
  courses?: Array<Record<string, unknown>>;
  userRoles?: string[];
  transactionConnection?: unknown;
}) => {
  const classroomFindQuery = makeQuery(classrooms);
  const classroomFindByIdQuery = makeQuery(classrooms[0] ?? null);
  const courseFindQuery = makeQuery(courses);
  const courseFindByIdQuery = makeQuery(courses[0] ?? null);
  const userFindByIdQuery = makeQuery({ roles: userRoles });
  const classroomModel = {
    modelName: Classroom.name,
    find: jest.fn().mockReturnValue(classroomFindQuery),
    findById: jest.fn().mockReturnValue(classroomFindByIdQuery),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    aggregate: jest.fn(() =>
      makeQuery(classrooms.length > 0 ? [{ total: classrooms.length }] : []),
    ),
  };
  const courseModel = {
    modelName: Course.name,
    find: jest.fn().mockReturnValue(courseFindQuery),
    findById: jest.fn().mockReturnValue(courseFindByIdQuery),
  };
  const userModel = {
    modelName: User.name,
    findById: jest.fn().mockReturnValue(userFindByIdQuery),
  };
  const enrollmentService = {
    listActiveStudentIds: jest.fn().mockResolvedValue([]),
    isStudentActiveInClassroom: jest.fn().mockResolvedValue(true),
    enrollStudent: jest.fn().mockResolvedValue(undefined),
    removeStudent: jest.fn().mockResolvedValue(undefined),
  };
  const session = makeSession();
  const models: Record<string, unknown> = {
    [Classroom.name]: classroomModel,
    [Course.name]: courseModel,
    [User.name]: userModel,
  };
  const connection = transactionConnection ?? {
    startSession: jest.fn().mockResolvedValue(session),
    models,
    model: jest.fn((name: string) => models[name]),
  };

  const service = new ClassroomsService(
    classroomModel as never,
    {} as never,
    {} as never,
    courseModel as never,
    userModel as never,
    enrollmentService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    connection as never,
  );

  return {
    service,
    classroomModel,
    classroomFindByIdQuery,
    courseModel,
    courseFindQuery,
    courseFindByIdQuery,
    enrollmentService,
    userFindByIdQuery,
    session,
  };
};

const makeSession = () => ({
  startTransaction: jest.fn(),
  inTransaction: jest.fn().mockReturnValue(true),
  commitTransaction: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
  abortTransaction: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
  endSession: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
});

const setupClassroomCreation = () => {
  const courseId = objectId();
  const teacherId = objectId();
  const classroomId = objectId();
  const courseQuery = makeQuery({
    _id: courseId,
    code: 'CS101',
    name: 'Intro CS',
    term: '2026 Spring',
    status: 'ARCHIVED',
  });
  const updateCourse = jest.fn().mockReturnValue(courseQuery);
  const insertClassroom = jest.fn<
    Promise<Array<Classroom & { _id: Types.ObjectId }>>,
    [Classroom[], { session: ReturnType<typeof makeSession> }]
  >(([classroom]) =>
    Promise.resolve([
      {
        ...classroom,
        _id: classroomId,
        __v: 0,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    ]),
  );
  const sessions = Array.from({ length: 8 }, makeSession);
  const startSession = jest.fn<Promise<ReturnType<typeof makeSession>>, []>();
  for (const session of sessions) startSession.mockResolvedValueOnce(session);
  const models = {
    [Course.name]: { findOneAndUpdate: updateCourse },
    [Classroom.name]: { create: insertClassroom },
  };
  const { service } = createService({
    transactionConnection: {
      startSession,
      models,
      model: (name: string) => models[name],
    },
  });
  const create = () =>
    service.createClassroom(
      { courseId: courseId.toString(), name: 'Class A' },
      teacherId.toString(),
    );
  return {
    create,
    courseId,
    teacherId,
    sessions,
    startSession,
    updateCourse,
    insertClassroom,
  };
};

function duplicateKey(keyPattern: Record<string, number>) {
  return new mongo.MongoServerError({
    code: 11000,
    errmsg: 'duplicate key',
    keyPattern,
  });
}

describe('ClassroomsService createClassroom transaction', () => {
  it('aborts a join-code collision before using a fresh session and code', async () => {
    const {
      create,
      courseId,
      teacherId,
      sessions,
      startSession,
      updateCourse,
      insertClassroom,
    } = setupClassroomCreation();
    const [firstSession, secondSession] = sessions;
    const collision = duplicateKey({ joinCode: 1 });
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    insertClassroom.mockImplementationOnce(() => {
      random.mockReturnValue(0.5);
      return Promise.reject(collision);
    });
    try {
      await expect(create()).resolves.toMatchObject({
        version: 0,
        courseId: courseId.toString(),
        course: { id: courseId.toString(), status: 'ARCHIVED' },
      });
    } finally {
      random.mockRestore();
    }

    expect(startSession).toHaveBeenCalledTimes(2);
    expect(updateCourse).toHaveBeenNthCalledWith(
      1,
      {
        _id: courseId.toString(),
        createdBy: teacherId,
      },
      { $inc: { coordinationSeq: 1 } },
      expect.objectContaining({ session: firstSession, timestamps: false }),
    );
    expect(updateCourse).toHaveBeenNthCalledWith(
      2,
      {
        _id: courseId.toString(),
        createdBy: teacherId,
      },
      { $inc: { coordinationSeq: 1 } },
      expect.objectContaining({ session: secondSession, timestamps: false }),
    );
    expect(firstSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(firstSession.commitTransaction).not.toHaveBeenCalled();
    expect(firstSession.endSession.mock.invocationCallOrder[0]).toBeLessThan(
      secondSession.startTransaction.mock.invocationCallOrder[0],
    );
    const [[firstClassrooms, firstOptions], [secondClassrooms, secondOptions]] =
      insertClassroom.mock.calls;
    expect(firstOptions.session).toBe(firstSession);
    expect(secondOptions.session).toBe(secondSession);
    expect(secondClassrooms[0].joinCode).not.toBe(firstClassrooms[0].joinCode);
    expect(secondSession.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('rethrows the insert error after eight join-code collisions', async () => {
    const { create, sessions, startSession, insertClassroom } =
      setupClassroomCreation();
    const collision = duplicateKey({ joinCode: 1 });
    insertClassroom.mockRejectedValue(collision);

    await expect(create()).rejects.toBe(collision);
    expect(startSession).toHaveBeenCalledTimes(8);
    expect(insertClassroom).toHaveBeenCalledTimes(8);
    for (const session of sessions) {
      expect(session.abortTransaction).toHaveBeenCalledTimes(1);
      expect(session.commitTransaction).not.toHaveBeenCalled();
    }
  });

  it('does not retry an insert collision on a different unique key', async () => {
    const { create, startSession, insertClassroom } = setupClassroomCreation();
    const collision = duplicateKey({ _id: 1 });
    insertClassroom.mockRejectedValue(collision);

    await expect(create()).rejects.toBe(collision);
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(insertClassroom).toHaveBeenCalledTimes(1);
  });

  it('does not replay an insert when confirming the commit remains inconclusive', async () => {
    const { create, sessions, startSession, insertClassroom } =
      setupClassroomCreation();
    const uncertainCommit = duplicateKey({ joinCode: 1 });
    uncertainCommit.addErrorLabel(
      mongo.MongoErrorLabel.UnknownTransactionCommitResult,
    );
    sessions[0].commitTransaction.mockRejectedValue(uncertainCommit);

    await expect(create()).rejects.toBe(uncertainCommit);
    expect(sessions[0].commitTransaction).toHaveBeenCalledTimes(2);
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(insertClassroom).toHaveBeenCalledTimes(1);
  });
});

describe('ClassroomsService updateClassroom', () => {
  it('reads the owned classroom on primary before the write and after a miss', async () => {
    const teacherId = objectId();
    const classroomId = objectId();
    const initial = {
      _id: classroomId,
      __v: 4,
      courseId: objectId(),
      name: 'A',
      teacherId,
      joinCode: 'ABC123',
      status: ClassroomStatus.Active,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const updatedAt = new Date('2026-01-01T01:00:00.000Z');
    const firstQuery = makeQuery(initial);
    const secondQuery = makeQuery({ ...initial, name: 'B', __v: 5, updatedAt });
    const { service, classroomModel } = createService({});
    classroomModel.findOne
      .mockReturnValueOnce(firstQuery)
      .mockReturnValueOnce(secondQuery);
    classroomModel.findOneAndUpdate.mockReturnValue(makeQuery(null));

    await expect(
      service.updateClassroom(
        classroomId.toHexString(),
        { expectedVersion: 4, name: 'B', status: ClassroomStatus.Active },
        teacherId.toHexString(),
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'RECORD_VERSION_CONFLICT' },
    });
    expect(classroomModel.findOne.mock.calls).toEqual([
      [{ _id: classroomId.toHexString(), teacherId }],
      [{ _id: classroomId.toHexString(), teacherId }],
    ]);
    expect(classroomModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(classroomModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: classroomId.toHexString(),
        teacherId,
        status: { $in: [ClassroomStatus.Active] },
        $expr: { $eq: ['$__v', 4] },
      }),
      { $set: { name: 'B' }, $inc: { __v: 1 } },
      { returnDocument: 'after', runValidators: true },
    );
    for (const query of [firstQuery, secondQuery]) {
      expect(query.read).toHaveBeenCalledWith('primary');
      expect(query.lean).toHaveBeenCalledTimes(1);
      expect(query.exec).toHaveBeenCalledTimes(1);
    }
  });
});

it('aborts the existing join coordination write if its response timestamp is malformed', async () => {
  const classroom = {
    _id: objectId(),
    __v: 3,
    courseId: objectId(),
    name: 'Class A',
    teacherId: objectId(),
    joinCode: 'ABC123',
    status: ClassroomStatus.Active,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0),
  };
  const { service, classroomModel, enrollmentService, session } = createService(
    {
      userRoles: ['student'],
    },
  );
  const targetRead = makeQuery({ _id: classroom._id });
  classroomModel.findOne.mockReturnValueOnce(targetRead);
  classroomModel.findOneAndUpdate.mockReturnValueOnce(makeQuery(classroom));

  await expect(
    service.joinClassroom(
      { joinCode: classroom.joinCode },
      objectId().toString(),
    ),
  ).rejects.toMatchObject({ status: 500 });

  expect(targetRead.select).toHaveBeenCalledWith('_id');
  expect(classroomModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
  expect(classroomModel.findOneAndUpdate).toHaveBeenCalledWith(
    {
      _id: classroom._id,
      joinCode: classroom.joinCode,
      $expr: { $eq: ['$status', ClassroomStatus.Active] },
    },
    { $inc: { coordinationSeq: 1 } },
    expect.objectContaining({ session, timestamps: false }),
  );
  expect(enrollmentService.enrollStudent).not.toHaveBeenCalled();
  expect(session.abortTransaction).toHaveBeenCalledTimes(1);
  expect(session.commitTransaction).not.toHaveBeenCalled();
});

describe('ClassroomsService removeStudent', () => {
  const classroom = {
    _id: objectId(),
    __v: 7,
    courseId: objectId(),
    name: 'Class A',
    teacherId: objectId(),
    joinCode: 'ABC123',
    status: ClassroomStatus.Active,
    createdAt: new Date(-1),
    updatedAt: new Date(0),
  };

  it('reads the classroom response and removes the enrollment in the same snapshot', async () => {
    const { service, classroomModel, enrollmentService, session } =
      createService({});
    const query = makeQuery(classroom);
    classroomModel.findOne.mockReturnValueOnce(query);
    const studentId = objectId().toString();
    const enrollment = { userId: studentId, status: 'REMOVED', version: 4 };
    enrollmentService.removeStudent.mockResolvedValueOnce(enrollment);

    await expect(
      service.removeStudent(
        classroom._id.toString(),
        studentId,
        classroom.teacherId.toString(),
        3,
      ),
    ).resolves.toMatchObject({
      version: 7,
      enrollment,
      createdAt: classroom.createdAt,
      updatedAt: classroom.updatedAt,
    });

    expect(session.startTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ readConcern: { level: 'snapshot' } }),
    );
    expect(query.session).toHaveBeenCalledWith(session);
    expect(enrollmentService.removeStudent).toHaveBeenCalledWith(
      classroom._id,
      studentId,
      expect.objectContaining({ session }),
      3,
    );
    expect(classroomModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('rejects a corrupt response timestamp before removing the enrollment', async () => {
    const { service, classroomModel, enrollmentService, session } =
      createService({});
    classroomModel.findOne.mockReturnValueOnce(
      makeQuery({ ...classroom, updatedAt: classroom.updatedAt.toISOString() }),
    );

    await expect(
      service.removeStudent(
        classroom._id.toString(),
        objectId().toString(),
        classroom.teacherId.toString(),
        3,
      ),
    ).rejects.toMatchObject({ status: 500 });

    expect(enrollmentService.removeStudent).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).not.toHaveBeenCalled();
  });
});

it('does not hydrate a missing classroom status as ACTIVE', () => {
  const ClassroomModel = new Mongoose().model('Classroom', ClassroomSchema);
  expect(ClassroomModel.hydrate({ _id: objectId() }).status).toBeUndefined();
});

describe('ClassroomsService classroom responses', () => {
  it('authorizes a student and reads the classroom and course summary in one session', async () => {
    const classroomId = objectId();
    const courseId = objectId();
    const studentId = objectId();
    const {
      service,
      enrollmentService,
      classroomFindByIdQuery,
      courseFindByIdQuery,
      userFindByIdQuery,
      session,
    } = createService({
      userRoles: ['student'],
      classrooms: [
        {
          _id: classroomId,
          __v: 8,
          courseId,
          teacherId: objectId(),
          name: 'Same view',
          status: ClassroomStatus.Active,
          createdAt: new Date(-1),
          updatedAt: new Date(0),
        },
      ],
      courses: [
        { _id: courseId, name: 'Course in view', status: CourseStatus.Active },
      ],
    });

    await expect(
      service.getClassroom(classroomId.toString(), studentId.toString()),
    ).resolves.toMatchObject({
      version: 8,
      name: 'Same view',
      status: ClassroomStatus.Active,
      createdAt: new Date(-1),
      updatedAt: new Date(0),
      course: { name: 'Course in view', status: CourseStatus.Active },
    });
    expect(enrollmentService.isStudentActiveInClassroom).toHaveBeenCalledWith(
      classroomId,
      studentId.toString(),
      expect.objectContaining({ session }),
    );
    for (const query of [
      classroomFindByIdQuery,
      courseFindByIdQuery,
      userFindByIdQuery,
    ]) {
      expect(query.session).toHaveBeenCalledWith(session);
    }
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('returns courseId and course summary for classroom detail', async () => {
    const classroomId = objectId();
    const courseId = objectId();
    const teacherId = objectId();
    const classroom = {
      _id: classroomId,
      __v: 6,
      courseId,
      name: 'Class A',
      teacherId,
      joinCode: 'ABC123',
      status: ClassroomStatus.Active,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const course = {
      _id: courseId,
      code: 'CS101',
      name: 'Intro CS',
      term: '2026 Spring',
      courseLabel: '通用编程',
      status: 'ACTIVE',
      createdBy: teacherId,
    };
    const { service, courseFindByIdQuery } = createService({
      classrooms: [classroom],
      courses: [course],
    });

    const result = await service.getClassroom(
      classroomId.toString(),
      teacherId.toString(),
    );

    expect(result.courseId).toBe(courseId.toString());
    expect(result.version).toBe(6);
    expect(result.course).toEqual({
      id: courseId.toString(),
      code: 'CS101',
      name: 'Intro CS',
      term: '2026 Spring',
      courseLabel: '通用编程',
      status: 'ACTIVE',
    });
    expect(result.course).not.toHaveProperty('createdBy');
    expect(result.course).not.toHaveProperty('_id');
    expect(courseFindByIdQuery.select).toHaveBeenCalledWith(
      courseSummaryProjection,
    );
  });

  it('batch loads course summaries for classroom list items', async () => {
    const teacherId = objectId();
    const courseIdA = objectId();
    const courseIdB = objectId();
    const classrooms = [
      {
        _id: objectId(),
        __v: 5,
        courseId: courseIdA,
        name: 'Class A',
        teacherId,
        joinCode: 'A12345',
        status: ClassroomStatus.Active,
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
        updatedAt: new Date('2026-01-04T00:00:00.000Z'),
      },
      {
        _id: objectId(),
        __v: 2,
        courseId: courseIdB,
        name: 'Class B',
        teacherId,
        joinCode: 'B12345',
        status: ClassroomStatus.Active,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ];
    const courses = [
      {
        _id: courseIdA,
        code: 'CS101',
        name: 'Intro CS',
        term: '2026 Spring',
        status: 'ACTIVE',
      },
      {
        _id: courseIdB,
        code: 'CS102',
        name: 'Data Structures',
        term: '2026 Spring',
        courseLabel: '通用编程',
        status: 'ARCHIVED',
      },
    ];
    const { service, courseModel, courseFindQuery } = createService({
      classrooms,
      courses,
    });

    const result = await service.listClassrooms({}, teacherId.toString());

    expect(result.items).toHaveLength(2);
    expect(result.items.map((item) => item.version)).toEqual([5, 2]);
    expect(result.items[0].course).toMatchObject({
      id: courseIdA.toString(),
      name: 'Intro CS',
      code: 'CS101',
    });
    expect(result.items[1].course).toMatchObject({
      id: courseIdB.toString(),
      name: 'Data Structures',
      courseLabel: '通用编程',
      status: 'ARCHIVED',
    });
    expect(courseModel.find).toHaveBeenCalledTimes(1);
    expect(courseModel.find).toHaveBeenCalledWith({
      _id: { $in: [courseIdA, courseIdB] },
    });
    expect(courseFindQuery.select).toHaveBeenCalledWith(
      courseSummaryProjection,
    );
  });

  it('keeps courseId when the referenced course is missing', async () => {
    const classroomId = objectId();
    const courseId = objectId();
    const teacherId = objectId();
    const classroom = {
      _id: classroomId,
      __v: 3,
      courseId,
      name: 'Class A',
      teacherId,
      joinCode: 'ABC123',
      status: ClassroomStatus.Active,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const { service } = createService({
      classrooms: [classroom],
      courses: [],
    });

    const result = await service.getClassroom(
      classroomId.toString(),
      teacherId.toString(),
    );

    expect(result.courseId).toBe(courseId.toString());
    expect(result.course).toBeUndefined();
  });
});

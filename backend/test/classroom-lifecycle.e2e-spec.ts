import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import {
  assertAuthTestWritesConfirmed,
  runAuthTestWrite,
} from './helpers/auth-test-writes';
import { runFixtureDeletesAndVerify } from './helpers/cleanup-fixture-rows';
import { createFixtureUser } from './helpers/create-fixture-user';
import { deleteFixtureRows } from './helpers/delete-fixture-rows';
import { observeResourceDecisionReads } from './helpers/observe-resource-decision-reads';
import {
  readFixtureCounts,
  runFixtureSteps,
} from './helpers/run-fixture-steps';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  type Connection,
  type Model,
  mongo,
  Query,
  STATES,
  Types,
} from 'mongoose';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
  runClassroomReadSnapshot,
} from '../src/lib/classroom-task-transaction';
import { persistedClassroomTaskSettingsProjection } from '../src/modules/classrooms/classroom-tasks/classroom-task-persisted-settings';
import type { ClassroomTaskResponseDto } from '../src/modules/classrooms/classroom-tasks/dto/classroom-task-response.dto';
import type { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import type { ClassroomResponseDto } from '../src/modules/classrooms/dto/classroom-response.dto';
import type { UpdateClassroomDto } from '../src/modules/classrooms/dto/update-classroom.dto';
import {
  Enrollment,
  EnrollmentRole,
  EnrollmentStatus,
} from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import {
  Classroom,
  ClassroomStatus,
} from '../src/modules/classrooms/schemas/classroom.schema';
import { hashPassword } from '../src/modules/users/password.utils';
import { User, UserStatus } from '../src/modules/users/schemas/user.schema';
import { AiContextReaderService } from '../src/modules/learning-tasks/ai-context/ai-context-reader.service';
import {
  Task,
  TaskStatus,
} from '../src/modules/learning-tasks/schemas/task.schema';

jest.setTimeout(60000);

const namespace = `classroom-lifecycle-${randomUUID()}`;
const accounts = [
  { id: new Types.ObjectId(), name: 'owner', role: 'teacher' },
  { id: new Types.ObjectId(), name: 'other', role: 'teacher' },
  { id: new Types.ObjectId(), name: 'student', role: 'student' },
] as const;
const ownerId = accounts[0].id;
const studentId = accounts[2].id;
const courseId = new Types.ObjectId();
const taskId = new Types.ObjectId();
const password = 'ClassroomLifecycle123!';
const fixtureTime = new Date('2026-01-01T00:00:00.000Z');
const dueAt = '2040-01-01T00:00:00.000Z';
const taskContent = {
  title: namespace,
  description: 'Read the problem and explain the complexity of the solution.',
  knowledgeModule: 'Algorithms',
  rubric: { correctness: { maxScore: 10 } },
};
const httpTimeout = { response: 20000, deadline: 25000 };
const classroomNotEmpty = {
  code: 'CLASSROOM_NOT_EMPTY',
  message: '该班级已有成员或任务记录，不能删除，只能归档',
};
const classroomNotFound = { message: 'Classroom not found' };
const archivedUpdate = { message: 'Archived classrooms cannot be updated' };
const databaseRead = () => ({
  maxTimeMS: 5000,
  signal: AbortSignal.timeout(5000),
  readPreference: 'primary' as const,
});

type Agent = ReturnType<typeof request.agent>;
type ClassroomRow = Classroom & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  __v?: number;
  studentIds?: Types.ObjectId[];
};
type EnrollmentRow = Enrollment & { _id: Types.ObjectId; updatedAt?: Date };
type TaskRow = ClassroomTask & { _id: Types.ObjectId };
type ChildWriter = 'join' | 'publish';
type ParentWriter = 'delete' | ChildWriter;

function checkpoint() {
  let signal!: () => void;
  const reached = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { reached, signal };
}

async function waitForCheckpoint(
  reached: Promise<void>,
  http: Promise<request.Response>,
  label: string,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      reached,
      http.then(({ status }) => {
        throw new Error(`${label}_MISSING: HTTP ${status}`);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT`)), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('Classroom Lifecycle (e2e)', () => {
  let app: INestApplication<App> | undefined;
  let moduleFixture: TestingModule | undefined;
  let connection: Connection | undefined;
  let readbackConnection: Connection | undefined;
  let fixtureDb: mongo.Db | undefined;
  let classroomModel: Model<Classroom>;
  let transactionClassroomModel: Model<Classroom>;
  let transactionEnrollmentModel: Model<Enrollment>;
  let teacherAgent: Agent;
  let otherTeacherAgent: Agent;
  let studentAgent: Agent;
  const classrooms: ClassroomRow[] = [];
  const renamedClassrooms = new Map<string, Set<string>>();
  const emailFor = (account: (typeof accounts)[number]) =>
    `${namespace}.${account.name}@example.invalid`;

  function database() {
    if (!fixtureDb) throw new Error('CLASSROOM_LIFECYCLE_DATABASE_REQUIRED');
    return fixtureDb;
  }

  function readbackDatabase() {
    if (!readbackConnection?.db)
      throw new Error('CLASSROOM_LIFECYCLE_READBACK_REQUIRED');
    return readbackConnection.db;
  }

  async function insertFixture(
    collection: string,
    record: mongo.Document & { _id: Types.ObjectId },
  ) {
    await runAuthTestWrite(
      database(),
      { insert: collection, documents: [record] },
      { collection, filter: { _id: record._id } },
    );
  }

  async function createClassroom(
    suffix: string,
    extra: Partial<Pick<ClassroomRow, 'studentIds' | 'status' | '__v'>> = {},
    omitStatus = false,
  ) {
    const classroom: ClassroomRow = {
      _id: new Types.ObjectId(),
      courseId,
      name: `${namespace}-${suffix}`,
      teacherId: ownerId,
      joinCode: randomBytes(4).toString('hex').toUpperCase(),
      status: ClassroomStatus.Active,
      createdAt: fixtureTime,
      updatedAt: fixtureTime,
      __v: 0,
      ...extra,
    };
    classrooms.push(classroom);
    const record: mongo.Document & { _id: Types.ObjectId } = { ...classroom };
    if (omitStatus) delete record.status;
    await insertFixture('classrooms', record);
    return classroom;
  }

  const classroomPath = (classroom: ClassroomRow) =>
    `/api/classrooms/${classroom._id.toHexString()}`;
  const patch = (
    classroom: ClassroomRow,
    dto: UpdateClassroomDto,
    agent = teacherAgent,
  ) => agent.patch(classroomPath(classroom)).timeout(httpTimeout).send(dto);
  const archive = (classroom: ClassroomRow) =>
    teacherAgent
      .post(`${classroomPath(classroom)}/archive`)
      .timeout(httpTimeout);
  const fetch = (classroom: ClassroomRow) =>
    teacherAgent.get(classroomPath(classroom)).timeout(httpTimeout);
  const remove = (classroom: ClassroomRow) =>
    teacherAgent.delete(classroomPath(classroom)).timeout(httpTimeout);
  const removeStudent = (classroom: ClassroomRow, agent = teacherAgent) =>
    agent
      .post(
        `${classroomPath(classroom)}/students/${studentId.toHexString()}/remove`,
      )
      .timeout(httpTimeout)
      .send({});
  const join = (classroom: ClassroomRow) =>
    studentAgent
      .post('/api/classrooms/join')
      .timeout(httpTimeout)
      .send({ joinCode: classroom.joinCode });
  const publish = (classroom: ClassroomRow, agent = teacherAgent) =>
    agent
      .post(`${classroomPath(classroom)}/tasks`)
      .timeout(httpTimeout)
      .send({
        taskId: taskId.toHexString(),
        dueAt,
        settings: { allowLate: false },
      });

  async function expectRolledBackCoordination(
    classroom: ClassroomRow,
    post: (target: ClassroomRow) => request.Test,
    status: number,
  ) {
    const writes = jest.spyOn(
      transactionClassroomModel.collection,
      'findOneAndUpdate',
    );
    try {
      const response = await post(classroom).expect(status);
      expect(writes).toHaveBeenCalledTimes(1);
      await expect(writes.mock.results[0].value).resolves.toMatchObject({
        _id: classroom._id,
      });
      return response;
    } finally {
      writes.mockRestore();
    }
  }

  function storedClassroom(classroomId: Types.ObjectId) {
    return readbackDatabase()
      .collection<ClassroomRow>('classrooms')
      .findOne({ _id: classroomId }, databaseRead());
  }

  function storedEnrollments(classroomId: Types.ObjectId) {
    return readbackDatabase()
      .collection<EnrollmentRow>('enrollments')
      .find({ classroomId }, databaseRead())
      .toArray();
  }

  function storedTasks(classroomId: Types.ObjectId) {
    return readbackDatabase()
      .collection<TaskRow>('classroomtasks')
      .find({ classroomId }, databaseRead())
      .toArray();
  }

  function assignEditedName(classroom: ClassroomRow) {
    const name = `${classroom.name}-edited`;
    renamedClassrooms.set(classroom._id.toHexString(), new Set([name]));
    return name;
  }

  async function interleaveClassroomUpdate(
    classroom: ClassroomRow,
    delayedBody: UpdateClassroomDto | 'archive',
    ahead: () => request.Test,
  ) {
    const collection: {
      updateOne: mongo.Collection['updateOne'];
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = classroomModel.collection;
    const updateOne = collection.updateOne.bind(
      collection,
    ) as typeof collection.updateOne;
    const findOneAndUpdate = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const beforeWrite = checkpoint();
    const releaseWrite = checkpoint();
    const decision = observeResourceDecisionReads(
      classroomModel.collection,
      classroom._id,
    );
    const attemptedUpdatedAt: string[] = [];
    let pausedMethod: 'updateOne' | 'findOneAndUpdate' | undefined;
    let delayedWriteResult: mongo.Document | null | undefined;

    async function pauseTargetWrite(
      method: NonNullable<typeof pausedMethod>,
      id: unknown,
      update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
    ) {
      if (!(id instanceof Types.ObjectId) || !id.equals(classroom._id)) return;
      if (Array.isArray(update)) return;
      const fields = update.$set as
        (UpdateClassroomDto & { updatedAt?: unknown }) | undefined;
      const matchesIntent =
        delayedBody === 'archive' ||
        delayedBody.status === ClassroomStatus.Archived
          ? fields?.status === ClassroomStatus.Archived
          : fields?.name === delayedBody.name && fields?.status === undefined;
      if (!matchesIntent) return;
      if (fields?.updatedAt instanceof Date) {
        attemptedUpdatedAt.push(fields.updatedAt.toISOString());
      }
      if (pausedMethod) return;
      pausedMethod = method;
      beforeWrite.signal();
      await releaseWrite.reached;
      return true;
    }

    // Hook only the default model's writes. The deletion transaction uses a
    // different model even though both connections target the same database.
    const legacySpy = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async (filter, update, options) => {
        await pauseTargetWrite('updateOne', filter._id, update);
        return updateOne(filter, update, options);
      });
    const updateSpy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (filter, update, options) => {
        const delayed = await pauseTargetWrite(
          'findOneAndUpdate',
          filter._id,
          update,
        );
        const result = await findOneAndUpdate(filter, update, options);
        if (delayed) delayedWriteResult = result;
        return result;
      });
    const delayed = (
      delayedBody === 'archive'
        ? archive(classroom)
        : patch(classroom, delayedBody)
    ).then((response) => response);
    let aheadRequest: Promise<request.Response> | undefined;
    try {
      await waitForCheckpoint(
        beforeWrite.reached,
        delayed,
        'DEFAULT_CLASSROOM_UPDATE',
      );
      aheadRequest = ahead().then((response) => response);
      const first = await aheadRequest;
      releaseWrite.signal();
      return {
        first,
        second: await delayed,
        pausedMethod,
        attemptedUpdatedAt,
        delayedWriteResult,
        reads: decision.reads,
      };
    } finally {
      releaseWrite.signal();
      try {
        await Promise.allSettled([delayed, aheadRequest]);
      } finally {
        decision.restore();
        legacySpy.mockRestore();
        updateSpy.mockRestore();
      }
    }
  }

  async function race(
    classroom: ClassroomRow,
    first: ParentWriter,
    second: ParentWriter,
  ) {
    const collection: {
      deleteOne: mongo.Collection['deleteOne'];
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = transactionClassroomModel.collection;
    const deleteOne = collection.deleteOne.bind(
      collection,
    ) as typeof collection.deleteOne;
    const findOneAndUpdate = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const firstWrite = checkpoint();
    const releaseWrite = checkpoint();
    const writeConflict = checkpoint();
    let winnerSession: mongo.ClientSession | undefined;
    let conflictCode: number | undefined;

    async function observeWrite<Result>(
      kind: ParentWriter,
      id: unknown,
      session: mongo.ClientSession | undefined,
      execute: () => Promise<Result>,
      wrote: (result: Result) => boolean,
    ) {
      if (!(id instanceof Types.ObjectId) || !id.equals(classroom._id))
        return execute();
      if (!session?.inTransaction())
        throw new Error('CLASSROOM_PARENT_WRITE_WITHOUT_TRANSACTION');
      let result: Result;
      try {
        result = await execute();
      } catch (error: unknown) {
        if (
          kind !== first &&
          winnerSession &&
          session !== winnerSession &&
          error instanceof mongo.MongoServerError &&
          error.code === 112
        ) {
          conflictCode = error.code;
          writeConflict.signal();
        }
        throw error;
      }
      if (kind === first && !winnerSession) {
        expect(wrote(result)).toBe(true);
        winnerSession = session;
        firstWrite.signal();
        await releaseWrite.reached;
      }
      return result;
    }

    const deleteSpy = jest
      .spyOn(collection, 'deleteOne')
      .mockImplementation((filter, options) =>
        observeWrite(
          'delete',
          filter?._id,
          options?.session,
          () => deleteOne(filter, options),
          (result) => result.deletedCount === 1,
        ),
      );
    const updateSpy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation((filter, update, options) =>
        observeWrite(
          typeof filter.joinCode === 'string' ? 'join' : 'publish',
          filter._id,
          options?.session,
          () => findOneAndUpdate(filter, update, options),
          (result) => result !== null,
        ),
      );
    const pending: Promise<request.Response>[] = [];
    function send(kind: ParentWriter) {
      const http = (
        kind === 'delete' ? remove : kind === 'join' ? join : publish
      )(classroom).then((response) => response);
      pending.push(http);
      return http;
    }

    try {
      const winner = send(first);
      await waitForCheckpoint(
        firstWrite.reached,
        winner,
        'FIRST_CLASSROOM_WRITE',
      );
      const loser = send(second);
      await waitForCheckpoint(
        writeConflict.reached,
        loser,
        'MONGO_CLASSROOM_WRITE_CONFLICT',
      );
      releaseWrite.signal();
      const [won, lost] = await Promise.all([winner, loser]);
      return { won, lost, conflictCode };
    } finally {
      releaseWrite.signal();
      try {
        await Promise.allSettled(pending);
      } finally {
        deleteSpy.mockRestore();
        updateSpy.mockRestore();
      }
    }
  }

  beforeAll(async () => {
    connection = await openAuthTestConnection();
    readbackConnection = await openAuthTestConnection();
    moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .compile();
    const transactionConnection = moduleFixture.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    await assertAuthTestConnection(connection);
    await assertAuthTestConnection(transactionConnection);
    classroomModel = moduleFixture.get<Model<Classroom>>(
      getModelToken(Classroom.name),
    );
    const enrollmentModel = moduleFixture.get<Model<Enrollment>>(
      getModelToken(Enrollment.name),
    );
    transactionEnrollmentModel = getClassroomTaskTransactionModel(
      transactionConnection,
      enrollmentModel,
    );
    transactionClassroomModel = getClassroomTaskTransactionModel(
      transactionConnection,
      classroomModel,
    );
    await runClassroomReadSnapshot(transactionConnection, (transaction) =>
      transaction
        .model(classroomModel)
        .exists({ _id: new Types.ObjectId() })
        .session(transaction.session)
        .setOptions(transaction.readOptions())
        .exec(),
    );
    const db = connection.db;
    if (!db) throw new Error('CLASSROOM_LIFECYCLE_DATABASE_REQUIRED');
    for (const name of [
      'classrooms',
      'classroomtasks',
      'courses',
      'enrollments',
      'sessions',
      'tasks',
      'users',
    ]) {
      if (
        !(await db
          .listCollections(
            { name },
            {
              nameOnly: true,
              signal: AbortSignal.timeout(5000),
            },
          )
          .hasNext())
      )
        throw new Error(`CLASSROOM_LIFECYCLE_COLLECTION_MISSING: ${name}`);
    }

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    fixtureDb = db;
    console.info(
      JSON.stringify({
        stage: 'classroom-lifecycle-db-gate',
        defaultDatabase: db.databaseName,
        transactionDatabase: transactionConnection.db?.databaseName,
        readbackDatabase: readbackDatabase().databaseName,
        transactionProbe: 'committed',
        namespace,
      }),
    );
    const users = app.get<Model<User>>(getModelToken(User.name));
    const passwordHash = await hashPassword(password);
    const server = app.getHttpServer() as Server;
    const agents = [
      request.agent(server),
      request.agent(server),
      request.agent(server),
    ];
    [teacherAgent, otherTeacherAgent, studentAgent] = agents;
    for (const [index, account] of accounts.entries()) {
      const email = emailFor(account);
      await createFixtureUser(users, {
        _id: account.id,
        email,
        roles: [account.role],
        status: UserStatus.Active,
        passwordHash,
        credentialVersion: 0,
        passwordResetRequestedAt: null,
      });
      await agents[index]
        .post('/api/auth/login')
        .timeout(httpTimeout)
        .send({ email, password })
        .expect(201);
    }
    await insertFixture('courses', {
      _id: courseId,
      code: namespace,
      name: namespace,
      term: '2026-Autumn',
      status: 'ACTIVE',
      createdBy: ownerId,
      createdAt: fixtureTime,
      updatedAt: fixtureTime,
    });
    await insertFixture('tasks', {
      _id: taskId,
      ...taskContent,
      status: 'PUBLISHED',
      visibility: 'PRIVATE',
      createdBy: ownerId,
      publishedAt: fixtureTime,
      createdAt: fixtureTime,
      updatedAt: fixtureTime,
    });
  });

  const cleanupFixtures = async () => {
    if (!connection || !readbackConnection || !fixtureDb) return;
    await assertAuthTestConnection(connection);
    await assertAuthTestConnection(readbackConnection);
    const db = fixtureDb;
    const readbackDb = readbackDatabase();
    assertAuthTestWritesConfirmed(db);
    const accountIds = accounts.map(({ id }) => id);
    const classroomIds = classrooms.map(({ _id }) => _id);
    const childScope = { classroomId: { $in: classroomIds } };
    const classroomScope = { _id: { $in: classroomIds } };
    const sessionScope = { userId: { $in: accountIds } };
    const usersScope = { _id: { $in: accountIds } };
    const enrollments = await readbackDb
      .collection<EnrollmentRow>('enrollments')
      .find(childScope, databaseRead())
      .toArray();
    const tasks = await readbackDb
      .collection<TaskRow>('classroomtasks')
      .find(childScope, databaseRead())
      .toArray();
    const parents = await readbackDb
      .collection<ClassroomRow>('classrooms')
      .find(classroomScope, databaseRead())
      .toArray();
    if (
      enrollments.some(({ userId }) => !studentId.equals(userId)) ||
      tasks.some(
        (row) =>
          !taskId.equals(row.taskId) ||
          !accounts.some(({ id }) => id.equals(row.createdBy)),
      ) ||
      parents.some(
        (row) =>
          !ownerId.equals(row.teacherId) ||
          !courseId.equals(row.courseId) ||
          !classrooms.some(
            ({ _id, name }) =>
              _id.equals(row._id) &&
              (name === row.name ||
                renamedClassrooms.get(_id.toHexString())?.has(row.name)),
          ),
      )
    )
      throw new Error('CLASSROOM_LIFECYCLE_FIXTURE_OWNERSHIP_MISMATCH');
    const deletions: Record<string, () => Promise<void>> = {};
    for (const row of enrollments) {
      deletions[`enrollment:${row._id.toHexString()}`] = () =>
        deleteFixtureRows(db, 'enrollments', {
          _id: row._id,
          classroomId: row.classroomId,
          userId: studentId,
        });
    }
    for (const row of tasks) {
      deletions[`classroomTask:${row._id.toHexString()}`] = () =>
        deleteFixtureRows(db, 'classroomtasks', {
          _id: row._id,
          classroomId: row.classroomId,
          taskId,
          createdBy: row.createdBy,
        });
    }
    for (const row of parents) {
      deletions[`classroom:${row._id.toHexString()}`] = () =>
        deleteFixtureRows(db, 'classrooms', {
          _id: row._id,
          name: row.name,
          teacherId: ownerId,
          courseId,
        });
    }
    deletions.task = () =>
      deleteFixtureRows(db, 'tasks', {
        _id: taskId,
        title: namespace,
        createdBy: ownerId,
      });
    deletions.course = () =>
      deleteFixtureRows(db, 'courses', {
        _id: courseId,
        code: namespace,
        createdBy: ownerId,
      });
    deletions.sessions = () =>
      deleteFixtureRows(db, 'sessions', sessionScope, 0);
    for (const account of accounts) {
      deletions[`user:${account.id.toHexString()}`] = () =>
        deleteFixtureRows(db, 'users', {
          _id: account.id,
          email: emailFor(account),
        });
    }
    const targets: Record<string, readonly [string, mongo.Document]> = {
      enrollments: ['enrollments', childScope],
      classroomTasks: ['classroomtasks', childScope],
      classrooms: ['classrooms', classroomScope],
      tasks: ['tasks', { _id: taskId }],
      courses: ['courses', { _id: courseId }],
      sessions: ['sessions', sessionScope],
      users: ['users', usersScope],
    };
    await runFixtureDeletesAndVerify(db, deletions, async (deleted) => {
      const remaining = await readFixtureCounts(
        targets,
        ([collection, filter]) =>
          readbackDb
            .collection(collection)
            .countDocuments(filter, databaseRead()),
      );
      const ownResidual = Object.values(remaining).reduce(
        (sum, count) => sum + count,
        0,
      );
      console.info(
        JSON.stringify({
          stage: 'classroom-lifecycle-cleanup',
          namespace,
          remaining,
          ownResidual,
        }),
      );
      if (deleted) expect(ownResidual).toBe(0);
    });
  };

  afterAll(async () => {
    await runFixtureSteps(
      {
        cleanup: cleanupFixtures,
        closeApp: () => (app ? app.close() : moduleFixture?.close()),
        closeDefault: async () => {
          if (connection?.readyState === STATES.connected)
            await connection.close();
        },
        closeReadback: async () => {
          if (readbackConnection?.readyState === STATES.connected)
            await readbackConnection.close();
        },
        restoreEnvironment: () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  function expectClassroomReceipt(
    response: request.Response,
    classroom: ClassroomRow,
    name: string,
    status: ClassroomStatus,
  ) {
    expect(response.body).toMatchObject({
      id: classroom._id.toHexString(),
      name,
      status,
      course: {
        id: courseId.toHexString(),
        code: namespace,
        name: namespace,
        term: '2026-Autumn',
        status: 'ACTIVE',
      },
    });
  }

  function receiptState(response: request.Response) {
    const body = response.body as Partial<ClassroomResponseDto> & {
      message?: string;
      ok?: boolean;
    };
    return {
      http: response.status,
      status: body.status,
      name: body.name,
      message: body.message,
      ok: body.ok,
      updatedAt: body.updatedAt,
    };
  }

  it('writes the explicit original classroom name despite a controlled stale default read', async () => {
    const classroom = await createClassroom('primary-explicit-name');
    const stale = await storedClassroom(classroom._id);
    if (!stale) throw new Error('CLASSROOM_LIFECYCLE_PARENT_MISSING');
    const changedName = assignEditedName(classroom);
    await patch(classroom, { name: changedName }).expect(200);
    expect(await storedClassroom(classroom._id)).toMatchObject({
      name: changedName,
    });

    const reads = observeResourceDecisionReads(
      classroomModel.collection,
      classroom._id,
      stale,
    );
    const write = jest.spyOn(classroomModel.collection, 'findOneAndUpdate');
    try {
      const control = await classroomModel.collection.findOne({
        _id: classroom._id,
      });
      expect(control).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Active,
      });
      const snapshot = await fetch(classroom).expect(200);
      expectClassroomReceipt(
        snapshot,
        classroom,
        changedName,
        ClassroomStatus.Active,
      );
      expect(write).not.toHaveBeenCalled();
      const receipt = await patch(classroom, { name: classroom.name }).expect(
        200,
      );
      const final = await storedClassroom(classroom._id);
      expect(write).toHaveBeenCalledTimes(1);
      const result = write.mock.results[0];
      if (result.type !== 'return') {
        throw new Error('CLASSROOM_WRITE_RECEIPT_MISSING');
      }
      expect(await result.value).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Active,
      });
      expectClassroomReceipt(
        receipt,
        classroom,
        classroom.name,
        ClassroomStatus.Active,
      );
      expect(final).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Active,
      });
      expect(receipt.body).toHaveProperty(
        'updatedAt',
        final?.updatedAt.toISOString(),
      );
      expect(reads.reads).toEqual([
        {
          preference: 'default',
          simulated: true,
          name: classroom.name,
          status: ClassroomStatus.Active,
        },
        {
          preference: 'primary',
          simulated: false,
          name: changedName,
          status: ClassroomStatus.Active,
        },
      ]);
      console.info('Classroom #59 controlled default and real primary:', {
        reads: reads.reads,
        writes: write.mock.calls.length,
        detail: receiptState(snapshot),
        patch: receiptState(receipt),
        mongo: final?.name,
      });
    } finally {
      write.mockRestore();
      reads.restore();
    }
  });

  it.each(['archive', 'rename', 'rename-explicit-name', 'delete'] as const)(
    'classroom update race: %s completes first',
    async (firstWriter) => {
      const classroom = await createClassroom(`metadata-${firstWriter}-first`);
      const name = assignEditedName(classroom);
      const archiveBody = {
        status: ClassroomStatus.Archived,
        ...(firstWriter === 'rename-explicit-name' && { name: classroom.name }),
      };
      const delayedBody =
        firstWriter === 'archive'
          ? { name }
          : firstWriter === 'delete'
            ? 'archive'
            : archiveBody;
      const { first, second, pausedMethod, delayedWriteResult, reads } =
        await interleaveClassroomUpdate(classroom, delayedBody, () => {
          if (firstWriter === 'archive') return archive(classroom);
          if (firstWriter === 'delete') return remove(classroom);
          return patch(classroom, { name });
        });
      const fetched = await fetch(classroom);
      const stored = await storedClassroom(classroom._id);
      console.info(
        JSON.stringify({
          stage: 'classroom-lifecycle-update-race',
          firstWriter,
          pausedMethod,
          conditionalMiss: delayedWriteResult === null,
          reads,
          originalName: classroom.name,
          editedName: name,
          firstRequest:
            firstWriter === 'archive'
              ? { method: 'POST', body: null }
              : firstWriter === 'delete'
                ? { method: 'DELETE', body: null }
                : { method: 'PATCH', body: { name } },
          delayedRequest:
            delayedBody === 'archive'
              ? { method: 'POST', body: null }
              : { method: 'PATCH', body: delayedBody },
          first: receiptState(first),
          second: receiptState(second),
          get: receiptState(fetched),
          mongo: stored && { name: stored.name, status: stored.status },
        }),
      );
      expect(pausedMethod).toBe('findOneAndUpdate');
      expect(reads[0]).toMatchObject({
        preference: 'primary',
        name: classroom.name,
        status: ClassroomStatus.Active,
      });
      if (firstWriter === 'archive' || firstWriter === 'delete') {
        expect(delayedWriteResult).toBeNull();
        expect(reads.map(({ preference }) => preference)).toEqual(
          firstWriter === 'archive'
            ? ['primary', 'primary', 'primary']
            : ['primary', 'primary'],
        );
        expect(reads.at(-1)).toMatchObject(
          firstWriter === 'archive'
            ? { name: classroom.name, status: ClassroomStatus.Archived }
            : { name: null, status: null },
        );
      }
      if (firstWriter === 'delete') {
        expect(first.status).toBe(200);
        expect(first.body).toEqual({ ok: true });
        expect(second.status).toBe(404);
        expect(second.body).toMatchObject(classroomNotFound);
        expect(fetched.status).toBe(404);
        expect(fetched.body).toMatchObject(classroomNotFound);
        expect(stored).toBeNull();
        return;
      }

      const expectedName = firstWriter === 'rename' ? name : classroom.name;
      if (firstWriter === 'archive') {
        expect(first.status).toBe(201);
        expectClassroomReceipt(
          first,
          classroom,
          expectedName,
          ClassroomStatus.Archived,
        );
        expect(second.status).toBe(400);
        expect(second.body).toMatchObject(archivedUpdate);
      } else {
        expect(first.status).toBe(200);
        expectClassroomReceipt(first, classroom, name, ClassroomStatus.Active);
        expect(second.status).toBe(200);
        expectClassroomReceipt(
          second,
          classroom,
          expectedName,
          ClassroomStatus.Archived,
        );
      }
      expect(fetched.status).toBe(200);
      expectClassroomReceipt(
        fetched,
        classroom,
        expectedName,
        ClassroomStatus.Archived,
      );
      expect(stored).toMatchObject({
        name: expectedName,
        status: ClassroomStatus.Archived,
      });
    },
  );

  it('returns 409 without replaying a classroom rename after a real conditional miss', async () => {
    const classroom = await createClassroom('rename-conflict-original');
    const requestedName = `${namespace}-rename-conflict-requested`;
    const winningName = `${namespace}-rename-conflict-winner`;
    renamedClassrooms.set(
      classroom._id.toHexString(),
      new Set([requestedName, winningName]),
    );
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = classroomModel.collection;
    const findOneAndUpdate = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const decision = observeResourceDecisionReads(
      classroomModel.collection,
      classroom._id,
    );
    const attempts: Promise<mongo.Document | null>[] = [];
    let conditionalResult: mongo.Document | null | undefined;

    async function renameFixture(from: string, to: string) {
      const filter = {
        _id: classroom._id,
        teacherId: ownerId,
        courseId,
        status: ClassroomStatus.Active,
        name: from,
      };
      const reply = await runAuthTestWrite(
        database(),
        {
          update: 'classrooms',
          updates: [{ q: filter, u: { $set: { name: to } }, multi: false }],
        },
        { collection: 'classrooms', filter },
      );
      expect(reply).toMatchObject({ n: 1, nModified: 1 });
    }

    const write = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation((filter, update, options) => {
        if (
          !(filter._id instanceof Types.ObjectId) ||
          !filter._id.equals(classroom._id)
        ) {
          return findOneAndUpdate(filter, update, options);
        }
        const attempt =
          attempts.length === 0
            ? (async () => {
                await renameFixture(classroom.name, requestedName);
                conditionalResult = await findOneAndUpdate(
                  filter,
                  update,
                  options,
                );
                expect(conditionalResult).toBeNull();
                await renameFixture(requestedName, winningName);
                return conditionalResult;
              })()
            : findOneAndUpdate(filter, update, options);
        attempts.push(attempt);
        return attempt;
      });
    try {
      const receipt = await patch(classroom, { name: requestedName });
      const stored = await storedClassroom(classroom._id);
      console.info(
        JSON.stringify({
          stage: 'classroom-rename-conflict-after-conditional-miss',
          http: receipt.status,
          conditionalAttempts: attempts.length,
          conditionalMiss: conditionalResult === null,
          reads: decision.reads,
          winningName,
          mongoName: stored?.name,
        }),
      );
      await Promise.all(attempts);
      expect(receipt.status).toBe(409);
      expect(receipt.body).toMatchObject({
        statusCode: 409,
        message: 'Conflict',
      });
      expect(receipt.body).not.toHaveProperty('code');
      expect(attempts).toHaveLength(1);
      expect(conditionalResult).toBeNull();
      expect(decision.reads).toEqual(
        [classroom.name, winningName].map((name) => ({
          preference: 'primary',
          simulated: false,
          name,
          status: ClassroomStatus.Active,
        })),
      );
      expect(stored).toMatchObject({
        name: winningName,
        status: ClassroomStatus.Active,
      });
    } finally {
      try {
        await Promise.allSettled(attempts);
      } finally {
        write.mockRestore();
        decision.restore();
      }
    }
  });

  it('preserves the first archive timestamp when two pure archives overlap', async () => {
    const classroom = await createClassroom('archive-overlap');
    const winningTime = new Date('2026-02-01T00:00:00.000Z');
    const delayedTime = new Date('2026-02-02T00:00:00.000Z');
    const clock = jest.spyOn(classroomModel.base, 'now');
    clock.mockReturnValue(delayedTime);
    try {
      const {
        first,
        second,
        pausedMethod,
        attemptedUpdatedAt,
        delayedWriteResult,
        reads,
      } = await interleaveClassroomUpdate(classroom, 'archive', () => {
        clock.mockReturnValue(winningTime);
        return archive(classroom);
      });
      const fetched = await fetch(classroom);
      const stored = await storedClassroom(classroom._id);
      console.info(
        JSON.stringify({
          stage: 'classroom-lifecycle-archive-overlap',
          pausedMethod,
          request: { method: 'POST', body: null },
          attemptedUpdatedAt,
          conditionalMiss: delayedWriteResult === null,
          reads,
          first: receiptState(first),
          second: receiptState(second),
          get: receiptState(fetched),
          mongo: stored && {
            name: stored.name,
            status: stored.status,
            updatedAt: stored.updatedAt,
          },
        }),
      );
      expect(attemptedUpdatedAt).toEqual([
        delayedTime.toISOString(),
        winningTime.toISOString(),
      ]);
      expect(delayedWriteResult).toBeNull();
      expect(
        reads.map(({ preference, status }) => [preference, status]),
      ).toEqual([
        ['primary', ClassroomStatus.Active],
        ['primary', ClassroomStatus.Active],
        ['primary', ClassroomStatus.Archived],
      ]);
      for (const response of [first, second, fetched]) {
        expectClassroomReceipt(
          response,
          classroom,
          classroom.name,
          ClassroomStatus.Archived,
        );
        expect((response.body as ClassroomResponseDto).updatedAt).toBe(
          winningTime.toISOString(),
        );
      }
      expect([first.status, second.status, fetched.status]).toEqual([
        201, 201, 200,
      ]);
      expect(stored).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Archived,
        updatedAt: winningTime,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('deletes an empty classroom after its confirmed rename', async () => {
    const classroom = await createClassroom('rename-then-delete');
    const name = assignEditedName(classroom);
    const renamed = await patch(classroom, { name }).expect(200);
    expectClassroomReceipt(renamed, classroom, name, ClassroomStatus.Active);
    expect(await storedClassroom(classroom._id)).toMatchObject({
      name,
      status: ClassroomStatus.Active,
    });
    const deleted = await remove(classroom).expect(200);
    expect(deleted.body).toEqual({ ok: true });
    const fetched = await fetch(classroom).expect(404);
    expect(fetched.body).toMatchObject(classroomNotFound);
    const stored = await storedClassroom(classroom._id);
    expect(stored).toBeNull();
    console.info(
      JSON.stringify({
        stage: 'classroom-lifecycle-rename-then-delete',
        first: receiptState(renamed),
        second: receiptState(deleted),
        get: receiptState(fetched),
        mongo: stored,
      }),
    );
  });

  it('preserves classroom update authorization, no-op timestamps and mixed patch rules', async () => {
    const classroom = await createClassroom('metadata-contract');
    const name = assignEditedName(classroom);
    await patch(classroom, { name }, studentAgent).expect(403);
    const foreign = await patch(classroom, { name }, otherTeacherAgent).expect(
      404,
    );
    expect(foreign.body).toMatchObject(classroomNotFound);
    for (const dto of [{}, { name: classroom.name }]) {
      const result = await patch(classroom, dto).expect(200);
      expect((result.body as ClassroomResponseDto).updatedAt).toBe(
        fixtureTime.toISOString(),
      );
      expect(await storedClassroom(classroom._id)).toEqual(classroom);
    }

    const archived = await patch(classroom, {
      name,
      status: ClassroomStatus.Archived,
    }).expect(200);
    expectClassroomReceipt(archived, classroom, name, ClassroomStatus.Archived);
    const beforeRejection = await storedClassroom(classroom._id);
    expect(beforeRejection).toMatchObject({
      name,
      status: ClassroomStatus.Archived,
    });
    const blocked = await patch(classroom, {
      name,
      status: ClassroomStatus.Active,
    }).expect(400);
    expect(blocked.body).toMatchObject(archivedUpdate);
    expect(await storedClassroom(classroom._id)).toEqual(beforeRejection);
    const restored = await patch(classroom, {
      status: ClassroomStatus.Active,
    }).expect(200);
    expectClassroomReceipt(restored, classroom, name, ClassroomStatus.Active);
    expect(await storedClassroom(classroom._id)).toMatchObject({
      name,
      status: ClassroomStatus.Active,
    });

    const alreadyArchived = await createClassroom('archived-no-op', {
      status: ClassroomStatus.Archived,
    });
    await archive(alreadyArchived).expect(201);
    const repeated = await archive(alreadyArchived).expect(201);
    expect((repeated.body as ClassroomResponseDto).updatedAt).toBe(
      fixtureTime.toISOString(),
    );
    expect(await storedClassroom(alreadyArchived._id)).toEqual(alreadyArchived);
  });

  it('rejects writes to a classroom without stored status after authorization', async () => {
    const classroom = await createClassroom('legacy-update-status', {}, true);
    const stored = await storedClassroom(classroom._id);
    expect(stored).not.toBeNull();
    expect(stored).not.toHaveProperty('status');

    const errors = [
      await patch(classroom, { name: assignEditedName(classroom) }).expect(500),
      await patch(classroom, { status: ClassroomStatus.Active }).expect(500),
      await archive(classroom).expect(500),
      await join(classroom).expect(500),
      await publish(classroom).expect(500),
    ];
    for (const { body } of errors) {
      expect(body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(body).not.toHaveProperty('code');
    }
    await publish(classroom, otherTeacherAgent).expect(404);
    expect(await storedClassroom(classroom._id)).toEqual(stored);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    expect(await storedTasks(classroom._id)).toEqual([]);
  });

  it.each([
    ['join', 'delete'],
    ['join', 'join'],
    ['publish', 'delete'],
    ['publish', 'publish'],
  ] as const)('%s vs delete, %s commits first', async (writer, first) => {
    const classroom = await createClassroom(`race-${writer}-${first}`);
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    expect(await storedTasks(classroom._id)).toEqual([]);
    const { won, lost, conflictCode } = await race(
      classroom,
      first,
      first === 'delete' ? writer : 'delete',
    );
    const [deleted, posted] = first === 'delete' ? [won, lost] : [lost, won];
    const parent = await storedClassroom(classroom._id);
    const enrollments = await storedEnrollments(classroom._id);
    const tasks = await storedTasks(classroom._id);
    expect(conflictCode).toBe(112);

    let receiptMatchesMongo: boolean | null = null;
    let snapshotMatchesMongo: boolean | null = null;
    if (first === 'delete') {
      expect(deleted.status).toBe(200);
      expect(deleted.body).toEqual({ ok: true });
      expect(posted.status).toBe(404);
      expect(posted.body).toMatchObject({ message: 'Classroom not found' });
      expect(parent).toBeNull();
      expect(enrollments).toEqual([]);
      expect(tasks).toEqual([]);
    } else {
      expect(deleted.status).toBe(409);
      expect(deleted.body).toMatchObject(classroomNotEmpty);
      expect(posted.status).toBe(201);
      expect(parent).toEqual({ ...classroom, coordinationSeq: 1 });
      expect(posted.body).not.toHaveProperty('coordinationSeq');
      if (writer === 'join') {
        expect(enrollments).toHaveLength(1);
        expect(enrollments[0]).toMatchObject({
          classroomId: classroom._id,
          userId: studentId,
          role: 'STUDENT',
          status: 'ACTIVE',
        });
        expect(enrollments[0].joinedAt).toBeInstanceOf(Date);
        expect(tasks).toEqual([]);
        const receipt = posted.body as { id: string };
        receiptMatchesMongo = receipt.id === parent?._id.toHexString();
      } else {
        expect(enrollments).toEqual([]);
        expect(tasks).toHaveLength(1);
        const receipt = posted.body as ClassroomTaskResponseDto;
        const instance = tasks[0];
        expect(instance).toMatchObject({
          classroomId: classroom._id,
          taskId,
          createdBy: ownerId,
          status: 'ACTIVE',
          dueAt: new Date(dueAt),
          settings: { allowLate: false },
        });
        expect(instance.taskSnapshot).toEqual(taskContent);
        expect(receipt).toMatchObject({
          task: taskContent,
          dueAt,
          settings: { allowLate: false },
        });
        receiptMatchesMongo =
          receipt.id === instance._id.toHexString() &&
          receipt.classroomId === instance.classroomId.toHexString() &&
          receipt.taskId === instance.taskId.toHexString();
        snapshotMatchesMongo = true;
      }
      expect(receiptMatchesMongo).toBe(true);
    }

    console.info(
      JSON.stringify({
        stage: 'classroom-lifecycle-race',
        writer,
        firstCommit: first,
        mongoWriteConflict: conflictCode,
        deleteStatus: deleted.status,
        deleteCode: (deleted.body as { code?: string }).code ?? null,
        postStatus: posted.status,
        classroomExists: parent !== null,
        enrollments: enrollments.length,
        classroomTasks: tasks.length,
        receiptMatchesMongo,
        classroomUpdatedAtUnchanged: parent
          ? parent.updatedAt.getTime() === classroom.updatedAt.getTime()
          : null,
        snapshotMatchesMongo,
      }),
    );
  });

  it('shares the counter when publication retries after a join', async () => {
    if (!app) throw new Error('CLASSROOM_LIFECYCLE_APP_REQUIRED');
    const classroom = await createClassroom('join-publish', { __v: 7 });
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
    const validate = jest.spyOn(
      app.get(AiContextReaderService),
      'validateForSave',
    );
    try {
      const { won, lost, conflictCode } = await race(
        classroom,
        'join',
        'publish',
      );
      expect(conflictCode).toBe(112);
      expect(validate).toHaveBeenCalledTimes(1);
      expect(won.status).toBe(201);
      expect(won.body).toMatchObject({ id: classroom._id.toString() });
      expect(won.body).not.toHaveProperty('coordinationSeq');
      expect(lost.status).toBe(201);
      expect(lost.body).not.toHaveProperty('coordinationSeq');
      const receipt = lost.body as ClassroomTaskResponseDto;
      expect(receipt.task).toMatchObject(taskContent);
      expect(await storedEnrollments(classroom._id)).toMatchObject([
        { classroomId: classroom._id, userId: studentId, status: 'ACTIVE' },
      ]);
      expect(await storedTasks(classroom._id)).toMatchObject([
        {
          _id: new Types.ObjectId(receipt.id),
          classroomId: classroom._id,
          taskId,
          taskSnapshot: taskContent,
        },
      ]);
      const parent = await storedClassroom(classroom._id);
      expect(parent).toEqual({
        ...classroom,
        coordinationSeq: 2,
      });
      const detail = await fetch(classroom).expect(200);
      expect(detail.body).not.toHaveProperty('coordinationSeq');
      const forbidden = await teacherAgent
        .patch(classroomPath(classroom))
        .timeout(httpTimeout)
        .send({ coordinationSeq: 77 })
        .expect(400);
      expect(forbidden.body).toMatchObject({
        message: 'property coordinationSeq should not exist',
      });
      expect(await storedClassroom(classroom._id)).toEqual(parent);
    } finally {
      validate.mockRestore();
    }
  });

  it.each(['join', 'publish'] as const)(
    'preserves the committed %s when an in-flight archive writes second',
    async (writer) => {
      const classroom = await createClassroom(`archive-after-${writer}`);
      const { first, second } = await interleaveClassroomUpdate(
        classroom,
        'archive',
        () => (writer === 'join' ? join(classroom) : publish(classroom)),
      );
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body).toMatchObject({ status: 'ARCHIVED' });
      expect(second.body).not.toHaveProperty('coordinationSeq');
      expect(await storedClassroom(classroom._id)).toMatchObject({
        _id: classroom._id,
        status: 'ARCHIVED',
        coordinationSeq: 1,
      });
      expect(await storedEnrollments(classroom._id)).toMatchObject(
        writer === 'join' ? [{ userId: studentId, status: 'ACTIVE' }] : [],
      );
      expect(await storedTasks(classroom._id)).toMatchObject(
        writer === 'publish' ? [{ taskId, taskSnapshot: taskContent }] : [],
      );
    },
  );

  it('keeps one enrollment and its joinedAt across repeated join, removal and rejoin', async () => {
    const classroom = await createClassroom('enrollment');
    await join(classroom).expect(201);
    expect(await storedClassroom(classroom._id)).toEqual({
      ...classroom,
      coordinationSeq: 1,
    });
    const [initial] = await storedEnrollments(classroom._id);
    expect(initial).toMatchObject({
      classroomId: classroom._id,
      userId: studentId,
      status: 'ACTIVE',
    });
    expect(initial.joinedAt).toBeInstanceOf(Date);
    await join(classroom).expect(201);
    const repeated = await storedClassroom(classroom._id);
    expect(repeated).toEqual({ ...classroom, coordinationSeq: 2 });
    expect(await storedEnrollments(classroom._id)).toMatchObject([
      {
        _id: initial._id,
        joinedAt: initial.joinedAt,
        status: 'ACTIVE',
      },
    ]);
    expect((await remove(classroom).expect(409)).body).toMatchObject(
      classroomNotEmpty,
    );
    await removeStudent(classroom).expect(201);
    expect(await storedClassroom(classroom._id)).toEqual(repeated);
    const removed = await storedEnrollments(classroom._id);
    expect(removed).toMatchObject([
      {
        _id: initial._id,
        joinedAt: initial.joinedAt,
        status: 'REMOVED',
      },
    ]);
    expect(removed[0].removedAt).toBeInstanceOf(Date);
    expect((await remove(classroom).expect(409)).body).toMatchObject(
      classroomNotEmpty,
    );
    await join(classroom).expect(201);
    expect(await storedClassroom(classroom._id)).toEqual({
      ...classroom,
      coordinationSeq: 3,
    });
    const rejoined = await storedEnrollments(classroom._id);
    expect(rejoined).toMatchObject([
      {
        _id: initial._id,
        joinedAt: initial.joinedAt,
        status: 'ACTIVE',
      },
    ]);
    expect(rejoined[0].removedAt ?? null).toBeNull();
  });

  it.each(['archived', 'reassigned'] as const)(
    'keeps a join bound to its original classroom when the invitation is %s',
    async (change) => {
      const original = await createClassroom(`join-${change}-original`);
      const other = await createClassroom(`join-${change}-other`);
      const collection: {
        findOneAndUpdate(
          filter: mongo.Filter<mongo.Document>,
          mutation: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
          options?: mongo.FindOneAndUpdateOptions,
        ): Promise<mongo.Document | null>;
      } = transactionClassroomModel.collection;
      const update = collection.findOneAndUpdate.bind(
        collection,
      ) as typeof collection.findOneAndUpdate;
      const interleave = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementationOnce(async (filter, mutation, options) => {
          expect(filter).toMatchObject({
            _id: original._id,
            joinCode: original.joinCode,
          });
          if (change === 'archived') {
            await archive(original).expect(201);
          } else {
            // Pin the first transaction's view so that reassigning the code
            // forces a real write conflict before the retry checks the scope.
            const session = options?.session;
            if (!session?.inTransaction()) throw new Error('JOIN_TX_REQUIRED');
            const initial = await transactionClassroomModel.collection.findOne(
              { _id: original._id },
              { ...databaseRead(), session },
            );
            expect(initial?.joinCode).toBe(original.joinCode);
            const reply = await runAuthTestWrite(
              database(),
              {
                update: 'classrooms',
                updates: [
                  {
                    q: { _id: original._id, joinCode: original.joinCode },
                    u: {
                      $set: {
                        joinCode: randomBytes(4).toString('hex').toUpperCase(),
                      },
                    },
                  },
                  {
                    q: { _id: other._id, joinCode: other.joinCode },
                    u: { $set: { joinCode: original.joinCode } },
                  },
                ],
              },
              {
                collection: 'classrooms',
                filter: { _id: { $in: [original._id, other._id] } },
              },
            );
            expect(reply.nModified).toBe(2);
          }
          return update(filter, mutation, options);
        });
      try {
        await join(original).expect(change === 'archived' ? 400 : 404);
        const parent = await storedClassroom(original._id);
        const alternative = await storedClassroom(other._id);
        if (change === 'archived') {
          expect(interleave).toHaveBeenCalledTimes(1);
          expect(parent?.status).toBe(ClassroomStatus.Archived);
        } else {
          expect(interleave).toHaveBeenCalledTimes(2);
          await expect(interleave.mock.results[0].value).rejects.toMatchObject({
            code: 112,
          });
          expect(interleave.mock.calls[1][0]).toMatchObject({
            _id: original._id,
            joinCode: original.joinCode,
          });
          expect(alternative?.joinCode).toBe(original.joinCode);
        }
        expect(parent).not.toHaveProperty('coordinationSeq');
        expect(alternative).not.toHaveProperty('coordinationSeq');
        expect(await storedEnrollments(original._id)).toEqual([]);
        expect(await storedEnrollments(other._id)).toEqual([]);
      } finally {
        interleave.mockRestore();
      }
    },
  );

  it('rolls back the classroom coordination write when a join receipt cannot read createdAt', async () => {
    const classroom = await createClassroom('join-invalid-created-at');
    const filter = { _id: classroom._id };
    const createdAt = fixtureTime.toISOString();
    await runAuthTestWrite(
      database(),
      {
        update: 'classrooms',
        updates: [{ q: filter, u: { $set: { createdAt } } }],
      },
      { collection: 'classrooms', filter },
    );
    const before = await storedClassroom(classroom._id);
    expect(before).toMatchObject({ createdAt, updatedAt: fixtureTime, __v: 0 });
    expect(await storedEnrollments(classroom._id)).toEqual([]);

    expect(before).not.toHaveProperty('coordinationSeq');
    const rejected = await expectRolledBackCoordination(classroom, join, 500);
    expect(rejected.body).toMatchObject({
      statusCode: 500,
      message: 'Internal server error',
    });
    expect(await storedClassroom(classroom._id)).toEqual(before);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    await otherTeacherAgent
      .get(classroomPath(classroom))
      .timeout(httpTimeout)
      .expect(403);

    await runAuthTestWrite(
      database(),
      {
        update: 'classrooms',
        updates: [{ q: filter, u: { $set: { createdAt: new Date(0) } } }],
      },
      { collection: 'classrooms', filter },
    );
    const joined = await join(classroom).expect(201);
    expect(joined.body).toMatchObject({
      createdAt: '1970-01-01T00:00:00.000Z',
    });
    expect(await storedClassroom(classroom._id)).toMatchObject({
      createdAt: new Date(0),
      updatedAt: fixtureTime,
      __v: 0,
      coordinationSeq: 1,
    });
    expect(await storedEnrollments(classroom._id)).toHaveLength(1);
  });

  it('reads classroom task dates and preserves internal settings on a dotted allowLate update', async () => {
    const classroom = await createClassroom('instance-dates-and-settings');
    const created = await publish(classroom).expect(201);
    const id = (created.body as ClassroomTaskResponseDto).id;
    const path = `${classroomPath(classroom)}/tasks/${id}`;
    const filter = { _id: new Types.ObjectId(id), classroomId: classroom._id };
    const instance = readbackDatabase().collection('classroomtasks');
    const originalTime = new Date(0);
    const set = ($set: mongo.Document) =>
      runAuthTestWrite(
        database(),
        { update: 'classroomtasks', updates: [{ q: filter, u: { $set } }] },
        { collection: 'classroomtasks', filter },
      );
    for (const settings of [{}, { internal: 'retained' }]) {
      await set({ settings });
      const projected = await instance
        .aggregate(
          [
            { $match: filter },
            {
              $project: { _id: 0, ...persistedClassroomTaskSettingsProjection },
            },
          ],
          databaseRead(),
        )
        .toArray();
      expect(projected).toEqual([{ settings: {} }]);
      const response = await teacherAgent
        .get(path)
        .timeout(httpTimeout)
        .expect(200);
      expect((response.body as ClassroomTaskResponseDto).settings).toEqual({});
    }

    await set({
      createdAt: originalTime,
      updatedAt: originalTime,
      settings: { allowLate: false, internal: 'retained' },
    });
    const initial = await teacherAgent
      .get(path)
      .timeout(httpTimeout)
      .expect(200);
    const task = initial.body as ClassroomTaskResponseDto;
    expect(task).toMatchObject({
      createdAt: originalTime.toISOString(),
      updatedAt: originalTime.toISOString(),
    });
    expect(task.settings).toEqual({ allowLate: false });
    const changed = await teacherAgent
      .patch(path)
      .timeout(httpTimeout)
      .send({ allowLate: true })
      .expect(200);
    expect((changed.body as ClassroomTaskResponseDto).settings).toEqual({
      allowLate: true,
    });
    const stored = await instance.findOne(filter, {
      ...databaseRead(),
      projection: { _id: 0, settings: 1 },
    });
    expect(stored).toEqual({
      settings: { allowLate: true, internal: 'retained' },
    });

    await otherTeacherAgent.get(path).timeout(httpTimeout).expect(403);
  });

  it.each(['Classroom.status', 'Course.status'] as const)(
    'rejects student removal on invalid %s before changing the active enrollment',
    async (field) => {
      const classroom = await createClassroom('invalid-removal-' + field);
      await join(classroom).expect(201);
      const [before] = await storedEnrollments(classroom._id);
      expect(before).toMatchObject({
        classroomId: classroom._id,
        userId: studentId,
        status: EnrollmentStatus.Active,
        removedAt: null,
      });
      expect(before.updatedAt).toBeInstanceOf(Date);

      const target =
        field === 'Classroom.status'
          ? {
              collection: 'classrooms',
              filter: { _id: classroom._id, teacherId: ownerId, courseId },
            }
          : {
              collection: 'courses',
              filter: { _id: courseId, createdBy: ownerId, code: namespace },
            };
      const invalid = 'INVALID_LIFECYCLE_STATUS';
      const writeStatus = async (from: string, to: string) => {
        const filter = { ...target.filter, status: from };
        const reply = await runAuthTestWrite(
          database(),
          {
            update: target.collection,
            updates: [{ q: filter, u: { $set: { status: to } } }],
          },
          { collection: target.collection, filter },
        );
        expect(reply.nModified).toBe(1);
      };
      await writeStatus('ACTIVE', invalid);
      try {
        await removeStudent(classroom, otherTeacherAgent).expect(404);
        const rejected = await removeStudent(classroom).expect(500);
        const error = rejected.body as Record<string, unknown>;
        expect(error).toMatchObject({
          statusCode: 500,
          message: 'Internal server error',
        });
        expect(Object.keys(error).sort()).toEqual([
          'message',
          'path',
          'statusCode',
          'timestamp',
        ]);

        const remaining = await storedEnrollments(classroom._id);
        expect(remaining).toEqual([before]);
        const [after] = remaining;
        console.info(
          JSON.stringify({
            stage: 'classroom-lifecycle-reject-removal-on-broken-status',
            field,
            status: rejected.status,
            before: {
              status: before.status,
              removedAt: before.removedAt,
              updatedAt: before.updatedAt,
            },
            after: {
              status: after.status,
              removedAt: after.removedAt,
              updatedAt: after.updatedAt,
            },
          }),
        );
      } finally {
        await writeStatus(invalid, 'ACTIVE');
      }
    },
  );

  it('preserves the first effective removal timestamps until the student rejoins', async () => {
    const classroom = await createClassroom('repeated-removal');
    await join(classroom).expect(201);
    const [initial] = await storedEnrollments(classroom._id);
    const initialClassroom = await storedClassroom(classroom._id);
    expect(initial).toMatchObject({ status: EnrollmentStatus.Active });

    const collection: { updateOne: mongo.Collection['updateOne'] } =
      transactionEnrollmentModel.collection;
    const updateOne = collection.updateOne.bind(
      collection,
    ) as typeof collection.updateOne;
    const writes = [
      { entered: checkpoint(), release: checkpoint() },
      { entered: checkpoint(), release: checkpoint() },
    ];
    const observed: Array<{
      candidateRemovedAt?: Date;
      candidateUpdatedAt?: Date;
      matchedCount?: number;
      writeConflict?: boolean;
    }> = [];
    let observeRemovals = true;
    const writeSpy = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async (filter, update, options) => {
        const gate = writes[observed.length];
        if (!observeRemovals || Array.isArray(update))
          return updateOne(filter, update, options);
        const classroomId: unknown = filter.classroomId;
        const userId: unknown = filter.userId;
        const fields = update.$set as Partial<EnrollmentRow> | undefined;
        if (
          !(classroomId instanceof Types.ObjectId) ||
          !classroomId.equals(classroom._id) ||
          !(userId instanceof Types.ObjectId) ||
          !userId.equals(studentId) ||
          fields?.status !== EnrollmentStatus.Removed
        )
          return updateOne(filter, update, options);

        const attempt: (typeof observed)[number] = {
          candidateRemovedAt: fields.removedAt,
          candidateUpdatedAt: fields.updatedAt,
        };
        observed.push(attempt);
        if (gate) {
          gate.entered.signal();
          await gate.release.reached;
        }
        try {
          const result = await updateOne(filter, update, options);
          attempt.matchedCount = result.matchedCount;
          return result;
        } catch (error) {
          attempt.writeConflict =
            error instanceof mongo.MongoServerError &&
            error.hasErrorLabel(
              mongo.MongoErrorLabel.TransientTransactionError,
            );
          throw error;
        }
      });
    const pending: Promise<request.Response>[] = [];
    const send = () => {
      const response = removeStudent(classroom).then((value) => value);
      pending.push(response);
      return response;
    };
    const firstTime = Date.now() + 1000;
    // Keep network, Mongo and barrier timers real. Only assign distinct
    // application timestamps to the two requests and the next removal cycle.
    jest.useFakeTimers({
      now: firstTime,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    try {
      const first = send();
      await waitForCheckpoint(
        writes[0].entered.reached,
        first,
        'FIRST_REMOVAL',
      );
      jest.setSystemTime(firstTime + 1000);
      const second = send();
      await waitForCheckpoint(
        writes[1].entered.reached,
        second,
        'REPEATED_REMOVAL',
      );
      expect(await storedEnrollments(classroom._id)).toEqual([initial]);

      writes[0].release.signal();
      const firstResponse = await first;
      const firstRows = await storedEnrollments(classroom._id);
      writes[1].release.signal();
      const secondResponse = await second;
      const secondRows = await storedEnrollments(classroom._id);
      expect(await storedClassroom(classroom._id)).toEqual(initialClassroom);
      observeRemovals = false;

      jest.setSystemTime(firstTime + 2000);
      const rejoin = await join(classroom).expect(201);
      const rejoinedRows = await storedEnrollments(classroom._id);
      const nextRemovalTime = new Date(firstTime + 3000);
      jest.setSystemTime(nextRemovalTime);
      const nextRemoval = await removeStudent(classroom).expect(201);
      const nextRows = await storedEnrollments(classroom._id);

      console.info(
        JSON.stringify({
          stage: 'repeated-removal-26',
          namespace,
          status: [
            firstResponse.status,
            secondResponse.status,
            rejoin.status,
            nextRemoval.status,
          ],
          observed,
          firstRows,
          secondRows,
          rejoinedRows,
          nextRows,
        }),
      );
      expect(firstResponse.status).toBe(201);
      expect(secondResponse.status).toBe(201);
      expect(firstResponse.body).toMatchObject({
        id: classroom._id.toHexString(),
      });
      expect(secondResponse.body).toEqual(firstResponse.body);
      const identity = { _id: initial._id, joinedAt: initial.joinedAt };
      const firstRemovalTime = new Date(firstTime);
      expect(firstRows).toMatchObject([
        {
          ...identity,
          status: EnrollmentStatus.Removed,
          removedAt: firstRemovalTime,
          updatedAt: firstRemovalTime,
        },
      ]);
      expect(rejoinedRows).toMatchObject([
        { ...identity, status: EnrollmentStatus.Active, removedAt: null },
      ]);
      expect(nextRows).toMatchObject([
        {
          ...identity,
          status: EnrollmentStatus.Removed,
          removedAt: nextRemovalTime,
          updatedAt: nextRemovalTime,
        },
      ]);
      expect(secondRows).toEqual(firstRows);
      const repeatedRemovalTime = new Date(firstTime + 1000);
      const [firstAttempt, ...repeatedAttempts] = observed;
      expect(firstAttempt).toEqual({
        candidateRemovedAt: firstRemovalTime,
        candidateUpdatedAt: firstRemovalTime,
        matchedCount: 1,
      });
      expect(repeatedAttempts.at(-1)).toEqual({
        candidateRemovedAt: repeatedRemovalTime,
        candidateUpdatedAt: repeatedRemovalTime,
        matchedCount: 0,
      });
      for (const retry of repeatedAttempts.slice(0, -1)) {
        expect(retry).toEqual({
          candidateRemovedAt: repeatedRemovalTime,
          candidateUpdatedAt: repeatedRemovalTime,
          writeConflict: true,
        });
      }
    } finally {
      for (const { release } of writes) release.signal();
      try {
        await Promise.allSettled(pending);
      } finally {
        writeSpy.mockRestore();
        jest.useRealTimers();
      }
    }
  });

  it('does not create an absent enrollment or invent a timestamp for a legacy removed row', async () => {
    const classroom = await createClassroom('legacy-removal');
    const absent = await removeStudent(classroom).expect(201);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    const legacy = {
      _id: new Types.ObjectId(),
      classroomId: classroom._id,
      userId: studentId,
      role: EnrollmentRole.Student,
      status: EnrollmentStatus.Removed,
      joinedAt: fixtureTime,
    };
    await insertFixture('enrollments', legacy);
    const repeated = await removeStudent(classroom).expect(201);
    expect(repeated.body).toEqual(absent.body);
    expect(await storedEnrollments(classroom._id)).toEqual([legacy]);
  });

  it('allows deletion with only legacy studentIds', async () => {
    const classroom = await createClassroom('legacy', {
      studentIds: [studentId],
    });
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    expect(await storedTasks(classroom._id)).toEqual([]);
    expect((await remove(classroom).expect(200)).body).toEqual({ ok: true });
    expect(await storedClassroom(classroom._id)).toBeNull();
  });

  it('keeps archived and non-owner guards for the parent before any child write', async () => {
    const classroom = await createClassroom('archived');
    expect(
      (await publish(classroom, otherTeacherAgent).expect(404)).body,
    ).toMatchObject({ message: 'Classroom not found' });
    await teacherAgent
      .patch(classroomPath(classroom))
      .timeout(httpTimeout)
      .send({ status: 'ARCHIVED' })
      .expect(200);
    const archived = await storedClassroom(classroom._id);
    expect(archived?.status).toBe('ARCHIVED');
    await join(classroom).expect(400);
    await publish(classroom).expect(400);
    expect(await storedClassroom(classroom._id)).toEqual(archived);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    expect(await storedTasks(classroom._id)).toEqual([]);
  });

  it.each([
    'never both eligible',
    'template later archived',
    'classroom later archived',
  ] as const)(
    '75 selects publication candidates in one view (%s)',
    async (scenario) => {
      if (!app) throw new Error('75 application missing');
      const classroom = await createClassroom(
        `75-${scenario.replaceAll(' ', '-')}`,
      );
      const templateFilter = { _id: taskId, createdBy: ownerId };
      const classroomFilter = { _id: classroom._id, teacherId: ownerId };
      const noOverlap = scenario === 'never both eligible';
      const succeeds = scenario === 'template later archived';
      const setStatus = async (
        collection: string,
        filter: mongo.Filter<mongo.Document>,
        status: string,
      ) => {
        const result = await runAuthTestWrite(
          database(),
          {
            update: collection,
            updates: [{ q: filter, u: { $set: { status } }, multi: false }],
          },
          { collection, filter },
        );
        expect(result.n).toBe(1);
      };
      const classroomRead = checkpoint();
      const releaseClassroom = checkpoint();
      const templateRead = checkpoint();
      const releaseTemplate = checkpoint();
      let seenClassroom = false;
      let seenTemplate = false;
      async function hold(
        read: ReturnType<typeof checkpoint>,
        release: ReturnType<typeof checkpoint>,
      ) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          read.signal();
          await Promise.race([
            release.reached,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('75 barrier timed out')),
                7000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (noOverlap) await setStatus('tasks', templateFilter, TaskStatus.Draft);
      const validate = jest.spyOn(
        app.get(AiContextReaderService),
        'validateForSave',
      );
      const exec = Object.getOwnPropertyDescriptor(Query.prototype, 'exec')
        ?.value as (this: Query<unknown, unknown>) => Promise<unknown>;
      const reads = jest
        .spyOn(Query.prototype, 'exec')
        .mockImplementation(async function (this: Query<unknown, unknown>) {
          const result: unknown = await Reflect.apply(exec, this, []);
          const filter = this.getFilter();
          if (
            noOverlap &&
            !seenClassroom &&
            this.model.modelName === Classroom.name &&
            filter._id instanceof Types.ObjectId &&
            classroom._id.equals(filter._id) &&
            filter.teacherId
          ) {
            seenClassroom = true;
            await hold(classroomRead, releaseClassroom);
          }
          if (
            !seenTemplate &&
            this.model.modelName === Task.name &&
            filter._id instanceof Types.ObjectId &&
            taskId.equals(filter._id)
          ) {
            seenTemplate = true;
            await hold(templateRead, releaseTemplate);
          }
          return result;
        });
      const pending = publish(classroom).then((response) => response);
      let beforeFinalWrite: ClassroomRow | null;
      let response: request.Response;
      try {
        if (noOverlap) {
          await waitForCheckpoint(
            classroomRead.reached,
            pending,
            '75_CLASSROOM_READ',
          );
          await archive(classroom).expect(201);
          await setStatus('tasks', templateFilter, TaskStatus.Published);
          releaseClassroom.signal();
        }
        await waitForCheckpoint(
          templateRead.reached,
          pending,
          '75_TEMPLATE_READ',
        );
        if (noOverlap || succeeds) {
          await teacherAgent
            .post(`/api/learning-tasks/tasks/${taskId.toHexString()}/archive`)
            .timeout(httpTimeout)
            .send({})
            .expect(201);
        }
        if (noOverlap)
          await setStatus(
            'classrooms',
            classroomFilter,
            ClassroomStatus.Active,
          );
        if (scenario === 'classroom later archived')
          await archive(classroom).expect(201);
        beforeFinalWrite = await storedClassroom(classroom._id);
        releaseTemplate.signal();
        response = await pending;
        expect(validate).toHaveBeenCalledTimes(noOverlap ? 0 : 1);
      } finally {
        releaseClassroom.signal();
        releaseTemplate.signal();
        await Promise.allSettled([pending]);
        reads.mockRestore();
        validate.mockRestore();
        await setStatus('tasks', templateFilter, TaskStatus.Published);
      }
      expect(response.status).toBe(succeeds ? 201 : 400);
      if (succeeds) {
        expect(await storedTasks(classroom._id)).toMatchObject([
          { taskId, taskSnapshot: taskContent },
        ]);
      } else {
        expect(response.body).toMatchObject({
          message: noOverlap
            ? 'Task must be published'
            : 'Archived classrooms cannot publish tasks',
        });
        expect(await storedTasks(classroom._id)).toEqual([]);
        expect(await storedClassroom(classroom._id)).toEqual(beforeFinalWrite);
      }
    },
  );

  it('rolls back repeat publication and rejects deleting a classroom with a task in every status', async () => {
    const classroom = await createClassroom('duplicate-task');
    const receipt = (await publish(classroom).expect(201))
      .body as ClassroomTaskResponseDto;
    const published = await storedClassroom(classroom._id);
    expect(published).toEqual({ ...classroom, coordinationSeq: 1 });
    const duplicate = await expectRolledBackCoordination(
      classroom,
      publish,
      400,
    );
    expect(duplicate.body).toMatchObject({
      message: 'Task already published to classroom',
    });
    expect(await storedClassroom(classroom._id)).toEqual(published);
    for (const status of ['ACTIVE', 'CLOSED', 'RECALLED']) {
      if (status !== 'ACTIVE') {
        await teacherAgent
          .patch(`${classroomPath(classroom)}/tasks/${receipt.id}/status`)
          .timeout(httpTimeout)
          .send({ status })
          .expect(200);
      }
      expect((await remove(classroom).expect(409)).body).toMatchObject(
        classroomNotEmpty,
      );
      expect(await storedClassroom(classroom._id)).toEqual(published);
      expect(await storedTasks(classroom._id)).toMatchObject([
        {
          _id: new Types.ObjectId(receipt.id),
          status,
          taskSnapshot: taskContent,
        },
      ]);
    }
  });
});

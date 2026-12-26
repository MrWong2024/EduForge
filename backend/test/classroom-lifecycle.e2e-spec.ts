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
import { EnrollmentService } from '../src/modules/classrooms/enrollments/services/enrollment.service';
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
const versionConflict = {
  code: 'RECORD_VERSION_CONFLICT',
  message: '记录版本不一致，请核对最新内容后再操作。',
};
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
  __v: number;
  studentIds?: Types.ObjectId[];
};
type EnrollmentRow = Enrollment & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  __v: number;
};
type RejoinConfirmation = { classroomId: string; enrollmentVersion: number };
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
  const templatePath = `/api/learning-tasks/tasks/${taskId.toHexString()}`;
  let templateVersion: number;
  const classrooms: ClassroomRow[] = [];
  const createdScope = {
    courseId,
    teacherId: ownerId,
    name: `${namespace}-created`,
  };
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
  const archive = (
    classroom: ClassroomRow,
    expectedVersion: number,
    agent = teacherAgent,
  ) =>
    agent
      .post(`${classroomPath(classroom)}/archive`)
      .timeout(httpTimeout)
      .send({ expectedVersion });
  const fetch = (classroom: ClassroomRow, agent = teacherAgent) =>
    agent.get(classroomPath(classroom)).timeout(httpTimeout);
  const remove = (
    classroom: ClassroomRow,
    expectedVersion: number,
    agent = teacherAgent,
  ) =>
    agent
      .delete(classroomPath(classroom))
      .timeout(httpTimeout)
      .query({ expectedVersion });
  const removeStudent = (
    classroom: ClassroomRow,
    expectedVersion: number,
    agent = teacherAgent,
  ) =>
    agent
      .post(
        `${classroomPath(classroom)}/students/${studentId.toHexString()}/remove`,
      )
      .timeout(httpTimeout)
      .send({ expectedVersion });
  const join = (classroom: ClassroomRow) =>
    studentAgent
      .post('/api/classrooms/join')
      .timeout(httpTimeout)
      .send({ joinCode: classroom.joinCode });
  const rejoin = (classroom: ClassroomRow, confirmation: RejoinConfirmation) =>
    studentAgent.post('/api/classrooms/join').timeout(httpTimeout).send({
      joinCode: classroom.joinCode,
      classroomId: confirmation.classroomId,
      expectedVersion: confirmation.enrollmentVersion,
    });
  async function requestConfirmation(classroom: ClassroomRow, version: number) {
    const response = await join(classroom).expect(409);
    expect(response.body).toMatchObject({
      code: 'ENROLLMENT_REJOIN_REQUIRED',
      message: '你曾被移出该班级，请确认是否重新加入。',
      classroomId: classroom._id.toHexString(),
      enrollmentVersion: version,
    });
    return response.body as RejoinConfirmation;
  }

  function membership(status: 'ACTIVE' | 'REMOVED', version: number) {
    return { userId: studentId.toHexString(), status, version };
  }

  function memberVersion(response: request.Response) {
    return (response.body as { enrollment: { version: number } }).enrollment
      .version;
  }

  const publish = (classroom: ClassroomRow, agent = teacherAgent) =>
    agent
      .post(`${classroomPath(classroom)}/tasks`)
      .timeout(httpTimeout)
      .send({
        taskId: taskId.toHexString(),
        expectedTaskVersion: templateVersion,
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

  async function finishDelayedWrite(
    entered: ReturnType<typeof checkpoint>,
    release: ReturnType<typeof checkpoint>,
    delayed: request.Test,
    ahead: () => request.Test,
  ) {
    const pending = delayed.then((value) => value);
    let companion: Promise<request.Response> | undefined;
    try {
      await waitForCheckpoint(entered.reached, pending, 'CLASSROOM_WRITE');
      companion = ahead().then((value) => value);
      const first = await companion;
      release.signal();
      return { first, second: await pending };
    } finally {
      release.signal();
      await Promise.allSettled([pending, companion]);
    }
  }

  async function interleaveClassroomUpdate(
    classroom: ClassroomRow,
    delayed: request.Test,
    ahead: () => request.Test,
  ) {
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = classroomModel.collection;
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const entered = checkpoint();
    const release = checkpoint();
    const decision = observeResourceDecisionReads(
      classroomModel.collection,
      classroom._id,
    );
    const attemptedUpdatedAt: string[] = [];
    let delayedWriteResult: mongo.Document | null | undefined;
    const update = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (filter, changes, options) => {
        expect(filter._id).toEqual(classroom._id);
        if (Array.isArray(changes))
          throw new Error('CLASSROOM_UPDATE_EXPECTED');
        const timestamp: unknown = changes.$set?.updatedAt;
        if (!(timestamp instanceof Date))
          throw new Error('UPDATE_DATE_REQUIRED');
        attemptedUpdatedAt.push(timestamp.toISOString());
        if (attemptedUpdatedAt.length > 1)
          return actual(filter, changes, options);
        entered.signal();
        await release.reached;
        delayedWriteResult = await actual(filter, changes, options);
        return delayedWriteResult;
      });
    try {
      const receipts = await finishDelayedWrite(
        entered,
        release,
        delayed,
        ahead,
      );
      return {
        ...receipts,
        attemptedUpdatedAt,
        delayedWriteResult,
        reads: decision.reads,
      };
    } finally {
      decision.restore();
      update.mockRestore();
    }
  }

  async function race(
    classroom: ClassroomRow,
    first: ParentWriter,
    second: ParentWriter,
    expectedVersion: number,
    confirmation?: RejoinConfirmation,
    beforeRetry?: () => Promise<void>,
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
          winnerSession &&
          session !== winnerSession &&
          error instanceof mongo.MongoServerError &&
          error.code === 112
        ) {
          if (!conflictCode) await beforeRetry?.();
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
        kind === 'delete'
          ? remove(classroom, expectedVersion)
          : kind === 'join'
            ? confirmation
              ? rejoin(classroom, confirmation)
              : join(classroom)
            : publish(classroom)
      ).then((response) => response);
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
      __v: 0,
      createdBy: ownerId,
      createdAt: fixtureTime,
      updatedAt: fixtureTime,
    });
    await insertFixture('tasks', {
      _id: taskId,
      ...taskContent,
      status: 'PUBLISHED',
      __v: 0,
      visibility: 'PRIVATE',
      createdBy: ownerId,
      publishedAt: fixtureTime,
      createdAt: fixtureTime,
      updatedAt: fixtureTime,
    });
    templateVersion = responseVersion(
      await teacherAgent.get(templatePath).timeout(httpTimeout).expect(200),
    );
  });

  const cleanupFixtures = async () => {
    if (!connection || !readbackConnection || !fixtureDb) return;
    await assertAuthTestConnection(connection);
    await assertAuthTestConnection(readbackConnection);
    const db = fixtureDb;
    const readbackDb = readbackDatabase();
    assertAuthTestWritesConfirmed(db);
    const accountIds = accounts.map(({ id }) => id);
    // Resolve a generated ID even if the HTTP create receipt was lost.
    const created = await readbackDb
      .collection<ClassroomRow>('classrooms')
      .find(createdScope, databaseRead())
      .toArray();
    classrooms.push(...created);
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
    version: number,
  ) {
    expect(response.body).toEqual({
      id: classroom._id.toHexString(),
      courseId: courseId.toHexString(),
      teacherId: ownerId.toHexString(),
      joinCode: classroom.joinCode,
      name,
      status,
      version,
      createdAt: classroom.createdAt.toISOString(),
      updatedAt: expect.any(String) as unknown,
      course: {
        id: courseId.toHexString(),
        code: namespace,
        name: namespace,
        term: '2026-Autumn',
        status: 'ACTIVE',
      },
    });
  }

  function responseVersion(response: request.Response) {
    return (response.body as { version: number }).version;
  }

  async function startingVersion(classroom: ClassroomRow) {
    const detail = await fetch(classroom).expect(200);
    expectClassroomReceipt(
      detail,
      classroom,
      classroom.name,
      classroom.status,
      classroom.__v,
    );
    return responseVersion(detail);
  }

  function expectDeleted(
    response: request.Response,
    classroom: ClassroomRow,
    version: number,
  ) {
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      id: classroom._id.toHexString(),
      version,
    });
  }

  function receiptState(response: request.Response) {
    const body = response.body as Partial<ClassroomResponseDto> & {
      message?: string;
      code?: string;
      ok?: boolean;
    };
    return {
      http: response.status,
      version: body.version,
      status: body.status,
      name: body.name,
      message: body.message,
      code: body.code,
      ok: body.ok,
      updatedAt: body.updatedAt,
    };
  }

  it('exposes the stored classroom version on creation, list, detail and member receipts', async () => {
    const created = await teacherAgent
      .post('/api/classrooms')
      .timeout(httpTimeout)
      .send({ courseId: courseId.toHexString(), name: createdScope.name })
      .expect(201);
    const stored = await readbackDatabase()
      .collection<ClassroomRow>('classrooms')
      .findOne(createdScope, databaseRead());
    if (!stored) throw new Error('CREATED_CLASSROOM_MISSING');
    expect(stored.__v).toBe(0);
    expectClassroomReceipt(
      created,
      stored,
      createdScope.name,
      ClassroomStatus.Active,
      0,
    );
    expect(created.body).toHaveProperty(
      'updatedAt',
      stored.updatedAt.toISOString(),
    );
    const archived = await archive(stored, responseVersion(created)).expect(
      201,
    );
    expectClassroomReceipt(
      archived,
      stored,
      stored.name,
      ClassroomStatus.Archived,
      1,
    );
    const restored = await patch(stored, {
      expectedVersion: responseVersion(archived),
      status: ClassroomStatus.Active,
    }).expect(200);
    expectClassroomReceipt(
      restored,
      stored,
      stored.name,
      ClassroomStatus.Active,
      2,
    );
    const current = await storedClassroom(stored._id);
    expect(current).toMatchObject({ __v: 2, status: ClassroomStatus.Active });
    expect(restored.body).toHaveProperty(
      'updatedAt',
      current?.updatedAt.toISOString(),
    );
    const listed = await teacherAgent
      .get('/api/classrooms')
      .query({ courseId: courseId.toHexString(), limit: 100 })
      .timeout(httpTimeout)
      .expect(200);
    expect(
      (listed.body as { items: ClassroomResponseDto[] }).items,
    ).toContainEqual(restored.body);
    expect((await fetch(stored).expect(200)).body).toEqual(restored.body);
    const joined = await join(stored).expect(201);
    expect(joined.body).toEqual({
      ...(restored.body as ClassroomResponseDto),
      enrollment: membership('ACTIVE', 0),
    });
    expect((await fetch(stored, studentAgent).expect(200)).body).toEqual(
      restored.body,
    );
    const removed = await removeStudent(stored, memberVersion(joined)).expect(
      201,
    );
    expect(removed.body).toEqual({
      ...(restored.body as ClassroomResponseDto),
      enrollment: membership('REMOVED', 1),
    });
    await fetch(stored, studentAgent).expect(403);
    expect(await storedClassroom(stored._id)).toEqual({
      ...current,
      coordinationSeq: 1,
    });
  });

  it('binds strict version bodies and a decimal DELETE query only at their declared locations', async () => {
    const classroom = await createClassroom('version-input');
    const expectedVersion = await startingVersion(classroom);
    const path = classroomPath(classroom);
    const name = assignEditedName(classroom);
    const invalid = {
      message: 'expectedVersion must be a non-negative safe integer',
    };
    const edit = (body: object) =>
      teacherAgent
        .patch(path)
        .timeout(httpTimeout)
        .send({ name, ...body });
    const post = (body: object) =>
      teacherAgent.post(`${path}/archive`).timeout(httpTimeout).send(body);
    for (const value of [
      undefined,
      null,
      '0',
      true,
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const body = { expectedVersion: value };
      for (const endpoint of [edit, post]) {
        const result = await endpoint(body)
          .query({ expectedVersion })
          .expect(400);
        expect(result.body).toMatchObject(invalid);
      }
    }
    await teacherAgent.patch(path).timeout(httpTimeout).send({}).expect(400);
    await teacherAgent.post(`${path}/archive`).timeout(httpTimeout).expect(400);
    for (const field of ['__v', 'version', 'coordinationSeq']) {
      for (const endpoint of [edit, post]) {
        const rejected = await endpoint({ expectedVersion, [field]: 1 }).expect(
          400,
        );
        expect(rejected.body).toMatchObject({
          message: `property ${field} should not exist`,
        });
      }
      const denied = await remove(classroom, expectedVersion)
        .query({ [field]: 1 })
        .expect(400);
      expect(denied.body).toMatchObject({
        message: `property ${field} should not exist`,
      });
    }
    await post({ expectedVersion, name }).expect(400);
    for (const value of [
      '',
      '00',
      '-1',
      '%2B0',
      '%200',
      '0%20',
      '0.5',
      '0e0',
      '0&expectedVersion=0',
      '9007199254740992',
    ]) {
      const result = await teacherAgent
        .delete(`${path}?expectedVersion=${value}`)
        .timeout(httpTimeout)
        .expect(400);
      expect(result.body).toMatchObject(invalid);
    }
    const misplaced = await teacherAgent
      .delete(path)
      .set('expectedVersion', String(expectedVersion))
      .send({ expectedVersion })
      .timeout(httpTimeout)
      .expect(400);
    expect(misplaced.body).toMatchObject(invalid);
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
  });

  it('writes the explicit original classroom name despite a controlled stale default read', async () => {
    const classroom = await createClassroom('primary-explicit-name');
    const stale = await storedClassroom(classroom._id);
    if (!stale) throw new Error('CLASSROOM_LIFECYCLE_PARENT_MISSING');
    const changedName = assignEditedName(classroom);
    const expectedVersion = await startingVersion(classroom);
    await patch(classroom, { expectedVersion, name: changedName }).expect(200);
    expect(await storedClassroom(classroom._id)).toMatchObject({
      name: changedName,
      __v: 1,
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
        1,
      );
      expect(write).not.toHaveBeenCalled();
      const receipt = await patch(classroom, {
        expectedVersion: responseVersion(snapshot),
        name: classroom.name,
      }).expect(200);
      const final = await storedClassroom(classroom._id);
      expect(write).toHaveBeenCalledTimes(1);
      const result = write.mock.results[0];
      if (result.type !== 'return') {
        throw new Error('CLASSROOM_WRITE_RECEIPT_MISSING');
      }
      expect(await result.value).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Active,
        __v: 2,
      });
      expectClassroomReceipt(
        receipt,
        classroom,
        classroom.name,
        ClassroomStatus.Active,
        2,
      );
      expect(final).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Active,
        __v: 2,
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

  it.each([
    ['rename', 'different name'],
    ['rename', 'same name'],
    ['rename', 'archive'],
    ['rename', 'mixed archive'],
    ['archive', 'rename'],
    ['delete', 'rename'],
    ['delete', 'archive'],
  ] as const)(
    'rejects a delayed write when %s wins against %s',
    async (winner, delayed) => {
      const classroom = await createClassroom(`metadata-${winner}-${delayed}`);
      const expectedVersion = await startingVersion(classroom);
      const name = assignEditedName(classroom);
      const otherName = `${name}-other`;
      renamedClassrooms.get(classroom._id.toHexString())?.add(otherName);
      const pending =
        delayed === 'archive'
          ? archive(classroom, expectedVersion)
          : delayed === 'mixed archive'
            ? patch(classroom, {
                expectedVersion,
                name: classroom.name,
                status: ClassroomStatus.Archived,
              })
            : patch(classroom, {
                expectedVersion,
                name: delayed === 'different name' ? otherName : name,
              });

      const { first, second, delayedWriteResult, attemptedUpdatedAt, reads } =
        await interleaveClassroomUpdate(classroom, pending, () => {
          if (winner === 'archive') return archive(classroom, expectedVersion);
          if (winner === 'delete') return remove(classroom, expectedVersion);
          return patch(classroom, { expectedVersion, name });
        });
      const fetched = await fetch(classroom);
      const stored = await storedClassroom(classroom._id);
      console.info(
        JSON.stringify({
          stage: 'classroom-lifecycle-update-race',
          winner,
          delayed,
          expectedVersion,
          conditionalMiss: delayedWriteResult === null,
          reads,
          first: receiptState(first),
          second: receiptState(second),
          get: receiptState(fetched),
          mongo: stored && {
            name: stored.name,
            status: stored.status,
            version: stored.__v,
          },
        }),
      );
      expect(delayedWriteResult).toBeNull();
      expect(attemptedUpdatedAt).toHaveLength(winner === 'delete' ? 1 : 2);
      expect(reads.map(({ preference }) => preference)).toEqual(
        winner === 'delete'
          ? ['primary', 'primary']
          : ['primary', 'primary', 'primary'],
      );
      expect(reads[0]).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Active,
      });
      if (winner === 'delete') {
        expectDeleted(first, classroom, expectedVersion);
        expect(reads.at(-1)).toMatchObject({ name: null, status: null });
        expect(second.status).toBe(404);
        expect(second.body).toMatchObject(classroomNotFound);
        expect(fetched.status).toBe(404);
        expect(fetched.body).toMatchObject(classroomNotFound);
        expect(stored).toBeNull();
        return;
      }
      const archived = winner === 'archive';
      const winningName = archived ? classroom.name : name;
      const status = archived
        ? ClassroomStatus.Archived
        : ClassroomStatus.Active;
      expect(first.status).toBe(archived ? 201 : 200);
      expectClassroomReceipt(first, classroom, winningName, status, 1);
      expect(reads.at(-1)).toMatchObject({ name: winningName, status });
      expect(second.status).toBe(archived ? 400 : 409);
      expect(second.body).toMatchObject(
        archived ? archivedUpdate : versionConflict,
      );
      expect(fetched.status).toBe(200);
      expect(fetched.body).toEqual(first.body);
      expect(stored).toEqual({
        ...classroom,
        name: winningName,
        status,
        __v: 1,
        updatedAt: new Date((first.body as { updatedAt: string }).updatedAt),
      });
    },
  );

  it.each(['rename', 'delete'] as const)(
    'rechecks the original version in the transaction retry after a winning %s',
    async (winner) => {
      const classroom = await createClassroom(`delayed-delete-${winner}`);
      const expectedVersion = await startingVersion(classroom);
      const name = assignEditedName(classroom);
      const collection: { deleteOne: mongo.Collection['deleteOne'] } =
        transactionClassroomModel.collection;
      const actual = collection.deleteOne.bind(
        collection,
      ) as typeof collection.deleteOne;
      const entered = checkpoint();
      const release = checkpoint();
      // The transaction has read its parent. Commit the competing request
      // before dispatching the real delete against that snapshot.
      const writes = jest
        .spyOn(collection, 'deleteOne')
        .mockImplementationOnce(async (filter, options) => {
          expect(filter?._id).toEqual(classroom._id);
          expect(options?.session?.inTransaction()).toBe(true);
          entered.signal();
          await release.reached;
          return actual(filter, options);
        });
      try {
        const { first, second } = await finishDelayedWrite(
          entered,
          release,
          remove(classroom, expectedVersion),
          () =>
            winner === 'rename'
              ? patch(classroom, { expectedVersion, name })
              : remove(classroom, expectedVersion),
        );
        expect(writes).toHaveBeenCalledTimes(winner === 'rename' ? 1 : 2);
        await expect(writes.mock.results[0].value).rejects.toMatchObject({
          code: 112,
        });
        const stored = await storedClassroom(classroom._id);
        if (winner === 'rename') {
          expect(first.status).toBe(200);
          expectClassroomReceipt(
            first,
            classroom,
            name,
            ClassroomStatus.Active,
            1,
          );
          expect(second.status).toBe(409);
          expect(second.body).toMatchObject(versionConflict);
          expect(stored).toEqual({
            ...classroom,
            name,
            __v: 1,
            updatedAt: new Date(
              (first.body as { updatedAt: string }).updatedAt,
            ),
          });
          expect((await fetch(classroom).expect(200)).body).toEqual(first.body);
        } else {
          expectDeleted(first, classroom, expectedVersion);
          expect(second.status).toBe(404);
          expect(second.body).toMatchObject(classroomNotFound);
          expect(stored).toBeNull();
          await fetch(classroom).expect(404);
        }
        console.info('Classroom delayed delete', {
          winner,
          expectedVersion,
          first: receiptState(first),
          second: receiptState(second),
          version: stored?.__v,
        });
      } finally {
        writes.mockRestore();
      }
    },
  );

  it('preserves the first archive timestamp when two pure archives overlap', async () => {
    const classroom = await createClassroom('archive-overlap');
    const expectedVersion = await startingVersion(classroom);
    const winningTime = new Date('2026-02-01T00:00:00.000Z');
    const delayedTime = new Date('2026-02-02T00:00:00.000Z');
    const clock = jest.spyOn(classroomModel.base, 'now');
    clock.mockReturnValue(delayedTime);
    try {
      const { first, second, attemptedUpdatedAt, delayedWriteResult, reads } =
        await interleaveClassroomUpdate(
          classroom,
          archive(classroom, expectedVersion),
          () => {
            clock.mockReturnValue(winningTime);
            return patch(classroom, {
              expectedVersion,
              status: ClassroomStatus.Archived,
            });
          },
        );
      const fetched = await fetch(classroom);
      const stored = await storedClassroom(classroom._id);
      console.info(
        JSON.stringify({
          stage: 'classroom-lifecycle-archive-overlap',
          expectedVersion,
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
      expect(second.body).toMatchObject(versionConflict);
      for (const response of [first, fetched]) {
        expectClassroomReceipt(
          response,
          classroom,
          classroom.name,
          ClassroomStatus.Archived,
          1,
        );
        expect((response.body as ClassroomResponseDto).updatedAt).toBe(
          winningTime.toISOString(),
        );
      }
      expect([first.status, second.status, fetched.status]).toEqual([
        200, 409, 200,
      ]);
      expect(stored).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Archived,
        __v: 1,
        updatedAt: winningTime,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('deletes only the confirmed version after an A to B to A edit', async () => {
    const classroom = await createClassroom('rename-then-delete');
    const expectedVersion = await startingVersion(classroom);
    const name = assignEditedName(classroom);
    const renamed = await patch(classroom, { expectedVersion, name }).expect(
      200,
    );
    expectClassroomReceipt(renamed, classroom, name, ClassroomStatus.Active, 1);
    expect(await storedClassroom(classroom._id)).toMatchObject({
      name,
      status: ClassroomStatus.Active,
      __v: 1,
    });
    const restored = await patch(classroom, {
      expectedVersion: responseVersion(renamed),
      name: classroom.name,
    }).expect(200);
    expectClassroomReceipt(
      restored,
      classroom,
      classroom.name,
      ClassroomStatus.Active,
      2,
    );
    const before = await storedClassroom(classroom._id);
    expect(before).toMatchObject({ name: classroom.name, __v: 2 });
    const version = responseVersion(restored);
    for (const requestVersion of [expectedVersion, version + 1]) {
      for (const send of [
        () => patch(classroom, { expectedVersion: requestVersion, name }),
        () =>
          patch(classroom, {
            expectedVersion: requestVersion,
            name: classroom.name,
          }),
        () => patch(classroom, { expectedVersion: requestVersion }),
        () => archive(classroom, requestVersion),
        () => remove(classroom, requestVersion),
      ]) {
        const rejected = await send().expect(409);
        expect(rejected.body).toMatchObject(versionConflict);
      }
    }
    expect(await storedClassroom(classroom._id)).toEqual(before);
    const deleted = await teacherAgent
      .delete(`/api/classrooms/${classroom._id.toHexString().toUpperCase()}`)
      .query({ expectedVersion: version })
      .timeout(httpTimeout);
    expectDeleted(deleted, classroom, version);
    const repeat = await remove(classroom, version).expect(404);
    expect(repeat.body).toMatchObject(classroomNotFound);
    const fetched = await fetch(classroom).expect(404);
    expect(fetched.body).toMatchObject(classroomNotFound);
    expect(await storedClassroom(classroom._id)).toBeNull();
  });

  it('rejects missing identity, account mismatch and unauthorized writers before disclosing the version', async () => {
    if (!app) throw new Error('CLASSROOM_LIFECYCLE_APP_REQUIRED');
    const anonymous = request.agent(app.getHttpServer());
    const classroom = await createClassroom('permissions');
    const expectedVersion = (await startingVersion(classroom)) + 1;
    const name = assignEditedName(classroom);
    for (const send of [
      (agent: Agent) => patch(classroom, { name, expectedVersion }, agent),
      (agent: Agent) => archive(classroom, expectedVersion, agent),
      (agent: Agent) => remove(classroom, expectedVersion, agent),
    ]) {
      await send(anonymous).expect(401);
      const mismatch = await send(teacherAgent)
        .set('X-Expected-User-Id', accounts[1].id.toHexString())
        .expect(409);
      expect(mismatch.body).toMatchObject({ code: 'PAGE_ACCOUNT_MISMATCH' });
      await send(studentAgent).expect(403);
      const foreign = await send(otherTeacherAgent).expect(404);
      expect(foreign.body).toMatchObject(classroomNotFound);
    }
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
  });

  it('keeps no-ops read-only, archives mixed changes once and requires separate restoration', async () => {
    const classroom = await createClassroom('metadata-contract');
    const expectedVersion = await startingVersion(classroom);
    const name = `  ${classroom.name}-edited  `;
    renamedClassrooms.set(classroom._id.toHexString(), new Set([name]));
    await patch(classroom, { expectedVersion, name: '   ' }).expect(400);
    const writes = jest.spyOn(classroomModel.collection, 'findOneAndUpdate');
    try {
      for (const dto of [
        { expectedVersion },
        { expectedVersion, name: classroom.name },
        { expectedVersion, status: ClassroomStatus.Active },
      ]) {
        const result = await patch(classroom, dto).expect(200);
        expectClassroomReceipt(
          result,
          classroom,
          classroom.name,
          ClassroomStatus.Active,
          expectedVersion,
        );
        expect(result.body).toHaveProperty(
          'updatedAt',
          fixtureTime.toISOString(),
        );
      }
      expect(writes).not.toHaveBeenCalled();
      expect(await storedClassroom(classroom._id)).toEqual(classroom);

      const archived = await patch(classroom, {
        expectedVersion,
        name,
        status: ClassroomStatus.Archived,
      }).expect(200);
      expectClassroomReceipt(
        archived,
        classroom,
        name,
        ClassroomStatus.Archived,
        1,
      );
      const beforeRejection = await storedClassroom(classroom._id);
      expect(beforeRejection).toMatchObject({
        name,
        status: ClassroomStatus.Archived,
        __v: 1,
      });
      const version = responseVersion(archived);
      const repeated = await archive(classroom, version).expect(201);
      const repeatedPatch = await patch(classroom, {
        expectedVersion: version,
        status: ClassroomStatus.Archived,
      }).expect(200);
      expect(repeated.body).toEqual(archived.body);
      expect(repeatedPatch.body).toEqual(archived.body);
      expect(
        (await archive(classroom, expectedVersion).expect(409)).body,
      ).toMatchObject(versionConflict);
      for (const body of [
        { name, expectedVersion: version },
        { name, expectedVersion: version, status: ClassroomStatus.Active },
        { name, expectedVersion },
      ]) {
        const blocked = await patch(classroom, body).expect(400);
        expect(blocked.body).toMatchObject(archivedUpdate);
      }
      expect(writes).toHaveBeenCalledTimes(1);
      expect(await storedClassroom(classroom._id)).toEqual(beforeRejection);

      const restored = await patch(classroom, {
        expectedVersion: version,
        status: ClassroomStatus.Active,
      }).expect(200);
      expectClassroomReceipt(
        restored,
        classroom,
        name,
        ClassroomStatus.Active,
        2,
      );
      const edited = await patch(classroom, {
        expectedVersion: responseVersion(restored),
        name: classroom.name,
      }).expect(200);
      expectClassroomReceipt(
        edited,
        classroom,
        classroom.name,
        ClassroomStatus.Active,
        3,
      );
      expect(await storedClassroom(classroom._id)).toMatchObject({
        name: classroom.name,
        status: ClassroomStatus.Active,
        __v: 3,
      });
      expect(writes).toHaveBeenCalledTimes(3);
    } finally {
      writes.mockRestore();
    }
  });

  function expectGenericError(response: request.Response) {
    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      statusCode: 500,
      message: 'Internal server error',
      path: expect.any(String) as unknown,
      timestamp: expect.any(String) as unknown,
    });
  }

  it('permits reading, no-op and deletion at the maximum version but rejects increments', async () => {
    const classroom = await createClassroom('maximum', {
      __v: Number.MAX_SAFE_INTEGER,
    });
    const expectedVersion = await startingVersion(classroom);
    const noChange = await patch(classroom, { expectedVersion }).expect(200);
    expect(responseVersion(noChange)).toBe(Number.MAX_SAFE_INTEGER);
    expectGenericError(await archive(classroom, expectedVersion));
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
    expectDeleted(
      await remove(classroom, expectedVersion),
      classroom,
      expectedVersion,
    );
    expect(await storedClassroom(classroom._id)).toBeNull();
  });

  it.each(['missing', 'string'])(
    'keeps a %s persisted version private and rejects writes',
    async (kind) => {
      const classroom = await createClassroom(`invalid-version-${kind}`);
      const expectedVersion = await startingVersion(classroom);
      const filter = { _id: classroom._id };
      const change =
        kind === 'missing' ? { $unset: { __v: '' } } : { $set: { __v: '0' } };
      const result = await runAuthTestWrite(
        database(),
        { update: 'classrooms', updates: [{ q: filter, u: change }] },
        { collection: 'classrooms', filter },
      );
      expect(result.nModified).toBe(1);
      const before = await storedClassroom(classroom._id);
      expect(before?.__v).toBe(kind === 'missing' ? undefined : '0');
      expectGenericError(await fetch(classroom));
      expectGenericError(
        await patch(classroom, {
          expectedVersion,
          name: assignEditedName(classroom),
        }),
      );
      expectGenericError(await remove(classroom, expectedVersion));
      expectGenericError(await join(classroom));
      expect(await storedClassroom(classroom._id)).toEqual(before);
      expect(await storedEnrollments(classroom._id)).toEqual([]);
    },
  );

  it('rejects writes to a classroom without stored status after authorization', async () => {
    const classroom = await createClassroom('legacy-update-status', {}, true);
    const stored = await storedClassroom(classroom._id);
    expect(stored).not.toBeNull();
    expect(stored).not.toHaveProperty('status');

    const expectedVersion = classroom.__v;
    const errors = [
      await patch(classroom, {
        expectedVersion,
        name: assignEditedName(classroom),
      }).expect(500),
      await patch(classroom, {
        expectedVersion,
        status: ClassroomStatus.Active,
      }).expect(500),
      await archive(classroom, expectedVersion).expect(500),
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
    const expectedVersion = await startingVersion(classroom);
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    expect(await storedTasks(classroom._id)).toEqual([]);
    const { won, lost, conflictCode } = await race(
      classroom,
      first,
      first === 'delete' ? writer : 'delete',
      expectedVersion,
    );
    const [deleted, posted] = first === 'delete' ? [won, lost] : [lost, won];
    const parent = await storedClassroom(classroom._id);
    const enrollments = await storedEnrollments(classroom._id);
    const tasks = await storedTasks(classroom._id);
    expect(conflictCode).toBe(112);

    let receiptMatchesMongo: boolean | null = null;
    let snapshotMatchesMongo: boolean | null = null;
    if (first === 'delete') {
      expectDeleted(deleted, classroom, expectedVersion);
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
        expect(responseVersion(posted)).toBe(expectedVersion);
        expect(posted.body).toHaveProperty(
          'enrollment',
          membership('ACTIVE', 0),
        );
        expect(enrollments).toHaveLength(1);
        expect(enrollments[0]).toMatchObject({
          classroomId: classroom._id,
          userId: studentId,
          role: 'STUDENT',
          status: 'ACTIVE',
          __v: 0,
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

  it.each(['join', 'publish'] as const)(
    'shares the counter when %s commits first',
    async (first) => {
      if (!app) throw new Error('CLASSROOM_LIFECYCLE_APP_REQUIRED');
      const classroom = await createClassroom('join-publish', { __v: 7 });
      const expectedVersion = await startingVersion(classroom);
      expect(await storedClassroom(classroom._id)).toEqual(classroom);
      const validate = jest.spyOn(
        app.get(AiContextReaderService),
        'validateForSave',
      );
      try {
        const { won, lost, conflictCode } = await race(
          classroom,
          first,
          first === 'join' ? 'publish' : 'join',
          expectedVersion,
        );
        expect(conflictCode).toBe(112);
        expect(validate).toHaveBeenCalledTimes(1);
        const [joined, published] =
          first === 'join' ? [won, lost] : [lost, won];
        expect(joined.status).toBe(201);
        expect(joined.body).toMatchObject({
          id: classroom._id.toString(),
          version: 7,
          enrollment: membership('ACTIVE', 0),
        });
        expect(joined.body).not.toHaveProperty('coordinationSeq');
        expect(published.status).toBe(201);
        expect(published.body).not.toHaveProperty('coordinationSeq');
        const receipt = published.body as ClassroomTaskResponseDto;
        expect(receipt.task).toMatchObject(taskContent);
        const members = await storedEnrollments(classroom._id);
        expect(members).toMatchObject([
          {
            classroomId: classroom._id,
            userId: studentId,
            status: 'ACTIVE',
            __v: 0,
          },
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
        expect(responseVersion(detail)).toBe(expectedVersion);
        expect(detail.body).not.toHaveProperty('coordinationSeq');
        const forbidden = await teacherAgent
          .patch(classroomPath(classroom))
          .timeout(httpTimeout)
          .send({ expectedVersion, coordinationSeq: 77 })
          .expect(400);
        expect(forbidden.body).toMatchObject({
          message: 'property coordinationSeq should not exist',
        });
        expect(await storedClassroom(classroom._id)).toEqual(parent);
        const name = assignEditedName(classroom);
        const edited = await patch(classroom, { name, expectedVersion }).expect(
          200,
        );
        expectClassroomReceipt(
          edited,
          classroom,
          name,
          ClassroomStatus.Active,
          8,
        );
        expect(await storedClassroom(classroom._id)).toEqual({
          ...classroom,
          name,
          __v: 8,
          coordinationSeq: 2,
          updatedAt: new Date((edited.body as { updatedAt: string }).updatedAt),
        });
        expect(await storedEnrollments(classroom._id)).toEqual(members);
      } finally {
        validate.mockRestore();
      }
    },
  );

  it('serializes two first joins into one unchanged ACTIVE membership', async () => {
    const classroom = await createClassroom('parallel-first-joins');
    const version = await startingVersion(classroom);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    const inserts = jest.spyOn(
      transactionEnrollmentModel.collection,
      'insertOne',
    );
    try {
      const { won, lost, conflictCode } = await race(
        classroom,
        'join',
        'join',
        version,
      );
      expect(conflictCode).toBe(112);
      expect([won.status, lost.status]).toEqual([201, 201]);
      expect(won.body).toMatchObject({
        id: classroom._id.toHexString(),
        version,
        enrollment: membership('ACTIVE', 0),
      });
      expect(lost.body).toEqual(won.body);
      expect(inserts).toHaveBeenCalledTimes(1);
      const rows = await storedEnrollments(classroom._id);
      expect(rows).toMatchObject([
        {
          classroomId: classroom._id,
          userId: studentId,
          status: EnrollmentStatus.Active,
          role: EnrollmentRole.Student,
          __v: 0,
        },
      ]);
      expect(rows[0].joinedAt).toBeInstanceOf(Date);
      expect(rows[0]).toEqual(inserts.mock.calls[0][0]);
      expect(await storedClassroom(classroom._id)).toEqual({
        ...classroom,
        coordinationSeq: 2,
      });
    } finally {
      inserts.mockRestore();
    }
  });

  it('allows only one activation when two confirmations contend for the same version', async () => {
    const classroom = await createClassroom('parallel-confirmations');
    const version = await startingVersion(classroom);
    const joined = await join(classroom).expect(201);
    await removeStudent(classroom, memberVersion(joined)).expect(201);
    const confirmation = await requestConfirmation(classroom, 1);
    const [before] = await storedEnrollments(classroom._id);
    expect(before).toMatchObject({ __v: 1, status: 'REMOVED' });
    const { won, lost, conflictCode } = await race(
      classroom,
      'join',
      'join',
      version,
      confirmation,
    );
    expect(conflictCode).toBe(112);
    expect(won.status).toBe(201);
    expect(won.body).toMatchObject({
      id: classroom._id.toHexString(),
      version,
      enrollment: membership('ACTIVE', 2),
    });
    expect(lost.status).toBe(409);
    expect(lost.body).toMatchObject(versionConflict);
    expect(await storedEnrollments(classroom._id)).toEqual([
      {
        ...before,
        status: EnrollmentStatus.Active,
        __v: 2,
        removedAt: null,
        updatedAt: expect.any(Date) as unknown,
      },
    ]);
    expect(await storedClassroom(classroom._id)).toEqual({
      ...classroom,
      coordinationSeq: 2,
    });
  });

  it.each(['join', 'publish'] as const)(
    'preserves the committed %s when an in-flight archive writes second',
    async (writer) => {
      const classroom = await createClassroom(`archive-after-${writer}`);
      const expectedVersion = await startingVersion(classroom);
      const { first, second } = await interleaveClassroomUpdate(
        classroom,
        archive(classroom, expectedVersion),
        () => (writer === 'join' ? join(classroom) : publish(classroom)),
      );
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body).toMatchObject({ status: 'ARCHIVED', version: 1 });
      expect(second.body).not.toHaveProperty('coordinationSeq');
      expect(await storedClassroom(classroom._id)).toMatchObject({
        _id: classroom._id,
        status: 'ARCHIVED',
        __v: 1,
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

  it.each(['join', 'removal'] as const)(
    'never undoes removal when an ordinary repeat join races it (%s observed first)',
    async (first) => {
      if (!app) throw new Error('CLASSROOM_LIFECYCLE_APP_REQUIRED');
      const classroom = await createClassroom(`repeat-join-${first}`);
      const joined = await join(classroom).expect(201);
      const [initial] = await storedEnrollments(classroom._id);
      expect(initial).toMatchObject({ status: 'ACTIVE', __v: 0 });

      const reached = checkpoint();
      const release = checkpoint();
      const pause = async () => {
        reached.signal();
        await release.reached;
      };
      // Hold the repeat after confirming ACTIVE, or before taking its
      // transaction snapshot so it observes the committed removal.
      const service = app.get(EnrollmentService);
      const enroll = service.enrollStudent.bind(
        service,
      ) as typeof service.enrollStudent;
      const collection: {
        findOneAndUpdate(
          filter: mongo.Filter<mongo.Document>,
          update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
          options?: mongo.FindOneAndUpdateOptions,
        ): Promise<mongo.Document | null>;
      } = transactionClassroomModel.collection;
      const update = collection.findOneAndUpdate.bind(
        collection,
      ) as typeof collection.findOneAndUpdate;
      const barrier =
        first === 'join'
          ? jest
              .spyOn(service, 'enrollStudent')
              .mockImplementationOnce(async (...args) => {
                const membership = await enroll(...args);
                await pause();
                return membership;
              })
          : jest
              .spyOn(collection, 'findOneAndUpdate')
              .mockImplementationOnce(async (...args) => {
                await pause();
                return update(...args);
              });
      try {
        const { first: removed, second: repeated } = await finishDelayedWrite(
          reached,
          release,
          join(classroom),
          () => removeStudent(classroom, memberVersion(joined)),
        );
        expect(removed.status).toBe(201);
        expect(removed.body).toHaveProperty(
          'enrollment',
          membership('REMOVED', 1),
        );
        if (first === 'join') {
          expect(repeated.status).toBe(201);
          expect(repeated.body).toEqual(joined.body);
        } else {
          expect(repeated.status).toBe(409);
          expect(repeated.body).toMatchObject({
            code: 'ENROLLMENT_REJOIN_REQUIRED',
            classroomId: classroom._id.toHexString(),
            enrollmentVersion: 1,
          });
        }
        expect(await storedEnrollments(classroom._id)).toEqual([
          {
            ...initial,
            status: EnrollmentStatus.Removed,
            __v: 1,
            removedAt: expect.any(Date) as unknown,
            updatedAt: expect.any(Date) as unknown,
          },
        ]);
        expect(await storedClassroom(classroom._id)).toEqual({
          ...classroom,
          coordinationSeq: first === 'join' ? 2 : 1,
        });
      } finally {
        barrier.mockRestore();
      }
    },
  );

  it('keeps one enrollment and its joinedAt across repeated join, removal and rejoin', async () => {
    const classroom = await createClassroom('enrollment');
    const expectedVersion = await startingVersion(classroom);
    const joined = await join(classroom).expect(201);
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
    const repeat = await join(classroom).expect(201);
    expect(repeat.body).toEqual(joined.body);
    const repeated = await storedClassroom(classroom._id);
    expect(repeated).toEqual({ ...classroom, coordinationSeq: 2 });
    expect(await storedEnrollments(classroom._id)).toEqual([initial]);
    const beforeDelete = await storedEnrollments(classroom._id);
    const stale = await remove(classroom, expectedVersion + 1).expect(409);
    expect(stale.body).toMatchObject(versionConflict);
    expect(
      (await remove(classroom, expectedVersion).expect(409)).body,
    ).toMatchObject(classroomNotEmpty);
    expect(await storedClassroom(classroom._id)).toEqual(repeated);
    expect(await storedEnrollments(classroom._id)).toEqual(beforeDelete);
    await removeStudent(classroom, memberVersion(joined)).expect(201);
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
    expect(
      (await remove(classroom, expectedVersion).expect(409)).body,
    ).toMatchObject(classroomNotEmpty);
    expect(await storedClassroom(classroom._id)).toEqual(repeated);
    expect(await storedEnrollments(classroom._id)).toEqual(removed);
    const confirmation = await requestConfirmation(classroom, 1);
    expect(await storedClassroom(classroom._id)).toEqual(repeated);
    expect(await storedEnrollments(classroom._id)).toEqual(removed);
    await rejoin(classroom, confirmation).expect(201);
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
    expect(rejoined[0].removedAt).toBeNull();
  });

  it.each(['archived', 'reassigned'] as const)(
    'keeps a join bound to its original classroom when the invitation is %s',
    async (change) => {
      const original = await createClassroom(`join-${change}-original`);
      const expectedVersion = await startingVersion(original);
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
            await archive(original, expectedVersion).expect(201);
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
      .send({ allowLate: true, expectedVersion: task.version })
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
      const joined = await join(classroom).expect(201);
      const version = memberVersion(joined);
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
        await removeStudent(classroom, version, otherTeacherAgent).expect(404);
        const rejected = await removeStudent(classroom, version).expect(500);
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
    const joined = await join(classroom).expect(201);
    const expectedVersion = memberVersion(joined);
    expect(expectedVersion).toBe(0);
    const [initial] = await storedEnrollments(classroom._id);
    const initialClassroom = await storedClassroom(classroom._id);
    expect(initial).toMatchObject({ status: EnrollmentStatus.Active });

    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = transactionEnrollmentModel.collection;
    const update = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const writes = [
      { entered: checkpoint(), release: checkpoint() },
      { entered: checkpoint(), release: checkpoint() },
    ];
    const reads = jest.spyOn(transactionEnrollmentModel.collection, 'findOne');
    let attempt = 0;
    const writeSpy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (filter, changes, options) => {
        const gate = writes[attempt++];
        if (gate) {
          expect(filter).toMatchObject({
            _id: initial._id,
            classroomId: classroom._id,
            userId: studentId,
            role: EnrollmentRole.Student,
            status: EnrollmentStatus.Active,
          });
          expect(options?.session?.inTransaction()).toBe(true);
          gate.entered.signal();
          await gate.release.reached;
        }
        return update(filter, changes, options);
      });
    const pending: Promise<request.Response>[] = [];
    const send = () => {
      const response = removeStudent(classroom, expectedVersion).then(
        (value) => value,
      );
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
      expect(reads).toHaveBeenCalledTimes(2);
      for (const result of reads.mock.results) {
        await expect(result.value).resolves.toMatchObject({
          status: 'ACTIVE',
          __v: 0,
        });
      }
      expect(await storedEnrollments(classroom._id)).toEqual([initial]);

      writes[0].release.signal();
      const firstResponse = await first;
      const firstRows = await storedEnrollments(classroom._id);
      writes[1].release.signal();
      const secondResponse = await second;
      const secondRows = await storedEnrollments(classroom._id);
      expect(await storedClassroom(classroom._id)).toEqual(initialClassroom);
      expect(firstResponse.status).toBe(201);
      expect(firstResponse.body).toMatchObject({
        id: classroom._id.toHexString(),
        enrollment: membership('REMOVED', 1),
      });
      expect(secondResponse.status).toBe(409);
      expect(secondResponse.body).toMatchObject(versionConflict);
      expect(secondRows).toEqual(firstRows);
      expect(writeSpy).toHaveBeenCalledTimes(2);
      await expect(writeSpy.mock.results[1].value).rejects.toMatchObject({
        code: 112,
      });
      expect(reads).toHaveBeenCalledTimes(3);
      await expect(reads.mock.results[2].value).resolves.toMatchObject({
        status: 'REMOVED',
        __v: 1,
      });

      jest.setSystemTime(firstTime + 2000);
      const confirmation = await requestConfirmation(classroom, 1);
      const activated = await rejoin(classroom, confirmation).expect(201);
      expect(memberVersion(activated)).toBe(2);
      const rejoinedRows = await storedEnrollments(classroom._id);
      const nextRemovalTime = new Date(firstTime + 3000);
      jest.setSystemTime(nextRemovalTime);
      const nextRemoval = await removeStudent(
        classroom,
        memberVersion(activated),
      ).expect(201);
      expect(memberVersion(nextRemoval)).toBe(3);
      const nextRows = await storedEnrollments(classroom._id);

      const identity = {
        _id: initial._id,
        joinedAt: initial.joinedAt,
        createdAt: initial.createdAt,
      };
      const firstRemovalTime = new Date(firstTime);
      expect(firstRows).toMatchObject([
        {
          ...identity,
          __v: 1,
          status: EnrollmentStatus.Removed,
          removedAt: firstRemovalTime,
          updatedAt: firstRemovalTime,
        },
      ]);
      expect(rejoinedRows).toMatchObject([
        {
          ...identity,
          status: EnrollmentStatus.Active,
          removedAt: null,
          __v: 2,
        },
      ]);
      expect(nextRows).toMatchObject([
        {
          ...identity,
          __v: 3,
          status: EnrollmentStatus.Removed,
          removedAt: nextRemovalTime,
          updatedAt: nextRemovalTime,
        },
      ]);
      for (const index of [0, 1]) {
        const candidate = new Date(firstTime + index * 1000);
        expect(writeSpy.mock.calls[index][1]).toMatchObject({
          $set: { removedAt: candidate, updatedAt: candidate },
          $inc: { __v: 1 },
        });
      }
    } finally {
      for (const { release } of writes) release.signal();
      try {
        await Promise.allSettled(pending);
      } finally {
        reads.mockRestore();
        writeSpy.mockRestore();
        jest.useRealTimers();
      }
    }
  });

  it('does not create an absent enrollment or invent a timestamp for a legacy removed row', async () => {
    const classroom = await createClassroom('legacy-removal');
    const absent = await removeStudent(classroom, 5).expect(404);
    expect(absent.body).toMatchObject({ message: 'Enrollment not found' });
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    const legacy = {
      _id: new Types.ObjectId(),
      classroomId: classroom._id,
      userId: studentId,
      role: EnrollmentRole.Student,
      status: EnrollmentStatus.Removed,
      joinedAt: fixtureTime,
      createdAt: fixtureTime,
      updatedAt: fixtureTime,
      __v: 5,
    };
    await insertFixture('enrollments', legacy);
    const roster = await teacherAgent
      .get(`${classroomPath(classroom)}/students`)
      .timeout(httpTimeout)
      .query({ includeRemoved: 1 })
      .expect(200);
    const { items } = roster.body as { items: { enrollmentVersion: number }[] };
    expect(items).toMatchObject([
      { id: studentId.toHexString(), enrollmentVersion: 5, status: 'REMOVED' },
    ]);
    const repeated = await removeStudent(
      classroom,
      items[0].enrollmentVersion,
    ).expect(201);
    expect(repeated.body).toHaveProperty(
      'enrollment',
      membership('REMOVED', 5),
    );
    expect(await storedEnrollments(classroom._id)).toEqual([legacy]);
  });

  it('allows deletion with only legacy studentIds', async () => {
    const classroom = await createClassroom('legacy', {
      studentIds: [studentId],
    });
    expect(await storedClassroom(classroom._id)).toEqual(classroom);
    expect(await storedEnrollments(classroom._id)).toEqual([]);
    expect(await storedTasks(classroom._id)).toEqual([]);
    const expectedVersion = await startingVersion(classroom);
    expectDeleted(
      await remove(classroom, expectedVersion),
      classroom,
      expectedVersion,
    );
    expect(await storedClassroom(classroom._id)).toBeNull();
  });

  it('keeps archived and non-owner guards for the parent before any child write', async () => {
    const classroom = await createClassroom('archived');
    expect(
      (await publish(classroom, otherTeacherAgent).expect(404)).body,
    ).toMatchObject({ message: 'Classroom not found' });
    const expectedVersion = await startingVersion(classroom);
    await teacherAgent
      .patch(classroomPath(classroom))
      .timeout(httpTimeout)
      .send({ expectedVersion, status: 'ARCHIVED' })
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
      const expectedVersion = await startingVersion(classroom);
      let archiveReceipt: request.Response | undefined;
      const noOverlap = scenario === 'never both eligible';
      const succeeds = scenario === 'template later archived';
      const version = templateVersion;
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
          archiveReceipt = await archive(classroom, expectedVersion).expect(
            201,
          );
          await setStatus('tasks', templateFilter, TaskStatus.Published);
          releaseClassroom.signal();
        }
        await waitForCheckpoint(
          templateRead.reached,
          pending,
          '75_TEMPLATE_READ',
        );
        if (noOverlap || succeeds) {
          const archived = await teacherAgent
            .post(`${templatePath}/archive`)
            .timeout(httpTimeout)
            .send({ expectedVersion: version })
            .expect(201);
          templateVersion = responseVersion(archived);
        }
        if (archiveReceipt) {
          await patch(classroom, {
            expectedVersion: responseVersion(archiveReceipt),
            status: ClassroomStatus.Active,
          }).expect(200);
        }
        if (scenario === 'classroom later archived')
          await archive(classroom, expectedVersion).expect(201);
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
        expect(response.body).toMatchObject({
          version: 0,
          task: { ...taskContent, status: 'PUBLISHED' },
        });
        expect(await storedClassroom(classroom._id)).toEqual({
          ...classroom,
          coordinationSeq: 1,
        });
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

  it('reuses the selected template through a real publication transaction retry', async () => {
    if (!app) throw new Error('CLASSROOM_LIFECYCLE_APP_REQUIRED');
    const classroom = await createClassroom('publish-retry', { __v: 8 });
    const initialVersion = templateVersion;
    const validate = jest.spyOn(
      app.get(AiContextReaderService),
      'validateForSave',
    );
    const change = async (description: string) => {
      const reply = await teacherAgent
        .patch(templatePath)
        .timeout(httpTimeout)
        .send({ description, expectedVersion: templateVersion })
        .expect(200);
      templateVersion = responseVersion(reply);
    };
    try {
      const { won, lost, conflictCode } = await race(
        classroom,
        'join',
        'publish',
        await startingVersion(classroom),
        undefined,
        async () => {
          expect(validate).toHaveBeenCalledTimes(1);
          await change('Changed after candidate selection');
        },
      );
      expect(conflictCode).toBe(112);
      expect([won.status, lost.status]).toEqual([201, 201]);
      // Exactly one validation per actual operation (publication and edit).
      expect(validate).toHaveBeenCalledTimes(2);
      expect(templateVersion).toBe(initialVersion + 1);
      expect(lost.body).toMatchObject({
        task: { ...taskContent, status: 'PUBLISHED' },
        version: 0,
      });
      const [instance] = await storedTasks(classroom._id);
      expect(instance.taskSnapshot).toEqual(taskContent);
      expect(instance).toMatchObject({
        _id: new Types.ObjectId((lost.body as ClassroomTaskResponseDto).id),
        __v: 0,
      });
      expect(await storedClassroom(classroom._id)).toEqual({
        ...classroom,
        coordinationSeq: 2,
      });
      expect(
        await readbackDatabase()
          .collection('tasks')
          .findOne({ _id: taskId }, databaseRead()),
      ).toMatchObject({
        __v: templateVersion,
        description: 'Changed after candidate selection',
      });
    } finally {
      validate.mockRestore();
      if (templateVersion !== initialVersion)
        await change(taskContent.description);
    }
  });

  it('commits only one of two overlapping publications of the same template', async () => {
    const classroom = await createClassroom('publish-vs-publish');
    const { won, lost, conflictCode } = await race(
      classroom,
      'publish',
      'publish',
      await startingVersion(classroom),
    );
    expect(conflictCode).toBe(112);
    expect([won.status, lost.status]).toEqual([201, 400]);
    expect(lost.body).toMatchObject({
      message: 'Task already published to classroom',
    });
    expect(won.body).toMatchObject({ version: 0, task: taskContent });
    expect(await storedTasks(classroom._id)).toMatchObject([
      {
        _id: new Types.ObjectId((won.body as ClassroomTaskResponseDto).id),
        __v: 0,
        taskId,
        taskSnapshot: taskContent,
      },
    ]);
    expect(await storedClassroom(classroom._id)).toEqual({
      ...classroom,
      coordinationSeq: 1,
    });
  });

  it('rolls back repeat publication and rejects deleting a classroom with a task in every status', async () => {
    const classroom = await createClassroom('duplicate-task');
    const expectedVersion = await startingVersion(classroom);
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
    let version = receipt.version;
    for (const status of ['ACTIVE', 'CLOSED', 'RECALLED']) {
      if (status !== 'ACTIVE') {
        const changed = await teacherAgent
          .patch(`${classroomPath(classroom)}/tasks/${receipt.id}/status`)
          .timeout(httpTimeout)
          .send({ status, expectedVersion: version })
          .expect(200);
        version = responseVersion(changed);
      }
      if (status === 'RECALLED') {
        const blocked = await publish(classroom).expect(400);
        expect(blocked.body).toMatchObject({
          message: 'Task already published to classroom',
        });
      }
      const beforeDelete = await storedTasks(classroom._id);
      expect(
        (await remove(classroom, expectedVersion).expect(409)).body,
      ).toMatchObject(classroomNotEmpty);
      expect(await storedClassroom(classroom._id)).toEqual(published);
      expect(await storedTasks(classroom._id)).toEqual(beforeDelete);
      expect(await storedTasks(classroom._id)).toMatchObject([
        {
          _id: new Types.ObjectId(receipt.id),
          status,
          __v: version,
          taskSnapshot: taskContent,
        },
      ]);
    }
  });
});

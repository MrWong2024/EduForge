import { runFixtureDeletesAndVerify } from './helpers/cleanup-fixture-rows';
import {
  readFixtureCounts,
  runFixtureSteps,
} from './helpers/run-fixture-steps';
import { deleteFixtureRows } from './helpers/delete-fixture-rows';
import {
  authTestEnvironment,
  assertAuthTestConnection,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { prepareAuthSessionIndexes } from './helpers/auth-session-indexes';
import {
  assertAuthTestWritesConfirmed,
  runAuthTestWrite,
} from './helpers/auth-test-writes';
import { createFixtureUser } from './helpers/create-fixture-user';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { type Connection, type Model, mongo, STATES, Types } from 'mongoose';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
  runClassroomReadSnapshot,
} from '../src/lib/classroom-task-transaction';
import { runMongoWriteCommand } from '../src/lib/mongo-command';
import { readMongoIndexes } from '../src/lib/mongo-index-cursor';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { AiFeedbackJobStatus } from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { Feedback } from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  Submission,
  SubmissionSchema,
} from '../src/modules/learning-tasks/schemas/submission.schema';
import { hashPassword } from '../src/modules/users/password.utils';
import { User, UserStatus } from '../src/modules/users/schemas/user.schema';

jest.setTimeout(60000);
const namespace = `submission-cooldown-${randomUUID()}`;
const teacherId = new Types.ObjectId();
const studentId = new Types.ObjectId();
const otherStudentId = new Types.ObjectId();
const studentIds = [studentId, otherStudentId];
const accounts = [
  {
    id: teacherId,
    email: `${namespace}.teacher@example.invalid`,
    role: 'teacher',
  },
  {
    id: studentId,
    email: `${namespace}.student@example.invalid`,
    role: 'student',
  },
  {
    id: otherStudentId,
    email: `${namespace}.other@example.invalid`,
    role: 'student',
  },
  {
    id: new Types.ObjectId(),
    email: `${namespace}.t2@example.invalid`,
    role: 'teacher',
  },
] satisfies {
  id: Types.ObjectId;
  email: string;
  role: User['roles'][number];
}[];
// Dedicated synthetic application credential, unrelated to real accounts.
const password = 'SubmissionCooldown123!';
const httpTimeout = { response: 10000, deadline: 15000 };
const positiveCooldownMs = 300000;
type Agent = ReturnType<typeof request.agent>;
type Row = {
  _id: Types.ObjectId;
  createdBy?: Types.ObjectId;
  teacherId?: Types.ObjectId;
  courseId?: Types.ObjectId;
  classroomId?: Types.ObjectId;
  taskId?: Types.ObjectId;
  classroomTaskId?: Types.ObjectId;
  submissionId?: Types.ObjectId;
  studentId?: Types.ObjectId;
  userId?: Types.ObjectId;
  email?: string;
  roles?: string[];
  status?: string;
  updatedAt?: Date;
};
type SubmissionRow = Row & {
  __v: number;
  classroomTaskId: Types.ObjectId;
  studentId: Types.ObjectId;
  taskId: Types.ObjectId;
  attemptNo: number;
  contentRevision: number;
  content: { codeText: string; language: string };
  createdAt: Date;
  submittedAt: Date;
  isLate: boolean;
  lateBySeconds: number;
};
type InstanceRow = Row & {
  __v: number;
  coordinationSeq?: number;
  createdAt: Date;
  dueAt?: Date;
};
type TaskWriter = {
  findOneAndUpdate(
    filter: mongo.Filter<mongo.Document>,
    update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
    options?: mongo.FindOneAndUpdateOptions,
  ): Promise<mongo.Document | null>;
};
type SubmissionResponse = {
  id: string;
  attemptNo: number;
  contentRevision: number;
  content: { codeText: string };
  submittedAt: string;
  aiFeedbackStatus: string;
};
type CooldownResponse = {
  statusCode: number;
  timestamp: string;
  path: string;
  code: string;
  message: string;
  cooldownMs: number;
  cooldownSeconds: number;
  retryAfterMs: number;
  retryAfterSeconds: number;
};
type Instance = {
  version: number;
  classroomId: string;
  classroomTaskId: string;
  taskId: string;
};
type DirectJob = {
  _id: Types.ObjectId;
  classroomTaskId: Types.ObjectId;
  submissionId: Types.ObjectId;
  taskId: Types.ObjectId;
  studentId: Types.ObjectId;
};
type IndexRow = {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
  partialFilterExpression?: unknown;
  [field: string]: unknown;
};

function checkpoint() {
  let signal!: () => void;
  const reached = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { reached, signal };
}

async function waitForWrite(
  reached: Promise<void>,
  http: Promise<request.Response>,
  label: string,
): Promise<void> {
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

describe('Classroom task submission cooldown and deletion (real HTTP and Mongo)', () => {
  let app: INestApplication<App> | undefined;
  let moduleFixture: TestingModule | undefined;
  let connection: Connection | undefined;
  let readbackConnection: Connection | undefined;
  let db: mongo.Db | undefined;
  let httpServer: Server | undefined;
  let config: ConfigService;
  let teacher: Agent;
  let student: Agent;
  let otherStudent: Agent;
  let otherTeacher: Agent;
  let classroomTaskModel: Model<ClassroomTask>;
  let transactionClassroomTaskModel: Model<ClassroomTask>;
  let transactionSubmissionModel: Model<Submission>;
  let courseId = '';
  let courseVersion: number;
  let mainClassroomId = '';
  let mainClassroomVersion: number;
  let otherClassroomId = '';
  const published = new Map<string, Instance>();
  let directJob: DirectJob | undefined;
  function database(): mongo.Db {
    if (!db) throw new Error('COOLDOWN_DATABASE_REQUIRED');
    return db;
  }
  function independentDatabase(): mongo.Db {
    if (!readbackConnection?.db)
      throw new Error('COOLDOWN_READBACK_CONNECTION_REQUIRED');
    return readbackConnection.db;
  }
  const rows = (
    name: string,
    filter: mongo.Filter<Row>,
    projection?: mongo.FindOptions['projection'],
  ) =>
    database()
      .collection<Row>(name)
      .find(filter, {
        projection,
        maxTimeMS: 5000,
        signal: AbortSignal.timeout(5000),
      })
      .sort({ _id: 1 })
      .toArray();
  const post = (agent: Agent, path: string, body: Record<string, unknown>) =>
    agent.post(path).timeout(httpTimeout).send(body);
  const instancePath = (instance: Instance) =>
    `/api/classrooms/${instance.classroomId}/tasks/${instance.classroomTaskId}`;
  const submissionPath = (instance: Instance) =>
    `${instancePath(instance)}/submissions`;
  const deletionPath = (instance: Instance) =>
    `${instancePath(instance)}?expectedVersion=${instance.version}`;
  const deletionReceipt = (instance: Instance) => ({
    ok: true,
    id: instance.classroomTaskId,
    version: instance.version,
  });
  const remove = (instance: Instance, agent = teacher) =>
    agent.delete(deletionPath(instance)).timeout(httpTimeout);
  const submit = (instance: Instance, codeText: string, agent = student) =>
    post(agent, submissionPath(instance), {
      expectedClassroomTaskVersion: instance.version,
      content: { codeText, language: 'typescript' },
    });
  const currentStudentView = async (instance: Instance): Promise<Instance> => {
    const response = await student
      .get(`${instancePath(instance)}/my-task-detail`)
      .timeout(httpTimeout)
      .expect(200);
    const { classroomTask } = response.body as {
      classroomTask: { id: string; version: number };
    };
    expect(classroomTask).toMatchObject({
      id: instance.classroomTaskId,
      classroomId: instance.classroomId,
      taskId: instance.taskId,
    });
    expect(classroomTask).not.toHaveProperty('coordinationSeq');
    expect(classroomTask).not.toHaveProperty('__v');
    return { ...instance, version: classroomTask.version };
  };
  const assertStaleSubmission = (
    response: request.Response,
    instance: Instance,
  ) => {
    const conflict = assertError(
      response,
      409,
      'RECORD_VERSION_CONFLICT',
      submissionPath(instance),
    );
    expect(conflict.message).toBe('记录版本不一致，请核对最新内容后再操作。');
  };
  const storedSubmissions = (
    instance: Instance,
    id: Types.ObjectId | null = studentId,
  ) =>
    independentDatabase()
      .collection<SubmissionRow>('submissions')
      .find(
        {
          classroomTaskId: new Types.ObjectId(instance.classroomTaskId),
          ...(id ? { studentId: id } : {}),
        },
        { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
      )
      .sort({ attemptNo: 1 })
      .toArray();
  const storedInstances = (instance: Instance) =>
    independentDatabase()
      .collection<InstanceRow>('classroomtasks')
      .find(
        { _id: new Types.ObjectId(instance.classroomTaskId) },
        { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
      )
      .toArray();
  async function freshParent(instance: Instance) {
    const parents = await storedInstances(instance);
    expect(parents).toHaveLength(1);
    const [parent] = parents;
    expect(parent).not.toHaveProperty('coordinationSeq');
    expect(parent.__v).toBe(0);
    expect(parent.createdAt).toBeInstanceOf(Date);
    expect(parent.updatedAt).toBeInstanceOf(Date);
    return parent;
  }
  async function stagedParent(
    id: Types.ObjectId,
    session?: mongo.ClientSession,
  ) {
    const txDb = transactionClassroomTaskModel.db.db;
    if (!txDb || !session?.inTransaction())
      throw new Error('MISSING_SUBMISSION_TRANSACTION');
    return txDb
      .collection<InstanceRow>('classroomtasks')
      .findOne(
        { _id: id },
        { session, maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
      );
  }
  async function noJobs(instance?: Instance): Promise<void> {
    expect(
      await independentDatabase()
        .collection('aifeedbackjobs')
        .countDocuments(
          instance
            ? { classroomTaskId: new Types.ObjectId(instance.classroomTaskId) }
            : { studentId: { $in: studentIds } },
          { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
        ),
    ).toBe(0);
  }
  async function overlap(
    instance: Instance,
    codes: readonly [string, string],
  ): Promise<request.Response[]> {
    return raceParentWrites(
      instance,
      () => submit(instance, codes[0]),
      () => submit(instance, codes[1]),
    );
  }
  async function raceParentWrites(
    instance: Instance,
    first: () => request.Test,
    second: () => request.Test,
  ): Promise<[request.Response, request.Response]> {
    const collection: {
      deleteOne: mongo.Collection['deleteOne'];
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = transactionClassroomTaskModel.collection;
    const deleteOne = collection.deleteOne.bind(
      collection,
    ) as typeof collection.deleteOne;
    const updateOne = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const targetId = new Types.ObjectId(instance.classroomTaskId);
    const holdingWrite = checkpoint();
    const releaseWrite = checkpoint();
    const writeConflict = checkpoint();
    let winnerSession: mongo.ClientSession | undefined;
    async function observeParentWrite<Result>(
      documentId: unknown,
      session: mongo.ClientSession | undefined,
      execute: () => Promise<Result>,
      wrote: (result: Result) => boolean,
    ): Promise<Result> {
      if (
        !(documentId instanceof Types.ObjectId) ||
        !documentId.equals(targetId)
      )
        return execute();
      if (!session?.inTransaction())
        throw new Error('PARENT_WRITE_WITHOUT_TRANSACTION');
      let result: Result;
      try {
        result = await execute();
      } catch (error: unknown) {
        if (
          winnerSession &&
          session !== winnerSession &&
          error instanceof mongo.MongoServerError &&
          error.code === 112
        )
          writeConflict.signal();
        throw error;
      }
      if (!winnerSession) {
        // Pause only after the real write succeeds, while its transaction owns the document.
        expect(wrote(result)).toBe(true);
        winnerSession = session;
        holdingWrite.signal();
        await releaseWrite.reached;
      }
      return result;
    }
    const deleteSpy = jest
      .spyOn(collection, 'deleteOne')
      .mockImplementation((filter, options) =>
        observeParentWrite(
          filter?._id,
          options?.session,
          () => deleteOne(filter, options),
          (result) => result.deletedCount === 1,
        ),
      );
    const updateSpy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation((filter, update, options) =>
        observeParentWrite(
          filter._id,
          options?.session,
          () => updateOne(filter, update, options),
          (result) => result !== null,
        ),
      );
    const requests: Promise<request.Response>[] = [];
    const send = (write: () => request.Test) => {
      const pending = write().then((response) => response);
      requests.push(pending);
      return pending;
    };
    try {
      const winner = send(first);
      await waitForWrite(holdingWrite.reached, winner, 'FIRST_PARENT_WRITE');
      const loser = send(second);
      await waitForWrite(
        writeConflict.reached,
        loser,
        'MONGO_PARENT_WRITE_CONFLICT',
      );
      releaseWrite.signal();
      return await Promise.all([winner, loser]);
    } finally {
      releaseWrite.signal();
      try {
        await Promise.allSettled(requests);
      } finally {
        deleteSpy.mockRestore();
        updateSpy.mockRestore();
      }
    }
  }
  function assertSuccess(
    response: request.Response,
    codeText: string,
    stored: SubmissionRow[],
    lateDueAt?: Date,
  ): void {
    expect(response.status).toBe(201);
    const body = response.body as SubmissionResponse;
    const row = stored.find((value) => value._id.toHexString() === body.id);
    if (!row) throw new Error('COOLDOWN_COMMITTED_SUBMISSION_MISSING');
    expect(body).toMatchObject({
      status: 'SUBMITTED',
      version: 0,
      lastEditedAt: null,
      lastEditIsLate: null,
    });
    expect(row.__v).toBe(0);
    for (const field of ['__v', 'taskSnapshot', 'aiContextRefs'])
      expect(body).not.toHaveProperty(field);
    for (const field of [
      'expectedClassroomTaskVersion',
      'classroomTaskVersion',
      'version',
    ])
      expect(row).not.toHaveProperty(field);
    expect(body.attemptNo).toBe(row.attemptNo);
    expect(body.contentRevision).toBe(0);
    expect(row.contentRevision).toBe(0);
    expect(body.content.codeText).toBe(codeText);
    expect(row.content.codeText).toBe(codeText);
    expect(body.submittedAt).toBe(row.submittedAt.toISOString());
    expect(body.aiFeedbackStatus).toBe('NOT_REQUESTED');
    expect(body).not.toHaveProperty('coordinationSeq');
    expect(row).not.toHaveProperty('reviewStartedAt');
    expect(row.isLate).toBe(lateDueAt !== undefined);
    expect(row.lateBySeconds).toBe(
      lateDueAt
        ? Math.floor((row.submittedAt.getTime() - lateDueAt.getTime()) / 1000)
        : 0,
    );
    expect(body).toMatchObject({
      taskId: row.taskId.toHexString(),
      classroomTaskId: row.classroomTaskId.toHexString(),
      studentId: row.studentId.toHexString(),
      isLate: row.isLate,
      lateBySeconds: row.lateBySeconds,
      reviewStartedAt: null,
      editing: { canEdit: true },
    });
  }
  function assertError(
    response: request.Response,
    status: number,
    code: string,
    path: string,
    extra: string[] = [],
  ): Record<string, unknown> {
    expect(response.status).toBe(status);
    const body = response.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['statusCode', 'timestamp', 'path', 'message', 'code', ...extra].sort(),
    );
    expect(body.statusCode).toBe(status);
    expect(body.code).toBe(code);
    expect(body.path).toBe(path);
    expect(typeof body.timestamp).toBe('string');
    expect(typeof body.message).toBe('string');
    return body;
  }
  function assertCooldown(
    response: request.Response,
    instance: Instance,
  ): void {
    const body = assertError(
      response,
      429,
      'SUBMISSION_COOLDOWN_ACTIVE',
      submissionPath(instance),
      ['cooldownMs', 'cooldownSeconds', 'retryAfterMs', 'retryAfterSeconds'],
    ) as CooldownResponse;
    for (const key of [
      'cooldownMs',
      'cooldownSeconds',
      'retryAfterMs',
      'retryAfterSeconds',
    ] as const) {
      expect(Number.isSafeInteger(body[key])).toBe(true);
      expect(body[key]).toBeGreaterThan(0);
    }
    expect(body.cooldownMs).toBe(positiveCooldownMs);
    expect(body.retryAfterMs).toBeLessThanOrEqual(body.cooldownMs);
    expect(body.cooldownSeconds).toBe(Math.ceil(body.cooldownMs / 1000));
    expect(body.retryAfterSeconds).toBe(Math.ceil(body.retryAfterMs / 1000));
    expect(body.message).toBe(
      `提交过于频繁。当前设置的提交冷却时间为 ${body.cooldownSeconds} 秒，请约 ${body.retryAfterSeconds} 秒后再试。`,
    );
  }
  function logReadings(
    stage: string,
    responses: request.Response[],
    stored: SubmissionRow[],
  ): void {
    console.info(
      JSON.stringify({
        stage,
        statuses: responses.map(({ status }) => status),
        documents: stored.length,
        attempts: stored.map(({ attemptNo }) => attemptNo),
        errors: responses
          .filter(({ status }) => status !== 201)
          .map((response) => {
            const body = response.body as Partial<CooldownResponse>;
            return {
              status: response.status,
              code: body.code,
              message: body.message,
              cooldownMs: body.cooldownMs,
              cooldownSeconds: body.cooldownSeconds,
              retryAfterMs: body.retryAfterMs,
              retryAfterSeconds: body.retryAfterSeconds,
            };
          }),
      }),
    );
  }
  async function createTemplate(key: string) {
    const response = await post(teacher, '/api/learning-tasks/tasks', {
      title: `${namespace}-${key}`,
      description: 'Submission cooldown fixture.',
      knowledgeModule: 'submission-cooldown',
      status: 'DRAFT',
    }).expect(201);
    const { id, version } = response.body as { id: string; version: number };
    expect(Types.ObjectId.isValid(id)).toBe(true);
    const result = await post(
      teacher,
      `/api/learning-tasks/tasks/${id}/publish`,
      { expectedVersion: version },
    ).expect(201);
    return { id, version: (result.body as { version: number }).version };
  }
  async function publish(
    {
      id: taskId,
      version: expectedTaskVersion,
    }: { id: string; version: number },
    classroomId = mainClassroomId,
    extra: Record<string, unknown> = {},
  ): Promise<Instance> {
    const response = await post(
      teacher,
      `/api/classrooms/${classroomId}/tasks`,
      { taskId, expectedTaskVersion, ...extra },
    ).expect(201);
    const { id: classroomTaskId, version } = response.body as {
      id: string;
      version: number;
    };
    expect(version).toBe(0);
    expect(Types.ObjectId.isValid(classroomTaskId)).toBe(true);
    const instance = { taskId, classroomId, classroomTaskId, version };
    published.set(classroomTaskId, instance);
    return instance;
  }
  const freshInstance = async (key: string) =>
    publish(await createTemplate(key));
  async function prepareSubmissionIndex(): Promise<void> {
    const key = { classroomTaskId: 1, studentId: 1, attemptNo: 1 } as const;
    const partialFilterExpression = { classroomTaskId: { $type: 'objectId' } };
    const indexName = 'classroomTaskId_1_studentId_1_attemptNo_1';
    const definition = SubmissionSchema.indexes().find(([actual]) =>
      isDeepStrictEqual(Object.entries(actual), Object.entries(key)),
    );
    if (
      !definition ||
      definition[1].unique !== true ||
      !isDeepStrictEqual(
        definition[1].partialFilterExpression,
        partialFilterExpression,
      )
    )
      throw new Error('COOLDOWN_SUBMISSION_SCHEMA_INDEX_MISMATCH');
    async function readIndex(): Promise<IndexRow | undefined> {
      let indexes: IndexRow[];
      try {
        indexes = (await readMongoIndexes(
          database(),
          'submissions',
          5000,
          true,
        )) as IndexRow[];
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 26
        )
          return undefined;
        throw new Error('COOLDOWN_SUBMISSION_INDEX_READ_FAILED', {
          cause: error,
        });
      }
      if (
        indexes.some(
          (index) =>
            'buildUUID' in index ||
            'indexBuildInfo' in index ||
            index.ready === false,
        )
      )
        throw new Error('COOLDOWN_INDEX_BUILD_IN_PROGRESS');
      const candidates = indexes.filter(
        (index) =>
          index.name === indexName ||
          isDeepStrictEqual(
            Object.keys(index.key).sort(),
            Object.keys(key).sort(),
          ),
      );
      if (candidates.length === 0) return undefined;
      const index = candidates[0];
      const objectIdPartial =
        isDeepStrictEqual(index.partialFilterExpression, {
          classroomTaskId: { $type: 'objectId' },
        }) ||
        isDeepStrictEqual(index.partialFilterExpression, {
          classroomTaskId: { $type: 7 },
        });
      if (
        candidates.length !== 1 ||
        !isDeepStrictEqual(Object.entries(index.key), Object.entries(key)) ||
        index.unique !== true ||
        !objectIdPartial ||
        index.sparse === true ||
        index.hidden === true ||
        index.expireAfterSeconds !== undefined ||
        index.collation !== undefined
      )
        throw new Error('COOLDOWN_SUBMISSION_INDEX_CONFLICT');
      return index;
    }
    let created = false;
    if (!(await readIndex())) {
      for (const entry of await database()
        .listCollections(
          {},
          { nameOnly: true, signal: AbortSignal.timeout(10000) },
        )
        .toArray()) {
        if (
          entry.type === 'collection' &&
          (await database()
            .collection(entry.name)
            .countDocuments(
              {},
              { limit: 1, maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
            ))
        )
          throw new Error(
            'COOLDOWN_INDEX_PREPARATION_REQUIRES_EMPTY_TEST_COLLECTIONS',
          );
      }
      if (!(await readIndex())) {
        try {
          await runMongoWriteCommand(
            database(),
            {
              createIndexes: 'submissions',
              indexes: [
                { key, name: indexName, unique: true, partialFilterExpression },
              ],
            },
            10000,
          );
        } catch (error) {
          const verification = await readIndex().then(
            (index) => (index ? 'PRESENT' : 'MISSING'),
            () => 'UNKNOWN',
          );
          throw new Error(`COOLDOWN_INDEX_CREATE_UNCONFIRMED_${verification}`, {
            cause: error,
          });
        }
        created = true;
      }
    }
    const actual = await readIndex();
    if (!actual) throw new Error('COOLDOWN_SUBMISSION_INDEX_MISSING');
    console.info(
      JSON.stringify({
        stage: 'submission-index',
        created,
        name: actual.name,
        key: Object.entries(actual.key),
        unique: actual.unique,
        objectIdPartial: true,
      }),
    );
  }
  beforeAll(async () => {
    console.info(
      `Cooldown fixture: ${namespace}; user IDs: ${accounts.map(({ id }) => id.toHexString()).join(',')}`,
    );
    await prepareAuthSessionIndexes();
    connection = await openAuthTestConnection({ budgetModelReads: true });
    db = connection.db;
    if (!db) throw new Error('COOLDOWN_DATABASE_REQUIRED');
    await prepareSubmissionIndex();
    moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    await assertAuthTestConnection(app.get<Connection>(getConnectionToken()));
    config = app.get(ConfigService);
    classroomTaskModel = app.get<Model<ClassroomTask>>(
      getModelToken(ClassroomTask.name),
    );
    const transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    await assertAuthTestConnection(transactionConnection);
    transactionClassroomTaskModel = getClassroomTaskTransactionModel(
      transactionConnection,
      classroomTaskModel,
    );
    transactionSubmissionModel = getClassroomTaskTransactionModel(
      transactionConnection,
      app.get<Model<Submission>>(getModelToken(Submission.name)),
    );
    await runClassroomReadSnapshot(transactionConnection, (snapshot) =>
      transactionClassroomTaskModel
        .exists({ _id: new Types.ObjectId() })
        .session(snapshot.session)
        .setOptions(snapshot.readOptions())
        .exec(),
    );
    readbackConnection = await openAuthTestConnection();
    expect(readbackConnection.getClient()).not.toBe(connection.getClient());
    expect(readbackConnection.getClient()).not.toBe(
      transactionConnection.getClient(),
    );
    const users = app.get<Model<User>>(getModelToken(User.name));
    const passwordHash = await hashPassword(password);
    for (const account of accounts)
      await createFixtureUser(users, {
        _id: account.id,
        email: account.email,
        roles: [account.role],
        status: UserStatus.Active,
        passwordHash,
        credentialVersion: 0,
        passwordResetRequestedAt: null,
      });
    httpServer = app.getHttpServer() as Server;
    teacher = request.agent(httpServer);
    student = request.agent(httpServer);
    otherStudent = request.agent(httpServer);
    otherTeacher = request.agent(httpServer);
    for (const [index, agent] of [
      teacher,
      student,
      otherStudent,
      otherTeacher,
    ].entries())
      await post(agent, '/api/auth/login', {
        email: accounts[index].email,
        password,
      }).expect(201);
    const createdCourse = await post(teacher, '/api/courses', {
      code: namespace,
      name: namespace,
      term: 'current',
    }).expect(201);
    courseId = (createdCourse.body as { id: string }).id;
    courseVersion = (createdCourse.body as { version: number }).version;
    expect(courseVersion).toBe(0);
    expect(Types.ObjectId.isValid(courseId)).toBe(true);
    for (const key of ['main', 'other']) {
      const response = await post(teacher, '/api/classrooms', {
        courseId,
        name: `${namespace}-${key}`,
      }).expect(201);
      const classroom = response.body as {
        id: string;
        joinCode: string;
        version: number;
      };
      expect(Types.ObjectId.isValid(classroom.id)).toBe(true);
      expect(classroom.version).toBe(0);
      if (key === 'main') {
        mainClassroomId = classroom.id;
        mainClassroomVersion = classroom.version;
      } else otherClassroomId = classroom.id;
      await post(student, '/api/classrooms/join', {
        joinCode: classroom.joinCode,
      }).expect(201);
      if (key === 'main')
        await post(otherStudent, '/api/classrooms/join', {
          joinCode: classroom.joinCode,
        }).expect(201);
    }
    const memberships = await rows('enrollments', {
      userId: { $in: studentIds },
    });
    expect(memberships).toHaveLength(3);
    expect(memberships.every(({ status }) => status === 'ACTIVE')).toBe(true);
  });

  beforeEach(() => {
    if (db) assertAuthTestWritesConfirmed(db);
  });

  afterAll(async () => {
    const cleanup = async () => {
      if (connection && db) {
        await assertAuthTestConnection(connection);
        const userIds = accounts.map(({ id }) => id);
        const userFilter = {
          $or: [
            { _id: { $in: userIds } },
            { email: { $in: accounts.map(({ email }) => email) } },
          ],
        };
        const userRows = await rows('users', userFilter, {
          _id: 1,
          email: 1,
          roles: 1,
        });
        if (
          userRows.some(
            (row) =>
              !accounts.some(
                (account) =>
                  account.id.equals(row._id) &&
                  account.email === row.email &&
                  row.roles?.length === 1 &&
                  row.roles[0] === account.role,
              ),
          )
        )
          throw new Error('COOLDOWN_USER_OWNERSHIP_MISMATCH');
        const courses = await rows('courses', { createdBy: teacherId });
        const classrooms = await rows('classrooms', { teacherId });
        const tasks = await rows('tasks', { createdBy: teacherId });
        const courseIds = courses.map(({ _id }) => _id);
        const classroomIds = classrooms.map(({ _id }) => _id);
        const taskIds = tasks.map(({ _id }) => _id);
        if (
          classrooms.some(
            (row) => !courseIds.some((id) => id.equals(row.courseId)),
          )
        )
          throw new Error('COOLDOWN_CLASSROOM_OWNERSHIP_MISMATCH');
        const taskFilter = {
          $or: [
            { createdBy: teacherId },
            { classroomId: { $in: classroomIds } },
            { taskId: { $in: taskIds } },
          ],
        };
        const instances = await rows('classroomtasks', taskFilter);
        if (
          instances.some(
            (row) =>
              !row.createdBy?.equals(teacherId) ||
              !classroomIds.some((id) => id.equals(row.classroomId)) ||
              !taskIds.some((id) => id.equals(row.taskId)),
          )
        )
          throw new Error('COOLDOWN_INSTANCE_OWNERSHIP_MISMATCH');
        const instanceIds = [
          ...instances.map(({ _id }) => _id),
          ...Array.from(published.keys(), (id) => new Types.ObjectId(id)),
        ];
        const submissionFilter = {
          $or: [
            { studentId: { $in: studentIds } },
            { classroomTaskId: { $in: instanceIds } },
            { taskId: { $in: taskIds } },
          ],
        };
        const submissions = await rows('submissions', submissionFilter);
        if (
          submissions.some((row) => {
            const instance = published.get(
              row.classroomTaskId?.toHexString() ?? '',
            );
            const ownedInstance =
              (instance && row.taskId?.equals(instance.taskId)) ||
              instances.some(
                (stored) =>
                  stored._id.equals(row.classroomTaskId) &&
                  stored.taskId?.equals(row.taskId),
              );
            return (
              !studentIds.some((id) => id.equals(row.studentId)) ||
              !ownedInstance
            );
          })
        )
          throw new Error('COOLDOWN_SUBMISSION_OWNERSHIP_MISMATCH');
        const submissionIds = submissions.map(({ _id }) => _id);
        const jobFilter = {
          $or: [
            { studentId: { $in: studentIds } },
            { submissionId: { $in: submissionIds } },
            { classroomTaskId: { $in: instanceIds } },
          ],
        };
        const jobs = await rows('aifeedbackjobs', jobFilter, {
          _id: 1,
          studentId: 1,
          submissionId: 1,
          classroomTaskId: 1,
          taskId: 1,
        });
        if (
          jobs.some(
            (row) =>
              !(directJob && isDeepStrictEqual(row, directJob)) &&
              (!studentIds.some((id) => id.equals(row.studentId)) ||
                !submissions.some(
                  (submission) =>
                    submission._id.equals(row.submissionId) &&
                    submission.classroomTaskId?.equals(row.classroomTaskId) &&
                    submission.taskId?.equals(row.taskId),
                )),
          )
        )
          throw new Error('COOLDOWN_JOB_OWNERSHIP_MISMATCH');
        const feedbackFilter = { submissionId: { $in: submissionIds } };
        const feedback = await rows('feedbacks', feedbackFilter, {
          _id: 1,
          submissionId: 1,
        });
        const enrollmentFilter = {
          $or: [
            { userId: { $in: studentIds } },
            { classroomId: { $in: classroomIds } },
          ],
        };
        const memberships = await rows('enrollments', enrollmentFilter);
        if (
          memberships.some(
            (row) =>
              !studentIds.some((id) => id.equals(row.userId)) ||
              !classroomIds.some((id) => id.equals(row.classroomId)),
          )
        )
          throw new Error('COOLDOWN_ENROLLMENT_OWNERSHIP_MISMATCH');
        const resets = await rows(
          'passwordresettokens',
          { userId: { $in: userIds } },
          { _id: 1, userId: 1, email: 1 },
        );
        if (
          resets.some(
            (row) =>
              !accounts.some(
                (account) =>
                  account.id.equals(row.userId) && account.email === row.email,
              ),
          )
        )
          throw new Error('COOLDOWN_RESET_OWNERSHIP_MISMATCH');
        // All discoveries above are restricted to registered users and verified
        // ownership links, including records whose create response was lost.
        const writer = db;
        const deletions: Record<string, () => unknown> = {};
        for (const row of feedback) {
          deletions['feedbacks ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'feedbacks', {
              _id: row._id,
              submissionId: row.submissionId,
            });
        }
        for (const row of jobs) {
          deletions['aifeedbackjobs ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'aifeedbackjobs', {
              _id: row._id,
              studentId: row.studentId,
            });
        }
        for (const row of submissions) {
          deletions['submissions ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'submissions', {
              _id: row._id,
              studentId: row.studentId,
              classroomTaskId: row.classroomTaskId,
            });
        }
        for (const row of instances) {
          deletions['classroomtasks ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'classroomtasks', {
              _id: row._id,
              createdBy: teacherId,
              classroomId: row.classroomId,
              taskId: row.taskId,
            });
        }
        for (const row of tasks) {
          deletions['tasks ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'tasks', {
              _id: row._id,
              createdBy: teacherId,
            });
        }
        for (const row of memberships) {
          deletions['enrollments ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'enrollments', {
              _id: row._id,
              userId: row.userId,
              classroomId: row.classroomId,
            });
        }
        for (const row of classrooms) {
          deletions['classrooms ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'classrooms', {
              _id: row._id,
              teacherId,
              courseId: row.courseId,
            });
        }
        for (const row of courses) {
          deletions['courses ' + row._id.toHexString()] = () =>
            deleteFixtureRows(writer, 'courses', {
              _id: row._id,
              createdBy: teacherId,
            });
        }
        deletions.sessions = () =>
          deleteFixtureRows(
            writer,
            'sessions',
            { userId: { $in: userIds } },
            0,
          );
        for (const account of accounts) {
          deletions['password reset ' + account.id.toHexString()] = () =>
            deleteFixtureRows(
              writer,
              'passwordresettokens',
              { userId: account.id, email: account.email },
              0,
            );
          deletions['user ' + account.id.toHexString()] = () =>
            deleteFixtureRows(writer, 'users', {
              _id: account.id,
              email: account.email,
              roles: [account.role],
            });
        }
        const readback = readbackConnection?.db;
        if (!readback)
          throw new Error(
            'Cooldown independent cleanup readback is unavailable',
          );
        await runFixtureDeletesAndVerify(writer, deletions, async (deleted) => {
          const residual = await readFixtureCounts(
            {
              feedbacks: ['feedbacks', feedbackFilter] as const,
              aifeedbackjobs: ['aifeedbackjobs', jobFilter] as const,
              submissions: ['submissions', submissionFilter] as const,
              classroomtasks: ['classroomtasks', taskFilter] as const,
              tasks: ['tasks', { createdBy: teacherId }] as const,
              enrollments: ['enrollments', enrollmentFilter] as const,
              classrooms: ['classrooms', { teacherId }] as const,
              courses: ['courses', { createdBy: teacherId }] as const,
              sessions: ['sessions', { userId: { $in: userIds } }] as const,
              passwordresettokens: [
                'passwordresettokens',
                { userId: { $in: userIds } },
              ] as const,
              users: ['users', userFilter] as const,
            },
            ([collection, filter]) =>
              readback.collection(collection).countDocuments(filter, {
                readPreference: 'primary',
                maxTimeMS: 5000,
                signal: AbortSignal.timeout(5000),
              }),
          );
          console.info('Cooldown fixture scoped residual', residual);
          if (deleted)
            expect(Object.values(residual)).toEqual(Array<number>(11).fill(0));
        });
      }
    };
    try {
      await runFixtureSteps(
        {
          cleanup,
          closeApp: () => (app ? app.close() : moduleFixture?.close()),
          closeFixtureConnection: async () => {
            if (connection && connection.readyState !== STATES.disconnected)
              await connection.close();
            if (connection)
              expect(connection.readyState).toBe(STATES.disconnected);
          },
          closeIndependent: async () => {
            await readbackConnection?.close();
            if (readbackConnection)
              expect(readbackConnection.readyState).toBe(STATES.disconnected);
          },
          verifyClosed: () => {
            if (httpServer) expect(httpServer.listening).toBe(false);
            console.info(
              'Cooldown cleanup: Mongo disconnected; HTTP server closed or not started.',
            );
          },
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('allows exactly one normal overlapping submission during a positive cooldown', async () => {
    expect(config.get<number>('LEARNING_TASK_SUBMISSION_COOLDOWN_MS')).toBe(
      positiveCooldownMs,
    );
    const instance = await freshInstance('positive-overlap');
    const parent = await freshParent(instance);
    const codes = ['const positiveA = 1;', 'const positiveB = 2;'] as const;
    const responses = await overlap(instance, codes);
    const stored = await storedSubmissions(instance);
    logReadings('positive-overlap', responses, stored);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 429]);
    expect(stored).toHaveLength(1);
    expect(stored[0].attemptNo).toBe(1);
    expect(await storedInstances(instance)).toStrictEqual([
      { ...parent, coordinationSeq: 1 },
    ]);
    responses.forEach((response, index) => {
      if (response.status === 201)
        assertSuccess(response, codes[index], stored);
      else assertCooldown(response, instance);
    });
    await noJobs();
  });
  it('keeps sequential rejection and allocates attempt 2 after the existing fixture is outside the window', async () => {
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', positiveCooldownMs);
    const publishedInstance = await freshInstance('sequential');
    const parent = await freshParent(publishedInstance);
    const ownedInstance = {
      _id: parent._id,
      createdBy: teacherId,
      __v: 0,
    };
    expect(
      await runAuthTestWrite(
        database(),
        {
          update: 'classroomtasks',
          updates: [
            { q: ownedInstance, u: { $set: { __v: 7 } }, multi: false },
          ],
        },
        { collection: 'classroomtasks', filter: { _id: parent._id } },
        5000,
      ),
    ).toMatchObject({ n: 1, nModified: 1 });
    const original = { ...parent, __v: 7 };
    const instance = await currentStudentView(publishedInstance);
    expect(instance.version).toBe(7);
    expect(await storedInstances(instance)).toStrictEqual([original]);
    const first = await submit(instance, 'const sequentialFirst = 1;');
    const firstRows = await storedSubmissions(instance);
    assertSuccess(first, 'const sequentialFirst = 1;', firstRows);
    expect(firstRows.map(({ attemptNo }) => attemptNo)).toEqual([1]);
    const once = { ...original, coordinationSeq: 1 };
    expect(await storedInstances(instance)).toStrictEqual([once]);
    const detail = await teacher
      .get(instancePath(instance))
      .timeout(httpTimeout)
      .expect(200);
    expect(detail.body).toMatchObject({ id: instance.classroomTaskId });
    expect(detail.body).not.toHaveProperty('coordinationSeq');
    await teacher
      .patch(instancePath(instance))
      .timeout(httpTimeout)
      .send({
        expectedVersion: (detail.body as { version: number }).version,
        allowLate: false,
        coordinationSeq: 9,
      })
      .expect(400);
    const rejected = await submit(instance, 'const sequentialRejected = 2;');
    const rejectedRows = await storedSubmissions(instance);
    logReadings('sequential-rejection', [rejected], rejectedRows);
    expect(rejectedRows).toEqual(firstRows);
    assertCooldown(rejected, instance);
    expect(await storedInstances(instance)).toStrictEqual([once]);
    // Preserve the prior test's passage-of-window fixture adjustment, limited to
    // this exact committed record, without a five-minute sleep or a global clock.
    const ownedSubmission = {
      _id: firstRows[0]._id,
      classroomTaskId: new Types.ObjectId(instance.classroomTaskId),
      studentId,
    };
    const agedSubmittedAt = new Date(Date.now() - positiveCooldownMs - 1000);
    const aged = await runAuthTestWrite(
      database(),
      {
        update: 'submissions',
        updates: [
          {
            q: ownedSubmission,
            u: {
              $set: {
                submittedAt: agedSubmittedAt,
              },
            },
            multi: false,
          },
        ],
      },
      { collection: 'submissions', filter: ownedSubmission },
      5000,
    );
    expect(aged).toMatchObject({ n: 1 });
    const next = await submit(instance, 'const sequentialAfterWindow = 3;');
    const stored = await storedSubmissions(instance);
    logReadings('after-window', [next], stored);
    expect(stored.map(({ attemptNo }) => attemptNo)).toEqual([1, 2]);
    expect(stored[0]).toMatchObject({
      submittedAt: agedSubmittedAt,
      createdAt: firstRows[0].createdAt,
    });
    expect(
      stored[0].createdAt.getTime() - agedSubmittedAt.getTime(),
    ).toBeGreaterThan(positiveCooldownMs);
    assertSuccess(next, 'const sequentialAfterWindow = 3;', stored);
    expect(await storedInstances(instance)).toStrictEqual([
      { ...original, coordinationSeq: 2 },
    ]);
    await noJobs();
  });

  it('rejects corrupt submittedAt when cooldown consumes it, and skips it for deadline rejection and zero cooldown', async () => {
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', positiveCooldownMs);
    const instance = await freshInstance('corrupt-submitted-at');
    const firstCode = 'const cooldownInvalidFixture = 1;';
    const parent = await freshParent(instance);
    const first = await submit(instance, firstCode);
    const initial = await storedSubmissions(instance);
    assertSuccess(first, firstCode, initial);
    const owned = {
      _id: initial[0]._id,
      classroomTaskId: new Types.ObjectId(instance.classroomTaskId),
      studentId,
    };
    const altered = await runAuthTestWrite(
      database(),
      {
        update: 'submissions',
        updates: [
          { q: owned, u: { $set: { submittedAt: null } }, multi: false },
        ],
      },
      { collection: 'submissions', filter: owned },
      5000,
    );
    expect(altered).toMatchObject({ n: 1 });
    const corrupted = await storedSubmissions(instance);
    expect(corrupted).toEqual([{ ...initial[0], submittedAt: null }]);
    const denied = await submit(instance, 'const cooldownMustReject = 2;');
    expect(denied.status).toBe(500);
    expect(denied.body).toMatchObject({
      statusCode: 500,
      message: 'Internal server error',
    });
    expect(denied.body).not.toHaveProperty('code');
    expect(await storedInstances(instance)).toStrictEqual([
      { ...parent, coordinationSeq: 1 },
    ]);
    expect(await storedSubmissions(instance)).toEqual(corrupted);

    const deadline = await teacher
      .patch(instancePath(instance))
      .send({
        expectedVersion: instance.version,
        dueAt: new Date(Date.now() - 10000),
        allowLate: false,
      })
      .expect(200);
    const past = {
      ...instance,
      version: (deadline.body as { version: number }).version,
    };
    expect(past.version).toBe(instance.version + 1);
    assertError(
      await submit(past, 'const deadlineMustReject = 3;'),
      403,
      'LATE_SUBMISSION_NOT_ALLOWED',
      submissionPath(instance),
    );
    expect(await storedSubmissions(instance)).toEqual(corrupted);

    const cleared = await teacher
      .patch(instancePath(instance))
      .send({
        expectedVersion: past.version,
        dueAt: null,
      })
      .expect(200);
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
    try {
      const current = {
        ...instance,
        version: (cleared.body as { version: number }).version,
      };
      expect(current.version).toBe(instance.version + 2);
      const accepted = await submit(current, 'const skipsCooldown = 4;');
      const stored = await storedSubmissions(instance);
      expect(stored).toHaveLength(2);
      expect(stored[0]).toEqual(corrupted[0]);
      assertSuccess(accepted, 'const skipsCooldown = 4;', stored);
    } finally {
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', positiveCooldownMs);
    }
    await noJobs();
  });

  it.each([false, true])(
    '67 creates attempt 2 only when cooldown and classroom eligibility coexisted (admitted: %s)',
    async (admitted) => {
      const label = `${namespace}-67-${admitted}`;
      const createdCourse = await post(teacher, '/api/courses', {
        code: label,
        name: label,
        term: 'current',
      }).expect(201);
      const createdClassroom = await post(teacher, '/api/classrooms', {
        courseId: (createdCourse.body as { id: string }).id,
        name: label,
      }).expect(201);
      const classroom = createdClassroom.body as {
        id: string;
        joinCode: string;
        version: number;
      };
      await post(student, '/api/classrooms/join', {
        joinCode: classroom.joinCode,
      }).expect(201);
      const target = await publish(
        await createTemplate(`67-${admitted}`),
        classroom.id,
      );
      const parent = await freshParent(target);
      await submit(target, 'const initialAttempt = 1;').expect(201);
      const db = readbackConnection?.db;
      if (!db) throw new Error('67 independent readback missing');
      const targetId = new Types.ObjectId(target.classroomTaskId);
      const read = () =>
        db
          .collection<SubmissionRow>('submissions')
          .find(
            { classroomTaskId: targetId, studentId },
            {
              readPreference: 'primary',
              maxTimeMS: 5000,
              signal: AbortSignal.timeout(5000),
            },
          )
          .sort({ attemptNo: 1 })
          .toArray();
      const [first] = await read();
      expect(first?.attemptNo).toBe(1);
      const cooldownEnds = first.submittedAt.getTime() + positiveCooldownMs;
      const reached = checkpoint();
      const released = checkpoint();
      let held = false;
      async function hold() {
        if (held) return;
        held = true;
        reached.signal();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            released.reached,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('67 barrier timed out')),
                7000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const tasks: {
        findOneAndUpdate(
          filter: mongo.Filter<mongo.Document>,
          update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
          options?: mongo.FindOneAndUpdateOptions,
        ): Promise<mongo.Document | null>;
      } = transactionClassroomTaskModel.collection;
      const submissions: { insertOne: mongo.Collection['insertOne'] } =
        transactionSubmissionModel.collection;
      const taskWrite = tasks.findOneAndUpdate.bind(
        tasks,
      ) as typeof tasks.findOneAndUpdate;
      const insert = submissions.insertOne.bind(
        submissions,
      ) as typeof submissions.insertOne;
      const taskSpy = admitted
        ? undefined
        : jest
            .spyOn(tasks, 'findOneAndUpdate')
            .mockImplementation(async (filter, update, options) => {
              const result = await taskWrite(filter, update, options);
              if (
                options?.session &&
                filter._id instanceof Types.ObjectId &&
                targetId.equals(filter._id)
              )
                await hold();
              return result;
            });
      const insertSpy = !admitted
        ? undefined
        : jest
            .spyOn(submissions, 'insertOne')
            .mockImplementation(async (document, options) => {
              if (
                options?.session &&
                document.classroomTaskId instanceof Types.ObjectId &&
                targetId.equals(document.classroomTaskId)
              )
                await hold();
              return insert(document, options);
            });
      jest.useFakeTimers({
        now: cooldownEnds + (admitted ? 0 : -1000),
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
      const pending = submit(target, 'const secondAttempt = 2;').then(
        (result) => result,
      );
      let response: request.Response;
      try {
        await waitForWrite(reached.reached, pending, '67_ADMISSION');
        const archived = await post(
          teacher,
          `/api/classrooms/${classroom.id}/archive`,
          { expectedVersion: classroom.version },
        ).expect(201);
        expect(archived.body).toMatchObject({
          id: classroom.id,
          status: 'ARCHIVED',
          version: classroom.version + 1,
        });
        jest.setSystemTime(cooldownEnds + 1000);
        released.signal();
        response = await pending;
      } finally {
        released.signal();
        await Promise.allSettled([pending]);
        taskSpy?.mockRestore();
        insertSpy?.mockRestore();
        jest.useRealTimers();
      }
      const attempts = (await read()).map(({ attemptNo }) => attemptNo);
      expect(response.status).toBe(admitted ? 201 : 409);
      expect(attempts).toEqual(admitted ? [1, 2] : [1]);
      expect(await storedInstances(target)).toStrictEqual([
        { ...parent, coordinationSeq: admitted ? 2 : 1 },
      ]);
      console.info('67 cooldown and archive ordering', {
        admitted,
        status: response.status,
        attempts,
      });
      await noJobs();
    },
  );

  it('matches the original version again when a crossed deadline forces another transaction snapshot', async () => {
    const now = Date.now();
    const dueAt = new Date(now + 1000);
    const target = await publish(
      await createTemplate('deadline-readmission'),
      mainClassroomId,
      { dueAt: dueAt.toISOString() },
    );
    const view = await currentStudentView(target);
    const before = await freshParent(target);
    const tasks: TaskWriter = transactionClassroomTaskModel.collection;
    const write = tasks.findOneAndUpdate.bind(
      tasks,
    ) as typeof tasks.findOneAndUpdate;
    const waiting = checkpoint();
    const release = checkpoint();
    const coordinated: boolean[] = [];
    const spy = jest
      .spyOn(tasks, 'findOneAndUpdate')
      .mockImplementation(async (filter, update, options) => {
        if (
          !(filter._id instanceof Types.ObjectId) ||
          !filter._id.equals(before._id)
        )
          return write(filter, update, options);
        expect(options?.session?.inTransaction()).toBe(true);
        if (coordinated.length === 1) {
          waiting.signal();
          await release.reached;
        }
        const result = await write(filter, update, options);
        coordinated.push(result !== null);
        if (coordinated.length === 1) jest.setSystemTime(dueAt.getTime() + 1);
        return result;
      });
    jest.useFakeTimers({
      now,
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
    const code = 'const atBoundary = 1;';
    const pending = submit(view, code).then((response) => response);
    try {
      await waitForWrite(waiting.reached, pending, 'NEW_SNAPSHOT');
      expect(await storedInstances(target)).toStrictEqual([before]);
      const extended = new Date(now + 60000);
      await teacher
        .patch(instancePath(target))
        .timeout(httpTimeout)
        .send({
          dueAt: extended.toISOString(),
          expectedVersion: target.version,
        })
        .expect(200);
      release.signal();
      assertStaleSubmission(await pending, view);
      expect(coordinated).toEqual([true, false]);
      const [edited] = await storedInstances(target);
      expect(edited).toMatchObject({
        dueAt: extended,
        __v: target.version + 1,
      });
      expect(edited).not.toHaveProperty('coordinationSeq');
      expect(await storedSubmissions(target, null)).toEqual([]);
      const current = await currentStudentView(target);
      expect(current.version).toBe(target.version + 1);
      const retry = await submit(current, code);
      const after = await storedSubmissions(target);
      assertSuccess(retry, code, after);
      expect(after.map(({ attemptNo }) => attemptNo)).toEqual([1]);
      expect(await storedInstances(target)).toStrictEqual([
        { ...edited, coordinationSeq: 1 },
      ]);
      await noJobs(target);
    } finally {
      release.signal();
      await Promise.allSettled([pending]);
      jest.useRealTimers();
      spy.mockRestore();
    }
  });

  it('rolls back the tentative attempt when the response read fails before commit', async () => {
    if (!app) throw new Error('COOLDOWN_APPLICATION_REQUIRED');
    const target = await freshInstance('response-read-rollback');
    const targetId = new Types.ObjectId(target.classroomTaskId);
    const before = await freshParent(target);
    expect(await storedSubmissions(target, null)).toEqual([]);
    const submissions: Pick<mongo.Collection, 'insertOne'> =
      transactionSubmissionModel.collection;
    const feedback: {
      findOne(
        filter: mongo.Filter<mongo.Document>,
        options?: mongo.FindOptions,
      ): Promise<mongo.Document | null>;
    } = app.get<Model<Feedback>>(getModelToken(Feedback.name)).collection;
    const insert = submissions.insertOne.bind(
      submissions,
    ) as typeof submissions.insertOne;
    const findFeedback = feedback.findOne.bind(
      feedback,
    ) as typeof feedback.findOne;
    const attempts: { id: Types.ObjectId; session?: mongo.ClientSession }[] =
      [];
    const receiptReads: boolean[] = [];
    const stagedParents: (InstanceRow | null)[] = [];
    const insertSpy = jest
      .spyOn(submissions, 'insertOne')
      .mockImplementation(async (document, options) => {
        const inserted = await insert(document, options);
        if (
          document.classroomTaskId instanceof Types.ObjectId &&
          targetId.equals(document.classroomTaskId) &&
          document._id instanceof Types.ObjectId
        ) {
          attempts.push({ id: document._id, session: options?.session });
          stagedParents.push(await stagedParent(targetId, options?.session));
        }
        return inserted;
      });
    const readSpy = jest
      .spyOn(feedback, 'findOne')
      .mockImplementation((filter, options) => {
        const submissionId: unknown = filter.submissionId;
        const attempt = attempts.find(
          ({ id }) =>
            submissionId instanceof Types.ObjectId && id.equals(submissionId),
        );
        if (!attempt) return findFeedback(filter, options);
        receiptReads.push(attempt.session?.inTransaction() === true);
        return Promise.reject(
          new mongo.MongoServerError({
            code: 11000,
            message: 'Injected editing eligibility read failure',
            keyPattern: { classroomTaskId: 1, studentId: 1, attemptNo: 1 },
          }),
        );
      });
    try {
      const response = await submit(target, 'const rolledBackReceipt = 1;');
      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ message: 'Internal server error' });
      expect(attempts).toHaveLength(1);
      expect(receiptReads).toEqual([true]);
      expect(stagedParents).toStrictEqual([{ ...before, coordinationSeq: 1 }]);
      expect(await storedInstances(target)).toStrictEqual([before]);
      expect(await storedSubmissions(target, null)).toEqual([]);
    } finally {
      readSpy.mockRestore();
      insertSpy.mockRestore();
    }
  });
  it.each([0, 1, 3])(
    'preserves the original version through attempt index collisions (teacher edit after round %i, 0 for no edit)',
    async (teacherAfter) => {
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
      const target = await freshInstance(`attempt-collision-${teacherAfter}`);
      const parent = await freshParent(target);
      await submit(target, 'const original = 1;').expect(201);
      const initial = await storedSubmissions(target);
      expect(initial.map((row) => row.attemptNo)).toEqual([1]);
      expect(await storedInstances(target)).toStrictEqual([
        { ...parent, coordinationSeq: 1 },
      ]);
      const submissions: Pick<mongo.Collection, 'insertOne'> =
        transactionSubmissionModel.collection;
      const originalInsert = submissions.insertOne;
      const insert = (...args: Parameters<typeof originalInsert>) =>
        Reflect.apply(originalInsert, submissions, args);
      const staged: (InstanceRow | null)[] = [];
      const collisions: unknown[] = [];
      const blockedRounds = teacherAfter || 1;
      let teacherReceipt: request.Response | undefined;
      const spy = jest
        .spyOn(submissions, 'insertOne')
        .mockImplementation(async (document, options) => {
          if (
            !(document.classroomTaskId instanceof Types.ObjectId) ||
            !parent._id.equals(document.classroomTaskId)
          )
            return insert(document, options);
          expect(document.attemptNo).toBe(2);
          staged.push(await stagedParent(parent._id, options?.session));
          if (staged.length > blockedRounds) return insert(document, options);
          // Reuse this fixture's occupied number at the driver boundary.
          // MongoDB enforces the real compound unique index and aborts the write.
          try {
            return await insert({ ...document, attemptNo: 1 }, options);
          } catch (error) {
            if (
              error instanceof mongo.MongoServerError &&
              error.code === 11000
            ) {
              collisions.push(error.keyPattern);
              // MongoDB has aborted this round. Change the classroom before
              // either the next transaction or the final eligibility recheck.
              if (collisions.length === teacherAfter) {
                teacherReceipt = await teacher
                  .patch(instancePath(target))
                  .timeout(httpTimeout)
                  .send({ expectedVersion: target.version, allowLate: false });
              }
            }
            throw error;
          }
        });
      const code = 'const retry = 2;';
      try {
        const response = await submit(target, code);
        expect(collisions).toHaveLength(blockedRounds);
        for (const pattern of collisions)
          expect(pattern).toEqual({
            classroomTaskId: 1,
            studentId: 1,
            attemptNo: 1,
          });
        const twice = { ...parent, coordinationSeq: 2 };
        if (teacherAfter) {
          expect(teacherReceipt?.status).toBe(200);
          assertStaleSubmission(response, target);
          expect(staged).toHaveLength(blockedRounds);
          for (const row of staged) expect(row).toStrictEqual(twice);
          const [changed] = await storedInstances(target);
          expect(changed).toMatchObject({
            __v: target.version + 1,
            settings: { allowLate: false },
            coordinationSeq: 1,
          });
          expect(await storedSubmissions(target)).toStrictEqual(initial);
          await noJobs(target);
          return;
        }
        expect(staged).toStrictEqual([twice, twice]);
        expect(await storedInstances(target)).toStrictEqual([twice]);
        const after = await storedSubmissions(target);
        expect(after.map((row) => row.attemptNo)).toEqual([1, 2]);
        expect(after[0]).toStrictEqual(initial[0]);
        assertSuccess(response, code, after);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it('allocates distinct attempts to zero-cooldown overlapping submissions and still accepts a consecutive submission', async () => {
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
    const instance = await freshInstance('zero-overlap');
    const parent = await freshParent(instance);
    const codes = ['const zeroA = 1;', 'const zeroB = 2;'] as const;
    const responses = await overlap(instance, codes);
    const stored = await storedSubmissions(instance);
    logReadings('zero-overlap', responses, stored);
    expect(await storedInstances(instance)).toStrictEqual([
      { ...parent, coordinationSeq: 2 },
    ]);
    expect(responses.map(({ status }) => status)).toEqual([201, 201]);
    expect(stored.map(({ attemptNo }) => attemptNo)).toEqual([1, 2]);
    responses.forEach((response, index) =>
      assertSuccess(response, codes[index], stored),
    );
    const consecutive = await submit(instance, 'const zeroConsecutive = 3;');
    const after = await storedSubmissions(instance);
    expect(after.map(({ attemptNo }) => attemptNo)).toEqual([1, 2, 3]);
    assertSuccess(consecutive, 'const zeroConsecutive = 3;', after);
    expect(await storedInstances(instance)).toStrictEqual([
      { ...parent, coordinationSeq: 3 },
    ]);
    await noJobs();
  });
  it('keeps cooldown independent for the same template in another classroom instance and for another student', async () => {
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', positiveCooldownMs);
    const source = await createTemplate('scope');
    const main = await publish(source),
      other = await publish(source, otherClassroomId);
    const before = await freshParent(main);
    const first = await submit(main, 'const scopeMain = 1;');
    const elsewhere = await submit(other, 'const scopeOtherClass = 2;');
    const differentStudent = await submit(
      main,
      'const scopeOtherStudent = 3;',
      otherStudent,
    );
    const scopes = [
      await storedSubmissions(main),
      await storedSubmissions(other),
      await storedSubmissions(main, otherStudentId),
    ];
    console.info(
      JSON.stringify({
        stage: 'scope-isolation',
        statuses: [first.status, elsewhere.status, differentStudent.status],
        counts: scopes.map((scope) => scope.length),
        attempts: scopes.map((scope) =>
          scope.map(({ attemptNo }) => attemptNo),
        ),
      }),
    );
    [first, elsewhere, differentStudent].forEach((response, index) =>
      assertSuccess(
        response,
        [
          'const scopeMain = 1;',
          'const scopeOtherClass = 2;',
          'const scopeOtherStudent = 3;',
        ][index],
        scopes[index],
      ),
    );
    expect(
      scopes.map((scope) => scope.map(({ attemptNo }) => attemptNo)),
    ).toEqual([[1], [1], [1]]);
    expect(await storedInstances(main)).toStrictEqual([
      { ...before, coordinationSeq: 2 },
    ]);
    const changed = await teacher
      .patch(instancePath(main))
      .timeout(httpTimeout)
      .send({ expectedVersion: main.version, allowLate: false })
      .expect(200);
    expect(changed.body).toMatchObject({ version: main.version + 1 });
    const [edited] = await storedInstances(main);
    expect(edited).toMatchObject({ __v: main.version + 1, coordinationSeq: 2 });
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
    try {
      const current = await currentStudentView(main);
      expect(current.version).toBe(main.version + 1);
      await submit(current, 'const afterEdit = 4;').expect(201);
      expect(await storedInstances(main)).toStrictEqual([
        { ...edited, coordinationSeq: 3 },
      ]);
      expect(
        (await storedSubmissions(main)).map((row) => row.attemptNo),
      ).toEqual([1, 2]);
    } finally {
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', positiveCooldownMs);
    }
    await noJobs();
  });

  it.each([
    { label: 'missing attempt', update: { $unset: { attemptNo: '' } } },
    { label: 'array attempt', update: { $set: { attemptNo: [1] } } },
    {
      label: 'largest safe attempt',
      update: { $set: { attemptNo: Number.MAX_SAFE_INTEGER } },
    },
  ])(
    'rejects a new attempt after the $label without changing history',
    async ({ label, update }) => {
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
      const instance = await freshInstance('highest-attempt');
      const first = await submit(instance, 'const initialHighest = 1;');
      const initial = await storedSubmissions(instance);
      assertSuccess(first, 'const initialHighest = 1;', initial);
      const owned = {
        _id: initial[0]._id,
        classroomTaskId: new Types.ObjectId(instance.classroomTaskId),
        studentId,
      };
      const db = readbackConnection?.db;
      if (!db) throw new Error('COOLDOWN_READBACK_CONNECTION_REQUIRED');
      expect(
        await runAuthTestWrite(
          db,
          {
            update: 'submissions',
            updates: [{ q: owned, u: update, multi: false }],
          },
          { collection: 'submissions', filter: owned },
          5000,
        ),
      ).toMatchObject({ n: 1, nModified: 1 });
      const readScope = () =>
        db
          .collection('submissions')
          .find(
            { classroomTaskId: owned.classroomTaskId, studentId },
            { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
          )
          .toArray();
      const history = await readScope();
      const classroomTaskBefore = await storedInstances(instance);
      expect(history).toHaveLength(1);
      if (label === 'largest safe attempt') {
        const detail = await student
          .get(`/api/learning-tasks/submissions/${owned._id.toString()}`)
          .timeout(httpTimeout)
          .expect(200);
        expect(detail.body).toMatchObject({
          attemptNo: Number.MAX_SAFE_INTEGER,
        });
      }
      const rejected = await submit(instance, 'const cannotAllocate = 2;');
      expect(rejected.status).toBe(500);
      expect(rejected.body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(rejected.body).not.toHaveProperty('code');
      expect(await readScope()).toEqual(history);
      expect(await storedInstances(instance)).toEqual(classroomTaskBefore);
    },
  );
  it('uses the classroom version after template editing and archival, never the template version', async () => {
    const source = await createTemplate('archived-template');
    const target = await publish(source);
    const view = await currentStudentView(target);
    const parent = await freshParent(target);
    const path = `/api/learning-tasks/tasks/${source.id}`;
    const edit = await teacher
      .patch(path)
      .timeout(httpTimeout)
      .send({ expectedVersion: source.version, description: 'Later content' })
      .expect(200);
    const archive = await post(teacher, `${path}/archive`, {
      expectedVersion: (edit.body as { version: number }).version,
    }).expect(201);
    expect(archive.body).toMatchObject({
      status: 'ARCHIVED',
      version: source.version + 2,
    });
    const content = {
      codeText: '  const first = 1;\n',
      language: 'typescript',
      submissionNote: '  示例\n',
    };
    const meta = { aiUsageDeclaration: '  原声明  ' };
    const response = await post(student, submissionPath(view), {
      content,
      meta,
      expectedClassroomTaskVersion: view.version,
    });
    const stored = await storedSubmissions(target);
    assertSuccess(response, content.codeText, stored);
    expect(response.body).toMatchObject({ content, meta });
    expect(stored).toMatchObject([{ content, meta, attemptNo: 1 }]);
    expect(await storedInstances(target)).toStrictEqual([
      { ...parent, coordinationSeq: 1 },
    ]);
    expect(
      await independentDatabase()
        .collection('feedbacks')
        .countDocuments({ submissionId: stored[0]._id }, { timeoutMS: 5000 }),
    ).toBe(0);
    await noJobs(target);
  });

  it.each(['allowLate', 'settings ABA', 'close and reopen'] as const)(
    'rejects a stale attempt before cooldown after %s and accepts only a fresh version for cooldown checks',
    async (change) => {
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', positiveCooldownMs);
      const target = await freshInstance(`stale-${change}`);
      const view = await currentStudentView(target);
      const initial = await submit(view, 'const initial = 1;').expect(201);
      const submissions = await storedSubmissions(target);
      assertSuccess(initial, 'const initial = 1;', submissions);
      const path = instancePath(target);
      const status = change === 'close and reopen';
      const update = (expectedVersion: number, restoring: boolean) =>
        teacher
          .patch(status ? `${path}/status` : path)
          .timeout(httpTimeout)
          .send({
            expectedVersion,
            ...(status
              ? { status: restoring ? 'ACTIVE' : 'CLOSED' }
              : { allowLate: restoring }),
          })
          .expect(200);
      const code = 'const stale = 2;';
      const tasks: TaskWriter = transactionClassroomTaskModel.collection;
      const write = tasks.findOneAndUpdate.bind(
        tasks,
      ) as typeof tasks.findOneAndUpdate;
      const committed: InstanceRow[] = [];
      const spy = jest
        .spyOn(tasks, 'findOneAndUpdate')
        .mockImplementationOnce(async (filter, command, options) => {
          // The request passed its ordinary entrance checks. Commit the
          // teacher changes before the first transactional write.
          expect(options?.session?.inTransaction()).toBe(true);
          const changed = await update(view.version, false);
          if (change !== 'allowLate')
            await update((changed.body as { version: number }).version, true);
          committed.push(...(await storedInstances(target)));
          return write(filter, command, options);
        });
      try {
        assertStaleSubmission(await submit(view, code), target);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await spy.mock.results[0].value).toBeNull();
      } finally {
        spy.mockRestore();
      }
      expect(committed).toHaveLength(1);
      const [edited] = committed;
      expect(edited).toMatchObject({
        status: 'ACTIVE',
        settings: { allowLate: change !== 'allowLate' },
        __v: view.version + (change === 'allowLate' ? 1 : 2),
        coordinationSeq: 1,
      });
      const current = await currentStudentView(target);
      expect(current.version).toBe(edited.__v);
      assertCooldown(await submit(current, code), target);
      expect(await storedSubmissions(target)).toStrictEqual(submissions);
      expect(await storedInstances(target)).toStrictEqual([edited]);
      await noJobs(target);
    },
  );

  it('preserves classroom and membership checks before disclosing a stale version', async () => {
    const source = await createTemplate('membership');
    const target = await publish(source, otherClassroomId);
    const before = await storedInstances(target);
    for (const version of [target.version, target.version + 1]) {
      await submit({ ...target, version }, 'non-member', otherStudent).expect(
        403,
      );
      await submit(
        { ...target, classroomId: mainClassroomId, version },
        'different classroom',
      ).expect(404);
    }
    expect(await storedSubmissions(target, null)).toEqual([]);
    expect(await storedInstances(target)).toStrictEqual(before);
    await noJobs(target);
  });

  it('returns the formal late-submission 403 and creates no submission for a past-due instance forbidding late work', async () => {
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', positiveCooldownMs);
    const instance = await publish(
      await createTemplate('late'),
      mainClassroomId,
      {
        dueAt: new Date(Date.now() - 60000).toISOString(),
        settings: { allowLate: false },
      },
    );
    const parent = await freshParent(instance);
    const response = await submit(instance, 'const forbiddenLate = 1;');
    expect(await storedInstances(instance)).toStrictEqual([parent]);
    const stored = await storedSubmissions(instance);
    logReadings('late-forbidden', [response], stored);
    expect(stored).toEqual([]);
    const body = assertError(
      response,
      403,
      'LATE_SUBMISSION_NOT_ALLOWED',
      submissionPath(instance),
    );
    expect(body.message).toBe(
      'Late submission is not allowed for this classroom task',
    );
  });
  it('projects non-empty course and classroom 409 codes without deleting resources or memberships', async () => {
    const parentCourseId = new Types.ObjectId(courseId);
    const read = () =>
      Promise.all([
        rows('courses', { _id: parentCourseId, createdBy: teacherId }),
        rows('classrooms', { courseId: parentCourseId, teacherId }),
        rows('enrollments', {
          classroomId: {
            $in: [mainClassroomId, otherClassroomId].map(
              (id) => new Types.ObjectId(id),
            ),
          },
          userId: { $in: studentIds },
        }),
      ]);
    const before = await read();
    expect(before[1]).toHaveLength(2);
    expect(before[2]).toHaveLength(3);
    const coursePath = `/api/courses/${courseId}?expectedVersion=${courseVersion}`;
    const classroomPath = `/api/classrooms/${mainClassroomId}?expectedVersion=${mainClassroomVersion}`;
    const courseResponse = await teacher
      .delete(coursePath)
      .timeout(httpTimeout);
    const classroomResponse = await teacher
      .delete(classroomPath)
      .timeout(httpTimeout);
    console.info(
      JSON.stringify({
        stage: 'non-empty-deletions',
        course: {
          status: courseResponse.status,
          code: (courseResponse.body as { code?: string }).code,
        },
        classroom: {
          status: classroomResponse.status,
          code: (classroomResponse.body as { code?: string }).code,
        },
      }),
    );
    const courseBody = assertError(
      courseResponse,
      409,
      'COURSE_NOT_EMPTY',
      coursePath,
    );
    const classroomBody = assertError(
      classroomResponse,
      409,
      'CLASSROOM_NOT_EMPTY',
      classroomPath,
    );
    expect(courseBody.message).toBe('该课程下已有班级记录，不能删除，只能归档');
    expect(classroomBody.message).toBe(
      '该班级已有成员或任务记录，不能删除，只能归档',
    );
    expect(await read()).toEqual(before);
  });

  it.each(['CLOSED', 'RECALLED'] as const)(
    'requires the post-transition version to delete an empty %s instance',
    async (status) => {
      const target = await freshInstance(`delete-${status}`);
      const changed = await teacher
        .patch(`${instancePath(target)}/status`)
        .timeout(httpTimeout)
        .send({ status, expectedVersion: target.version })
        .expect(200);
      const version = (changed.body as { version: number }).version;
      expect(version).toBe(target.version + 1);
      const stored = await storedInstances(target);
      expect(stored).toMatchObject([{ __v: version, status }]);
      assertError(
        await remove(target),
        409,
        'RECORD_VERSION_CONFLICT',
        instancePath(target),
      );
      expect(await storedInstances(target)).toStrictEqual(stored);
      const current = { ...target, version };
      await remove(current).expect(200, deletionReceipt(current));
      expect(await storedInstances(target)).toEqual([]);
      await teacher.get(instancePath(target)).timeout(httpTimeout).expect(404);
    },
  );

  it('deletes once when both transactions read the same original version', async () => {
    const target = await freshInstance('double-delete');
    const [first, second] = await raceParentWrites(
      target,
      () => remove(target),
      () => remove(target),
    );
    expect(first.status).toBe(200);
    expect(first.body).toEqual(deletionReceipt(target));
    expect(second.status).toBe(404);
    expect(await storedInstances(target)).toEqual([]);
    expect(await storedSubmissions(target, null)).toEqual([]);
  });

  it.each([
    ['settings', 'patch'],
    ['settings', 'delete'],
    ['status', 'patch'],
    ['status', 'delete'],
  ] as const)(
    'serializes %s against removal when %s commits first',
    async (operation, first) => {
      const target = await freshInstance(`${operation}-vs-delete-${first}`);
      const path = instancePath(target);
      const patch = () =>
        teacher
          .patch(operation === 'settings' ? path : `${path}/status`)
          .timeout(httpTimeout)
          .send({
            expectedVersion: target.version,
            ...(operation === 'settings'
              ? { allowLate: false }
              : { status: 'CLOSED' }),
          });
      const waiting = checkpoint();
      const release = checkpoint();
      const deletes: { deleteOne: mongo.Collection['deleteOne'] } =
        transactionClassroomTaskModel.collection;
      const updates: {
        findOneAndUpdate(
          filter: mongo.Filter<mongo.Document>,
          update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
          options?: mongo.FindOneAndUpdateOptions,
        ): Promise<mongo.Document | null>;
      } = classroomTaskModel.collection;
      const deleteOne = deletes.deleteOne.bind(
        deletes,
      ) as typeof deletes.deleteOne;
      const update = updates.findOneAndUpdate.bind(
        updates,
      ) as typeof updates.findOneAndUpdate;
      let writeConflict = false;
      // Hold the loser after its real read, immediately before its conditional write.
      const spy =
        first === 'patch'
          ? jest
              .spyOn(deletes, 'deleteOne')
              .mockImplementationOnce(async (filter, options) => {
                expect(options?.session?.inTransaction()).toBe(true);
                waiting.signal();
                await release.reached;
                try {
                  return await deleteOne(filter, options);
                } catch (error) {
                  writeConflict =
                    error instanceof mongo.MongoServerError &&
                    error.code === 112;
                  throw error;
                }
              })
          : jest
              .spyOn(updates, 'findOneAndUpdate')
              .mockImplementationOnce(async (filter, change, options) => {
                waiting.signal();
                await release.reached;
                return update(filter, change, options);
              });
      const pending = (first === 'patch' ? remove(target) : patch()).then(
        (r) => r,
      );
      try {
        await waitForWrite(
          waiting.reached,
          pending,
          'BEFORE_CONDITIONAL_WRITE',
        );
        const winner = await (first === 'patch' ? patch() : remove(target));
        expect(winner.status).toBe(200);
        const committed = await storedInstances(target);
        release.signal();
        const loser = await pending;
        if (first === 'patch') {
          const version = target.version + 1;
          expect(winner.body).toMatchObject({
            id: target.classroomTaskId,
            version,
          });
          expect(committed).toMatchObject([
            {
              __v: version,
              ...(operation === 'settings'
                ? { settings: { allowLate: false } }
                : { status: 'CLOSED' }),
            },
          ]);
          expect(writeConflict).toBe(true);
          assertError(
            loser,
            409,
            'RECORD_VERSION_CONFLICT',
            instancePath(target),
          );
        } else {
          expect(winner.body).toEqual(deletionReceipt(target));
          expect(committed).toEqual([]);
          expect(loser.status).toBe(404);
        }
        expect(await storedInstances(target)).toStrictEqual(committed);
        expect(await storedSubmissions(target, null)).toEqual([]);
        await noJobs();
      } finally {
        release.signal();
        await Promise.allSettled([pending]);
        spy.mockRestore();
      }
    },
  );

  it('deletes only the empty instance in the owned classroom and returns 404 for future requests', async () => {
    const source = await createTemplate('delete-empty');
    const target = await publish(source);
    const sibling = await publish(source, otherClassroomId);
    const parent = await storedInstances(target);
    const classroom = await rows('classrooms', {
      _id: new Types.ObjectId(mainClassroomId),
    });
    const template = await rows('tasks', {
      _id: new Types.ObjectId(source.id),
    });
    const otherParent = await storedInstances(sibling);
    for (const expected of [parent, classroom, template, otherParent])
      expect(expected).toHaveLength(1);

    await remove(target, student).expect(403);
    await remove(target, otherTeacher).expect(404);
    await remove({ ...target, classroomId: otherClassroomId }).expect(404);
    await remove({ ...target, classroomTaskId: 'invalid-id' }).expect(400);
    expect(await storedInstances(target)).toEqual(parent);

    await remove(target).expect(200, deletionReceipt(target));
    await remove(target).expect(404);
    await submit(target, 'const removedInstance = 1;').expect(404);
    expect(await storedInstances(target)).toEqual([]);
    expect(await storedSubmissions(target, null)).toEqual([]);
    expect(await storedInstances(sibling)).toEqual(otherParent);
    expect(
      await rows('classrooms', { _id: new Types.ObjectId(mainClassroomId) }),
    ).toEqual(classroom);
    expect(await rows('tasks', { _id: new Types.ObjectId(source.id) })).toEqual(
      template,
    );
  });

  it('returns the classroom task conflict code and retains the parent and its submission', async () => {
    const target = await freshInstance('delete-with-submission');
    const code = 'const retainedSubmission = 1;';
    const created = await submit(target, code);
    const submissions = await storedSubmissions(target, null);
    expect(submissions).toHaveLength(1);
    assertSuccess(created, code, submissions);
    const parent = await storedInstances(target);
    expect(parent).toHaveLength(1);

    assertError(
      await remove(target),
      409,
      'CLASSROOM_TASK_NOT_EMPTY',
      deletionPath(target),
    );
    expect(await storedInstances(target)).toEqual(parent);
    expect(await storedSubmissions(target, null)).toEqual(submissions);
  });

  it('retains an instance linked directly by an AI job without relying on a submission', async () => {
    const target = await freshInstance('delete-with-job');
    const parent = await storedInstances(target);
    expect(parent).toHaveLength(1);
    expect(await storedSubmissions(target, null)).toEqual([]);
    directJob = {
      _id: new Types.ObjectId(),
      classroomTaskId: new Types.ObjectId(target.classroomTaskId),
      taskId: new Types.ObjectId(target.taskId),
      studentId,
      submissionId: new Types.ObjectId(),
    };
    const jobs = database().collection<
      DirectJob & {
        status: AiFeedbackJobStatus;
        attempts: number;
        maxAttempts: number;
      }
    >('aifeedbackjobs');
    await runAuthTestWrite(
      database(),
      {
        insert: jobs.collectionName,
        documents: [
          {
            ...directJob,
            status: AiFeedbackJobStatus.Dead,
            attempts: 3,
            maxAttempts: 3,
          },
        ],
      },
      { collection: jobs.collectionName, filter: { _id: directJob._id } },
      5000,
    );

    assertError(
      await remove(target),
      409,
      'CLASSROOM_TASK_NOT_EMPTY',
      deletionPath(target),
    );
    expect(await storedInstances(target)).toEqual(parent);
    expect(await storedSubmissions(target, null)).toEqual([]);
    expect(
      await jobs.findOne(
        { _id: directJob._id },
        { signal: AbortSignal.timeout(5000) },
      ),
    ).toMatchObject(directJob);
  });

  it.each(['delete', 'submit'] as const)(
    'keeps consistent terminal state after MongoDB write contention when %s commits first',
    async (first) => {
      const target = await freshInstance(`delete-overlap-${first}`);
      const before = await freshParent(target);
      expect(before.status).toBe('ACTIVE');
      expect(await storedSubmissions(target, null)).toEqual([]);
      const code = 'const firstSubmission = 1;';
      const deletion = () => remove(target);
      const creation = () => submit(target, code);
      const [won, lost] = await raceParentWrites(
        target,
        first === 'delete' ? deletion : creation,
        first === 'delete' ? creation : deletion,
      );
      const responses =
        first === 'delete'
          ? { delete: won, submit: lost }
          : { delete: lost, submit: won };
      const parent = await storedInstances(target);
      const submissions = await storedSubmissions(target, null);
      await noJobs(target);
      console.info(
        JSON.stringify({
          stage: 'delete-submission-contention',
          first,
          delete: responses.delete.status,
          submit: responses.submit.status,
          parents: parent.length,
          submissions: submissions.length,
          attempts: submissions.map(({ attemptNo }) => attemptNo),
        }),
      );

      if (first === 'delete') {
        expect(responses.delete.status).toBe(200);
        expect(responses.delete.body).toEqual(deletionReceipt(target));
        expect(responses.submit.status).toBe(404);
        expect(parent).toEqual([]);
        expect(submissions).toEqual([]);
      } else {
        assertError(
          responses.delete,
          409,
          'CLASSROOM_TASK_NOT_EMPTY',
          deletionPath(target),
        );
        expect(parent).toHaveLength(1);
        expect(parent).toStrictEqual([{ ...before, coordinationSeq: 1 }]);
        expect(submissions).toHaveLength(1);
        expect(submissions[0].studentId).toEqual(studentId);
        expect(submissions[0].classroomTaskId.toHexString()).toBe(
          target.classroomTaskId,
        );
        expect(submissions[0].attemptNo).toBe(1);
        assertSuccess(responses.submit, code, submissions);
      }
    },
  );

  it.each([
    ['RECALLED', 'teacher'],
    ['RECALLED', 'submit'],
    ['RECALLED', 'close'],
    ['CLOSED', 'teacher'],
    ['CLOSED', 'submit'],
    ['settings', 'teacher'],
    ['settings', 'submit'],
    ['forbidLate', 'teacher'],
    ['forbidLate', 'submit'],
  ] as const)(
    'keeps %s and parent writes consistent when %s wins',
    async (change, first) => {
      const target = await freshInstance(`${change}-overlap-${first}`);
      const before = await freshParent(target);
      const dueAt = new Date(Date.now() - 60000);
      const targetId = new Types.ObjectId(target.classroomTaskId);
      const statusPath = `${instancePath(target)}/status`;
      const code = 'const firstSubmission = 1;';
      const waiting = checkpoint();
      const release = checkpoint();
      const teacherStarted = checkpoint();
      const collections: {
        findOneAndUpdate(
          filter: mongo.Filter<mongo.Document>,
          update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
          options?: mongo.FindOneAndUpdateOptions,
        ): Promise<mongo.Document | null>;
      }[] = [
        classroomTaskModel.collection,
        transactionClassroomTaskModel.collection,
      ];
      const spies = collections.map((collection) => {
        const updateParent = collection.findOneAndUpdate.bind(
          collection,
        ) as typeof collection.findOneAndUpdate;
        return jest
          .spyOn(collection, 'findOneAndUpdate')
          .mockImplementation(async (filter, update, options) => {
            if (
              !(filter._id instanceof Types.ObjectId) ||
              !filter._id.equals(targetId)
            )
              return updateParent(filter, update, options);
            const isRecall =
              !Array.isArray(update) && update.$set?.status === 'RECALLED';
            const isSubmit = options?.session?.inTransaction() === true;

            if (first === 'close' && isRecall) {
              // The recall prepared its predicate from ACTIVE before the close writes.
              waiting.signal();
              await release.reached;
            }
            if (first === 'teacher' && isSubmit) {
              // Initial ACTIVE checks passed. Commit the teacher's change
              // before the transaction takes its snapshot on the parent.
              waiting.signal();
              await release.reached;
            }
            const pendingWrite = updateParent(filter, update, options);
            if (first === 'submit' && !isSubmit) teacherStarted.signal();
            const result = await pendingWrite;
            if (first === 'submit' && isSubmit) {
              expect(result).not.toBeNull();
              waiting.signal();
              await release.reached;
            }
            return result;
          });
      });
      const requests: Promise<request.Response>[] = [];
      const send = (test: request.Test) => {
        const response = test.then((value) => value);
        requests.push(response);
        return response;
      };
      const changeStatus = (
        status: 'CLOSED' | 'RECALLED',
        expectedVersion = target.version,
      ) =>
        send(
          teacher
            .patch(statusPath)
            .timeout(httpTimeout)
            .send({ status, expectedVersion }),
        );
      const firstRequest =
        first === 'close'
          ? changeStatus('RECALLED')
          : send(submit(target, code));
      try {
        await waitForWrite(waiting.reached, firstRequest, 'PARENT_WRITE');
        if (first === 'close') {
          const closed = await changeStatus('CLOSED');
          expect(closed.status).toBe(200);
          release.signal();
          const staleRecall = await firstRequest;
          expect(staleRecall.status).toBe(409);
          expect(staleRecall.body).toMatchObject({
            code: 'RECORD_VERSION_CONFLICT',
            message: '记录版本不一致，请核对最新内容后再操作。',
          });
          expect(await storedInstances(target)).toMatchObject([
            { status: 'CLOSED', __v: target.version + 1 },
          ]);
          const freshRecall = await changeStatus(
            'RECALLED',
            (closed.body as { version: number }).version,
          );
          expect(freshRecall.status).toBe(200);
          expect(await storedInstances(target)).toMatchObject([
            { status: 'RECALLED', __v: target.version + 2 },
          ]);
          expect(await storedSubmissions(target, null)).toEqual([]);
          return;
        }

        const isSettings = change === 'settings' || change === 'forbidLate';
        const allowLate = change !== 'forbidLate';
        const overlapping = isSettings
          ? send(
              teacher
                .patch(instancePath(target))
                .timeout(httpTimeout)
                .send({ dueAt, allowLate, expectedVersion: target.version }),
            )
          : changeStatus(change);
        if (first === 'submit') {
          // Dispatch the teacher write while the submission owns the parent.
          await waitForWrite(
            teacherStarted.reached,
            overlapping,
            'TEACHER_WRITE_AFTER_SUBMIT_LOCK',
          );
        } else {
          expect((await overlapping).status).toBe(200);
        }
        release.signal();
        const [submitResponse, teacherResponse] = await Promise.all([
          firstRequest,
          overlapping,
        ]);
        const parent = await storedInstances(target);
        const submissions = await storedSubmissions(target, null);
        await noJobs(target);
        console.info(
          JSON.stringify({
            stage: 'teacher-submission-order',
            change,
            first,
            teacher: teacherResponse.status,
            submit: submitResponse.status,
            status: parent[0]?.status,
            coordinationSeq: parent[0]?.coordinationSeq,
            late: submissions[0]?.isLate,
            submissions: submissions.length,
            attempts: submissions.map(({ attemptNo }) => attemptNo),
          }),
        );
        const status = isSettings ? 'ACTIVE' : change;
        expect(teacherResponse.status).toBe(200);
        expect(teacherResponse.body).toMatchObject({
          id: target.classroomTaskId,
          version: target.version + 1,
          updatedAt: parent[0].updatedAt?.toISOString(),
          status,
        });
        expect(teacherResponse.body).not.toHaveProperty('coordinationSeq');
        expect(parent).toMatchObject([{ status, __v: before.__v + 1 }]);
        if (isSettings) {
          expect(teacherResponse.body).toMatchObject({
            dueAt: dueAt.toISOString(),
            settings: { allowLate },
          });
          expect(parent[0]).toMatchObject({
            dueAt,
            settings: { allowLate },
          });
        }
        if (first === 'teacher' && change === 'settings') {
          assertStaleSubmission(submitResponse, target);
          expect(parent[0]).not.toHaveProperty('coordinationSeq');
          expect(submissions).toEqual([]);
          const current = await currentStudentView(target);
          expect(current.version).toBe(target.version + 1);
          const retry = await submit(current, code);
          const after = await storedSubmissions(target, null);
          assertSuccess(retry, code, after, dueAt);
          expect(after).toMatchObject([
            { classroomTaskId: targetId, studentId, attemptNo: 1 },
          ]);
          expect(await storedInstances(target)).toStrictEqual([
            { ...parent[0], coordinationSeq: 1 },
          ]);
          await noJobs(target);
        } else if (first === 'teacher' && change === 'forbidLate') {
          assertError(
            submitResponse,
            403,
            'LATE_SUBMISSION_NOT_ALLOWED',
            submissionPath(target),
          );
          expect(parent[0]).not.toHaveProperty('coordinationSeq');
          expect(submissions).toEqual([]);
        } else if (first === 'teacher' && !isSettings) {
          expect(submitResponse.status).toBe(409);
          expect(submitResponse.body).toMatchObject({
            message: '课堂任务已关闭，不能继续提交。',
          });
          expect(parent[0]).not.toHaveProperty('coordinationSeq');
          expect(submissions).toEqual([]);
        } else {
          expect(parent[0].coordinationSeq).toBe(1);
          expect(submissions).toMatchObject([
            { classroomTaskId: targetId, studentId, attemptNo: 1 },
          ]);
          assertSuccess(submitResponse, code, submissions);
        }
      } finally {
        release.signal();
        try {
          await Promise.allSettled(requests);
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      }
    },
  );
});

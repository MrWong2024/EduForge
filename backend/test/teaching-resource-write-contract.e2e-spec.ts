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
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { runAuthTestWrite } from './helpers/auth-test-writes';
import { createFixtureUser } from './helpers/create-fixture-user';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { type Connection, type Model, mongo, STATES, Types } from 'mongoose';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import type { AiContextRef } from '../src/modules/learning-tasks/ai-context/ai-context.types';
import { AiContextReaderService } from '../src/modules/learning-tasks/ai-context/ai-context-reader.service';
import { LearningTasksService } from '../src/modules/learning-tasks/services/learning-tasks.service';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { hashPassword } from '../src/modules/users/password.utils';
import { User, UserStatus } from '../src/modules/users/schemas/user.schema';

jest.setTimeout(60000);

const namespace = `resource-write-${randomUUID()}`;
const teacherId = new Types.ObjectId();
const email = `${namespace}@example.invalid`;
// Deterministic synthetic application credential, unrelated to real accounts.
const password = 'ResourceWrite123!';
const timeout = { response: 10000, deadline: 15000 };
const description = '  第一行\n    第二行保留缩进\n第三行  ';
const updatedDescription = ' \n更新后的第一行\n    更新后的第二行\n ';
const literalDescription = '$description\n    保留缩进\n ';
const references: AiContextRef[] = [
  {
    archivePath: 'ai-context/student.zip',
    entryPaths: ['资料/AI任务委托卡.md', 'src/C++.cpp'],
  },
  { archivePath: 'ai-context/teacher.zip', entryPaths: ['teacher/guide.md'] },
];
const reorderedReferences: AiContextRef[] = [
  references[1],
  { ...references[0], entryPaths: ['src/C++.cpp', '资料/AI任务委托卡.md'] },
];
const originalRubric = {
  notes: 'Visible notes',
  criteria: [{ name: 'correctness', points: 1, detail: '$description' }],
};
const changedHiddenRubric = {
  ...originalRubric,
  criteria: [{ ...originalRubric.criteria[0], points: 2 }],
};
type Family = 'course' | 'classroom' | 'task';
type Resource = {
  _id: Types.ObjectId;
  createdBy?: Types.ObjectId;
  teacherId?: Types.ObjectId;
  courseLabel?: string;
  status?: string;
  [field: string]: unknown;
};
type ResourceResponse = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  courseLabel?: string;
  publishedAt?: string;
  [field: string]: unknown;
};
type HttpOutcome = { response: request.Response } | { error: unknown };

async function bounded<T>(
  operation: Promise<T>,
  label: string,
  milliseconds = 10000,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(label)), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const startHttp = (
  operation: PromiseLike<request.Response>,
): Promise<HttpOutcome> =>
  Promise.resolve(operation).then(
    (response) => ({ response }),
    (error: unknown) => ({ error }),
  );

async function httpResponse(
  operation: Promise<HttpOutcome>,
): Promise<request.Response> {
  const outcome = await bounded(
    operation,
    'RESOURCE_WRITE_HTTP_DRAIN_TIMEOUT',
    30000,
  );
  if ('error' in outcome) throw outcome.error;
  return outcome.response;
}
function expectValidation400(
  response: request.Response,
  field: string,
  path: string,
): void {
  expect(response.status).toBe(400);
  const body = response.body as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual([
    'message',
    'path',
    'statusCode',
    'timestamp',
  ]);
  expect(body.statusCode).toBe(400);
  expect(body.path).toBe(path);
  expect(typeof body.timestamp).toBe('string');
  expect(body.message).toEqual(expect.stringContaining(field));
}

const paths: Record<Family, string> = {
  course: '/api/courses',
  classroom: '/api/classrooms',
  task: '/api/learning-tasks/tasks',
};
const names: Record<Family, string> = {
  course: 'courses',
  classroom: 'classrooms',
  task: 'tasks',
};
// Independent field matrix from the locked public contract, not DTO reflection.
const requiredFields: { family: Family; field: string }[] = [
  { family: 'course', field: 'code' },
  { family: 'course', field: 'name' },
  { family: 'course', field: 'term' },
  { family: 'classroom', field: 'name' },
  { family: 'task', field: 'title' },
  { family: 'task', field: 'description' },
  { family: 'task', field: 'knowledgeModule' },
];
const postCases = requiredFields.flatMap((item) => [
  { ...item, kind: 'missing', value: undefined },
  { ...item, kind: 'empty', value: '' },
  { ...item, kind: 'whitespace', value: ' \t\r\n ' },
]);
const patchCases = requiredFields.flatMap((item) => [
  { ...item, kind: 'null', value: null },
  { ...item, kind: 'non-string', value: 42 },
  { ...item, kind: 'empty', value: '' },
  { ...item, kind: 'whitespace', value: ' \t\r\n ' },
]);

describe('Teaching resource writes (real HTTP and Mongo)', () => {
  let app: INestApplication<App> | undefined;
  let moduleFixture: TestingModule | undefined;
  let connection: Connection | undefined;
  let transactionConnection: Connection | undefined;
  let readbackConnection: Connection | undefined;
  let httpServer: Server | undefined;
  let db: mongo.Db | undefined;
  let agent: ReturnType<typeof request.agent>;
  const ids: Record<Family, string> = { course: '', classroom: '', task: '' };
  const versions = {} as Record<Family, number>;
  let serial = 0;

  function collection(family: Family): mongo.Collection<Resource> {
    if (!db) throw new Error('RESOURCE_WRITE_DATABASE_REQUIRED');
    return db.collection<Resource>(names[family]);
  }
  const ownership = (family: Family) =>
    family === 'classroom' ? { teacherId } : { createdBy: teacherId };
  const ownedRows = (family: Family) =>
    collection(family)
      .find(ownership(family), {
        maxTimeMS: 5000,
        signal: AbortSignal.timeout(5000),
      })
      .sort({ _id: 1 })
      .toArray();
  const raw = (family: Family) =>
    collection(family).findOne(
      { _id: new Types.ObjectId(ids[family]), ...ownership(family) },
      { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
    );
  const post = (family: Family, body: Record<string, unknown>) =>
    agent.post(paths[family]).timeout(timeout).send(body);
  const patch = (family: Family, body: Record<string, unknown>) =>
    agent.patch(`${paths[family]}/${ids[family]}`).timeout(timeout).send(body);
  const get = (family: Family) =>
    agent.get(`${paths[family]}/${ids[family]}`).timeout(timeout);
  function validCreate(family: Family): Record<string, unknown> {
    serial += 1;
    if (family === 'course')
      return {
        code: `  ${namespace}-${serial}  `,
        name: '  合法课程名称  ',
        term: '  2026-Fall  ',
      };
    if (family === 'classroom')
      return { courseId: ids.course, name: '  合法班级名称  ' };
    return {
      title: `  ${namespace}-${serial}  `,
      description,
      knowledgeModule: '  基础模块  ',
      courseLabel: 'Java 程序设计',
      status: 'DRAFT',
    };
  }
  async function patchSharedTask(fields: Record<string, unknown>) {
    const expectedVersion = versions.task;
    const result = await patch('task', { ...fields, expectedVersion }).expect(
      200,
    );
    const { version } = result.body as ResourceResponse;
    expect(version).toBe(expectedVersion + 1);
    expect(await raw('task')).toMatchObject({ __v: version });
    versions.task = version;
    return result;
  }

  async function establishJavaClassification(): Promise<void> {
    if ((await raw('task'))?.courseLabel !== 'Java 程序设计') {
      await patchSharedTask({ courseLabel: 'Java 程序设计' });
    }
    expect((await raw('task'))?.courseLabel).toBe('Java 程序设计');
  }

  type TaskStart = Pick<ResourceResponse, 'id' | 'version'>;
  type TaskAction = 'publish' | 'archive' | Record<string, unknown>;

  const lifecycle = (
    { id, version }: TaskStart,
    action: 'publish' | 'archive',
    requestTimeout = timeout,
  ) =>
    agent
      .post(`${paths.task}/${id}/${action}`)
      .timeout(requestTimeout)
      .send({ expectedVersion: version });
  const fetchTask = (id: string) =>
    agent.get(`${paths.task}/${id}`).timeout(timeout);
  const patchTask = (
    { id, version }: TaskStart,
    body: Record<string, unknown>,
    requestTimeout = timeout,
  ) =>
    agent
      .patch(`${paths.task}/${id}`)
      .timeout(requestTimeout)
      .send({ ...body, expectedVersion: version });
  const storedTask = (id: string) =>
    collection('task').findOne(
      { _id: new Types.ObjectId(id), createdBy: teacherId },
      {
        maxTimeMS: 5000,
        signal: AbortSignal.timeout(5000),
      },
    );

  // Compare the complete receipt to a fresh HTTP read and an independent raw
  // document. The detail endpoint additionally resolves the publisher's name.
  async function expectTaskState(receipt: ResourceResponse) {
    const {
      id,
      version,
      createdAt,
      updatedAt,
      publishedAt,
      createdBy,
      publisher,
      ...content
    } = receipt;
    expect(publisher).toMatchObject({ id: teacherId.toHexString() });
    expect(createdBy).toBe(teacherId.toHexString());
    const fetched = await fetchTask(id).expect(200);
    expect(fetched.body).toEqual({
      ...receipt,
      publisher: expect.objectContaining({ id: createdBy }) as unknown,
    });
    expect(await storedTask(id)).toEqual({
      ...content,
      _id: new Types.ObjectId(id),
      __v: version,
      createdBy: teacherId,
      createdAt: new Date(createdAt),
      updatedAt: new Date(updatedAt),
      ...(publishedAt !== undefined && { publishedAt: new Date(publishedAt) }),
    });
  }

  async function createLifecycleTask(
    status: 'DRAFT' | 'PUBLISHED' = 'DRAFT',
    fields: Record<string, unknown> = {},
  ) {
    const response = await post('task', {
      ...validCreate('task'),
      status,
      ...fields,
    }).expect(201);
    const body = response.body as ResourceResponse;
    expect(Types.ObjectId.isValid(body.id)).toBe(true);
    expect(body).toMatchObject({ status, version: 0 });
    if (status === 'PUBLISHED') expect(typeof body.publishedAt).toBe('string');
    else expect(body).not.toHaveProperty('publishedAt');
    await expectTaskState(body);
    return body;
  }

  const taskRequest = (
    start: TaskStart,
    action: TaskAction,
    requestTimeout = timeout,
  ) =>
    typeof action === 'string'
      ? lifecycle(start, action, requestTimeout)
      : patchTask(start, action, requestTimeout);

  async function changeTask(
    start: ResourceResponse,
    action: TaskAction,
    changes: Record<string, unknown> = {},
  ) {
    const response = await taskRequest(start, action).expect(
      typeof action === 'string' ? 201 : 200,
    );
    const body = response.body as ResourceResponse;
    const expected: ResourceResponse = {
      ...start,
      version: start.version + 1,
      updatedAt: body.updatedAt,
    };
    if (action === 'publish') {
      expect(typeof body.publishedAt).toBe('string');
      expected.status = 'PUBLISHED';
      expected.publishedAt = body.publishedAt;
    } else if (action === 'archive') {
      expected.status = 'ARCHIVED';
    } else {
      Object.assign(expected, action, changes);
      if (
        changes.courseLabel === undefined &&
        Object.hasOwn(changes, 'courseLabel')
      )
        delete expected.courseLabel;
    }
    expect(body).toEqual(expected);
    await expectTaskState(body);
    return body;
  }

  async function unchangedTask(start: ResourceResponse, action: TaskAction) {
    const response = await taskRequest(start, action).expect(
      typeof action === 'string' ? 201 : 200,
    );
    expect(response.body).toEqual(start);
    await expectTaskState(start);
  }

  function expectTaskConflict(response: request.Response) {
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      statusCode: 409,
      code: 'RECORD_VERSION_CONFLICT',
      message: '记录版本不一致，请核对最新内容后再操作。',
      path: expect.any(String) as unknown,
      timestamp: expect.any(String) as unknown,
    });
  }

  function observeTaskRequests() {
    if (!app) throw new Error('RESOURCE_WRITE_APPLICATION_REQUIRED');
    const service = app.get<LearningTasksService>(LearningTasksService);
    // These spies call through unchanged and retain the server-side promises.
    // A client timeout must not allow fixture cleanup to race an ongoing write.
    const handlers = [
      jest.spyOn(service, 'publishTask'),
      jest.spyOn(service, 'updateTask'),
      jest.spyOn(service, 'archiveTask'),
    ];
    return async (requests: Promise<HttpOutcome>[]) => {
      try {
        await bounded(
          Promise.allSettled(requests),
          'RESOURCE_WRITE_HTTP_DRAIN_TIMEOUT',
          30000,
        );
        const pending: Promise<unknown>[] = [];
        for (const handler of handlers) {
          for (const result of handler.mock.results) {
            if (result.type === 'return')
              pending.push(Promise.resolve(result.value));
          }
        }
        await bounded(
          Promise.allSettled(pending),
          'RESOURCE_WRITE_HANDLER_DRAIN_TIMEOUT',
          30000,
        );
      } finally {
        for (const handler of handlers) handler.mockRestore();
      }
    };
  }

  // Pause the first request after real validation, or immediately before its
  // real conditional write for archive (which does not validate a ZIP).
  function pauseNextTaskRequest(action: TaskAction) {
    if (!app || !connection)
      throw new Error('RESOURCE_WRITE_APPLICATION_REQUIRED');
    const reader = app.get<AiContextReaderService>(AiContextReaderService);
    const validate = reader.validateForSave.bind(
      reader,
    ) as AiContextReaderService['validateForSave'];
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = connection.model<Task>(Task.name).collection;
    const write = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const closeRequests = observeTaskRequests();
    let entered: () => void = () => undefined;
    let release: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function wait() {
      entered();
      await bounded(released, 'RESOURCE_WRITE_RELEASE_TIMEOUT', 20000);
    }
    const writes = jest.spyOn(collection, 'findOneAndUpdate');
    const legacyWrites = jest.spyOn(
      connection.model<Task>(Task.name).collection,
      'updateOne',
    );
    const validation = jest.spyOn(reader, 'validateForSave');
    if (action === 'archive') {
      writes.mockImplementationOnce(async (...args) => {
        await wait();
        return write(...args);
      });
    } else {
      validation.mockImplementationOnce(async (references) => {
        await validate(references);
        await wait();
      });
    }
    return {
      reached: () => bounded(reached, 'RESOURCE_WRITE_ENTRY_TIMEOUT', 5000),
      release,
      writes,
      legacyWrites,
      validation,
      close: async (requests: Promise<HttpOutcome>[]) => {
        release();
        try {
          await closeRequests(requests);
        } finally {
          validation.mockRestore();
          writes.mockRestore();
          legacyWrites.mockRestore();
        }
      },
    };
  }

  beforeAll(async () => {
    console.info(
      `Teaching resource fixture: ${namespace}; teacher ID: ${teacherId.toHexString()}`,
    );
    connection = await openAuthTestConnection({ budgetModelReads: true });
    readbackConnection = await openAuthTestConnection();
    const contextReader = new AiContextReaderService();
    Object.defineProperty(contextReader, 'resourceRoot', {
      value: resolve(__dirname, 'fixtures'),
    });
    // Real HTTP/models use the gated real connection without automatic DDL.
    moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .overrideProvider(AiContextReaderService)
      .useValue(contextReader)
      .compile();
    transactionConnection = moduleFixture.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    await assertAuthTestConnection(transactionConnection);
    await prepareAuthSessionIndexes();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    await assertReportSnapshotE2eConnections(app, readbackConnection);
    db = readbackConnection.db;
    if (!db) throw new Error('RESOURCE_WRITE_DATABASE_REQUIRED');
    console.info(
      'Teaching resource connections: default, named transaction and independent Mongo readback each verified on standard_test / eduforge_test / loopback rs0 PRIMARY.',
    );
    const users = app.get<Model<User>>(getModelToken(User.name));
    await createFixtureUser(users, {
      _id: teacherId,
      email,
      roles: ['teacher'],
      status: UserStatus.Active,
      passwordHash: await hashPassword(password),
      credentialVersion: 0,
      passwordResetRequestedAt: null,
    });
    httpServer = app.getHttpServer() as Server;
    agent = request.agent(httpServer);
    await agent
      .post('/api/auth/login')
      .timeout(timeout)
      .send({ email, password })
      .expect(201);
    for (const family of ['course', 'classroom', 'task'] as const) {
      const response = await post(family, validCreate(family)).expect(201);
      const body = response.body as ResourceResponse;
      expect(Types.ObjectId.isValid(body.id)).toBe(true);
      ids[family] = body.id;
      expect(body.version).toBe(0);
      versions[family] = body.version;
    }
  });

  afterAll(async () => {
    const cleanup = async () => {
      if (connection?.db && readbackConnection && db) {
        await assertAuthTestConnection(connection);
        await assertAuthTestConnection(readbackConnection);
        const userRows = await db
          .collection<{ _id: Types.ObjectId; email: string; roles: string[] }>(
            'users',
          )
          .find(
            { $or: [{ _id: teacherId }, { email }] },
            {
              projection: { _id: 1, email: 1, roles: 1 },
              maxTimeMS: 5000,
              signal: AbortSignal.timeout(5000),
            },
          )
          .toArray();
        if (
          userRows.some(
            (row) =>
              !row._id.equals(teacherId) ||
              row.email !== email ||
              row.roles.length !== 1 ||
              row.roles[0] !== 'teacher',
          )
        )
          throw new Error('RESOURCE_WRITE_USER_OWNERSHIP_MISMATCH');
        // Ownership remains identifiable even when an invalid POST unexpectedly
        // creates a record with no usable name/code, or its response was lost.
        const writer = connection.db;
        const readback = db;
        const deletions: Record<string, () => unknown> = {};
        const tasks = await ownedRows('task');
        const taskIds = tasks.map((row) => row._id);
        for (const family of ['task', 'classroom', 'course'] as const) {
          const owned = family === 'task' ? tasks : await ownedRows(family);
          for (const row of owned) {
            deletions[family + ' ' + row._id.toHexString()] = () =>
              deleteFixtureRows(writer, collection(family).collectionName, {
                _id: row._id,
                ...ownership(family),
              });
          }
        }
        deletions.sessions = () =>
          deleteFixtureRows(writer, 'sessions', { userId: teacherId }, 0);
        const resetRows = await db
          .collection<{ userId: Types.ObjectId; email: string }>(
            'passwordresettokens',
          )
          .find(
            { userId: teacherId },
            {
              projection: { _id: 0, userId: 1, email: 1 },
              maxTimeMS: 5000,
              signal: AbortSignal.timeout(5000),
            },
          )
          .toArray();
        if (resetRows.some((row) => row.email !== email))
          throw new Error('RESOURCE_WRITE_RESET_OWNERSHIP_MISMATCH');
        deletions.resets = () =>
          deleteFixtureRows(
            writer,
            'passwordresettokens',
            { userId: teacherId, email },
            0,
          );
        deletions.users = () =>
          deleteFixtureRows(writer, 'users', {
            _id: teacherId,
            email,
            roles: ['teacher'],
          });
        await runFixtureDeletesAndVerify(writer, deletions, async (deleted) => {
          const residual = await readFixtureCounts(
            {
              task: [collection('task').collectionName, ownership('task')],
              classroom: [
                collection('classroom').collectionName,
                ownership('classroom'),
              ],
              course: [
                collection('course').collectionName,
                ownership('course'),
              ],
              session: ['sessions', { userId: teacherId }],
              reset: ['passwordresettokens', { userId: teacherId }],
              user: ['users', { $or: [{ _id: teacherId }, { email }] }],
              job: ['aifeedbackjobs', { taskId: { $in: taskIds } }],
            } satisfies Record<string, [string, mongo.Document]>,
            ([name, filter]) =>
              readback.collection(name).countDocuments(filter, {
                maxTimeMS: 5000,
                signal: AbortSignal.timeout(5000),
                readPreference: 'primary',
              }),
          );
          console.info('Teaching resource scoped residual', residual);
          if (deleted)
            expect(Object.values(residual)).toEqual([0, 0, 0, 0, 0, 0, 0]);
        });
      }
    };
    const closeConnection = async (current: Connection | undefined) => {
      if (current && current.readyState !== STATES.disconnected)
        await current.close();
      if (current) expect(current.readyState).toBe(STATES.disconnected);
    };
    try {
      await runFixtureSteps(
        {
          cleanup,
          closeApp: () => (app ? app.close() : moduleFixture?.close()),
          closeConnections: () =>
            runFixtureSteps(
              {
                default: () => closeConnection(connection),
                transaction: () => closeConnection(transactionConnection),
                independent: () => closeConnection(readbackConnection),
              },
              'parallel',
            ),
          verifyClosed: () => {
            if (httpServer) expect(httpServer.listening).toBe(false);
            console.info(
              'Teaching resource cleanup: Mongo connection disconnected; HTTP server closed or not started.',
            );
          },
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('preserves existing trim rules and the exact multiline description on legal creation', async () => {
    expect(await raw('course')).toMatchObject({
      name: '  合法课程名称  ',
      term: '  2026-Fall  ',
      status: 'ACTIVE',
    });
    expect((await raw('course'))?.code).toBe(`${namespace}-1`);
    expect(await raw('classroom')).toMatchObject({
      name: '  合法班级名称  ',
      status: 'ACTIVE',
    });
    expect(await raw('task')).toMatchObject({
      title: `${namespace}-3`,
      description,
      knowledgeModule: '基础模块',
      courseLabel: 'Java 程序设计',
    });
    const response = await get('task').expect(200);
    expect((response.body as ResourceResponse).description).toBe(description);
  });

  it.each(['course', 'classroom', 'task'] as const)(
    'reads actual BSON dates at and before the epoch for %s',
    async (family) => {
      if (!db) throw new Error('RESOURCE_WRITE_DATABASE_REQUIRED');
      const name = names[family];
      const before = await raw(family);
      if (!before) throw new Error('RESOURCE_WRITE_FIXTURE_REQUIRED');
      const filter = { _id: before._id, ...ownership(family) };
      const update = async (change: mongo.Document) => {
        if (!db) throw new Error('RESOURCE_WRITE_DATABASE_REQUIRED');
        const result = await runAuthTestWrite(
          db,
          { update: name, updates: [{ q: filter, u: change }] },
          { collection: name, filter },
        );
        expect(result.n).toBe(1);
      };
      const time = new Date(0);
      const timeBeforeEpoch = new Date(-1);
      try {
        await update({ $set: { createdAt: timeBeforeEpoch, updatedAt: time } });
        expect((await get(family).expect(200)).body).toMatchObject({
          createdAt: timeBeforeEpoch.toISOString(),
          updatedAt: time.toISOString(),
        });
        await update({ $set: { createdAt: time } });
        expect((await get(family).expect(200)).body).toMatchObject({
          createdAt: time.toISOString(),
          updatedAt: time.toISOString(),
        });
      } finally {
        await update({
          $set: { createdAt: before.createdAt, updatedAt: before.updatedAt },
        });
      }
    },
  );

  it('keeps task classification in PATCH-title response, fresh GET, raw Mongo and the original-label list', async () => {
    const title = `${namespace}-renamed`;
    const updated = await patchSharedTask({ title });
    const fetched = await get('task').expect(200);
    const list = await agent
      .get(paths.task)
      .query({ courseLabel: 'Java 程序设计', scope: 'mine' })
      .timeout(timeout)
      .expect(200);
    const items = (list.body as { items: ResourceResponse[] }).items;
    expect((updated.body as ResourceResponse).courseLabel).toBe(
      'Java 程序设计',
    );
    expect((fetched.body as ResourceResponse).courseLabel).toBe(
      'Java 程序设计',
    );
    expect(await raw('task')).toMatchObject({
      title,
      courseLabel: 'Java 程序设计',
      description,
    });
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: ids.task, courseLabel: 'Java 程序设计' }),
      ]),
    );
  });

  it('updates a legal trimmed task classification', async () => {
    const response = await patchSharedTask({
      courseLabel: '  Python 程序设计  ',
    });
    expect((response.body as ResourceResponse).courseLabel).toBe(
      'Python 程序设计',
    );
    expect((await raw('task'))?.courseLabel).toBe('Python 程序设计');
  });

  it('preserves inherited method names and compares the complete nested rubric', async () => {
    const rubric = { criterion: { toString: 'Explain the output' } };
    const created = await createLifecycleTask('DRAFT', { rubric });
    expect(created.rubric).toEqual(rubric);
    await unchangedTask(created, { rubric });
    const updatedRubric = {
      criterion: { toString: 'Explain the revised output' },
    };
    const saved = await changeTask(created, { rubric: updatedRubric });
    expectTaskConflict(
      await patchTask(created, {
        rubric: { notes: 'Must not overwrite the revised rubric' },
      }),
    );
    await expectTaskState(saved);
  });

  it('preserves exact BSON-shaped rubric values in template reads, receipts and versioned writes', async () => {
    const root = { $ref: 'namespace.scoring', $id: 'root-id', $db: 'root-db' };
    const branch = {
      $ref: 'namespace.topic',
      $id: 'topic-id',
      $db: 'topic-db',
    };
    const item = { $ref: 'namespace.step', $id: 'step-id', $db: 'step-db' };
    const rubric = { ...root, branch, items: [item, false] };
    const created = await post('task', {
      ...validCreate('task'),
      rubric,
    }).expect(201);
    const { id } = created.body as ResourceResponse;
    const taskId = new Types.ObjectId(id);
    const field = (path: string | mongo.Document, name: string) => ({
      $getField: { field: { $literal: name }, input: path },
    });
    const literalValues = (path: string | mongo.Document) => ({
      type: { $type: path },
      ref: field(path, '$ref'),
      id: field(path, '$id'),
      db: field(path, '$db'),
    });
    const readRubric = () =>
      collection('task')
        .aggregate(
          [
            { $match: { _id: taskId, createdBy: teacherId } },
            {
              $project: {
                _id: 0,
                root: literalValues('$rubric'),
                branch: literalValues('$rubric.branch'),
                item: literalValues({ $arrayElemAt: ['$rubric.items', 0] }),
                notes: '$rubric.notes',
              },
            },
          ],
          { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
        )
        .toArray();
    const original = await readRubric();
    const detail = await fetchTask(id).expect(200);
    const list = await agent
      .get(paths.task)
      .query({ scope: 'mine', limit: 100 })
      .timeout(timeout)
      .expect(200);
    const listing = (list.body as { items: ResourceResponse[] }).items.find(
      (entry) => entry.id === id,
    );
    const title = `${namespace}-bson-rubric`;
    const start = created.body as ResourceResponse;
    const renamed = await patchTask(start, { title }).expect(200);
    const current = renamed.body as ResourceResponse;
    expect(current.version).toBe(start.version + 1);
    const equal = await patchTask(current, {
      rubric: {
        items: rubric.items,
        branch,
        $db: root.$db,
        $id: root.$id,
        $ref: root.$ref,
      },
    }).expect(200);
    expect(equal.body).toEqual(current);
    expect(await readRubric()).toEqual(original);

    // These different values would collide if read from a hydrated DBRef.
    const reduced = {
      $ref: 'scoring',
      $id: 'root-id',
      $db: 'namespace',
      branch: { $ref: 'topic', $id: 'topic-id', $db: 'namespace' },
      items: [{ $ref: 'step', $id: 'step-id', $db: 'namespace' }, false],
    };
    const changed = (await patchTask(current, { rubric: reduced }).expect(200))
      .body as ResourceResponse;
    expect(changed).toMatchObject({
      version: current.version + 1,
      rubric: reduced,
    });
    expect((await fetchTask(id).expect(200)).body).toMatchObject({
      rubric: reduced,
    });
    expect((await readRubric())[0]).toMatchObject({
      root: { ref: reduced.$ref, id: reduced.$id, db: reduced.$db },
      branch: {
        ref: reduced.branch.$ref,
        id: reduced.branch.$id,
        db: reduced.branch.$db,
      },
      item: { ref: 'step', id: 'step-id', db: 'namespace' },
    });
    const updated = { ...rubric, notes: 'Updated rubric' };
    const accepted = await patchTask(changed, { rubric: updated });
    expect(accepted.body).toHaveProperty('version', changed.version + 1);
    const published = await lifecycle(
      accepted.body as ResourceResponse,
      'publish',
    );
    const repeated = await lifecycle(
      published.body as ResourceResponse,
      'publish',
    );
    expect(repeated.body).toEqual(published.body);
    const archived = await lifecycle(
      repeated.body as ResourceResponse,
      'archive',
    );
    const final = await fetchTask(id).expect(200);

    const receipt = (response: request.Response) => ({
      status: response.status,
      rubric: (response.body as ResourceResponse).rubric,
    });
    const storedValues = ({ $ref, $id, $db }: typeof root) => ({
      type: 'object',
      ref: $ref,
      id: $id,
      db: $db,
    });
    const comparisons = {
      root: storedValues(root),
      branch: storedValues(branch),
      item: storedValues(item),
    };
    expect({
      created: receipt(created),
      detail: receipt(detail),
      list: listing?.rubric,
      renamed: receipt(renamed),
      original,
      accepted: receipt(accepted),
      published: receipt(published),
      repeated: receipt(repeated),
      archived: receipt(archived),
      final: receipt(final),
      stored: await readRubric(),
    }).toEqual({
      created: { status: 201, rubric },
      detail: { status: 200, rubric },
      list: rubric,
      renamed: { status: 200, rubric },
      original: [comparisons],
      accepted: { status: 200, rubric: updated },
      published: { status: 201, rubric: updated },
      repeated: { status: 201, rubric: updated },
      archived: { status: 201, rubric: updated },
      final: { status: 200, rubric: updated },
      stored: [{ ...comparisons, notes: updated.notes }],
    });
  });

  it.each([
    { kind: 'empty', value: '' },
    { kind: 'whitespace', value: ' \t\r\n ' },
    { kind: 'null', value: null },
  ])(
    'clears task classification for explicit $kind after restoring a classified state',
    async ({ value }) => {
      await establishJavaClassification();
      const response = await patchSharedTask({ courseLabel: value });
      const fetched = await get('task').expect(200);
      expect((response.body as ResourceResponse).courseLabel).toBeUndefined();
      expect((fetched.body as ResourceResponse).courseLabel).toBeUndefined();
      const stored = await raw('task');
      expect(stored).not.toBeNull();
      expect(stored?.courseLabel).toBeUndefined();
    },
  );

  it.each(['not-a-course-label', 42])(
    'rejects invalid classification %p atomically',
    async (value) => {
      await establishJavaClassification();
      const before = await raw('task');
      const response = await patch('task', {
        expectedVersion: versions.task,
        title: `${namespace}-must-not-save`,
        courseLabel: value,
      });
      const after = await raw('task');
      expectValidation400(response, 'courseLabel', `${paths.task}/${ids.task}`);
      expect({ status: response.status, after }).toEqual({
        status: 400,
        after: before,
      });
    },
  );

  it.each([
    { family: 'course' as const, field: 'name', value: '  修改后的课程名称  ' },
    {
      family: 'classroom' as const,
      field: 'name',
      value: '  修改后的班级名称  ',
    },
    {
      family: 'task' as const,
      field: 'description',
      value: updatedDescription,
    },
  ])(
    'allows partial $family updates and preserves every omitted field including status',
    async ({ family, field, value }) => {
      const before = await raw(family);
      if (!before) throw new Error('RESOURCE_WRITE_FIXTURE_REQUIRED');
      const updated = await patch(family, {
        [field]: value,
        expectedVersion: versions[family],
      }).expect(200);
      const receipt = updated.body as ResourceResponse;
      expect(receipt).toMatchObject({
        id: ids[family],
        version: versions[family] + 1,
      });
      versions[family] = receipt.version;
      const after = await raw(family);
      expect(after?.updatedAt).toBeInstanceOf(Date);
      expect(after).toEqual({
        ...before,
        [field]: value,
        __v: receipt.version,
        updatedAt: after?.updatedAt,
      });
      const response = await get(family).expect(200);
      expect(response.body).toHaveProperty('version', receipt.version);
      expect((response.body as ResourceResponse)[field]).toBe(value);
      expect((response.body as ResourceResponse).status).toBe(before.status);
    },
  );

  it.each(postCases)(
    'POST $family rejects $kind $field without creating a resource',
    async ({ family, field, value }) => {
      const before = await ownedRows(family);
      const body = validCreate(family);
      if (value === undefined) delete body[field];
      else body[field] = value;
      const response = await post(family, body);
      const after = await ownedRows(family);
      expectValidation400(response, field, paths[family]);
      expect({ status: response.status, after }).toEqual({
        status: 400,
        after: before,
      });
    },
  );

  it.each(patchCases)(
    'PATCH $family rejects $kind $field without any persisted change',
    async ({ family, field, value }) => {
      const before = await raw(family);
      const response = await patch(family, {
        [field]: value,
        expectedVersion: versions[family],
      });
      const after = await raw(family);
      expectValidation400(response, field, `${paths[family]}/${ids[family]}`);
      expect({ status: response.status, after }).toEqual({
        status: 400,
        after: before,
      });
    },
  );

  it.each([
    { family: 'course' as const, value: null },
    { family: 'classroom' as const, value: null },
    { family: 'course' as const, value: 'INVALID' },
    { family: 'classroom' as const, value: 'INVALID' },
  ])(
    'rejects explicit invalid $family status %p without saving a legal sibling change',
    async ({ family, value }) => {
      const before = await raw(family);
      const response = await patch(family, {
        expectedVersion: versions[family],
        name: `${namespace}-must-not-save`,
        status: value,
      });
      const after = await raw(family);
      expectValidation400(
        response,
        'status',
        `${paths[family]}/${ids[family]}`,
      );
      expect({ status: response.status, after }).toEqual({
        status: 400,
        after: before,
      });
    },
  );

  it('distinguishes normalized and omitted template fields from real changes', async () => {
    let current = await createLifecycleTask();
    expect(current).not.toHaveProperty('difficulty');
    await unchangedTask(current, {});
    await unchangedTask(current, { status: 'DRAFT' });
    await unchangedTask(current, {
      title: current.title,
      description,
      knowledgeModule: '基础模块',
      visibility: 'PRIVATE',
      courseLabel: 'Java 程序设计',
    });
    await unchangedTask(current, {
      title: '  ' + String(current.title) + ' ',
      knowledgeModule: ' 基础模块 ',
      visibility: ' private ',
      courseLabel: ' Java 程序设计 ',
    });
    await unchangedTask(current, { visibility: '  ' });
    current = await changeTask(
      current,
      {
        title: '  Trimmed title ',
        knowledgeModule: ' 新模块  ',
        visibility: ' shared ',
        status: 'DRAFT',
      },
      {
        title: 'Trimmed title',
        knowledgeModule: '新模块',
        visibility: 'SHARED',
      },
    );
    expect(current).not.toHaveProperty('difficulty');
    current = await changeTask(current, { description: description + ' ' });
    current = await changeTask(
      current,
      { courseLabel: null },
      { courseLabel: undefined },
    );
    for (const courseLabel of ['', '  ', null])
      await unchangedTask(current, { courseLabel });
    current = await changeTask(
      current,
      { courseLabel: ' 未分类 ' },
      { courseLabel: '未分类' },
    );
    for (const difficulty of ['', 'easy', 'medium', 'hard', '']) {
      current = await changeTask(current, { difficulty });
      await unchangedTask(current, { difficulty });
    }
    current = await changeTask(current, { visibility: 'PRIVATE' });
    expect(current).toMatchObject({
      difficulty: '',
      courseLabel: '未分类',
      description: description + ' ',
    });
  });

  it('rejects same-target, future and ABA writes without version repair', async () => {
    const start = await createLifecycleTask();
    const changed = await changeTask(start, {
      description: updatedDescription,
    });
    expectTaskConflict(
      await patchTask(start, { description: updatedDescription }),
    );
    expectTaskConflict(
      await patchTask(
        { ...changed, version: changed.version + 1 },
        { description },
      ),
    );
    await expectTaskState(changed);
    const restored = await changeTask(changed, { description });
    expectTaskConflict(
      await patchTask(start, { description: updatedDescription }),
    );
    await expectTaskState(restored);
  });

  it('preserves literal descriptions, rubric presence, JSON structure and array order', async () => {
    let current = await createLifecycleTask('DRAFT', {
      description: literalDescription,
    });
    expect(current.description).toBe(literalDescription);
    expect(current).not.toHaveProperty('rubric');
    current = await changeTask(current, { rubric: null });
    await unchangedTask(current, { rubric: null });
    current = await changeTask(current, { rubric: {} });
    await unchangedTask(current, { rubric: {} });
    const criteria = [
      ...originalRubric.criteria,
      { name: 'design', points: 2, detail: '$literal' },
    ];
    current = await changeTask(current, {
      rubric: { ...originalRubric, criteria },
    });
    await unchangedTask(current, {
      rubric: {
        criteria: criteria.map(({ name, points, detail }) => ({
          detail,
          points,
          name,
        })),
        notes: originalRubric.notes,
      },
    });
    await changeTask(current, {
      rubric: { ...originalRubric, criteria: [...criteria].reverse() },
    });
  });

  it('distinguishes omitted and empty ZIP references, values, archive order and entry order', async () => {
    let current = await createLifecycleTask();
    expect(current).not.toHaveProperty('aiContextRefs');
    for (const aiContextRefs of [
      [],
      [references[0]],
      references,
      [...references].reverse(),
      reorderedReferences,
    ]) {
      current = await changeTask(current, { aiContextRefs });
      await unchangedTask(current, { aiContextRefs });
    }
    const invalid = await patchTask(current, {
      title: 'Must not be saved with invalid materials',
      aiContextRefs: [
        { archivePath: 'ai-context/absent.zip', entryPaths: ['x.txt'] },
      ],
    }).expect(400);
    expect(invalid.body).not.toHaveProperty('code');
    await expectTaskState(current);
    const cleared = await changeTask(current, { aiContextRefs: [] });
    await unchangedTask(cleared, { aiContextRefs: [] });
  });

  const archiveError = 'Only published task templates can be archived';
  const editError = 'Archived tasks cannot be updated';
  const publishError = 'Archived task templates cannot be published';
  const statusError =
    'Task template status must be changed through lifecycle actions';

  it('enforces lifecycle constraints, advances once per transition and preserves first publication', async () => {
    const start = await createLifecycleTask();
    expect((await lifecycle(start, 'archive').expect(400)).body).toHaveProperty(
      'message',
      archiveError,
    );
    expect(
      (
        await patchTask(start, {
          title: 'Forbidden',
          status: 'PUBLISHED',
        }).expect(400)
      ).body,
    ).toHaveProperty('message', statusError);
    await expectTaskState(start);
    const published = await changeTask(start, 'publish');
    await unchangedTask(published, 'publish');
    expectTaskConflict(await lifecycle(start, 'publish'));
    await expectTaskState(published);
    const archived = await changeTask(published, 'archive');
    expect(
      (await patchTask(archived, { title: 'Forbidden' }).expect(400)).body,
    ).toHaveProperty('message', editError);
    expect(
      (await lifecycle(archived, 'publish').expect(400)).body,
    ).toHaveProperty('message', publishError);
    expect(
      (await lifecycle(archived, 'archive').expect(400)).body,
    ).toHaveProperty('message', archiveError);
    await expectTaskState(archived);

    const direct = await createLifecycleTask('PUBLISHED');
    await changeTask(direct, 'archive');
  });

  async function raceTask(
    start: ResourceResponse,
    delayedAction: TaskAction,
    winnerAction: TaskAction,
    stateError?: string,
    followUp?: TaskAction,
  ) {
    const gate = pauseNextTaskRequest(delayedAction);
    const delayed = startHttp(
      taskRequest(start, delayedAction, { response: 25000, deadline: 30000 }),
    );
    try {
      await gate.reached();
      const winner = await changeTask(start, winnerAction);
      const final = followUp ? await changeTask(winner, followUp) : winner;
      gate.release();
      const rejected = await httpResponse(delayed);
      if (stateError) {
        expect(rejected.status).toBe(400);
        expect(rejected.body).toMatchObject({ message: stateError });
        expect(rejected.body).not.toHaveProperty('code');
      } else expectTaskConflict(rejected);
      await expectTaskState(final);
      const noChange =
        typeof delayedAction === 'object' &&
        Object.keys(delayedAction).length === 0;
      if (noChange) {
        expect(gate.validation.mock.calls[0]).toEqual([references]);
      }
      // Observe actual conditional writes. Only a real winner may match.
      const results = await Promise.all(
        gate.writes.mock.results.map((result) => {
          if (result.type !== 'return')
            throw new Error('RESOURCE_WRITE_RECEIPT_REQUIRED');
          return result.value;
        }),
      );
      const successes = followUp ? 2 : 1;
      expect(results.filter((row) => row !== null)).toHaveLength(successes);
      expect(results.filter((row) => row === null)).toHaveLength(
        noChange ? 0 : 1,
      );
      expect(gate.legacyWrites).not.toHaveBeenCalled();
      if (
        winnerAction === 'publish' &&
        delayedAction === 'publish' &&
        !followUp
      ) {
        for (const [filter] of gate.writes.mock.calls)
          expect(filter).toMatchObject({
            _id: new Types.ObjectId(start.id),
            createdBy: teacherId,
            status: 'DRAFT',
          });
        expect(results.find((row) => row !== null)).toMatchObject({
          _id: new Types.ObjectId(start.id),
          status: 'PUBLISHED',
          __v: winner.version,
          publishedAt: new Date(winner.publishedAt as string),
        });
      }
      console.info(
        'Task competition',
        JSON.stringify({
          id: start.id,
          delayed:
            typeof delayedAction === 'string'
              ? delayedAction
              : Object.keys(delayedAction),
          winner:
            typeof winnerAction === 'string'
              ? winnerAction
              : Object.keys(winnerAction),
          winnerStatus: typeof winnerAction === 'string' ? 201 : 200,
          delayedStatus: rejected.status,
          versions: [start.version, final.version],
          updatedAt: [start.updatedAt, final.updatedAt],
          publishedAt: final.publishedAt,
          status: final.status,
        }),
      );
      return final;
    } finally {
      await gate.close([delayed]);
    }
  }

  it.each([
    {
      name: 'same field, different values',
      winner: { title: 'First' },
      delayed: { title: 'Second' },
    },
    {
      name: 'same new value',
      winner: { title: 'First' },
      delayed: { title: 'First' },
    },
    {
      name: 'different ordinary fields',
      winner: { knowledgeModule: 'New module' },
      delayed: { title: 'Second' },
    },
    {
      name: 'description and rubric',
      winner: { rubric: changedHiddenRubric },
      delayed: { description: updatedDescription },
    },
    {
      name: 'ZIP references and ordinary field',
      winner: { title: 'First' },
      delayed: { aiContextRefs: reorderedReferences },
    },
    {
      name: 'description and sibling',
      winner: { description: updatedDescription },
      delayed: { description: 'Stale', title: 'Second' },
    },
    {
      name: 'rubric and sibling',
      winner: { rubric: changedHiddenRubric },
      delayed: {
        rubric: { ...originalRubric, notes: 'Stale' },
        title: 'Second',
      },
    },
    {
      name: 'references and sibling',
      winner: { aiContextRefs: reorderedReferences },
      delayed: { aiContextRefs: [], title: 'Second' },
    },
    {
      name: 'multiple fields on both sides',
      winner: { title: 'First', knowledgeModule: 'New module' },
      delayed: { description: updatedDescription, visibility: 'SHARED' },
    },
  ])(
    'rejects a competing PATCH atomically for $name',
    async ({ winner, delayed }) => {
      const start = await createLifecycleTask('DRAFT', {
        rubric: originalRubric,
        aiContextRefs: references,
      });
      expect(start).toMatchObject({
        rubric: originalRubric,
        aiContextRefs: references,
        description,
      });
      await raceTask(start, delayed, winner);
    },
  );

  it('publishes only once in a draft race, then accepts a current-version repeat', async () => {
    const start = await createLifecycleTask();
    const winner = await raceTask(start, 'publish', 'publish');
    await unchangedTask(winner, 'publish');
  });

  it('rejects a delayed publish after publication and archive', async () => {
    await raceTask(
      await createLifecycleTask(),
      'publish',
      'publish',
      publishError,
      'archive',
    );
  });

  it('rejects a delayed disjoint edit across publication and a new revision', async () => {
    const start = await createLifecycleTask('DRAFT', {
      rubric: { notes: 'Initial grading guidance' },
    });
    expect(start.rubric).toEqual({ notes: 'Initial grading guidance' });
    await raceTask(start, { title: '  Stale  ' }, 'publish', undefined, {
      description: updatedDescription,
      rubric: {},
    });
  });

  it('rejects the second archive by state after an overlapping archive', async () => {
    await raceTask(
      await createLifecycleTask('PUBLISHED'),
      'archive',
      'archive',
      archiveError,
    );
  });

  it('rejects a publish after a draft edit', async () => {
    await raceTask(await createLifecycleTask(), 'publish', {
      title: 'Edited draft',
    });
  });

  it('distinguishes omitted and explicit stale status after publication', async () => {
    await raceTask(await createLifecycleTask(), { title: 'Stale' }, 'publish');
    await raceTask(
      await createLifecycleTask(),
      { title: 'Stale', status: 'DRAFT' },
      'publish',
      statusError,
    );
  });

  it('retains the first publication and rejects the archive after an edit', async () => {
    await raceTask(await createLifecycleTask('PUBLISHED'), 'archive', {
      title: 'Edited published template',
    });
  });

  it('rejects a delayed edit after archive', async () => {
    await raceTask(
      await createLifecycleTask('PUBLISHED'),
      { title: 'Stale', description: 'Stale text' },
      'archive',
      editError,
    );
  });

  it('rechecks the version after unchanged PATCH validation while an ordinary edit wins', async () => {
    const start = await createLifecycleTask('DRAFT', {
      aiContextRefs: references,
    });
    await raceTask(start, {}, { title: 'Edited during validation' });
  });

  it('rechecks state after unchanged PATCH validation while archive wins', async () => {
    const start = await createLifecycleTask('PUBLISHED', {
      aiContextRefs: references,
    });
    await raceTask(start, {}, 'archive', editError);
  });

  it('returns and stores exact literal description and ordered references from POST and conditional PATCH', async () => {
    const created = await post('task', {
      ...validCreate('task'),
      description: literalDescription,
      aiContextRefs: references,
      rubric: null,
    }).expect(201);
    const { id } = created.body as ResourceResponse;
    expect(created.body).toMatchObject({
      description: literalDescription,
      aiContextRefs: references,
      rubric: null,
    });
    expect(await storedTask(id)).toMatchObject({
      description: literalDescription,
      aiContextRefs: references,
      rubric: null,
      courseLabel: 'Java 程序设计',
    });

    const saved = await patchTask(created.body as ResourceResponse, {
      description: updatedDescription,
      aiContextRefs: reorderedReferences,
      rubric: originalRubric,
      courseLabel: ' \t ',
    }).expect(200);
    const finalContent = {
      description: updatedDescription,
      aiContextRefs: reorderedReferences,
      rubric: originalRubric,
    };
    const fetched = await fetchTask(id).expect(200);
    expect(saved.body).toHaveProperty('version', 1);
    expect(fetched.body).toHaveProperty('version', 1);
    expect(await storedTask(id)).toHaveProperty('__v', 1);
    for (const result of [
      saved.body as ResourceResponse,
      fetched.body as ResourceResponse,
      await storedTask(id),
    ]) {
      expect(result).toMatchObject(finalContent);
      expect(result).not.toHaveProperty('courseLabel');
    }
    const empty = await post('task', {
      ...validCreate('task'),
      courseLabel: ' ',
      aiContextRefs: [],
    }).expect(201);
    const emptyId = (empty.body as ResourceResponse).id;
    expect(empty.body).toMatchObject({ aiContextRefs: [] });
    expect(empty.body).not.toHaveProperty('courseLabel');
    expect(await storedTask(emptyId)).toMatchObject({ aiContextRefs: [] });
    expect(await storedTask(emptyId)).not.toHaveProperty('courseLabel');
  });

  it('rejects legacy expected request shapes without a sibling write', async () => {
    const start = await createLifecycleTask();
    const before = await storedTask(start.id);
    for (const expected of [
      null,
      {},
      { description: { value: description } },
      { description: {} },
      { description: { value: null } },
      { description: { value: ' \n \t ' } },
      { aiContextRefs: { value: null } },
      {
        aiContextRefs: {
          value: [{ ...references[0], metadata: 'unrecognized' }],
        },
      },
    ]) {
      await patchTask(start, {
        title: 'Rejected sibling title',
        description: updatedDescription,
        aiContextRefs: [],
        expected,
      }).expect(400);
      expect(await storedTask(start.id)).toEqual(before);
    }
  });
});

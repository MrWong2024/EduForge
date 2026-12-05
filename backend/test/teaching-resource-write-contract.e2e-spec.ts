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

function expectPersistedData500(response: request.Response): void {
  expect(response.status).toBe(500);
  const body = response.body as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual([
    'message',
    'path',
    'statusCode',
    'timestamp',
  ]);
  expect(body).toMatchObject({
    statusCode: 500,
    message: 'Internal server error',
  });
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
  async function establishJavaClassification(): Promise<void> {
    await patch('task', { courseLabel: 'Java 程序设计' }).expect(200);
    expect((await raw('task'))?.courseLabel).toBe('Java 程序设计');
  }

  async function createLifecycleTask(status: 'DRAFT' | 'PUBLISHED' = 'DRAFT') {
    const response = await post('task', {
      ...validCreate('task'),
      status,
      rubric: { notes: 'Initial grading guidance' },
    }).expect(201);
    const body = response.body as ResourceResponse;
    expect(Types.ObjectId.isValid(body.id)).toBe(true);
    return body.id;
  }

  const lifecycle = (id: string, action: 'publish' | 'archive') =>
    agent.post(`${paths.task}/${id}/${action}`).timeout(timeout).send({});
  const fetchTask = (id: string) =>
    agent.get(`${paths.task}/${id}`).timeout(timeout);
  const patchTask = (
    id: string,
    body: Record<string, unknown>,
    requestTimeout = timeout,
  ) => agent.patch(`${paths.task}/${id}`).timeout(requestTimeout).send(body);
  const storedTask = (id: string) =>
    collection('task').findOne(
      { _id: new Types.ObjectId(id), createdBy: teacherId },
      {
        projection: {
          _id: 1,
          status: 1,
          publishedAt: 1,
          title: 1,
          description: 1,
          courseLabel: 1,
          rubric: 1,
          aiContextRefs: 1,
          updatedAt: 1,
        },
        maxTimeMS: 5000,
        signal: AbortSignal.timeout(5000),
      },
    );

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

  function pauseNextValidatedSave() {
    if (!app) throw new Error('RESOURCE_WRITE_APPLICATION_REQUIRED');
    const reader = app.get<AiContextReaderService>(AiContextReaderService);
    const validate = reader.validateForSave.bind(
      reader,
    ) as AiContextReaderService['validateForSave'];
    const closeRequests = observeTaskRequests();
    let entered: () => void = () => undefined;
    let release: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const spy = jest
      .spyOn(reader, 'validateForSave')
      .mockImplementation(async (references) => {
        await validate(references);
        if (!held) {
          held = true;
          entered();
          await bounded(
            released,
            'RESOURCE_WRITE_VALIDATION_RELEASE_TIMEOUT',
            20000,
          );
        }
      });
    return {
      reached: () =>
        bounded(reached, 'RESOURCE_WRITE_VALIDATION_ENTRY_TIMEOUT', 5000),
      release,
      close: async (requests: Promise<HttpOutcome>[]) => {
        release();
        try {
          await closeRequests(requests);
        } finally {
          spy.mockRestore();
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
    await assertAuthTestConnection(app.get<Connection>(getConnectionToken()));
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
    'reads actual BSON dates for %s and rejects invalid stored timestamps',
    async (family) => {
      if (!db) throw new Error('RESOURCE_WRITE_DATABASE_REQUIRED');
      const name = names[family];
      const before = await raw(family);
      if (!before) throw new Error('RESOURCE_WRITE_FIXTURE_REQUIRED');
      const filter = { _id: before._id, ...ownership(family) };
      const update = async (change: mongo.Document | mongo.Document[]) => {
        if (!db) throw new Error('RESOURCE_WRITE_DATABASE_REQUIRED');
        const result = await runAuthTestWrite(
          db,
          { update: name, updates: [{ q: filter, u: change }] },
          { collection: name, filter },
        );
        expect(result.n).toBe(1);
      };
      const fields = ['createdAt', 'updatedAt'] as const;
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

        for (const field of fields) {
          const cases: {
            type: string;
            change: mongo.Document | mongo.Document[];
          }[] = [
            { type: 'missing', change: { $unset: { [field]: '' } } },
            { type: 'null', change: { $set: { [field]: null } } },
            {
              type: 'string',
              change: { $set: { [field]: time.toISOString() } },
            },
            { type: 'array', change: { $set: { [field]: [time] } } },
            {
              type: 'date',
              change: [
                {
                  $set: {
                    [field]: {
                      $toDate: mongo.Long.fromString('8640000000000001'),
                    },
                  },
                },
              ],
            },
          ];
          for (const { type, change } of cases) {
            await update(change);
            const types = await db
              .collection(name)
              .aggregate(
                [
                  { $match: filter },
                  { $project: { _id: 0, type: { $type: `$${field}` } } },
                ],
                { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
              )
              .toArray();
            expect(types).toEqual([{ type }]);
            expectPersistedData500(await get(family));
          }
          await update({ $set: { [field]: time } });
        }
      } finally {
        await update({
          $set: { createdAt: before.createdAt, updatedAt: before.updatedAt },
        });
      }
    },
  );

  it('keeps task classification in PATCH-title response, fresh GET, raw Mongo and the original-label list', async () => {
    const title = `${namespace}-renamed`;
    const updated = await patch('task', { title }).expect(200);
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
    const response = await patch('task', {
      courseLabel: '  Python 程序设计  ',
    }).expect(200);
    expect((response.body as ResourceResponse).courseLabel).toBe(
      'Python 程序设计',
    );
    expect((await raw('task'))?.courseLabel).toBe('Python 程序设计');
  });

  it('persists ordinary rubric keys named after inherited methods', async () => {
    const rubric = { criterion: { toString: 'Explain the output' } };
    const created = await post('task', {
      ...validCreate('task'),
      rubric,
    }).expect(201);
    const { id } = created.body as ResourceResponse;
    const before = await storedTask(id);
    const stale = await patchTask(id, {
      rubric: { notes: 'Must not overwrite the original rubric' },
      expected: {
        rubric: { value: { criterion: { toString: 'Different output' } } },
      },
    });
    const attempted = await storedTask(id);
    const updatedRubric = {
      criterion: { toString: 'Explain the revised output' },
    };
    const valid = await patchTask(id, {
      rubric: updatedRubric,
      expected: { rubric: { value: rubric } },
    });
    const after = await storedTask(id);
    expect({
      createRubric: (created.body as ResourceResponse).rubric,
      storedAfterCreate: before?.rubric,
      staleStatus: stale.status,
      staleCode: (stale.body as ResourceResponse).code,
      storedAfterStalePatch: attempted?.rubric,
      validStatus: valid.status,
      validRubric: (valid.body as ResourceResponse).rubric,
      storedAfterValidPatch: after?.rubric,
    }).toEqual({
      createRubric: rubric,
      storedAfterCreate: rubric,
      staleStatus: 409,
      staleCode: 'TASK_TEMPLATE_CONTENT_CONFLICT',
      storedAfterStalePatch: rubric,
      validStatus: 200,
      validRubric: updatedRubric,
      storedAfterValidPatch: updatedRubric,
    });
  });

  it('preserves exact BSON-shaped rubric values in template reads, receipts and expected writes', async () => {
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
    const renamed = await patchTask(id, { title }).expect(200);

    const differentDb = await patchTask(id, {
      title: `${namespace}-rejected-title`,
      rubric: { notes: 'Do not write' },
      expected: { rubric: { value: { ...rubric, $db: 'different-db' } } },
    }).expect(409);
    expect(differentDb.body).toHaveProperty(
      'code',
      'TASK_TEMPLATE_CONTENT_CONFLICT',
    );
    expect(await readRubric()).toEqual(original);
    expect(await storedTask(id)).toHaveProperty('title', title);

    // These occurrences would collide if the original values were derived from a hydrated DBRef.
    const reduced = {
      $ref: 'scoring',
      $id: 'root-id',
      $db: 'namespace',
      branch: { $ref: 'topic', $id: 'topic-id', $db: 'namespace' },
      items: [{ $ref: 'step', $id: 'step-id', $db: 'namespace' }, false],
    };
    const rejected = await patchTask(id, {
      rubric: { notes: 'Do not write' },
      expected: { rubric: { value: reduced } },
    });
    const afterRejection = await readRubric();
    const updated = { ...rubric, notes: 'Updated rubric' };
    const accepted = await patchTask(id, {
      rubric: updated,
      expected: {
        rubric: {
          value: {
            items: rubric.items,
            branch,
            $db: root.$db,
            $id: root.$id,
            $ref: root.$ref,
          },
        },
      },
    });
    const published = await lifecycle(id, 'publish');
    const repeated = await lifecycle(id, 'publish');
    const archived = await lifecycle(id, 'archive');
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
      rejected: {
        status: rejected.status,
        code: (rejected.body as ResourceResponse).code,
      },
      afterRejection,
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
      rejected: { status: 409, code: 'TASK_TEMPLATE_CONTENT_CONFLICT' },
      afterRejection: [comparisons],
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
      const response = await patch('task', { courseLabel: value }).expect(200);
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
      await patch(family, { [field]: value }).expect(200);
      const after = await raw(family);
      expect(after?.updatedAt).toBeInstanceOf(Date);
      expect(after).toEqual({
        ...before,
        [field]: value,
        updatedAt: after?.updatedAt,
      });
      const response = await get(family).expect(200);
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
      const response = await patch(family, { [field]: value });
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

  it('rejects a delayed publish after another request publishes and archives the draft', async () => {
    const id = await createLifecycleTask();
    const gate = pauseNextValidatedSave();
    const delayed = startHttp(
      agent
        .post(`${paths.task}/${id}/publish`)
        .timeout({ response: 25000, deadline: 30000 })
        .send({}),
    );
    try {
      await gate.reached();
      const published = await lifecycle(id, 'publish').expect(201);
      const firstPublishedAt = (published.body as ResourceResponse).publishedAt;
      expect(typeof firstPublishedAt).toBe('string');
      const archived = await lifecycle(id, 'archive').expect(201);
      expect((archived.body as ResourceResponse).publishedAt).toBe(
        firstPublishedAt,
      );
      expect(await storedTask(id)).toMatchObject({
        status: 'ARCHIVED',
        publishedAt: new Date(firstPublishedAt as string),
      });

      gate.release();
      const delayedResponse = await httpResponse(delayed);
      const fetched = await fetchTask(id).expect(200);
      const stored = await storedTask(id);
      console.info(
        'Teaching resource lifecycle a:',
        JSON.stringify({
          id,
          delayedStatus: delayedResponse.status,
          firstPublishedAt,
          getStatus: (fetched.body as ResourceResponse).status,
          getPublishedAt: (fetched.body as ResourceResponse).publishedAt,
          mongoStatus: stored?.status,
          mongoPublishedAt: stored?.publishedAt,
        }),
      );
      expect({
        delayedStatus: delayedResponse.status,
        getStatus: (fetched.body as ResourceResponse).status,
        mongoStatus: stored?.status,
        getPublishedAt: (fetched.body as ResourceResponse).publishedAt,
        mongoPublishedAt: stored?.publishedAt,
      }).toEqual({
        delayedStatus: 400,
        getStatus: 'ARCHIVED',
        mongoStatus: 'ARCHIVED',
        getPublishedAt: firstPublishedAt,
        mongoPublishedAt: new Date(firstPublishedAt as string),
      });
      expect((delayedResponse.body as Record<string, unknown>).message).toBe(
        'Archived task templates cannot be published',
      );
      expect(fetched.body).toMatchObject({
        status: 'ARCHIVED',
        publishedAt: firstPublishedAt,
      });
      expect(stored).toMatchObject({
        status: 'ARCHIVED',
        publishedAt: new Date(firstPublishedAt as string),
      });
    } finally {
      await gate.close([delayed]);
    }
  });

  it('rejects a delayed content PATCH after another request archives the published template', async () => {
    const id = await createLifecycleTask('PUBLISHED');
    const original = (await fetchTask(id).expect(200)).body as ResourceResponse;
    const gate = pauseNextValidatedSave();
    const delayed = startHttp(
      agent
        .patch(`${paths.task}/${id}`)
        .timeout({ response: 25000, deadline: 30000 })
        .send({
          title: `${namespace}-must-not-land`,
          description: 'Pending replacement description',
        }),
    );
    try {
      await gate.reached();
      await lifecycle(id, 'archive').expect(201);
      gate.release();
      const response = await httpResponse(delayed);
      const fetched = (await fetchTask(id).expect(200))
        .body as ResourceResponse;
      const stored = await storedTask(id);
      console.info(
        'Teaching resource lifecycle b:',
        JSON.stringify({
          id,
          delayedStatus: response.status,
          getStatus: fetched.status,
          mongoStatus: stored?.status,
          getContentUnchanged:
            fetched.title === original.title &&
            fetched.description === original.description,
          mongoContentUnchanged:
            stored?.title === original.title &&
            stored?.description === original.description,
          getPublishedAt: fetched.publishedAt,
          mongoPublishedAt: stored?.publishedAt,
        }),
      );
      expect(response.status).toBe(400);
      expect((response.body as Record<string, unknown>).message).toBe(
        'Archived tasks cannot be updated',
      );
      expect(fetched).toMatchObject({
        status: 'ARCHIVED',
        title: original.title,
        description: original.description,
        publishedAt: original.publishedAt,
      });
      expect(stored).toMatchObject({
        status: 'ARCHIVED',
        title: original.title,
        description: original.description,
        publishedAt: new Date(original.publishedAt as string),
      });
    } finally {
      await gate.close([delayed]);
    }
  });

  it('publishes one draft once and returns its first publishedAt to both interleaved requests', async () => {
    const id = await createLifecycleTask();
    if (!connection) throw new Error('RESOURCE_WRITE_DATABASE_REQUIRED');
    const taskCollection = connection.model<Task>(Task.name).collection;
    const writes = jest.spyOn(taskCollection, 'findOneAndUpdate');
    const legacyWrites = jest.spyOn(taskCollection, 'updateOne');
    const gate = pauseNextValidatedSave();
    const delayed = startHttp(
      agent
        .post(`${paths.task}/${id}/publish`)
        .timeout({ response: 25000, deadline: 30000 })
        .send({}),
    );
    try {
      await gate.reached();
      const first = await lifecycle(id, 'publish').expect(201);
      const firstPublishedAt = (first.body as ResourceResponse).publishedAt;
      expect(typeof firstPublishedAt).toBe('string');
      const beforeRelease = await storedTask(id);
      expect(beforeRelease).toMatchObject({
        status: 'PUBLISHED',
        publishedAt: new Date(firstPublishedAt as string),
      });

      gate.release();
      const second = await httpResponse(delayed);
      const fetched = (await fetchTask(id).expect(200))
        .body as ResourceResponse;
      const stored = await storedTask(id);
      // Observe real driver receipts: one conditional write matched, the other
      // returned null. No database behavior or HTTP response is substituted.
      const receipts: unknown[] = [];
      for (const result of writes.mock.results) {
        expect(result.type).toBe('return');
        if (result.type === 'return') receipts.push(await result.value);
      }
      const matched = receipts.filter((receipt) => receipt !== null);
      const missed = receipts.filter((receipt) => receipt === null);
      console.info(
        'Teaching resource lifecycle c:',
        JSON.stringify({
          id,
          statuses: [first.status, second.status],
          firstPublishedAt,
          secondPublishedAt: (second.body as ResourceResponse).publishedAt,
          getPublishedAt: fetched.publishedAt,
          mongoPublishedAt: stored?.publishedAt,
          matchedPublicationWrites: matched.length,
          conditionalMisses: missed.length,
        }),
      );
      expect(second.status).toBe(201);
      expect((second.body as ResourceResponse).publishedAt).toBe(
        firstPublishedAt,
      );
      expect(writes).toHaveBeenCalledTimes(2);
      for (const [filter] of writes.mock.calls) {
        expect(filter).toMatchObject({
          _id: new Types.ObjectId(id),
          createdBy: teacherId,
          status: 'DRAFT',
        });
      }
      expect(matched).toHaveLength(1);
      expect(missed).toHaveLength(1);
      expect(matched[0]).toMatchObject({
        _id: new Types.ObjectId(id),
        status: 'PUBLISHED',
        publishedAt: new Date(firstPublishedAt as string),
      });
      expect(legacyWrites).not.toHaveBeenCalled();
      expect(fetched).toMatchObject({
        status: 'PUBLISHED',
        publishedAt: firstPublishedAt,
      });
      expect(stored).toMatchObject({
        status: 'PUBLISHED',
        publishedAt: new Date(firstPublishedAt as string),
      });
    } finally {
      try {
        await gate.close([delayed]);
      } finally {
        writes.mockRestore();
        legacyWrites.mockRestore();
      }
    }
  });

  it('archives a published template only once for overlapping HTTP requests', async () => {
    const id = await createLifecycleTask('PUBLISHED');
    const original = (await fetchTask(id).expect(200)).body as ResourceResponse;
    const closeRequests = observeTaskRequests();
    const first = startHttp(lifecycle(id, 'archive'));
    const second = startHttp(lifecycle(id, 'archive'));
    try {
      const responses = await Promise.all([
        httpResponse(first),
        httpResponse(second),
      ]);
      const fetched = (await fetchTask(id).expect(200))
        .body as ResourceResponse;
      const stored = await storedTask(id);
      const statuses = responses
        .map((response) => response.status)
        .sort((a, b) => a - b);
      console.info(
        'Teaching resource lifecycle d archive:',
        JSON.stringify({
          id,
          statuses,
          getStatus: fetched.status,
          mongoStatus: stored?.status,
          firstPublishedAt: original.publishedAt,
          getPublishedAt: fetched.publishedAt,
          mongoPublishedAt: stored?.publishedAt,
        }),
      );
      expect(statuses).toEqual([201, 400]);
      const failure = responses.find((response) => response.status === 400);
      expect(failure?.body).toMatchObject({
        message: 'Only published task templates can be archived',
      });
      const success = responses.find((response) => response.status === 201);
      expect(success?.body).toMatchObject({
        status: 'ARCHIVED',
        publishedAt: original.publishedAt,
      });
      expect(fetched).toMatchObject({
        status: 'ARCHIVED',
        publishedAt: original.publishedAt,
      });
      expect(stored).toMatchObject({
        status: 'ARCHIVED',
        publishedAt: new Date(original.publishedAt as string),
      });
    } finally {
      await closeRequests([first, second]);
    }
  });

  it('preserves disjoint PATCH changes across publication when the earlier validated request finishes last', async () => {
    const id = await createLifecycleTask();
    const title = `${namespace}-interleaved-title`;
    expect((await storedTask(id))?.rubric).toEqual({
      notes: 'Initial grading guidance',
    });
    const gate = pauseNextValidatedSave();
    const delayed = startHttp(
      agent
        .patch(`${paths.task}/${id}`)
        .timeout({ response: 25000, deadline: 30000 })
        .send({ title: `  ${title}  ` }),
    );
    try {
      await gate.reached();
      const published = await lifecycle(id, 'publish').expect(201);
      const firstPublishedAt = (published.body as ResourceResponse).publishedAt;
      expect(typeof firstPublishedAt).toBe('string');
      const first = await agent
        .patch(`${paths.task}/${id}`)
        .timeout(timeout)
        .send({ description: updatedDescription, rubric: {} })
        .expect(200);
      gate.release();
      const second = await httpResponse(delayed);
      const fetched = (await fetchTask(id).expect(200))
        .body as ResourceResponse;
      const stored = await storedTask(id);
      console.info(
        'Teaching resource lifecycle d partial PATCH:',
        JSON.stringify({
          id,
          statuses: [first.status, second.status],
          getStatus: fetched.status,
          mongoStatus: stored?.status,
          getTitle: fetched.title,
          mongoTitle: stored?.title,
          getDescriptionPreserved: fetched.description === updatedDescription,
          mongoDescriptionPreserved: stored?.description === updatedDescription,
          getRubric: fetched.rubric,
          mongoRubric: stored?.rubric,
          firstPublishedAt,
          getPublishedAt: fetched.publishedAt,
          mongoPublishedAt: stored?.publishedAt,
        }),
      );
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({
        status: 'PUBLISHED',
        title,
        description: updatedDescription,
        publishedAt: firstPublishedAt,
      });
      expect(fetched).toMatchObject({
        status: 'PUBLISHED',
        title,
        description: updatedDescription,
        publishedAt: firstPublishedAt,
      });
      expect(stored).toMatchObject({
        status: 'PUBLISHED',
        title,
        description: updatedDescription,
        publishedAt: new Date(firstPublishedAt as string),
      });
      expect(fetched.rubric).toEqual({});
      expect(stored?.rubric).toEqual({});
    } finally {
      await gate.close([delayed]);
    }
  });
  it.each([
    ['description', description, updatedDescription, 'Stale description'],
    [
      'rubric',
      originalRubric,
      changedHiddenRubric,
      { ...originalRubric, notes: 'Stale notes' },
    ],
    ['aiContextRefs', references, reorderedReferences, []],
  ] as const)(
    'rejects a delayed competing %s PATCH without applying its ordinary field',
    async (field, oldValue, firstValue, staleValue) => {
      const id = await createLifecycleTask();
      await patchTask(id, { [field]: oldValue }).expect(200);
      const initial = (await fetchTask(id).expect(200))
        .body as ResourceResponse;
      expect(initial[field]).toEqual(oldValue);
      const conditions = { [field]: { value: oldValue } };
      const gate = pauseNextValidatedSave();
      const delayed = startHttp(
        patchTask(
          id,
          {
            title: 'Must not be saved with the rejected PATCH',
            [field]: staleValue,
            expected: conditions,
          },
          { response: 25000, deadline: 30000 },
        ),
      );
      try {
        await gate.reached();
        const winner = await patchTask(id, {
          [field]: firstValue,
          expected: conditions,
        }).expect(200);
        gate.release();
        const loser = await httpResponse(delayed);
        const fetched = (await fetchTask(id).expect(200))
          .body as ResourceResponse;
        const stored = await storedTask(id);
        expect(loser.status).toBe(409);
        expect(loser.body).toMatchObject({
          code: 'TASK_TEMPLATE_CONTENT_CONFLICT',
          statusCode: 409,
        });
        for (const result of [
          winner.body as ResourceResponse,
          fetched,
          stored,
        ]) {
          expect(result).toMatchObject({
            [field]: firstValue,
            title: initial.title,
          });
        }
        if (field === 'aiContextRefs') {
          const invalid = await patchTask(id, {
            title: 'Must not be saved with invalid materials',
            aiContextRefs: [
              { archivePath: 'ai-context/absent.zip', entryPaths: ['x.txt'] },
            ],
            expected: { aiContextRefs: { value: firstValue } },
          }).expect(400);
          expect(invalid.body).not.toHaveProperty('code');
          expect(await storedTask(id)).toEqual(stored);
          await patchTask(id, {
            aiContextRefs: [],
            expected: { aiContextRefs: { value: firstValue } },
          }).expect(200);
          expect((await fetchTask(id).expect(200)).body).toMatchObject({
            aiContextRefs: [],
          });
          expect(await storedTask(id)).toMatchObject({ aiContextRefs: [] });
        }
        console.info(
          `Template CAS ${field}: two overlapping PATCH requests, APP 200/409, GET and independent Mongo confirmed winner and unchanged ordinary field.`,
        );
      } finally {
        await gate.close([delayed]);
      }
    },
  );

  it('merges overlapping conditional edits to different protected fields', async () => {
    const id = await createLifecycleTask();
    await patchTask(id, { rubric: originalRubric }).expect(200);
    const gate = pauseNextValidatedSave();
    const delayed = startHttp(
      patchTask(
        id,
        {
          description: updatedDescription,
          expected: { description: { value: description } },
        },
        { response: 25000, deadline: 30000 },
      ),
    );
    try {
      await gate.reached();
      const first = await patchTask(id, {
        rubric: changedHiddenRubric,
        expected: { rubric: { value: originalRubric } },
      }).expect(200);
      gate.release();
      const second = await httpResponse(delayed);
      expect(second.status).toBe(200);
      expect(first.body).toMatchObject({
        description,
        rubric: changedHiddenRubric,
      });
      const merged = {
        description: updatedDescription,
        rubric: changedHiddenRubric,
      };
      expect(second.body).toMatchObject(merged);
      expect((await fetchTask(id).expect(200)).body).toMatchObject(merged);
      expect(await storedTask(id)).toMatchObject(merged);
      console.info(
        'Template CAS disjoint: two overlapping PATCH requests, APP 200/200, GET and independent Mongo confirmed both changes.',
      );
    } finally {
      await gate.close([delayed]);
    }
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

    const saved = await patchTask(id, {
      description: updatedDescription,
      aiContextRefs: reorderedReferences,
      rubric: originalRubric,
      courseLabel: ' \t ',
      expected: {
        description: { value: literalDescription },
        aiContextRefs: { value: references },
        rubric: { value: null },
      },
    }).expect(200);
    const finalContent = {
      description: updatedDescription,
      aiContextRefs: reorderedReferences,
      rubric: originalRubric,
    };
    const fetched = await fetchTask(id).expect(200);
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
    const id = await createLifecycleTask();
    const before = await storedTask(id);
    for (const expected of [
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
      await patchTask(id, {
        title: 'Rejected sibling title',
        description: updatedDescription,
        aiContextRefs: [],
        expected,
      }).expect(400);
      expect(await storedTask(id)).toEqual(before);
    }
  });

  it('rejects a delayed PATCH when the unchanged description becomes corrupt before the write', async () => {
    const id = await createLifecycleTask('PUBLISHED');
    const scope = { _id: new Types.ObjectId(id), createdBy: teacherId };
    const previous = await storedTask(id);
    expect(previous).toMatchObject({
      description,
      status: 'PUBLISHED',
    });
    expect(previous?.publishedAt).toBeInstanceOf(Date);
    expect(previous?.updatedAt).toBeInstanceOf(Date);
    const gate = pauseNextValidatedSave();
    const delayed = startHttp(
      patchTask(
        id,
        { title: 'Must not be saved', rubric: {} },
        { response: 25000, deadline: 30000 },
      ),
    );
    try {
      await gate.reached();
      expect(
        await collection('task').updateOne(
          scope,
          { $set: { description: ' \t\n ' } },
          { maxTimeMS: 5000 },
        ),
      ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
      const corrupt = await storedTask(id);
      expect(corrupt).toEqual({ ...previous, description: ' \t\n ' });
      gate.release();
      expectPersistedData500(await httpResponse(delayed));
      expect(await storedTask(id)).toEqual(corrupt);
      console.info(
        'Template corruption race: PATCH 500; independent Mongo confirmed title, rubric, status, publishedAt, and updatedAt unchanged.',
      );
    } finally {
      await gate.close([delayed]);
    }
  });

  it('distinguishes omitted, null, and explicitly empty protected values', async () => {
    const id = (
      (await post('task', validCreate('task')).expect(201))
        .body as ResourceResponse
    ).id;
    const initial = (await fetchTask(id).expect(200)).body as ResourceResponse;
    expect(initial).not.toHaveProperty('rubric');
    expect(initial).not.toHaveProperty('aiContextRefs');
    expect(await storedTask(id)).not.toHaveProperty('aiContextRefs');
    const missingMismatch = await patchTask(id, {
      aiContextRefs: references,
      expected: { aiContextRefs: { value: [] } },
    }).expect(409);
    expect(missingMismatch.body).toMatchObject({
      code: 'TASK_TEMPLATE_CONTENT_CONFLICT',
    });
    expect(await storedTask(id)).not.toHaveProperty('aiContextRefs');
    await patchTask(id, {
      rubric: null,
      aiContextRefs: [],
      expected: { rubric: {}, aiContextRefs: {} },
    }).expect(200);
    expect((await fetchTask(id).expect(200)).body).toMatchObject({
      rubric: null,
      aiContextRefs: [],
    });
    expect(await storedTask(id)).toMatchObject({
      rubric: null,
      aiContextRefs: [],
    });
    for (const expected of [{ rubric: {} }, { rubric: { value: {} } }]) {
      const rejected = await patchTask(id, { rubric: {}, expected }).expect(
        409,
      );
      expect(rejected.body).toMatchObject({
        code: 'TASK_TEMPLATE_CONTENT_CONFLICT',
      });
    }
    const rejected = await patchTask(id, {
      aiContextRefs: references,
      expected: { aiContextRefs: {} },
    }).expect(409);
    expect(rejected.body).toMatchObject({
      code: 'TASK_TEMPLATE_CONTENT_CONFLICT',
    });
    await patchTask(id, {
      rubric: {},
      expected: { rubric: { value: null } },
    }).expect(200);
    const fields = { rubric: {}, aiContextRefs: [] };
    expect((await fetchTask(id).expect(200)).body).toMatchObject(fields);
    expect(await storedTask(id)).toMatchObject(fields);
  });
});

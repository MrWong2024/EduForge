import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { isDeepStrictEqual } from 'node:util';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, mongo, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import { configureApp } from '../src/app.setup';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { User } from '../src/modules/users/schemas/user.schema';

jest.setTimeout(30000);

type CreatedCourseResponse = { id: string };
type CreatedClassroomResponse = { id: string; joinCode: string };
type CreatedTaskResponse = { id: string; version: number };
type CreatedClassroomTaskResponse = { id: string; version: number };
type CreatedSubmissionResponse = {
  id: string;
  version: number;
  isLate: boolean;
  lateBySeconds: number;
};
type WeeklyReportResponse = {
  progress: {
    lateSubmissionsCount: number;
    lateStudentsCount: number;
  };
};

describe('Classroom Task Deadline Rules (e2e)', () => {
  let app: INestApplication<App>;
  let databaseVerified = false;
  let independentConnection: Connection | undefined;
  let userModel: Model<User>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let otherTeacher: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;
  let courseId = '';
  let classroomId = '';

  // Establish ownership before any request, including writes with lost receipts.
  const teacherId = new Types.ObjectId();
  const otherTeacherId = new Types.ObjectId();
  const studentId = new Types.ObjectId();
  const otherTeacherEmail = `other.deadline.${otherTeacherId.toHexString()}@example.com`;
  const teacherEmail = `teacher.deadline.${teacherId.toHexString()}@example.com`;
  const studentEmail = `student.deadline.${studentId.toHexString()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';

  const login = async (
    agent: ReturnType<typeof request.agent>,
    email: string,
    password: string,
  ) => {
    await agent
      .post('/api/auth/login')
      .timeout(writeTimeout)
      .send({ email, password })
      .expect((res) => {
        if (![200, 201].includes(res.status)) {
          throw new Error(`Unexpected login status ${res.status}`);
        }
      });
  };

  const createPublishedTemplate = async () => {
    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .timeout(writeTimeout)
      .send({
        title: `Deadline Task ${Date.now()}-${Math.random()}`,
        description: 'Deadline rule test task.',
        knowledgeModule: 'deadline',
        status: 'DRAFT',
      })
      .expect(201);
    const { id, version } = createdTask.body as CreatedTaskResponse;
    const published = await teacherAgent
      .post(`/api/learning-tasks/tasks/${id}/publish`)
      .timeout(writeTimeout)
      .send({ expectedVersion: version })
      .expect(201);
    expect(published.body).toMatchObject({ id, version: version + 1 });
    return published.body as CreatedTaskResponse;
  };

  const createPublishedClassroomTask = async (options?: {
    dueAt?: string;
    allowLate?: boolean;
  }) => {
    const { id: taskId, version: expectedTaskVersion } =
      await createPublishedTemplate();
    const payload: {
      taskId: string;
      expectedTaskVersion: number;
      dueAt?: string;
      settings?: { allowLate: boolean };
    } = {
      taskId,
      expectedTaskVersion,
    };
    if (options?.dueAt) {
      payload.dueAt = options.dueAt;
    }
    if (options?.allowLate !== undefined) {
      payload.settings = { allowLate: options.allowLate };
    }

    const createdClassroomTask = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .timeout(writeTimeout)
      .send(payload)
      .expect(201);
    const { id: classroomTaskId, version } =
      createdClassroomTask.body as CreatedClassroomTaskResponse;
    expect(createdClassroomTask.body).toMatchObject({
      taskId,
      classroomId,
      status: 'ACTIVE',
      version: 0,
    });
    return { taskId, classroomTaskId, version };
  };

  const readbackDatabase = () => {
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    return db;
  };

  const readOptions = () => ({
    maxTimeMS: 5000,
    readPreference: 'primary' as const,
    signal: AbortSignal.timeout(5000),
  });
  const writeTimeout = { response: 10000, deadline: 12000 };
  const readClassroomParent = () =>
    readbackDatabase()
      .collection('classrooms')
      .findOne({ _id: new Types.ObjectId(classroomId) }, readOptions());
  const readClassroomTasks = (filter: Record<string, Types.ObjectId>) =>
    readbackDatabase()
      .collection('classroomtasks')
      .aggregate<{
        _id: Types.ObjectId;
        dueAt?: unknown;
        settings?: unknown;
        dueAtType: string;
        settingsType: string;
        allowLateType: string;
      }>(
        [
          { $match: filter },
          {
            $set: {
              dueAtType: { $type: '$dueAt' },
              settingsType: { $type: '$settings' },
              allowLateType: { $type: '$settings.allowLate' },
            },
          },
        ],
        readOptions(),
      )
      .toArray();

  const observePublication = async (fields: Record<string, unknown>) => {
    const { id: taskId, version: expectedTaskVersion } =
      await createPublishedTemplate();
    const parentBefore = await readClassroomParent();
    const response = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .timeout(writeTimeout)
      .send({ ...fields, taskId, expectedTaskVersion });
    const rows = await readClassroomTasks({
      classroomId: new Types.ObjectId(classroomId),
      taskId: new Types.ObjectId(taskId),
    });
    const parentAfter = await readClassroomParent();
    return {
      response,
      rows,
      parentChanged: !isDeepStrictEqual(parentBefore, parentAfter),
    };
  };

  const patchDeadline = (
    classroomTaskId: string,
    expectedVersion: number,
    fields: { dueAt: string | null; allowLate?: boolean },
  ) =>
    teacherAgent
      .patch(`/api/classrooms/${classroomId}/tasks/${classroomTaskId}`)
      .timeout(writeTimeout)
      .send({ expectedVersion, ...fields });

  beforeAll(async () => {
    process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    independentConnection = await openAuthTestConnection();
    await assertReportSnapshotE2eConnections(app, independentConnection);
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    otherTeacher = request.agent(app.getHttpServer());
    studentAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    databaseVerified = true;
    const [teacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    await userModel.create({
      _id: teacherId,
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: otherTeacherId,
      email: otherTeacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: studentId,
      email: studentEmail,
      passwordHash: studentHash,
      roles: ['student'],
    });

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(otherTeacher, otherTeacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `DL${Date.now()}`,
        name: 'Deadline Rules',
        term: '2026-Spring',
      })
      .expect(201);
    courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: 'Deadline-1',
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    classroomId = classroomBody.id;

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);
  });

  const cleanupOwnedFixtures = async () => {
    if (!databaseVerified) return;
    const writer = userModel.db.db;
    if (!writer) throw new Error('Deadline fixture writer required');
    const userIds = [teacherId, otherTeacherId, studentId];
    await cleanupFixtureRows(
      writer,
      readbackDatabase(),
      {
        jobs: ['aifeedbackjobs', { studentId }],
        submissions: ['submissions', { studentId }],
        classroomTasks: ['classroomtasks', { createdBy: teacherId }],
        tasks: ['tasks', { createdBy: teacherId }],
        enrollments: ['enrollments', { userId: { $in: userIds } }],
        classrooms: ['classrooms', { teacherId }],
        courses: ['courses', { createdBy: teacherId }],
        sessions: ['sessions', { userId: { $in: userIds } }],
        resetTokens: ['passwordresettokens', { userId: { $in: userIds } }],
        users: ['users', { _id: { $in: userIds } }],
      },
      'Deadline',
    );
  };

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: cleanupOwnedFixtures,
          closeApp: () => app?.close(),
          closeIndependent: () => independentConnection?.close(),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  const collectionPath = () => `/api/classrooms/${classroomId}/tasks`;
  const instancePath = (id: string) => `${collectionPath()}/${id}`;
  const instanceFilter = (id: string) => ({
    _id: new Types.ObjectId(id),
    classroomId: new Types.ObjectId(classroomId),
    createdBy: teacherId,
  });
  const readInstance = (id: string) =>
    readbackDatabase()
      .collection('classroomtasks')
      .findOne(instanceFilter(id), readOptions());

  function expectVersionConflict(response: request.Response) {
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      statusCode: 409,
      code: 'RECORD_VERSION_CONFLICT',
      message: '记录版本不一致，请核对最新内容后再操作。',
      timestamp: expect.any(String) as unknown,
      path: expect.any(String) as unknown,
    });
  }

  function expectPersistenceError(response: request.Response) {
    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      statusCode: 500,
      message: 'Internal server error',
      timestamp: expect.any(String) as unknown,
      path: expect.any(String) as unknown,
    });
  }

  it.each(['publish', 'settings', 'status'] as const)(
    'requires a strict numeric version in the %s body, rejecting forbidden fields',
    async (operation) => {
      const publish = operation === 'publish';
      const { id: taskId, version: taskVersion } =
        await createPublishedTemplate();
      const start = await createPublishedClassroomTask();
      const path = instancePath(start.classroomTaskId);
      const field = publish ? 'expectedTaskVersion' : 'expectedVersion';
      const version = publish ? taskVersion : start.version;
      const payload = publish
        ? { taskId }
        : operation === 'settings'
          ? { allowLate: false }
          : { status: 'CLOSED' };
      const send = () =>
        (publish
          ? teacherAgent.post(collectionPath())
          : teacherAgent.patch(operation === 'status' ? `${path}/status` : path)
        ).timeout(writeTimeout);
      const before = await readInstance(start.classroomTaskId);
      const parent = await readClassroomParent();
      for (const value of [
        undefined,
        null,
        String(version),
        true,
        false,
        -1,
        0.1,
        [version],
        { value: version },
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        const invalid = await send()
          .send({ ...payload, [field]: value })
          .expect(400);
        expect(invalid.body).toMatchObject({
          message: expect.stringContaining(field) as unknown,
        });
      }
      await send()
        .query({ [field]: version })
        .send(payload)
        .expect(400);
      const forbidden = {
        [publish ? 'expectedVersion' : 'expectedTaskVersion']: version,
        expectedClassroomVersion: version,
        expectedClassroomTaskVersion: version,
        __v: version,
        version,
        coordinationSeq: 1,
        taskSnapshot: {},
        createdBy: teacherId.toHexString(),
        publishedAt: new Date(0).toISOString(),
        maxAttempts: null,
        aiFeedbackMode: 'MANUAL',
        ...(!publish && { taskId, settings: { allowLate: false } }),
        ...(operation !== 'status' && { status: 'CLOSED' }),
        ...(operation !== 'settings' && { allowLate: true }),
      };
      for (const [key, value] of Object.entries(forbidden)) {
        const invalid = await send()
          .send({ ...payload, [field]: version, [key]: value })
          .expect(400);
        expect(invalid.body).toMatchObject({
          message: expect.stringContaining(key) as unknown,
        });
      }
      expectVersionConflict(
        await send().send({ ...payload, [field]: Number.MAX_SAFE_INTEGER }),
      );
      expect(await readClassroomParent()).toEqual(parent);
      expect(await readInstance(start.classroomTaskId)).toEqual(before);
      expect(
        await readClassroomTasks({
          classroomId: new Types.ObjectId(classroomId),
          taskId: new Types.ObjectId(taskId),
        }),
      ).toEqual([]);
    },
  );

  it('accepts only a canonical, single DELETE query version', async () => {
    const { classroomTaskId, version } = await createPublishedClassroomTask();
    const path = instancePath(classroomTaskId);
    const before = await readInstance(classroomTaskId);
    const remove = (query = '') =>
      teacherAgent.delete(path + query).timeout(writeTimeout);
    await remove().expect(400);
    await remove().send({ expectedVersion: version }).expect(400);
    for (const invalid of [
      '',
      'null',
      'false',
      '00',
      '01',
      '+0',
      '-0',
      '-1',
      ' 0',
      '0 ',
      '0.0',
      '0.5',
      '0e0',
      '[0]',
      '{}',
      String(Number.MAX_SAFE_INTEGER + 1),
    ]) {
      await remove(`?expectedVersion=${encodeURIComponent(invalid)}`).expect(
        400,
      );
    }
    for (const extra of [
      'expectedVersion=0',
      'expectedVersion[]=0',
      'expectedVersion[value]=0',
      'expectedTaskVersion=0',
      'version=0',
      '__v=0',
      'coordinationSeq=1',
    ]) {
      await remove(`?expectedVersion=${version}&${extra}`).expect(400);
    }
    expectVersionConflict(await remove('?expectedVersion=1'));
    expect(await readInstance(classroomTaskId)).toEqual(before);
    const deleted = await remove(`?expectedVersion=${version}`).expect(200);
    expect(deleted.body).toEqual({ ok: true, id: classroomTaskId, version });
    expect(await readInstance(classroomTaskId)).toBeNull();
  });

  it('checks session, page account, role and ownership before disclosing any version conflict', async () => {
    const { id: taskId, version: template } = await createPublishedTemplate();
    const { classroomTaskId, version } = await createPublishedClassroomTask();
    const path = instancePath(classroomTaskId);
    const before = await readInstance(classroomTaskId);
    const parent = await readClassroomParent();
    const anonymous = request.agent(app.getHttpServer());
    type Agent = ReturnType<typeof request.agent>;
    for (const delta of [0, 1]) {
      const expectedVersion = version + delta;
      const writes = [
        (agent: Agent) =>
          agent.post(collectionPath()).send({
            taskId,
            expectedTaskVersion: template + delta,
          }),
        (agent: Agent) =>
          agent.patch(path).send({ allowLate: false, expectedVersion }),
        (agent: Agent) =>
          agent
            .patch(`${path}/status`)
            .send({ status: 'CLOSED', expectedVersion }),
        (agent: Agent) => agent.delete(path).query({ expectedVersion }),
      ];
      for (const send of writes) {
        await send(anonymous).timeout(writeTimeout).expect(401);
        await send(studentAgent).timeout(writeTimeout).expect(403);
        const hidden = await send(otherTeacher)
          .timeout(writeTimeout)
          .expect(404);
        expect(hidden.body).toMatchObject({ message: 'Classroom not found' });
        expect(hidden.body).not.toHaveProperty('version');
        expect(hidden.body).not.toHaveProperty('code');
        const mismatch = await send(teacherAgent)
          .set('X-Expected-User-Id', otherTeacherId.toHexString())
          .timeout(writeTimeout)
          .expect(409);
        expect(mismatch.body).toMatchObject({ code: 'PAGE_ACCOUNT_MISMATCH' });
        expect(mismatch.body).not.toHaveProperty('version');
      }
    }
    expect(await readInstance(classroomTaskId)).toEqual(before);
    expect(await readClassroomParent()).toEqual(parent);
    expect(
      await readClassroomTasks({
        classroomId: new Types.ObjectId(classroomId),
        taskId: new Types.ObjectId(taskId),
      }),
    ).toEqual([]);
  });

  it('accepts only the original classroom task version in the submission body', async () => {
    const { classroomTaskId, version } = await createPublishedClassroomTask();
    const path = `${instancePath(classroomTaskId)}/submissions`;
    const content = { codeText: 'submit', language: 'typescript' };
    const before = await readInstance(classroomTaskId);
    const submit = (agent = studentAgent) =>
      agent.post(path).timeout(writeTimeout);
    for (const value of [
      undefined,
      null,
      String(version),
      true,
      false,
      -1,
      0.1,
      [version],
      { value: version },
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const invalid = await submit()
        .send({ content, expectedClassroomTaskVersion: value })
        .expect(400);
      expect(invalid.body).toMatchObject({
        message: expect.stringContaining(
          'expectedClassroomTaskVersion',
        ) as unknown,
      });
    }
    const payload = { content, expectedClassroomTaskVersion: version };
    await submit()
      .query({ expectedClassroomTaskVersion: version })
      .send({ content })
      .expect(400);
    for (const key of [
      'expectedVersion',
      'expectedRevision',
      'expectedTaskVersion',
      'version',
      'classroomTaskVersion',
      'contentRevision',
      '__v',
      'coordinationSeq',
      'attemptNo',
      'studentId',
      'submittedAt',
      'reviewStartedAt',
    ]) {
      const rejected = await submit()
        .send({ ...payload, [key]: version })
        .expect(400);
      expect(rejected.body).toMatchObject({
        message: expect.stringContaining(key) as unknown,
      });
    }
    for (const expectedClassroomTaskVersion of [version, version + 1]) {
      const body = { content, expectedClassroomTaskVersion };
      await submit(request.agent(app.getHttpServer())).send(body).expect(401);
      await submit(teacherAgent).send(body).expect(403);
      const mismatch = await submit()
        .set('X-Expected-User-Id', teacherId.toHexString())
        .send(body)
        .expect(409);
      expect(mismatch.body).toMatchObject({ code: 'PAGE_ACCOUNT_MISMATCH' });
    }
    expectVersionConflict(
      await submit().send({
        content,
        expectedClassroomTaskVersion: Number.MAX_SAFE_INTEGER,
      }),
    );
    expect(await readInstance(classroomTaskId)).toEqual(before);
    const scope = { classroomTaskId: new Types.ObjectId(classroomTaskId) };
    for (const name of ['submissions', 'aifeedbackjobs']) {
      expect(
        await readbackDatabase()
          .collection(name)
          .countDocuments(scope, readOptions()),
      ).toBe(0);
    }
  });

  it('accepts a current maximum classroom version without advancing it', async () => {
    const { classroomTaskId } = await createPublishedClassroomTask();
    const path = instancePath(classroomTaskId);
    const maximum = Number.MAX_SAFE_INTEGER;
    expect(
      await readbackDatabase()
        .collection('classroomtasks')
        .updateOne(
          instanceFilter(classroomTaskId),
          { $set: { __v: maximum } },
          { timeoutMS: 5000 },
        ),
    ).toMatchObject({ modifiedCount: 1 });
    const before = await readInstance(classroomTaskId);
    const mine = await studentAgent
      .get(`${path}/my-task-detail`)
      .timeout(writeTimeout)
      .expect(200);
    const { classroomTask } = mine.body as {
      classroomTask: CreatedClassroomTaskResponse;
    };
    expect(classroomTask).toMatchObject({
      id: classroomTaskId,
      version: maximum,
    });
    const response = await studentAgent
      .post(`${path}/submissions`)
      .timeout(writeTimeout)
      .send({
        content: { codeText: 'maximum', language: 'typescript' },
        expectedClassroomTaskVersion: classroomTask.version,
      })
      .expect(201);
    expect(response.body).toMatchObject({
      classroomTaskId,
      version: 0,
      contentRevision: 0,
      attemptNo: 1,
    });
    expect(await readInstance(classroomTaskId)).toEqual({
      ...before,
      coordinationSeq: 1,
    });
    expect(
      await readbackDatabase()
        .collection('submissions')
        .findOne(
          {
            _id: new Types.ObjectId(
              (response.body as CreatedSubmissionResponse).id,
            ),
            classroomTaskId: new Types.ObjectId(classroomTaskId),
            studentId,
          },
          readOptions(),
        ),
    ).toMatchObject({ __v: 0, contentRevision: 0, attemptNo: 1 });
  });

  it('rolls back a submission when an equal Decimal128 matches the numeric version condition', async () => {
    const { classroomTaskId, version } = await createPublishedClassroomTask();
    const filter = instanceFilter(classroomTaskId);
    const instances = readbackDatabase().collection('classroomtasks');
    const original = await readInstance(classroomTaskId);
    const decimal = mongo.Decimal128.fromString(String(version));
    try {
      expect(
        await instances.updateOne(
          { ...filter, __v: version },
          { $set: { __v: decimal } },
          { timeoutMS: 5000 },
        ),
      ).toMatchObject({ modifiedCount: 1 });
      const before = await instances.findOne(
        { ...filter, $expr: { $eq: ['$__v', version] } },
        readOptions(),
      );
      expect(before).toEqual({ ...original, __v: decimal });
      expectPersistenceError(
        await studentAgent
          .post(`${instancePath(classroomTaskId)}/submissions`)
          .timeout(writeTimeout)
          .send({
            expectedClassroomTaskVersion: version,
            content: { codeText: 'invalid instance', language: 'typescript' },
          }),
      );
      expect(await readInstance(classroomTaskId)).toEqual(before);
      expect(
        await readbackDatabase()
          .collection('submissions')
          .countDocuments({ classroomTaskId: filter._id }, readOptions()),
      ).toBe(0);
    } finally {
      await instances.updateOne(
        { ...filter, __v: { $type: 'decimal', $eq: decimal } },
        { $set: { __v: version } },
        { timeoutMS: 5000 },
      );
      expect(await readInstance(classroomTaskId)).toEqual(original);
    }
  });

  it('rejects missing and malformed persisted versions on dependent paths without repairs', async () => {
    const { classroomTaskId, version } = await createPublishedClassroomTask();
    const path = instancePath(classroomTaskId);
    const filter = instanceFilter(classroomTaskId);
    const instances = readbackDatabase().collection('classroomtasks');
    const list = () => teacherAgent.get(collectionPath()).query({ limit: 100 });
    const page = await list().timeout(writeTimeout).expect(200);
    expect((page.body as { items: unknown[] }).items).toContainEqual(
      expect.objectContaining({ id: classroomTaskId, version }),
    );
    try {
      for (const update of [
        { $unset: { __v: '' } },
        { $set: { __v: null } },
        { $set: { __v: String(version) } },
        { $set: { __v: [version] } },
        { $set: { __v: -1 } },
        { $set: { __v: Number.MAX_SAFE_INTEGER + 1 } },
      ]) {
        expect(
          await instances.updateOne(filter, update, { timeoutMS: 5000 }),
        ).toMatchObject({ modifiedCount: 1 });
        const before = await readInstance(classroomTaskId);
        const expectedVersion = version;
        for (const operation of [
          list,
          () => teacherAgent.get(path),
          () => studentAgent.get(`${path}/my-task-detail`),
          () =>
            studentAgent.post(`${path}/submissions`).send({
              expectedClassroomTaskVersion: version,
              content: { codeText: 'invalid instance', language: 'typescript' },
            }),
          () =>
            teacherAgent
              .patch(path)
              .send({ expectedVersion, allowLate: false }),
          () =>
            teacherAgent
              .patch(`${path}/status`)
              .send({ expectedVersion, status: 'CLOSED' }),
          () => teacherAgent.delete(path).query({ expectedVersion }),
        ]) {
          expectPersistenceError(await operation().timeout(writeTimeout));
        }
        expect(await readInstance(classroomTaskId)).toEqual(before);
      }
      expect(
        await readbackDatabase()
          .collection('submissions')
          .countDocuments(
            { classroomTaskId: new Types.ObjectId(classroomTaskId) },
            readOptions(),
          ),
      ).toBe(0);
    } finally {
      await instances.updateOne(
        filter,
        { $set: { __v: version } },
        { timeoutMS: 5000 },
      );
    }
  });

  it('reads the maximum version, matches it before no-op or overflow and deletes without increment', async () => {
    const { classroomTaskId, version } = await createPublishedClassroomTask();
    const path = instancePath(classroomTaskId);
    const filter = instanceFilter(classroomTaskId);
    const maximum = Number.MAX_SAFE_INTEGER;
    const instances = readbackDatabase().collection('classroomtasks');
    expect(
      await instances.updateOne(
        filter,
        { $set: { __v: maximum } },
        { timeoutMS: 5000 },
      ),
    ).toMatchObject({ modifiedCount: 1 });
    const before = await readInstance(classroomTaskId);
    const detail = await teacherAgent
      .get(path)
      .timeout(writeTimeout)
      .expect(200);
    expect(detail.body).toMatchObject({
      id: classroomTaskId,
      version: maximum,
    });
    const { version: expectedVersion } =
      detail.body as CreatedClassroomTaskResponse;
    const mine = await studentAgent
      .get(`${path}/my-task-detail`)
      .timeout(writeTimeout)
      .expect(200);
    expect(mine.body).toMatchObject({ classroomTask: { version: maximum } });
    for (const allowLate of [true, false]) {
      expectVersionConflict(
        await teacherAgent
          .patch(path)
          .timeout(writeTimeout)
          .send({ expectedVersion: version, allowLate }),
      );
    }
    const unchanged = await teacherAgent
      .patch(path)
      .timeout(writeTimeout)
      .send({ expectedVersion, allowLate: true })
      .expect(200);
    expect(unchanged.body).toEqual(detail.body);
    expectPersistenceError(
      await teacherAgent
        .patch(path)
        .timeout(writeTimeout)
        .send({ expectedVersion, allowLate: false }),
    );
    expectPersistenceError(
      await teacherAgent
        .patch(`${path}/status`)
        .timeout(writeTimeout)
        .send({ expectedVersion, status: 'CLOSED' }),
    );
    expect(await readInstance(classroomTaskId)).toEqual(before);
    const deletion = await teacherAgent
      .delete(path)
      .query({ expectedVersion })
      .timeout(writeTimeout)
      .expect(200);
    expect(deletion.body).toEqual({
      ok: true,
      id: classroomTaskId,
      version: maximum,
    });
    expect(await readInstance(classroomTaskId)).toBeNull();
    await teacherAgent.get(path).timeout(writeTimeout).expect(404);
  });

  it.each([
    { label: 'an empty array', settings: [] },
    { label: 'an array with an element', settings: [{ allowLate: false }] },
  ])(
    'rejects settings sent as $label without publishing',
    async ({ settings }) => {
      const { response, rows, parentChanged } = await observePublication({
        settings,
      });
      expect(response.status).toBe(400);
      expect(rows).toHaveLength(0);
      expect(parentChanged).toBe(false);
    },
  );

  it.each([
    { label: 'omitted settings', fields: {}, allowLate: true },
    { label: 'empty object', fields: { settings: {} }, allowLate: true },
    {
      label: 'explicit true',
      fields: { settings: { allowLate: true } },
      allowLate: true,
    },
    {
      label: 'explicit false',
      fields: { settings: { allowLate: false } },
      allowLate: false,
    },
  ])(
    'publishes a Boolean allowLate with $label',
    async ({ fields, allowLate }) => {
      const { response, rows } = await observePublication(fields);
      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({ settings: { allowLate } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        settings: { allowLate },
        settingsType: 'object',
        allowLateType: 'bool',
      });
    },
  );

  it.each([
    '2025-02-29T10:15:30.456Z',
    '2025-W09-6',
    '2025-002',
    '2025-012',
    '-0001-02-03',
    '0001-02-03 10:30Z',
  ])(
    'rejects deadline %s before publication and settings writes',
    async (dueAt) => {
      const { response, rows, parentChanged } = await observePublication({
        dueAt,
        settings: { allowLate: false },
      });
      expect(response.status).toBe(400);
      expect(rows).toHaveLength(0);
      expect(parentChanged).toBe(false);

      const { classroomTaskId, version } = await createPublishedClassroomTask({
        dueAt: '2026-01-01T00:00:00.000Z',
        allowLate: false,
      });
      const filter = { _id: new Types.ObjectId(classroomTaskId) };
      const before = await readClassroomTasks(filter);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({ settings: { allowLate: false } });
      const parentBefore = await readClassroomParent();
      await patchDeadline(classroomTaskId, version, {
        dueAt,
        allowLate: true,
      }).expect(400);
      expect(await readClassroomTasks(filter)).toEqual(before);
      expect(await readClassroomParent()).toEqual(parentBefore);
    },
  );

  it.each([
    ['2025', 1735689600000],
    ['2025-06', 1748736000000],
    [
      '2024-02-29T10:15:30.456',
      new Date(2024, 1, 29, 10, 15, 30, 456).getTime(),
    ],
    ['2024-02-29T10:15:30.456Z', 1709201730456],
    ['2024-02-29T18:15:30.456+08:00', 1709201730456],
    ['2024-02-29', 1709164800000],
    ['0001-01-01T00:00:00.000Z', -62135596800000],
  ] as const)(
    'publishes and patches %s at the expected BSON millisecond',
    async (dueAt, milliseconds) => {
      const { response, rows } = await observePublication({ dueAt });
      const expectedDate = new Date(milliseconds);
      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        dueAt: expectedDate.toISOString(),
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ dueAt: expectedDate, dueAtType: 'date' });

      const { classroomTaskId, version } = await createPublishedClassroomTask({
        dueAt: '2026-01-01T00:00:00.000Z',
      });
      const patched = await patchDeadline(classroomTaskId, version, {
        dueAt,
      }).expect(200);
      expect(patched.body).toMatchObject({ dueAt: expectedDate.toISOString() });
      const [after] = await readClassroomTasks({
        _id: new Types.ObjectId(classroomTaskId),
      });
      expect(after).toMatchObject({ dueAt: expectedDate, dueAtType: 'date' });
    },
  );

  it.each([null, '', ' \t '])(
    'clears a stored deadline with %p',
    async (dueAt) => {
      const { classroomTaskId, version } = await createPublishedClassroomTask({
        dueAt: '2026-01-01T00:00:00.000Z',
      });
      const filter = { _id: new Types.ObjectId(classroomTaskId) };
      const response = await patchDeadline(classroomTaskId, version, {
        dueAt,
      }).expect(200);
      expect(response.body).not.toHaveProperty('dueAt');
      const [after] = await readClassroomTasks(filter);
      expect(after.dueAtType).toBe('missing');
      expect(after).not.toHaveProperty('dueAt');
    },
  );

  it('rejects a persisted Boolean deadline without saving and accepts an epoch date', async () => {
    const { classroomTaskId, version } = await createPublishedClassroomTask({
      allowLate: true,
    });
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    const tasks = db.collection('classroomtasks');
    const submissions = db.collection('submissions');
    const task = { _id: new Types.ObjectId(classroomTaskId) };
    const submissionScope = { classroomTaskId: task._id };
    const taskUrl = `/api/classrooms/${classroomId}/tasks/${classroomTaskId}`;
    const content = { codeText: 'epoch deadline', language: 'typescript' };

    const published = await tasks.findOne(task);
    expect(published?.publishedAt).toBeInstanceOf(Date);
    expect(published).not.toHaveProperty('dueAt');
    await tasks.updateOne(task, { $set: { dueAt: false } });
    const before = await tasks.findOne(task);
    expect(before?.dueAt).toBe(false);
    const rejectedSubmit = await studentAgent
      .post(`${taskUrl}/submissions`)
      .send({ content, expectedClassroomTaskVersion: version });
    expect(rejectedSubmit.status).toBe(500);
    expect(await submissions.countDocuments(submissionScope)).toBe(0);
    expect(await tasks.findOne(task)).toEqual(before);

    const epoch = await teacherAgent
      .patch(taskUrl)
      .send({ expectedVersion: version, dueAt: new Date(0).toISOString() })
      .expect(200);
    expect(await tasks.findOne(task)).toMatchObject({ dueAt: new Date(0) });
    const expectedClassroomTaskVersion = (
      epoch.body as CreatedClassroomTaskResponse
    ).version;
    const accepted = await studentAgent
      .post(`${taskUrl}/submissions`)
      .send({ content, expectedClassroomTaskVersion })
      .expect(201);
    const saved = accepted.body as CreatedSubmissionResponse;
    expect(saved).toMatchObject({ isLate: true });
    expect(saved.lateBySeconds).toBeGreaterThan(0);

    const savedFilter = { _id: new Types.ObjectId(saved.id) };
    const beforeEdit = await submissions.findOne(savedFilter);
    await tasks.updateOne(task, { $set: { dueAt: false } });
    await studentAgent
      .patch(`/api/learning-tasks/submissions/${saved.id}`)
      .send({
        content: { ...content, codeText: 'should not be saved' },
        expectedVersion: saved.version,
        expectedClassroomTaskVersion,
      })
      .expect(500);
    expect(await submissions.findOne(savedFilter)).toEqual(beforeEdit);

    await teacherAgent
      .patch(taskUrl)
      .send({
        expectedVersion: (epoch.body as CreatedClassroomTaskResponse).version,
        dueAt: null,
      })
      .expect(200);
    expect(await tasks.findOne(task)).not.toHaveProperty('dueAt');
  });

  it('clears a deadline and checks a retained publication date before writing', async () => {
    const { classroomTaskId, version } = await createPublishedClassroomTask({
      dueAt: '2041-01-01T00:00:00.000Z',
      allowLate: true,
    });
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    const tasks = db.collection('classroomtasks');
    const filter = { _id: new Types.ObjectId(classroomTaskId) };
    const taskUrl = `/api/classrooms/${classroomId}/tasks/${classroomTaskId}`;
    expect(await tasks.findOne(filter)).toMatchObject({
      dueAt: new Date('2041-01-01T00:00:00.000Z'),
      settings: { allowLate: true },
    });
    const cleared = await teacherAgent
      .patch(taskUrl)
      .send({ expectedVersion: version, dueAt: null, allowLate: false })
      .expect(200);
    expect(cleared.body).not.toHaveProperty('dueAt');
    expect(cleared.body).toMatchObject({ settings: { allowLate: false } });
    const stored = await tasks.findOne(filter);
    expect(stored).not.toHaveProperty('dueAt');
    expect(stored).toMatchObject({ settings: { allowLate: false } });

    const dateText = new Date(0).toISOString();
    await tasks.updateOne(filter, { $set: { publishedAt: dateText } });
    const corrupted = await tasks.findOne(filter);
    expect(corrupted?.publishedAt).toBe(dateText);
    await teacherAgent
      .patch(taskUrl)
      .send({
        expectedVersion: (cleared.body as CreatedClassroomTaskResponse).version,
        allowLate: true,
      })
      .expect(500);
    expect(await tasks.findOne(filter)).toEqual(corrupted);

    await tasks.updateOne(filter, { $set: { publishedAt: new Date(-1) } });
    const restored = await teacherAgent.get(taskUrl).expect(200);
    expect(restored.body).toMatchObject({
      publishedAt: new Date(-1).toISOString(),
    });
  });

  it('treats submission at the exact deadline as on time', async () => {
    const deadline = new Date(Date.now() + 60_000);
    deadline.setUTCMilliseconds(123);
    const { classroomTaskId, version } = await createPublishedClassroomTask({
      dueAt: deadline.toISOString(),
      allowLate: false,
    });
    const url = `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`;
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    const [storedDeadline] = await db
      .collection('classroomtasks')
      .aggregate<{ dueAt: Date; dueAtType: string }>(
        [
          { $match: { _id: new Types.ObjectId(classroomTaskId) } },
          { $project: { dueAt: 1, dueAtType: { $type: '$dueAt' } } },
        ],
        { timeoutMS: 5000 },
      )
      .toArray();
    expect(storedDeadline).toMatchObject({
      dueAt: deadline,
      dueAtType: 'date',
    });
    jest.useFakeTimers({
      now: deadline,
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
      const response = await studentAgent
        .post(url)
        .send({
          expectedClassroomTaskVersion: version,
          content: { codeText: 'at the cutoff', language: 'typescript' },
        })
        .expect(201);
      const receipt = response.body as CreatedSubmissionResponse;
      expect(receipt).toMatchObject({ isLate: false, lateBySeconds: 0 });
      const row = await db.collection('submissions').findOne({
        _id: new Types.ObjectId(receipt.id),
      });
      expect(row).toMatchObject({
        submittedAt: deadline,
        isLate: false,
        lateBySeconds: 0,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('enforces deadline gate and records late markers', async () => {
    const before = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: '7d' })
      .expect(200);
    const beforeProgress = (before.body as WeeklyReportResponse).progress;

    const noDueTask = await createPublishedClassroomTask();
    const noDueSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${noDueTask.classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: noDueTask.version,
        content: {
          codeText: 'function onTimeWithoutDue() { return 1; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const noDueBody = noDueSubmission.body as CreatedSubmissionResponse;
    expect(noDueBody.isLate).toBe(false);
    expect(noDueBody.lateBySeconds).toBe(0);

    const allowLateTask = await createPublishedClassroomTask({
      dueAt: new Date(Date.now() - 60 * 1000).toISOString(),
      allowLate: true,
    });
    const allowLateSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${allowLateTask.classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: allowLateTask.version,
        content: {
          codeText: 'function lateAllowed() { return 2; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const allowLateBody = allowLateSubmission.body as CreatedSubmissionResponse;
    expect(allowLateBody.isLate).toBe(true);
    expect(allowLateBody.lateBySeconds).toBeGreaterThan(0);

    const weeklyReport = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: '7d' })
      .expect(200);
    const weeklyBody = weeklyReport.body as WeeklyReportResponse;
    expect(weeklyBody.progress.lateSubmissionsCount).toBe(
      beforeProgress.lateSubmissionsCount + 1,
    );
    expect(weeklyBody.progress.lateStudentsCount).toBe(1);

    const denyLateTask = await createPublishedClassroomTask({
      dueAt: new Date(Date.now() - 60 * 1000).toISOString(),
      allowLate: false,
    });
    const denied = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${denyLateTask.classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: denyLateTask.version,
        content: {
          codeText: 'function lateDenied() { return 3; }',
          language: 'typescript',
        },
      });

    expect(denied.status).toBe(403);

    const deniedBody = denied.body as { code?: string };
    expect(deniedBody.code).toBe('LATE_SUBMISSION_NOT_ALLOWED');
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    expect(
      await db
        .collection('submissions')
        .countDocuments(
          { classroomTaskId: new Types.ObjectId(denyLateTask.classroomTaskId) },
          { timeoutMS: 5000 },
        ),
    ).toBe(0);
  });
});

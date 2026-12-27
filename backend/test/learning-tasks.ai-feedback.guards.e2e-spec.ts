import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { runConcurrentOperations } from './helpers/run-concurrent-operations';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { isFixtureDeleteUnconfirmed } from './helpers/is-fixture-delete-unconfirmed';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import http from 'http';
import request from 'supertest';
import { App } from 'supertest/types';
import type * as AppModuleExports from '../src/app.module';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import { Feedback } from '../src/modules/learning-tasks/schemas/feedback.schema';
import { AiFeedbackGuardsService } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-guards.service';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';

jest.setTimeout(30000);

type CreatedTaskResponse = {
  id: string;
  version: number;
  title: string;
  status: string;
};

type CreatedCourseResponse = {
  id: string;
  code: string;
};

type CreatedClassroomResponse = {
  id: string;
  joinCode: string;
};

type CreatedClassroomTaskResponse = {
  id: string;
  version: number;
  taskId: string;
};

type CreatedSubmissionResponse = {
  id: string;
  attemptNo: number;
};

type ProcessOnceResponse = {
  processed: number;
  succeeded: number;
  failed: number;
  dead: number;
};

const buildMockItems = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    severity: 'WARN',
    message:
      index === 0
        ? 'Incorrect total for empty orders.'
        : `Mock item ${index + 1}`,
    tags: [index === 0 ? 'correctness' : 'readability'],
  }));

const startMockBailian = (itemsCount = 25, delayMs = 50) =>
  new Promise<{
    server: http.Server;
    url: string;
    getMaxInflightObserved: () => number;
    getRequestCount: () => number;
  }>((resolve, reject) => {
    let inflight = 0;
    let maxInflightObserved = 0;
    let requests = 0;
    const server = http.createServer((req, res) => {
      if (!req.url?.includes('/chat/completions') || req.method !== 'POST') {
        res.statusCode = 404;
        res.end();
        return;
      }
      inflight += 1;
      requests += 1;
      if (inflight > maxInflightObserved) {
        maxInflightObserved = inflight;
      }
      req.on('data', () => {});
      req.on('end', () => {
        const payload = {
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  items: buildMockItems(itemsCount),
                  meta: { model: 'mock' },
                }),
              },
            },
          ],
        };
        setTimeout(() => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(payload));
          inflight = Math.max(0, inflight - 1);
        }, delayMs);
      });
    });
    server.requestTimeout = 5000;
    server.headersTimeout = 5000;
    const startupTimeout = setTimeout(() => {
      server.close();
      reject(new Error('Mock Bailian startup timed out'));
    }, 5000);
    server.once('error', (error) => {
      clearTimeout(startupTimeout);
      reject(error);
    });
    server.listen(0, '127.0.0.1', () => {
      clearTimeout(startupTimeout);
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Mock Bailian address unavailable'));
        return;
      }
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
        getMaxInflightObserved: () => maxInflightObserved,
        getRequestCount: () => requests,
      });
    });
  });

describe('LearningTasks AI Feedback Guards (e2e)', () => {
  let app: INestApplication<App>;
  let moduleFixture: TestingModule | undefined;
  let independentConnection: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let classroomTaskModel: Model<ClassroomTask>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let feedbackModel: Model<Feedback>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;
  let aiFeedbackProcessor: AiFeedbackProcessor;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;
  let mockServer: http.Server;
  let mockBaseUrl = '';
  let getMaxInflightObserved: () => number;
  let getRequestCount: () => number;

  let courseId = '';
  let classroomId = '';
  let classroomTaskId = '';
  let expectedClassroomTaskVersion: number;
  let taskId = '';
  let fixtureWritesAllowed = false;

  const fixtureNamespace = 'ai-bailian-guards-' + Date.now();
  const teacherEmail = 'teacher.' + fixtureNamespace + '@example.invalid';
  const studentEmail = 'student.' + fixtureNamespace + '@example.invalid';
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';
  const describeDefaultMaxPerMinute = '600';
  const submissionIds: string[] = [];
  const userIds = [new Types.ObjectId(), new Types.ObjectId()];
  const reader = () => {
    if (!independentConnection?.db)
      throw new Error('Guards independent connection required');
    return independentConnection.db;
  };
  const readJob = (submissionId: string) =>
    reader()
      .collection<AiFeedbackJob & { __v: unknown }>(
        aiFeedbackJobModel.collection.name,
      )
      .findOne(
        { submissionId: new Types.ObjectId(submissionId) },
        { timeoutMS: 5000 },
      );
  const countFeedback = (submissionId: string) =>
    reader()
      .collection(feedbackModel.collection.name)
      .countDocuments(
        { submissionId: new Types.ObjectId(submissionId), source: 'AI' },
        { timeoutMS: 5000 },
      );
  const createSubmission = async (codeText: string) => {
    const created = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion,
        content: { codeText, language: 'typescript' },
      })
      .expect(201);
    const { id } = created.body as CreatedSubmissionResponse;
    submissionIds.push(id);
    return id;
  };
  const requestReview = (id: string) =>
    studentAgent
      .post(`/api/learning-tasks/submissions/${id}/ai-feedback/request`)
      .send({ expectedRevision: 0 })
      .expect(200);
  const assertExclusiveQueue = async (ids: string[]) => {
    const other = await reader()
      .collection(aiFeedbackJobModel.collection.name)
      .countDocuments(
        {
          status: { $in: ['PENDING', 'FAILED', 'RUNNING'] },
          submissionId: { $nin: ids.map((id) => new Types.ObjectId(id)) },
        },
        { timeoutMS: 5000 },
      );
    expect(other).toBe(0);
  };

  const applyMaxPerMinuteFromEnv = () => {
    const raw = process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE;
    const parsed = Number.parseInt(raw ?? describeDefaultMaxPerMinute, 10);
    const guards = app.get<AiFeedbackGuardsService>(AiFeedbackGuardsService);
    (guards as unknown as { maxPerMinute: number }).maxPerMinute =
      Number.isFinite(parsed) ? parsed : 30;
  };

  const resetGuardsState = () => {
    const guards = app.get<AiFeedbackGuardsService>(AiFeedbackGuardsService);
    const { usageMap, queue, inFlight } = guards as unknown as {
      usageMap: Map<string, number[]>;
      queue: unknown[];
      inFlight: number;
    };
    expect(queue).toHaveLength(0);
    expect(inFlight).toBe(0);
    usageMap.clear();
  };

  const login = async (
    agent: ReturnType<typeof request.agent>,
    email: string,
    password: string,
  ) => {
    await agent
      .post('/api/auth/login')
      .send({ email, password })
      .expect((res) => {
        if (![200, 201].includes(res.status)) {
          throw new Error(
            `Unexpected login status ${res.status}, body=${JSON.stringify(res.body)}`,
          );
        }
      });
  };

  beforeAll(async () => {
    independentConnection = await openAuthTestConnection();
    const mock = await startMockBailian(25, 80);
    mockServer = mock.server;
    mockBaseUrl = mock.url;
    getMaxInflightObserved = mock.getMaxInflightObserved;
    getRequestCount = mock.getRequestCount;

    process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';
    process.env.AI_FEEDBACK_DEBUG_ENABLED = 'false';
    process.env.AI_FEEDBACK_PROVIDER = 'bailian';
    process.env.AI_FEEDBACK_MAX_ITEMS = '2';
    process.env.AI_FEEDBACK_MAX_CONCURRENCY = '2';
    process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE =
      describeDefaultMaxPerMinute;
    process.env.BAILIAN_API_KEY = 'test-key';
    process.env.BAILIAN_BASE_URL = mockBaseUrl;
    process.env.LEARNING_TASK_SUBMISSION_COOLDOWN_MS = '0';

    // Validate this suite's mock configuration before creating the application.
    const appModuleExports =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../src/app.module') as typeof AppModuleExports;
    const { AppModule } = appModuleExports;

    moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.use(cookieParser());
    await assertReportSnapshotE2eConnections(app, independentConnection);
    await app.init();

    teacherAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 5000, deadline: 10000 });
    studentAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 5000, deadline: 10000 });

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    taskModel = app.get(getModelToken(Task.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    submissionModel = app.get(getModelToken(Submission.name));
    feedbackModel = app.get(getModelToken(Feedback.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));
    aiFeedbackProcessor = app.get(AiFeedbackProcessor);
    expect(process.env.EDUFORGE_DATABASE_PURPOSE).toBe('standard_test');
    expect(userModel.db.name).toBe('eduforge_test');
    userModel.db.set('maxTimeMS', 10000);
    expect(
      await aiFeedbackJobModel.countDocuments({
        status: {
          $in: [
            AiFeedbackJobStatus.Pending,
            AiFeedbackJobStatus.Failed,
            AiFeedbackJobStatus.Running,
          ],
        },
      }),
    ).toBe(0);
    console.info(
      'Bailian guards E2E: standard_test / ' +
        userModel.db.name +
        ' / local writable rs0 (default, named, independent); namespace=' +
        fixtureNamespace +
        '; mock=' +
        mockBaseUrl,
    );

    const [teacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    fixtureWritesAllowed = true;
    await userModel.create({
      _id: userIds[0],
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: userIds[1],
      email: studentEmail,
      passwordHash: studentHash,
      roles: ['student'],
    });

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);

    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'AI Feedback Guarded',
        description: 'Guarded AI feedback pipeline.',
        knowledgeModule: 'ai-guards',
        status: 'DRAFT',
      })
      .expect(201);

    const taskBody = createdTask.body as CreatedTaskResponse;
    taskId = taskBody.id;

    const publishedTemplate = await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({ expectedVersion: taskBody.version })
      .expect(201);

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `AI${Date.now()}`,
        name: 'AI Feedback Guarded',
        term: '2026-Spring',
      })
      .expect(201);
    const courseBody = createdCourse.body as CreatedCourseResponse;
    courseId = courseBody.id;

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'AI Feedback Guarded Classroom' })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    classroomId = classroomBody.id;

    const createdClassroomTask = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .send({
        taskId,
        expectedTaskVersion: (publishedTemplate.body as CreatedTaskResponse)
          .version,
      })
      .expect(201);
    const classroomTaskBody =
      createdClassroomTask.body as CreatedClassroomTaskResponse;
    classroomTaskId = classroomTaskBody.id;
    expectedClassroomTaskVersion = classroomTaskBody.version;

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);
  });

  afterEach(() => {
    process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE =
      describeDefaultMaxPerMinute;
    if (app) {
      applyMaxPerMinuteFromEnv();
      resetGuardsState();
    }
  });

  afterAll(async () => {
    const confirmedDeletes = new Set<string>();
    let deletionUnconfirmed = false;
    await runFixtureSteps(
      {
        fixtures: async () => {
          if (!fixtureWritesAllowed) return;
          const submissionObjectIds = submissionIds.map(
            (id) => new Types.ObjectId(id),
          );
          const relatedSubmissions = {
            submissionId: { $in: submissionObjectIds },
          };
          const submissions = { _id: { $in: submissionObjectIds } };
          const users = { _id: { $in: userIds } };
          const userScope = { userId: { $in: userIds } };
          const deletes = {
            feedbacks: () => {
              if (submissionObjectIds.length > 0)
                return feedbackModel.deleteMany(relatedSubmissions);
            },
            aifeedbackjobs: () => {
              if (submissionObjectIds.length > 0)
                return aiFeedbackJobModel.deleteMany(relatedSubmissions);
            },
            submissions: () => {
              if (submissionObjectIds.length > 0)
                return submissionModel.deleteMany(submissions);
            },
            classroomtasks: () => {
              if (classroomTaskId)
                return classroomTaskModel.deleteOne({
                  _id: new Types.ObjectId(classroomTaskId),
                });
            },
            tasks: () => {
              if (taskId) return taskModel.deleteOne({ _id: taskId });
            },
            classrooms: () => {
              if (classroomId)
                return classroomModel.deleteOne({
                  _id: new Types.ObjectId(classroomId),
                });
            },
            courses: () => {
              if (courseId)
                return courseModel.deleteOne({
                  _id: new Types.ObjectId(courseId),
                });
            },
            enrollments: () => {
              if (classroomId)
                return app
                  .get<Model<Enrollment>>(getModelToken(Enrollment.name))
                  .deleteMany({ classroomId: new Types.ObjectId(classroomId) });
            },
            sessions: () => sessionModel.deleteMany(userScope),
            passwordresettokens: () => {
              if (!independentConnection?.db)
                throw new Error('Guards independent connection required');
              return independentConnection.db
                .collection('passwordresettokens')
                .deleteMany(userScope, { timeoutMS: 5000 });
            },
            users: () => userModel.deleteMany(users),
          };
          await runFixtureSteps(
            Object.fromEntries(
              Object.entries(deletes).map(([collection, remove]) => [
                `delete ${collection}`,
                async () => {
                  if (deletionUnconfirmed) return;
                  try {
                    const result = await remove();
                    if (result?.acknowledged === false) {
                      deletionUnconfirmed = true;
                      throw new Error(
                        `Fixture delete was not acknowledged for ${collection}`,
                      );
                    }
                    confirmedDeletes.add(collection);
                  } catch (error: unknown) {
                    deletionUnconfirmed ||= isFixtureDeleteUnconfirmed(error);
                    throw error;
                  }
                },
              ]),
            ),
            'serial',
          );
        },
        verifyFixtures: async () => {
          if (!fixtureWritesAllowed) return;
          const db = independentConnection?.db;
          if (!db) throw new Error('Guards independent connection required');
          const classroomTaskScope = classroomTaskId
            ? { classroomTaskId: new Types.ObjectId(classroomTaskId) }
            : { studentId: { $in: userIds } };
          const submissionObjectIds = submissionIds.map(
            (id) => new Types.ObjectId(id),
          );
          const relatedSubmissions = {
            submissionId: { $in: submissionObjectIds },
          };
          const userScope = { userId: { $in: userIds } };
          const byId = (id: string) => ({
            _id: { $in: id ? [new Types.ObjectId(id)] : [] },
          });
          const filters = {
            feedbacks: relatedSubmissions,
            submissions: {
              $or: [{ _id: { $in: submissionObjectIds } }, classroomTaskScope],
            },
            aifeedbackjobs: { $or: [relatedSubmissions, classroomTaskScope] },
            enrollments: userScope,
            sessions: userScope,
            passwordresettokens: userScope,
            users: {
              $or: [
                { _id: { $in: userIds } },
                { email: { $in: [teacherEmail, studentEmail] } },
              ],
            },
            tasks: byId(taskId),
            courses: byId(courseId),
            classrooms: byId(classroomId),
            classroomtasks: byId(classroomTaskId),
          };
          await runFixtureSteps(
            Object.fromEntries(
              Object.entries(filters).map(([collection, filter]) => [
                `read ${collection} residual independently`,
                async () => {
                  const remaining = await db
                    .collection(collection)
                    .countDocuments(filter, {
                      readPreference: 'primary',
                      timeoutMS: 5000,
                    });
                  if (confirmedDeletes.has(collection))
                    expect(remaining).toBe(0);
                },
              ]),
            ),
            'serial',
          );
          if (confirmedDeletes.size === Object.keys(filters).length)
            console.info('Fixture cleanup verified: ' + fixtureNamespace);
        },
        app: async () => {
          if (app) await app.close();
          else await moduleFixture?.close();
        },
        independent: () => independentConnection?.close(),
        mock: async () => {
          if (mockServer?.listening) {
            mockServer.closeAllConnections();
            await new Promise<void>((resolve, reject) =>
              mockServer.close((error) => (error ? reject(error) : resolve())),
            );
          }
        },
        restoreEnvironment: () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('process-once remains stable under concurrency and caps items', async () => {
    const submissions: string[] = [];
    const calls = getRequestCount();
    for (let index = 0; index < 5; index += 1) {
      const id = await createSubmission(`console.log(${index});`);
      submissions.push(id);
      await requestReview(id);
      // Distinct starting versions expose cross-batch context leaks.
      if (index !== 0) {
        const result = await aiFeedbackJobModel.collection.updateOne(
          { submissionId: new Types.ObjectId(id), __v: 0 },
          { $set: { __v: index * 10 } },
          { timeoutMS: 5000 },
        );
        expect(result.matchedCount).toBe(1);
      }
    }

    await assertExclusiveQueue(submissions);
    const responses = await runConcurrentOperations(
      Array.from({ length: 5 }, () => () => aiFeedbackProcessor.processOnce(1)),
    );

    expect(responses).toHaveLength(5);
    for (const result of responses) {
      expect(result).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
    }
    for (const [index, id] of submissions.entries()) {
      const job = await readJob(id);
      expect(job).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 1,
        __v: index * 10 + 4,
        requests: [{ claimNo: 1, usage: null }],
      });
      expect(await countFeedback(id)).toBe(2);
      if (index === 0) {
        const duplicate = await requestReview(id);
        expect(duplicate.body).toMatchObject({
          status: 'SUCCEEDED',
          jobId: job?._id.toHexString(),
        });
        expect(await readJob(id)).toEqual(job);
      }
    }
    expect(getRequestCount() - calls).toBe(5);
    expect(getMaxInflightObserved()).toBeGreaterThan(0);
    expect(getMaxInflightObserved()).toBeLessThanOrEqual(2);
  });

  it('skips ineligible Jobs and admits a later candidate to exactly one concurrent batch', async () => {
    const calls = getRequestCount();
    const head = await createSubmission('console.log("boundary")');
    await requestReview(head);
    const original = await readJob(head);
    if (!original) throw new Error('Boundary Job missing');
    const jobs = reader().collection(aiFeedbackJobModel.collection.name);
    const filter = { _id: original._id };
    const setFixture = async (changes: Record<string, unknown>) => {
      const result = await jobs.replaceOne(
        filter,
        { ...original, ...changes },
        { timeoutMS: 5000 },
      );
      expect(result.matchedCount).toBe(1);
    };
    const untouched = { processed: 0, succeeded: 0, failed: 0, dead: 0 };
    const checkBlocked = async () => {
      const before = await readJob(head);
      expect(before).not.toBeNull();
      await assertExclusiveQueue([head]);
      expect(await aiFeedbackProcessor.processOnce(1)).toEqual(untouched);
      expect(await readJob(head)).toEqual(before);
      expect(getRequestCount()).toBe(calls);
    };
    // Use one owned Job for independent queue-boundary fixtures.
    await jobs.updateOne(filter, { $unset: { __v: 1 } }, { timeoutMS: 5000 });
    expect(await readJob(head)).not.toHaveProperty('__v');
    await checkBlocked();
    for (const version of [
      null,
      false,
      -1,
      1.25,
      [0],
      '0',
      {},
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      await setFixture({ __v: version });
      expect((await readJob(head))?.__v).toEqual(version);
      await checkBlocked();
    }
    for (const blocked of [
      { notBefore: new Date(Date.now() + 60000) },
      { lockedAt: new Date(), lockOwner: 'other' },
      { status: 'FAILED', attempts: 3 },
      {
        status: 'RUNNING',
        attempts: 1,
        lockOwner: 'expired',
        lockedAt: new Date(0),
      },
      { status: 'DEAD', budgetVersion: null, requests: null },
    ]) {
      await setFixture({ __v: 7, ...blocked });
      await checkBlocked();
      if (blocked.status === 'RUNNING' || blocked.status === 'DEAD') {
        const before = await readJob(head);
        const duplicate = await requestReview(head);
        expect(duplicate.body).toMatchObject({
          jobId: original._id.toHexString(),
          status: blocked.status,
        });
        expect(await readJob(head)).toEqual(before);
      }
    }

    await setFixture({ __v: '0' });
    const blocked = await readJob(head);
    const eligible = await createSubmission('console.log("eligible")');
    await requestReview(eligible);
    await assertExclusiveQueue([head, eligible]);
    const results = await runConcurrentOperations([
      () => aiFeedbackProcessor.processOnce(1),
      () => aiFeedbackProcessor.processOnce(1),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        untouched,
        { processed: 1, succeeded: 1, failed: 0, dead: 0 },
      ]),
    );
    expect(getRequestCount() - calls).toBe(1);
    expect(await readJob(eligible)).toMatchObject({
      __v: 4,
      status: 'SUCCEEDED',
      attempts: 1,
      requests: [{ claimNo: 1, usage: null }],
    });
    expect(await countFeedback(eligible)).toBe(2);
    expect(await readJob(head)).toEqual(blocked);
    expect(await countFeedback(head)).toBe(0);
    // Restore a terminal fixture so no invalid pending row can leak into another test.
    await setFixture({ status: 'DEAD', budgetVersion: null, requests: null });
  });

  it('local rate limit marks second job as failed with notBefore', async () => {
    process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE = '1';
    applyMaxPerMinuteFromEnv();
    try {
      const calls = getRequestCount();
      const submissionAId = await createSubmission('console.log("A")');
      const submissionBId = await createSubmission('console.log("B")');
      await requestReview(submissionAId);
      await requestReview(submissionBId);
      await assertExclusiveQueue([submissionAId, submissionBId]);

      const firstBody: ProcessOnceResponse =
        await aiFeedbackProcessor.processOnce(1);
      expect(firstBody).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
      const [jobAAfterFirst, jobBAfterFirst] = await runConcurrentOperations([
        () => readJob(submissionAId),
        () => readJob(submissionBId),
      ]);
      expect([jobAAfterFirst, jobBAfterFirst]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: 'SUCCEEDED',
            __v: 4,
            attempts: 1,
            requests: [expect.objectContaining({ claimNo: 1, usage: null })],
          }),
          expect.objectContaining({
            status: 'PENDING',
            __v: 0,
            attempts: 0,
            requests: [],
          }),
        ]),
      );
      const pendingSubmissionId =
        jobAAfterFirst?.status === AiFeedbackJobStatus.Pending
          ? submissionAId
          : submissionBId;
      await assertExclusiveQueue([pendingSubmissionId]);
      expect(await aiFeedbackProcessor.processOnce(1)).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 1,
        dead: 0,
      });
      const nowAfterSecond = Date.now();
      const failedJob = await readJob(pendingSubmissionId);
      expect(failedJob).toMatchObject({
        status: 'FAILED',
        attempts: 1,
        __v: 3,
        provider: 'bailian',
        requests: [],
      });
      expect(failedJob?.lastError ?? '').toContain('RATE_LIMIT_LOCAL');
      expect(failedJob?.notBefore).toBeTruthy();
      expect(
        failedJob?.notBefore && failedJob.notBefore.getTime() > nowAfterSecond,
      ).toBe(true);
      expect(failedJob?.status).not.toBe('RUNNING');
      const duplicate = await requestReview(pendingSubmissionId);
      expect(duplicate.body).toMatchObject({
        jobId: failedJob?._id.toHexString(),
        status: 'FAILED',
      });
      expect(await readJob(pendingSubmissionId)).toEqual(failedJob);
      expect(await countFeedback(pendingSubmissionId)).toBe(0);
      expect(getRequestCount() - calls).toBe(1);
    } finally {
      process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE =
        describeDefaultMaxPerMinute;
      applyMaxPerMinuteFromEnv();
    }
  });
});

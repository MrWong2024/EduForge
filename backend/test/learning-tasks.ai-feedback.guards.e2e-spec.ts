import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { runConcurrentOperations } from './helpers/run-concurrent-operations';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { isFixtureDeleteUnconfirmed } from './helpers/is-fixture-delete-unconfirmed';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, Types } from 'mongoose';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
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
  }>((resolve, reject) => {
    let inflight = 0;
    let maxInflightObserved = 0;
    const server = http.createServer((req, res) => {
      if (!req.url?.includes('/chat/completions') || req.method !== 'POST') {
        res.statusCode = 404;
        res.end();
        return;
      }
      inflight += 1;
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
  const waitMsLocal = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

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

    process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';
    process.env.AI_FEEDBACK_DEBUG_ENABLED = 'true';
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
    const defaultConnection = app.get<Connection>(getConnectionToken());
    const transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    for (const connection of [
      defaultConnection,
      transactionConnection,
      independentConnection,
    ]) {
      await assertAuthTestConnection(connection);
    }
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
    for (let index = 0; index < 5; index += 1) {
      const created = await studentAgent
        .post(
          `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
        )
        .send({
          expectedClassroomTaskVersion,
          content: {
            codeText: `console.log(${index});`,
            language: 'typescript',
          },
        })
        .expect(201);
      const createdId = (created.body as CreatedSubmissionResponse).id;
      submissions.push(createdId);
      submissionIds.push(createdId);
    }
    for (const submissionId of submissions) {
      await studentAgent
        .post(
          `/api/learning-tasks/submissions/${submissionId}/ai-feedback/request`,
        )
        .send({ expectedRevision: 0 })
        .expect(200);
    }

    const responses = await runConcurrentOperations(
      Array.from({ length: 5 }, () => () => aiFeedbackProcessor.processOnce(1)),
    );

    expect(responses.length).toBe(5);

    const waitForSucceededJob = async (submissionId: string) => {
      const submissionObjectId = new Types.ObjectId(submissionId);
      let job: AiFeedbackJob | null = null;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        job = await aiFeedbackJobModel.findOne({
          submissionId: submissionObjectId,
        });
        if (job?.status === AiFeedbackJobStatus.Succeeded) {
          return job;
        }
        await waitMsLocal(90);
      }
      return job;
    };

    const jobs = await runConcurrentOperations(
      submissions.map((id) => () => waitForSucceededJob(id)),
    );
    jobs.forEach((job) => {
      expect(job).toBeTruthy();
      expect(job?.status).toBe('SUCCEEDED');
    });

    const feedbackCountA = await feedbackModel.countDocuments({
      submissionId: new Types.ObjectId(submissions[0]),
    });
    expect(feedbackCountA).toBe(2);
    const feedbackCountB = await feedbackModel.countDocuments({
      submissionId: new Types.ObjectId(submissions[1]),
    });
    expect(feedbackCountB).toBe(2);

    expect(getMaxInflightObserved()).toBeGreaterThan(0);
    expect(getMaxInflightObserved()).toBeLessThanOrEqual(2);
  });

  it('local rate limit marks second job as failed with notBefore', async () => {
    process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE = '1';
    applyMaxPerMinuteFromEnv();
    try {
      const createSubmission = async (label: string) => {
        const created = await studentAgent
          .post(
            `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
          )
          .send({
            expectedClassroomTaskVersion,
            content: {
              codeText: `console.log("${label}")`,
              language: 'typescript',
            },
          })
          .expect(201);
        const createdId = (created.body as CreatedSubmissionResponse).id;
        submissionIds.push(createdId);
        return createdId;
      };

      const submissionAId = await createSubmission('A');
      const submissionBId = await createSubmission('B');
      await studentAgent
        .post(
          `/api/learning-tasks/submissions/${submissionAId}/ai-feedback/request`,
        )
        .send({ expectedRevision: 0 })
        .expect(200);
      await studentAgent
        .post(
          `/api/learning-tasks/submissions/${submissionBId}/ai-feedback/request`,
        )
        .send({ expectedRevision: 0 })
        .expect(200);

      const processOnceFirst = await aiFeedbackProcessor.processOnce(1);

      const firstBody: ProcessOnceResponse = processOnceFirst;
      expect(firstBody.processed).toBe(1);

      const findJobWithRetry = async (
        id: string,
        retries = 3,
      ): Promise<AiFeedbackJob | null> => {
        const submissionObjectId = new Types.ObjectId(id);
        let job = await aiFeedbackJobModel.findOne({
          submissionId: submissionObjectId,
        });
        let remaining = retries;
        while (!job && remaining > 0) {
          await waitMsLocal(50);
          job = await aiFeedbackJobModel.findOne({
            submissionId: submissionObjectId,
          });
          remaining -= 1;
        }
        return job ?? null;
      };

      const [jobAAfterFirst, jobBAfterFirst] = await runConcurrentOperations([
        () => findJobWithRetry(submissionAId),
        () => findJobWithRetry(submissionBId),
      ]);
      const succeededAfterFirst = [jobAAfterFirst, jobBAfterFirst].filter(
        (job) => job?.status === AiFeedbackJobStatus.Succeeded,
      );
      const pendingAfterFirst = [jobAAfterFirst, jobBAfterFirst].filter(
        (job) => job?.status === AiFeedbackJobStatus.Pending,
      );
      expect(succeededAfterFirst.length).toBe(1);
      expect(pendingAfterFirst.length).toBe(1);

      await aiFeedbackProcessor.processOnce(1);

      const nowAfterSecond = Date.now();
      const pendingSubmissionId =
        jobAAfterFirst?.status === AiFeedbackJobStatus.Pending
          ? submissionAId
          : submissionBId;
      let failedJob = await findJobWithRetry(pendingSubmissionId);
      if (failedJob?.status !== AiFeedbackJobStatus.Failed) {
        await waitMsLocal(50);
        failedJob = await findJobWithRetry(pendingSubmissionId, 1);
      }

      expect(failedJob?.status).toBe('FAILED');
      expect(failedJob?.lastError ?? '').toContain('RATE_LIMIT_LOCAL');
      expect(failedJob?.notBefore).toBeTruthy();
      expect(
        failedJob?.notBefore && failedJob.notBefore.getTime() > nowAfterSecond,
      ).toBe(true);
      expect(failedJob?.status).not.toBe('RUNNING');
    } finally {
      process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE =
        describeDefaultMaxPerMinute;
      applyMaxPerMinuteFromEnv();
    }
  });
});

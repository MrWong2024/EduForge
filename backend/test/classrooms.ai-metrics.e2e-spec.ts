import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { isFixtureDeleteUnconfirmed } from './helpers/is-fixture-delete-unconfirmed';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import {
  type AggregateOptions,
  Connection,
  Model,
  type PipelineStage,
  Types,
  type mongo,
} from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import { finalize } from 'rxjs';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
} from '../src/lib/classroom-task-transaction';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AI_FEEDBACK_PROVIDER_TOKEN,
  type AiFeedbackItem,
  type AiFeedbackProvider,
} from '../src/modules/learning-tasks/ai-feedback/interfaces/ai-feedback-provider.interface';
import { AiFeedbackGuardsService } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-guards.service';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';

jest.setTimeout(30000);

const DEFAULT_MAX_PER_MINUTE = '30';

type CreatedCourseResponse = {
  id: string;
};

type CreatedClassroomResponse = {
  id: string;
  joinCode: string;
};

type CreatedTaskResponse = {
  id: string;
  version: number;
};

type CreatedClassroomTaskResponse = {
  id: string;
  version: number;
};

type CreatedSubmissionResponse = {
  id: string;
};

type ProcessOnceResponse = {
  processed: number;
  succeeded: number;
  failed: number;
  dead: number;
};

type AiMetricsResponse = {
  classroomId: string;
  classroomTaskId: string;
  generatedAt: string;
  window: string;
  summary: {
    jobs: {
      total: number;
      succeeded: number;
      failed: number;
      dead: number;
      pending: number;
      running: number;
    };
    successRate: number;
    avgAttempts: number;
    avgLatencyMs: number | null;
  };
  errors: Array<{ code: string; count: number }>;
  feedback: {
    avgItemsPerSubmission: number;
    totalItems: number;
    topTags: Array<{ tag: string; count: number }>;
  };
};

type WeeklyAiHealthResponse = {
  aiHealth: {
    jobs: AiMetricsResponse['summary']['jobs'];
    rateLimitRatio: number;
    timeoutRatio: number;
    errors: AiMetricsResponse['errors'];
  };
};

type FeedbackReadRow = {
  summary?: Array<{ totalItems: number; submissionsCount: number }>;
  topTags?: AiMetricsResponse['feedback']['topTags'];
};

async function waitForFeedbackRead<T>(operation: Promise<T>, name: string) {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(name)), 8000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

describe('Classrooms AI Metrics (e2e)', () => {
  let app: INestApplication<App>;
  let appConnection: Connection | undefined;
  let readbackConnection: Connection | undefined;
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
  let configService: ConfigService;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;

  let courseId = '';
  let taskId = '';
  let expectedTaskVersion: number;
  let classroomAId = '';
  let classroomBId = '';
  let classroomTaskAId = '';
  let classroomTaskBId = '';
  let instanceA: CreatedClassroomTaskResponse;
  let instanceB: CreatedClassroomTaskResponse;
  let classroomSyntheticId = '';
  let classroomTaskSyntheticId = '';
  let classroomRaceId = '';
  let classroomTaskRaceId = '';
  let classroomRaceControlId = '';
  let classroomTaskRaceControlId = '';
  const submissionIds: string[] = [];
  const raceSubmissionReceipts: string[] = [];
  const raceJoinCodes: string[] = [];
  const pendingWrites = new Set<Promise<void>>();
  let raceOwnershipRegistered = false;
  let raceSetupComplete = false;
  let databaseVerified = false;

  const teacherId = new Types.ObjectId();
  const studentId = new Types.ObjectId();
  const raceClassroomNames = [
    `Metrics feedback interleaving ${teacherId.toHexString()}`,
    `Metrics feedback from another classroom ${teacherId.toHexString()}`,
  ] as const;
  const teacherEmail = `teacher.metrics.${Date.now()}@example.com`;
  const studentEmail = `student.metrics.${Date.now()}@example.com`;
  const syntheticPassword = '12345678';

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

  const applyMaxPerMinuteFromEnv = () => {
    const raw = process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE;
    const parsed = Number.parseInt(raw ?? DEFAULT_MAX_PER_MINUTE, 10);
    const guards = app.get<AiFeedbackGuardsService>(AiFeedbackGuardsService);
    (guards as unknown as { maxPerMinute: number }).maxPerMinute =
      Number.isFinite(parsed) ? parsed : 30;
  };

  const resetGuardsState = () => {
    const guards = app.get<AiFeedbackGuardsService>(AiFeedbackGuardsService);
    const internals = guards as unknown as {
      usageMap?: Map<string, number[]>;
      queue?: unknown[];
      inFlight?: number;
    };
    internals.usageMap?.clear();
    if (Array.isArray(internals.queue)) {
      internals.queue.length = 0;
    }
    if (typeof internals.inFlight === 'number') {
      internals.inFlight = 0;
    }
  };

  const createSubmissionForClassroomTask = async (
    classroomId: string,
    { id: classroomTaskId, version }: CreatedClassroomTaskResponse,
    codeText: string,
  ) => {
    const created = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: version,
        content: {
          codeText,
          language: 'typescript',
        },
      })
      .expect(201);
    const submission = created.body as CreatedSubmissionResponse;
    submissionIds.push(submission.id);
    return submission.id;
  };

  const processOwnedJobs = async (
    batchSize: number,
  ): Promise<ProcessOnceResponse> => {
    const foreignJob = await aiFeedbackJobModel.exists({
      status: {
        $in: [
          AiFeedbackJobStatus.Pending,
          AiFeedbackJobStatus.Failed,
          AiFeedbackJobStatus.Running,
        ],
      },
      submissionId: { $nin: submissionIds.map((id) => new Types.ObjectId(id)) },
    });
    if (foreignJob)
      throw new Error('AI metrics fixture cannot claim foreign jobs');
    return aiFeedbackProcessor.processOnce(batchSize);
  };

  beforeAll(async () => {
    process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE =
      DEFAULT_MAX_PER_MINUTE;
    process.env.LEARNING_TASK_SUBMISSION_COOLDOWN_MS = '0';

    appConnection = await openAuthTestConnection({ budgetModelReads: true });
    readbackConnection = await openAuthTestConnection();
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(appConnection)
      .compile();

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
    app.useGlobalInterceptors({
      intercept(context, next) {
        const { method, path, body } = context.switchToHttp().getRequest<{
          method: string;
          path: string;
          body?: { name?: unknown; joinCode?: unknown };
        }>();
        if (method !== 'POST') return next.handle();
        const raceWrite =
          (path === '/api/classrooms' &&
            raceClassroomNames.some((name) => body?.name === name)) ||
          (path === '/api/classrooms/join' &&
            raceJoinCodes.some((joinCode) => body?.joinCode === joinCode)) ||
          [
            [classroomRaceId, classroomTaskRaceId],
            [classroomRaceControlId, classroomTaskRaceControlId],
          ].some(([classroomId, instanceId]) => {
            if (!classroomId) return false;
            const tasksPath = `/api/classrooms/${classroomId}/tasks`;
            return (
              path === tasksPath ||
              (!!instanceId &&
                path === `${tasksPath}/${instanceId}/submissions`)
            );
          });
        const feedbackWrite = submissionIds.some(
          (id) => path === `/api/learning-tasks/submissions/${id}/feedback`,
        );
        if (!raceWrite && !feedbackWrite) return next.handle();
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => {
          finish = resolve;
        });
        pendingWrites.add(pending);
        return next.handle().pipe(
          finalize(() => {
            pendingWrites.delete(pending);
            finish();
          }),
        );
      },
    });
    await assertReportSnapshotE2eConnections(app, readbackConnection);
    await app.init();
    configService = app.get(ConfigService);
    configService.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);

    teacherAgent = request.agent(app.getHttpServer());
    studentAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    taskModel = app.get(getModelToken(Task.name));
    submissionModel = app.get(getModelToken(Submission.name));
    feedbackModel = app.get(getModelToken(Feedback.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));
    aiFeedbackProcessor = app.get(AiFeedbackProcessor);

    databaseVerified = true;
    expect(configService.get('AI_FEEDBACK_PROVIDER')).toBe('stub');
    expect(configService.get('AI_FEEDBACK_WORKER_ENABLED')).toBe(false);
    console.info(
      'AI metrics database gate: standard_test / default, named transaction and independent eduforge_test / loopback rs0 PRIMARY / root@admin verified',
    );

    const passwordHash = await bcrypt.hash(syntheticPassword, 10);

    await userModel.create({
      _id: teacherId,
      email: teacherEmail,
      passwordHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: studentId,
      email: studentEmail,
      passwordHash,
      roles: ['student'],
    });

    await login(teacherAgent, teacherEmail, syntheticPassword);
    await login(studentAgent, studentEmail, syntheticPassword);
    applyMaxPerMinuteFromEnv();

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `AI${Date.now()}`,
        name: 'AI Metrics',
        term: '2026-Spring',
      })
      .expect(201);
    const courseBody = createdCourse.body as CreatedCourseResponse;
    courseId = courseBody.id;

    const createdClassroomA = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Metrics-A' })
      .expect(201);
    const classroomABody = createdClassroomA.body as CreatedClassroomResponse;
    classroomAId = classroomABody.id;

    const createdClassroomB = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Metrics-B' })
      .expect(201);
    const classroomBBody = createdClassroomB.body as CreatedClassroomResponse;
    classroomBId = classroomBBody.id;

    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'AI Metrics Task',
        description: 'Collect ai metrics in classroom scope.',
        knowledgeModule: 'ai-metrics',
        status: 'DRAFT',
      })
      .expect(201);
    const taskBody = createdTask.body as CreatedTaskResponse;
    taskId = taskBody.id;

    const publishedTemplate = await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({ expectedVersion: taskBody.version })
      .expect(201);
    expectedTaskVersion = (publishedTemplate.body as CreatedTaskResponse)
      .version;

    const createdClassroomTaskA = await teacherAgent
      .post(`/api/classrooms/${classroomAId}/tasks`)
      .send({ taskId, expectedTaskVersion })
      .expect(201);
    instanceA = createdClassroomTaskA.body as CreatedClassroomTaskResponse;
    classroomTaskAId = instanceA.id;

    const createdClassroomTaskB = await teacherAgent
      .post(`/api/classrooms/${classroomBId}/tasks`)
      .send({ taskId, expectedTaskVersion })
      .expect(201);
    instanceB = createdClassroomTaskB.body as CreatedClassroomTaskResponse;
    classroomTaskBId = instanceB.id;

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomABody.joinCode })
      .expect(201);
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBBody.joinCode })
      .expect(201);
  });

  afterEach(() => {
    if (!databaseVerified) return;
    process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE =
      DEFAULT_MAX_PER_MINUTE;
    applyMaxPerMinuteFromEnv();
    resetGuardsState();
  });

  const cleanupOwnedFixtures = async () => {
    await waitForFeedbackRead(
      Promise.all(pendingWrites),
      'AI metrics owned write drain timed out',
    );
    await assertAuthTestConnection(userModel.db);
    const db = readbackConnection?.db;
    if (!db) throw new Error('Independent AI metrics connection unavailable');
    const readOptions = () => ({
      readPreference: 'primary' as const,
      maxTimeMS: 5000,
      signal: AbortSignal.timeout(5000),
    });
    const readOwnedIds = async (
      collection: string,
      ownership: mongo.Filter<mongo.Document>,
    ) =>
      (
        await db
          .collection(collection)
          .find(ownership, { ...readOptions(), projection: { _id: 1 } })
          .toArray()
      ).map(({ _id }) => _id);

    // Resolve the race fixture tree before removing any of its parents.
    const raceClassroomFilter = raceOwnershipRegistered
      ? {
          courseId: new Types.ObjectId(courseId),
          teacherId,
          name: { $in: [...raceClassroomNames] },
        }
      : undefined;
    const raceClassroomIds = raceClassroomFilter
      ? await readOwnedIds(classroomModel.collection.name, raceClassroomFilter)
      : [];
    const raceClassroomTaskFilter = raceClassroomIds.length
      ? {
          classroomId: { $in: raceClassroomIds },
          taskId: new Types.ObjectId(taskId),
        }
      : undefined;
    const raceClassroomTaskIds = raceClassroomTaskFilter
      ? await readOwnedIds(
          classroomTaskModel.collection.name,
          raceClassroomTaskFilter,
        )
      : [];
    const raceSubmissionFilter = raceClassroomTaskIds.length
      ? { classroomTaskId: { $in: raceClassroomTaskIds }, studentId }
      : undefined;
    const raceSubmissionIds = raceSubmissionFilter
      ? await readOwnedIds(
          submissionModel.collection.name,
          raceSubmissionFilter,
        )
      : [];

    const raceIds = {
      classroomIds: raceClassroomIds.map((id) => id.toHexString()),
      classroomTaskIds: raceClassroomTaskIds.map((id) => id.toHexString()),
      submissionIds: raceSubmissionIds.map((id) => id.toHexString()),
    };
    if (raceOwnershipRegistered) {
      console.info('AI metrics race fixture ids', JSON.stringify(raceIds));
      const receipts = [
        [classroomRaceId, classroomRaceControlId],
        [classroomTaskRaceId, classroomTaskRaceControlId],
        raceSubmissionReceipts,
      ].map((ids) => ids.filter(Boolean).sort());
      for (const [index, found] of Object.values(raceIds).entries()) {
        if (raceSetupComplete) {
          expect([...found].sort()).toEqual(receipts[index]);
        } else if (receipts[index].length) {
          expect(found).toEqual(expect.arrayContaining(receipts[index]));
        }
      }
    }
    const mergeIds = (receipts: string[], found: string[]) =>
      [...new Set([...receipts.filter(Boolean), ...found])].map(
        (id) => new Types.ObjectId(id),
      );
    const submissionObjectIds = mergeIds(submissionIds, raceIds.submissionIds);
    const classroomTaskIds = mergeIds(
      [
        classroomTaskAId,
        classroomTaskBId,
        classroomTaskSyntheticId,
        classroomTaskRaceId,
        classroomTaskRaceControlId,
      ],
      raceIds.classroomTaskIds,
    );
    const classroomIds = mergeIds(
      [
        classroomAId,
        classroomBId,
        classroomSyntheticId,
        classroomRaceId,
        classroomRaceControlId,
      ],
      raceIds.classroomIds,
    );
    const enrollmentModel = app.get<Model<Enrollment>>(
      getModelToken(Enrollment.name),
    );
    const userIds = [teacherId, studentId];
    const deletes = {
      [feedbackModel.collection.name]: () => {
        if (submissionObjectIds.length > 0)
          return feedbackModel.deleteMany({
            submissionId: { $in: submissionObjectIds },
          });
      },
      [aiFeedbackJobModel.collection.name]: () => {
        if (submissionObjectIds.length > 0)
          return aiFeedbackJobModel.deleteMany({
            submissionId: { $in: submissionObjectIds },
          });
      },
      [submissionModel.collection.name]: () => {
        if (submissionObjectIds.length > 0)
          return submissionModel.deleteMany({
            _id: { $in: submissionObjectIds },
          });
      },
      [classroomTaskModel.collection.name]: () => {
        if (classroomTaskIds.length > 0)
          return classroomTaskModel.deleteMany({
            _id: { $in: classroomTaskIds },
          });
      },
      [taskModel.collection.name]: () => {
        if (taskId)
          return taskModel.deleteOne({ _id: new Types.ObjectId(taskId) });
      },
      [enrollmentModel.collection.name]: () => {
        if (classroomIds.length > 0)
          return enrollmentModel.deleteMany({
            classroomId: { $in: classroomIds },
          });
      },
      [classroomModel.collection.name]: () => {
        if (classroomIds.length > 0)
          return classroomModel.deleteMany({ _id: { $in: classroomIds } });
      },
      [courseModel.collection.name]: () => {
        if (courseId)
          return courseModel.deleteOne({ _id: new Types.ObjectId(courseId) });
      },
      [sessionModel.collection.name]: () =>
        sessionModel.deleteMany({ userId: { $in: userIds } }),
      [userModel.collection.name]: () =>
        userModel.deleteMany({ _id: { $in: userIds } }),
    };

    const filters: Record<string, mongo.Filter<mongo.Document>> = {
      [sessionModel.collection.name]: { userId: { $in: userIds } },
      [userModel.collection.name]: { _id: { $in: userIds } },
    };
    const verifyIdsAndOwnership = (
      collection: string,
      ids: Types.ObjectId[],
      ...ownership: Array<mongo.Filter<mongo.Document> | undefined>
    ) => {
      const scopes: mongo.Filter<mongo.Document>[] = [];
      if (ids.length) scopes.push({ _id: { $in: ids } });
      for (const scope of ownership) if (scope) scopes.push(scope);
      if (scopes.length) filters[collection] = { $or: scopes };
    };
    verifyIdsAndOwnership(
      classroomModel.collection.name,
      classroomIds,
      raceClassroomFilter,
      courseId
        ? { courseId: new Types.ObjectId(courseId), teacherId }
        : undefined,
    );
    verifyIdsAndOwnership(
      classroomTaskModel.collection.name,
      classroomTaskIds,
      raceClassroomTaskFilter,
      classroomIds.length ? { classroomId: { $in: classroomIds } } : undefined,
    );
    verifyIdsAndOwnership(
      submissionModel.collection.name,
      submissionObjectIds,
      raceSubmissionFilter,
    );
    if (submissionObjectIds.length) {
      const submissionScope = { submissionId: { $in: submissionObjectIds } };
      filters[feedbackModel.collection.name] = submissionScope;
      filters[aiFeedbackJobModel.collection.name] = submissionScope;
    }
    if (classroomIds.length)
      filters[enrollmentModel.collection.name] = {
        classroomId: { $in: classroomIds },
      };
    if (taskId)
      filters[taskModel.collection.name] = { _id: new Types.ObjectId(taskId) };
    if (courseId)
      filters[courseModel.collection.name] = {
        _id: new Types.ObjectId(courseId),
      };
    const confirmedDeletes = new Set<string>();
    let deletionUnconfirmed = false;
    await runFixtureSteps(
      {
        deleteFixtures: () =>
          runFixtureSteps(
            Object.fromEntries(
              Object.entries(deletes).map(([collection, remove]) => [
                `delete ${collection}`,
                async () => {
                  try {
                    if (deletionUnconfirmed) return;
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
          ),
        verifyFixtures: async () => {
          const residuals = new Map<string, number>();
          await runFixtureSteps(
            Object.fromEntries(
              Object.entries(filters).map(([collection, filter]) => [
                `read ${collection} residual`,
                async () => {
                  const remaining = await db
                    .collection(collection)
                    .countDocuments(filter, readOptions());
                  residuals.set(collection, remaining);
                  if (confirmedDeletes.has(collection))
                    expect(remaining).toBe(0);
                },
              ]),
            ),
            'parallel',
          );
          console.info(
            'AI metrics independent fixture residual',
            Object.fromEntries(residuals),
          );
        },
      },
      'serial',
    );
  };

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (databaseVerified) await cleanupOwnedFixtures();
          },
          closeApp: () => app?.close(),
          closeConnections: () =>
            runFixtureSteps(
              {
                appConnection: () => appConnection?.close(),
                readbackConnection: () => readbackConnection?.close(),
              },
              'parallel',
            ),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('derives feedback total, average and top tags from the same feedback read', async () => {
    raceOwnershipRegistered = true;
    console.info(
      'AI metrics race fixture ownership',
      JSON.stringify({
        courseId,
        teacherId,
        taskId,
        studentId,
        classroomNames: raceClassroomNames,
      }),
    );
    const classroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: raceClassroomNames[0] })
      .expect(201);
    const classroomBody = classroom.body as CreatedClassroomResponse;
    classroomRaceId = classroomBody.id;
    raceJoinCodes.push(classroomBody.joinCode);
    const task = await teacherAgent
      .post(`/api/classrooms/${classroomRaceId}/tasks`)
      .send({ taskId, expectedTaskVersion })
      .expect(201);
    const raceInstance = task.body as CreatedClassroomTaskResponse;
    classroomTaskRaceId = raceInstance.id;
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);

    const otherClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: raceClassroomNames[1] })
      .expect(201);
    const otherClassroomBody = otherClassroom.body as CreatedClassroomResponse;
    classroomRaceControlId = otherClassroomBody.id;
    raceJoinCodes.push(otherClassroomBody.joinCode);
    const otherTask = await teacherAgent
      .post(`/api/classrooms/${classroomRaceControlId}/tasks`)
      .send({ taskId, expectedTaskVersion })
      .expect(201);
    const controlInstance = otherTask.body as CreatedClassroomTaskResponse;
    classroomTaskRaceControlId = controlInstance.id;
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: otherClassroomBody.joinCode })
      .expect(201);

    const createRaceSubmission = async (
      ...args: Parameters<typeof createSubmissionForClassroomTask>
    ) => {
      const id = await createSubmissionForClassroomTask(...args);
      raceSubmissionReceipts.push(id);
      return new Types.ObjectId(id);
    };
    const first = await createRaceSubmission(
      classroomRaceId,
      raceInstance,
      'export const metricFeedbackSource = 1;',
    );
    const historical = await createRaceSubmission(
      classroomRaceId,
      raceInstance,
      'export const historicalMetricFeedback = true;',
    );
    // The latest attempt will have a successful review with an untagged ERROR.
    const second = await createRaceSubmission(
      classroomRaceId,
      raceInstance,
      'export const metricFeedbackSource = 2;',
    );
    const foreign = await createRaceSubmission(
      classroomRaceControlId,
      controlInstance,
      'export const foreignMetricFeedbackSource = true;',
    );
    raceSetupComplete = true;
    const db = readbackConnection?.db;
    if (!db) throw new Error('Independent AI metrics connection unavailable');
    const feedbackReadback = db.collection<Feedback & { createdAt: Date }>(
      feedbackModel.collection.name,
    );
    const jobReadback = db.collection<
      AiFeedbackJob & { createdAt: Date; updatedAt: Date }
    >(aiFeedbackJobModel.collection.name);
    const readOptions = () => ({
      readPreference: 'primary' as const,
      maxTimeMS: 5000,
      signal: AbortSignal.timeout(5000),
    });
    const readAiFeedback = (submissionId: Types.ObjectId) =>
      feedbackReadback
        .find({ submissionId, source: FeedbackSource.AI }, readOptions())
        .sort({ severity: 1 })
        .toArray();
    const readJob = (submissionId: Types.ObjectId) =>
      jobReadback.findOne({ submissionId }, readOptions());
    const requestReview = (submissionId: Types.ObjectId) =>
      studentAgent
        .post(
          `/api/learning-tasks/submissions/${submissionId.toHexString()}/ai-feedback/request`,
        )
        .send({ expectedRevision: 0 })
        .timeout({ deadline: 15000 })
        .expect(200)
        .expect(({ body }: { body: unknown }) => {
          expect(body).toMatchObject({
            submissionId: submissionId.toHexString(),
            status: AiFeedbackJobStatus.Pending,
          });
        });
    const settleOwned = async (
      submissionId: Types.ObjectId,
      items: AiFeedbackItem[],
    ) => {
      const provider = app.get<AiFeedbackProvider>(AI_FEEDBACK_PROVIDER_TOKEN);
      const originalGet = configService.get.bind(configService) as (
        ...args: Parameters<typeof configService.get>
      ) => unknown;
      const config = jest
        .spyOn(configService, 'get')
        .mockImplementation((...args) =>
          args[0] === 'AI_FEEDBACK_PROVIDER' ? 'bailian' : originalGet(...args),
        );
      const analyze = jest
        .spyOn(provider, 'analyzeSubmission')
        .mockImplementation(async (context, execution) => {
          expect(context.submissionId).toBe(submissionId.toHexString());
          await execution.reserveRequest({
            provider: 'bailian',
            model: 'qwen-plus',
            inputBytes: 4096,
            maxOutputTokens: 2048,
            reservedAt: new Date(),
          });
          await execution.reportUsage(null);
          return items;
        });
      try {
        expect(await processOwnedJobs(1)).toEqual({
          processed: 1,
          succeeded: 1,
          failed: 0,
          dead: 0,
        });
        expect(analyze).toHaveBeenCalledTimes(1);
      } finally {
        analyze.mockRestore();
        config.mockRestore();
      }
    };
    const assertSettledJob = (job: Awaited<ReturnType<typeof readJob>>) =>
      expect(job).toMatchObject({
        status: AiFeedbackJobStatus.Succeeded,
        attempts: 1,
        maxAttempts: 3,
        provider: 'bailian',
        budgetVersion: 1,
        requests: [{ claimNo: 1, provider: 'bailian', usage: null }],
        lastError: null,
        failureCode: null,
        lockedAt: null,
        lockOwner: null,
      });

    await requestReview(historical);
    await settleOwned(historical, [
      {
        severity: FeedbackSeverity.Error,
        message: 'Validate the value before parsing it.',
        tags: ['validation'],
      },
    ]);
    const historicalJob = await readJob(historical);
    assertSettledJob(historicalJob);
    const historicalFeedback = await readAiFeedback(historical);
    expect(historicalFeedback).toMatchObject([{ tags: ['validation'] }]);

    // The older foreign Job settles first, after the in-scope request has queued.
    await requestReview(foreign);
    await requestReview(first);
    await settleOwned(foreign, [
      {
        severity: FeedbackSeverity.Error,
        message: 'Check authorization before returning a private record.',
        tags: ['security'],
      },
    ]);
    const foreignJob = await readJob(foreign);
    assertSettledJob(foreignJob);
    expect(foreignJob?.classroomTaskId?.toHexString()).toBe(
      classroomTaskRaceControlId,
    );
    const foreignFeedback = await readAiFeedback(foreign);
    expect(foreignFeedback).toMatchObject([{ tags: ['security'] }]);
    const [foreignItem] = foreignFeedback;
    if (!foreignItem || !foreignJob || !historicalJob)
      throw new Error('Missing window controls');
    const lowerBound = foreignJob.updatedAt.getTime();
    expect(foreignItem.createdAt.getTime()).toBeGreaterThanOrEqual(lowerBound);
    const queuedFirst = await readJob(first);
    expect(queuedFirst).toMatchObject({
      status: AiFeedbackJobStatus.Pending,
      attempts: 0,
      budgetVersion: 1,
      requests: [],
    });
    if (!queuedFirst) throw new Error('Missing first queued job');
    expect(queuedFirst.createdAt.getTime()).toBeLessThan(lowerBound);
    expect(queuedFirst.updatedAt.getTime()).toBeLessThan(lowerBound);
    expect(historicalJob.updatedAt.getTime()).toBeLessThan(lowerBound);
    expect(historicalFeedback[0].createdAt.getTime()).toBeLessThan(lowerBound);
    expect(await readAiFeedback(first)).toEqual([]);

    const teacherFeedback = await teacherAgent
      .post(`/api/learning-tasks/submissions/${first.toHexString()}/feedback`)
      .send({
        expectedRevision: 0,
        source: FeedbackSource.Teacher,
        severity: FeedbackSeverity.Error,
        message: 'Teacher feedback outside the AI summary',
        tags: ['security'],
      })
      .timeout({ deadline: 15000 })
      .expect(201);
    const teacherFeedbackId = new Types.ObjectId(
      (teacherFeedback.body as { id: string }).id,
    );
    const teacherRow = await feedbackReadback.findOne(
      { _id: teacherFeedbackId },
      readOptions(),
    );
    expect(teacherRow).toMatchObject({
      submissionId: first,
      source: FeedbackSource.Teacher,
      tags: ['security'],
    });
    expect(teacherRow?.createdAt.getTime()).toBeGreaterThanOrEqual(lowerBound);

    const getMetrics = async (includeTags = true, start = lowerBound) => {
      const clock = jest
        .spyOn(Date, 'now')
        .mockReturnValue(start + 60 * 60 * 1000);
      try {
        const response = await teacherAgent
          .get(
            `/api/classrooms/${classroomRaceId}/tasks/${classroomTaskRaceId}/ai-metrics`,
          )
          .query({ window: '1h', includeTags })
          .timeout({ deadline: 20000 })
          .expect(200);
        return response.body as AiMetricsResponse;
      } finally {
        clock.mockRestore();
      }
    };
    const noFeedback = { totalItems: 0, avgItemsPerSubmission: 0, topTags: [] };
    const noJobs = {
      total: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
      pending: 0,
      running: 0,
    };
    const initial = await getMetrics();
    expect(initial.feedback).toEqual(noFeedback);
    expect(initial.summary.jobs).toEqual(noJobs);
    expect(initial.summary.avgAttempts).toBe(0);

    let observeFeedback!: (rows: FeedbackReadRow[]) => void;
    const feedbackRead = new Promise<FeedbackReadRow[]>((resolve) => {
      observeFeedback = resolve;
    });
    let releaseRead!: () => void;
    const readReleased = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const snapshotFeedbackModel = getClassroomTaskTransactionModel(
      app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      ),
      feedbackModel,
    );
    const aggregate = snapshotFeedbackModel.aggregate.bind(
      snapshotFeedbackModel,
    ) as typeof snapshotFeedbackModel.aggregate;
    const aggregateSpy = jest
      .spyOn(snapshotFeedbackModel, 'aggregate')
      .mockImplementationOnce(
        (pipeline?: PipelineStage[], options?: AggregateOptions) => {
          const query = aggregate<FeedbackReadRow>(pipeline, options);
          expect(query.pipeline()[0]).toEqual({
            $match: {
              source: FeedbackSource.AI,
              createdAt: { $gte: new Date(lowerBound) },
            },
          });
          const execute = query.exec.bind(query) as typeof query.exec;
          jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
            expect(query.options.session?.inTransaction()).toBe(true);
            const rows = await execute();
            observeFeedback(rows);
            await waitForFeedbackRead(
              readReleased,
              'Release actual feedback result',
            );
            return rows;
          });
          return query;
        },
      );

    const pending = getMetrics();
    let firstFeedbackTime: number;
    let feedbackReadCount: number;
    try {
      const rows = await waitForFeedbackRead(
        Promise.race([
          feedbackRead,
          pending.then(() => {
            throw new Error(
              'Metrics responded before the actual Mongo read was held',
            );
          }),
        ]),
        'Observe actual feedback read',
      );
      expect(rows).toEqual([{ summary: [], topTags: [] }]);
      await settleOwned(first, [
        {
          severity: FeedbackSeverity.Error,
          message:
            'Lookup by display name returns the wrong record for duplicate names.',
          tags: ['naming', 'performance', 'api-design'],
        },
        {
          severity: FeedbackSeverity.Warn,
          message: 'Extract label formatting into a separate helper.',
          tags: ['naming', 'readability', 'formatting', 'abstraction'],
        },
      ]);
      const completedFirst = await readJob(first);
      assertSettledJob(completedFirst);
      expect(completedFirst).toMatchObject({
        _id: queuedFirst._id,
        createdAt: queuedFirst.createdAt,
      });
      expect(completedFirst?.updatedAt.getTime()).toBeGreaterThanOrEqual(
        lowerBound,
      );
      const firstFeedback = await readAiFeedback(first);
      expect(firstFeedback).toMatchObject([
        {
          severity: FeedbackSeverity.Error,
          tags: ['naming', 'performance', 'api-design'],
        },
        {
          severity: FeedbackSeverity.Warn,
          tags: ['naming', 'readability', 'formatting', 'abstraction'],
        },
      ]);
      firstFeedbackTime = Math.min(
        ...firstFeedback.map(({ createdAt }) => createdAt.getTime()),
      );
      expect(firstFeedbackTime).toBeGreaterThanOrEqual(lowerBound);
    } finally {
      releaseRead();
      await Promise.allSettled([pending]);
      feedbackReadCount = aggregateSpy.mock.calls.length;
      aggregateSpy.mockRestore();
    }

    const during = await pending;
    const after = await getMetrics();
    expect(feedbackReadCount).toBe(1);
    expect(during.feedback).toEqual(noFeedback);
    expect(during.summary).toEqual(initial.summary);
    const topTags = [
      { tag: 'naming', count: 2 },
      { tag: 'abstraction', count: 1 },
      { tag: 'api-design', count: 1 },
      { tag: 'formatting', count: 1 },
      { tag: 'performance', count: 1 },
    ];
    expect(after.feedback).toEqual({
      totalItems: 2,
      avgItemsPerSubmission: 2,
      topTags,
    });
    expect(after.summary).toEqual({
      jobs: { ...noJobs, total: 1, succeeded: 1 },
      successRate: 1,
      avgAttempts: 1,
      avgLatencyMs: null,
    });
    expect((await getMetrics(true, firstFeedbackTime)).feedback).toEqual(
      after.feedback,
    );

    await requestReview(second);
    await settleOwned(second, [
      {
        severity: FeedbackSeverity.Error,
        message: 'Handle an empty input before reading the first item.',
      },
    ]);
    assertSettledJob(await readJob(second));
    const secondFeedback = await readAiFeedback(second);
    expect(secondFeedback).toMatchObject([
      { severity: FeedbackSeverity.Error, tags: [] },
    ]);
    const final = await getMetrics();
    expect(final.feedback).toEqual({
      totalItems: 3,
      avgItemsPerSubmission: 1.5,
      topTags,
    });
    expect(final.summary).toEqual({
      jobs: { ...noJobs, total: 2, succeeded: 2 },
      successRate: 1,
      avgAttempts: 1,
      avgLatencyMs: null,
    });
    const withoutTags = await getMetrics(false);
    expect(withoutTags.feedback).toEqual({
      ...final.feedback,
      topTags: [],
    });
    expect(withoutTags.summary).toEqual(final.summary);

    const pack = await teacherAgent
      .get(
        `/api/classrooms/${classroomRaceId}/tasks/${classroomTaskRaceId}/review-pack`,
      )
      .query({ window: 'all', topK: 10 })
      .timeout({ deadline: 15000 })
      .expect(200);
    expect(pack.body).not.toHaveProperty('commonIssues.topTypes');
    expect(pack.body).toMatchObject({
      commonIssues: {
        topTags: [
          ...topTags,
          { tag: 'readability', count: 1 },
          { tag: 'security', count: 1 },
          { tag: 'validation', count: 1 },
        ],
        topSeverities: [
          { severity: FeedbackSeverity.Error, count: 4 },
          { severity: FeedbackSeverity.Warn, count: 1 },
        ],
      },
      studentTiers: {
        good: [],
        watch: [{ studentId: studentId.toHexString(), latestErrorCount: 1 }],
      },
    });
    expect(pack.body).toHaveProperty('examples.length', 4);
    expect(pack.body).not.toHaveProperty(
      'examples',
      expect.arrayContaining([
        expect.objectContaining({
          feedbackId: secondFeedback[0]._id.toHexString(),
        }),
      ]),
    );
    console.info(
      'AI metrics feedback interleaving',
      JSON.stringify({
        classroomId: classroomRaceId,
        classroomTaskId: classroomTaskRaceId,
        submissionId: first.toHexString(),
        feedbackReadCount,
        during: during.feedback,
        after: after.feedback,
        countingControls: final.feedback,
        jobs: {
          during: during.summary.jobs,
          after: after.summary.jobs,
          final: final.summary.jobs,
        },
      }),
    );
  });

  it('counts teacher INFO without tags and includes teacher issues only in mixed reports', async () => {
    resetGuardsState();
    const submissionAId = await createSubmissionForClassroomTask(
      classroomAId,
      instanceA,
      'function alphaMetric() { return "A"; }',
    );
    const submissionBId = await createSubmissionForClassroomTask(
      classroomBId,
      instanceB,
      'const max=7;//TODO',
    );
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

    const processBody = await processOwnedJobs(10);
    expect(processBody).toMatchObject({ processed: 2, succeeded: 2 });

    const feedbackA = await studentAgent
      .get(`/api/learning-tasks/submissions/${submissionAId}/feedback`)
      .timeout({ deadline: 15000 })
      .expect(200);
    expect(feedbackA.body).toMatchObject([
      {
        source: FeedbackSource.AI,
        severity: FeedbackSeverity.Info,
        message: 'AI stub: no obvious issues detected.',
      },
    ]);
    expect(feedbackA.body).not.toHaveProperty('0.type');

    const responseA = await teacherAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/ai-metrics`,
      )
      .query({ window: '24h' })
      .expect(200);
    const bodyA = responseA.body as AiMetricsResponse;

    expect(bodyA.classroomId).toBe(classroomAId);
    expect(bodyA.classroomTaskId).toBe(classroomTaskAId);
    expect(bodyA.classroomTaskId).not.toBe(classroomTaskBId);
    expect(bodyA.summary.jobs.total).toBe(1);
    expect(bodyA.summary.jobs.succeeded).toBe(1);
    expect(bodyA.summary.avgAttempts).toBe(1);
    expect(bodyA.feedback).toEqual({
      totalItems: 1,
      avgItemsPerSubmission: 1,
      topTags: [],
    });
    expect(bodyA.errors).toEqual([]);

    const feedbackPath = `/api/learning-tasks/submissions/${submissionBId}/feedback`;
    const teacherInfo = {
      source: FeedbackSource.Teacher,
      severity: FeedbackSeverity.Info,
      message: 'The name max clearly indicates an upper bound.',
      tags: ['naming'],
    };
    const receipt = await teacherAgent
      .post(feedbackPath)
      .send({ expectedRevision: 0, ...teacherInfo })
      .timeout({ deadline: 15000 })
      .expect(201);
    const teacherFeedbackId = (receipt.body as { id: string }).id;
    const expectedTeacher = {
      ...teacherInfo,
      tags: [],
      submissionId: submissionBId,
      createdBy: teacherId.toHexString(),
    };
    expect(receipt.body).toMatchObject(expectedTeacher);

    const teacherIssue = {
      source: FeedbackSource.Teacher,
      severity: FeedbackSeverity.Error,
      message: 'A fixed maximum of seven fails for larger inputs.',
      tags: ['correctness'],
    };
    const issueReceipt = await teacherAgent
      .post(feedbackPath)
      .send({ expectedRevision: 0, ...teacherIssue })
      .timeout({ deadline: 15000 })
      .expect(201);
    expect(issueReceipt.body).toMatchObject({
      ...teacherIssue,
      submissionId: submissionBId,
      createdBy: teacherId.toHexString(),
    });

    const db = readbackConnection?.db;
    if (!db) throw new Error('Independent AI metrics connection unavailable');
    const primaryRead = () => ({
      readPreference: 'primary' as const,
      maxTimeMS: 5000,
      signal: AbortSignal.timeout(5000),
    });
    const storedInfo = await db
      .collection<Feedback>(feedbackModel.collection.name)
      .findOne(
        { submissionId: new Types.ObjectId(submissionAId) },
        primaryRead(),
      );
    expect(storedInfo).toMatchObject({
      source: FeedbackSource.AI,
      severity: FeedbackSeverity.Info,
    });
    expect([undefined, []]).toContainEqual(storedInfo?.tags);
    const stored = await db
      .collection<Feedback>(feedbackModel.collection.name)
      .find({ submissionId: new Types.ObjectId(submissionBId) }, primaryRead())
      .sort({ source: 1, severity: 1 })
      .toArray();
    expect(stored).toMatchObject([
      {
        source: FeedbackSource.AI,
        severity: FeedbackSeverity.Warn,
        tags: ['readability'],
      },
      {
        ...teacherIssue,
        createdBy: teacherId,
      },
      {
        ...expectedTeacher,
        submissionId: new Types.ObjectId(submissionBId),
        _id: new Types.ObjectId(teacherFeedbackId),
        createdBy: teacherId,
      },
    ]);
    for (const item of stored) expect(item).not.toHaveProperty('type');
    const issueId = stored[1]._id.toHexString();
    expect(issueReceipt.body).toHaveProperty('id', issueId);
    const listed = await studentAgent
      .get(feedbackPath)
      .timeout({ deadline: 15000 })
      .expect(200);
    expect(listed.body).toHaveLength(3);
    expect(listed.body).toContainEqual(
      expect.objectContaining({ ...expectedTeacher, id: teacherFeedbackId }),
    );
    expect(listed.body).toContainEqual(issueReceipt.body);

    const detail = await studentAgent
      .get(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/my-task-detail`,
      )
      .timeout({ deadline: 15000 })
      .expect(200);
    expect(detail.body).toMatchObject({
      latest: { submissionId: submissionBId },
      completionStatus: { teacherFeedbackCount: 2, aiFeedbackCount: 1 },
    });

    const responseB = await teacherAgent
      .get(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/ai-metrics`,
      )
      .query({ window: '24h' })
      .expect(200);
    const bodyB = responseB.body as AiMetricsResponse;

    expect(bodyB.classroomTaskId).toBe(classroomTaskBId);
    expect(bodyB.summary.jobs.total).toBe(1);
    expect(bodyB.summary.jobs.succeeded).toBe(1);
    expect(bodyB.feedback).toEqual({
      totalItems: 1,
      avgItemsPerSubmission: 1,
      topTags: [{ tag: 'readability', count: 1 }],
    });

    const pack = await teacherAgent
      .get(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/review-pack`,
      )
      .timeout({ deadline: 15000 })
      .expect(200);
    expect(pack.body).not.toHaveProperty('commonIssues.topTypes');
    expect(pack.body).toMatchObject({
      commonIssues: {
        topTags: [
          { tag: 'correctness', count: 1 },
          { tag: 'readability', count: 1 },
        ],
        topSeverities: [
          { severity: FeedbackSeverity.Error, count: 1 },
          { severity: FeedbackSeverity.Info, count: 1 },
          { severity: FeedbackSeverity.Warn, count: 1 },
        ],
      },
      examples: [
        {
          feedbackId: issueId,
          source: FeedbackSource.Teacher,
          primaryTag: 'correctness',
        },
        {
          feedbackId: stored[0]._id.toHexString(),
          source: FeedbackSource.AI,
          primaryTag: 'readability',
        },
      ],
    });

    await teacherAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/ai-metrics`,
      )
      .query({ window: 'all' })
      .expect(400);
  });

  it('reports RATE_LIMIT_LOCAL errors when local per-classroomTask throttling triggers', async () => {
    process.env.AI_FEEDBACK_MAX_PER_CLASSROOMTASK_PER_MINUTE = '1';
    applyMaxPerMinuteFromEnv();
    resetGuardsState();

    const firstSubmissionId = await createSubmissionForClassroomTask(
      classroomAId,
      instanceA,
      'function limitedMetricOne() { return "L1"; }',
    );
    const secondSubmissionId = await createSubmissionForClassroomTask(
      classroomAId,
      instanceA,
      'function limitedMetricTwo() { return "L2"; }',
    );
    await studentAgent
      .post(
        `/api/learning-tasks/submissions/${firstSubmissionId}/ai-feedback/request`,
      )
      .send({ expectedRevision: 0 })
      .expect(200);
    await studentAgent
      .post(
        `/api/learning-tasks/submissions/${secondSubmissionId}/ai-feedback/request`,
      )
      .send({ expectedRevision: 0 })
      .expect(200);

    const firstProcess = await processOwnedJobs(1);
    const secondProcess = await processOwnedJobs(1);
    expect(firstProcess).toMatchObject({ processed: 1, succeeded: 1 });
    expect(secondProcess).toMatchObject({ processed: 1, failed: 1 });

    const metrics = await teacherAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/ai-metrics`,
      )
      .query({ window: '24h', includeTags: false })
      .expect(200);
    const metricsBody = metrics.body as AiMetricsResponse;

    expect(metricsBody.errors).toEqual([
      { code: 'RATE_LIMIT_LOCAL', count: 1 },
    ]);
    expect(metricsBody.feedback.topTags).toEqual([]);
  });

  it('counts processing attempts, Worker errors and specific Provider errors through HTTP', async () => {
    const classroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Metrics synthetic jobs' })
      .expect(201);
    const classroomBody = classroom.body as CreatedClassroomResponse;
    classroomSyntheticId = classroomBody.id;
    const classroomTask = await teacherAgent
      .post(`/api/classrooms/${classroomSyntheticId}/tasks`)
      .send({ taskId, expectedTaskVersion })
      .expect(201);
    const synthetic = classroomTask.body as CreatedClassroomTaskResponse;
    classroomTaskSyntheticId = synthetic.id;
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);

    const readMetrics = async () => {
      const response = await teacherAgent
        .get(
          `/api/classrooms/${classroomSyntheticId}/tasks/${classroomTaskSyntheticId}/ai-metrics`,
        )
        .query({ window: '24h' })
        .expect(200);
      return response.body as AiMetricsResponse;
    };
    const insertOwnedJob = async (
      status: AiFeedbackJobStatus,
      attempts: number,
      failure?: {
        failureCode: AiFeedbackJob['failureCode'];
        lastError: string;
      },
    ) => {
      const submissionId = await createSubmissionForClassroomTask(
        classroomSyntheticId,
        synthetic,
        `export const metricsFixture = ${submissionIds.length};`,
      );
      const now = new Date();
      return aiFeedbackJobModel.collection.insertOne({
        submissionId: new Types.ObjectId(submissionId),
        classroomTaskId: new Types.ObjectId(classroomTaskSyntheticId),
        taskId: new Types.ObjectId(taskId),
        studentId,
        status,
        attempts,
        maxAttempts: 3,
        budgetVersion: status === AiFeedbackJobStatus.Pending ? 1 : null,
        requests: status === AiFeedbackJobStatus.Pending ? [] : null,
        ...(status === AiFeedbackJobStatus.Succeeded
          ? { lastError: null }
          : {}),
        createdAt: now,
        updatedAt: now,
        ...failure,
      });
    };

    const empty = await readMetrics();
    expect(empty.summary.jobs.total).toBe(0);
    expect(empty.summary.avgAttempts).toBe(0);
    await insertOwnedJob(AiFeedbackJobStatus.Pending, 0);
    await insertOwnedJob(AiFeedbackJobStatus.Succeeded, 2);
    const mixed = await readMetrics();
    expect(mixed.summary.jobs).toMatchObject({
      total: 2,
      pending: 1,
      succeeded: 1,
    });
    expect(mixed.summary.avgAttempts).toBe(1);

    const workerCodes = [
      'AI_CONTEXT_UNAVAILABLE',
      'AI_CONTEXT_LIMIT_EXCEEDED',
      'TASK_INELIGIBLE',
      'LEGACY_JOB_UNSUPPORTED',
      'INTERNAL_ERROR',
    ] as const;
    for (const code of workerCodes) {
      await insertOwnedJob(AiFeedbackJobStatus.Dead, 1, {
        failureCode: code,
        lastError: `AI_FEEDBACK: ${code}`,
      });
    }
    await insertOwnedJob(AiFeedbackJobStatus.Dead, 1, {
      failureCode: 'RATE_LIMITED',
      lastError: 'AI_FEEDBACK: RATE_LIMIT_LOCAL',
    });
    await insertOwnedJob(AiFeedbackJobStatus.Dead, 1, {
      failureCode: 'RATE_LIMITED',
      lastError: 'AI_FEEDBACK: RATE_LIMIT_UPSTREAM',
    });
    const timeoutJob = await insertOwnedJob(AiFeedbackJobStatus.Dead, 1, {
      failureCode: 'UPSTREAM_UNAVAILABLE',
      lastError: 'AI_FEEDBACK: TIMEOUT',
    });

    const metrics = await readMetrics();
    expect(metrics.summary.jobs).toMatchObject({ total: 10, dead: 8 });
    const weekly = await teacherAgent
      .get(`/api/classrooms/${classroomSyntheticId}/weekly-report`)
      .query({ window: '7d' })
      .expect(200);
    const { aiHealth } = weekly.body as WeeklyAiHealthResponse;
    expect(aiHealth.jobs.total).toBe(10);
    expect(aiHealth.rateLimitRatio).toBe(0.2);
    expect(aiHealth.timeoutRatio).toBe(0.1);

    expect(metrics.errors).toEqual([
      { code: 'AI_CONTEXT_LIMIT_EXCEEDED', count: 1 },
      { code: 'AI_CONTEXT_UNAVAILABLE', count: 1 },
      { code: 'INTERNAL_ERROR', count: 1 },
      { code: 'LEGACY_JOB_UNSUPPORTED', count: 1 },
      { code: 'RATE_LIMIT_LOCAL', count: 1 },
      { code: 'RATE_LIMIT_UPSTREAM', count: 1 },
      { code: 'TASK_INELIGIBLE', count: 1 },
      { code: 'TIMEOUT', count: 1 },
    ]);
    expect(aiHealth.errors).toEqual(metrics.errors);

    const filter = { _id: timeoutJob.insertedId };
    const database = readbackConnection?.db;
    if (!database) throw new Error('Independent test database unavailable');
    const jobs = database.collection(aiFeedbackJobModel.collection.name);
    const stored = await jobs.findOne(filter);
    const readInvalid = () =>
      teacherAgent
        .get(
          `/api/classrooms/${classroomSyntheticId}/tasks/${classroomTaskSyntheticId}/ai-metrics`,
        )
        .query({ window: '24h' })
        .expect(500)
        .expect(({ body }: { body: unknown }) => {
          expect(body).toMatchObject({ message: 'Internal Server Error' });
        });
    try {
      await jobs.updateOne(filter, {
        $set: { lastError: 'AI_FEEDBACK_BAILIAN: TIMEOUT' },
      });
      await readInvalid();
      await jobs.updateOne(filter, {
        $set: { lastError: 'AI_FEEDBACK: TIMEOUT', updatedAt: new Date(0) },
      });
      expect((await readMetrics()).summary.jobs.total).toBe(9);
    } finally {
      if (stored) await jobs.replaceOne(filter, stored);
    }
  });
});

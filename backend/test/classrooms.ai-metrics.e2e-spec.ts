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
} from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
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
  FeedbackType,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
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
};

type CreatedClassroomTaskResponse = {
  id: string;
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
  let classroomAId = '';
  let classroomBId = '';
  let classroomTaskAId = '';
  let classroomTaskBId = '';
  let classroomSyntheticId = '';
  let classroomTaskSyntheticId = '';
  let classroomRaceId = '';
  let classroomTaskRaceId = '';
  const submissionIds: string[] = [];
  let databaseVerified = false;

  const teacherId = new Types.ObjectId();
  const studentId = new Types.ObjectId();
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
    classroomTaskId: string,
    codeText: string,
  ) => {
    const created = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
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

    await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({})
      .expect(201);

    const createdClassroomTaskA = await teacherAgent
      .post(`/api/classrooms/${classroomAId}/tasks`)
      .send({ taskId })
      .expect(201);
    classroomTaskAId = (
      createdClassroomTaskA.body as CreatedClassroomTaskResponse
    ).id;

    const createdClassroomTaskB = await teacherAgent
      .post(`/api/classrooms/${classroomBId}/tasks`)
      .send({ taskId })
      .expect(201);
    classroomTaskBId = (
      createdClassroomTaskB.body as CreatedClassroomTaskResponse
    ).id;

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
    await assertAuthTestConnection(userModel.db);
    const submissionObjectIds = submissionIds.map(
      (id) => new Types.ObjectId(id),
    );
    const classroomTaskIds = [
      classroomTaskAId,
      classroomTaskBId,
      classroomTaskSyntheticId,
      classroomTaskRaceId,
    ]
      .filter(Boolean)
      .map((id) => new Types.ObjectId(id));
    const classroomIds = [
      classroomAId,
      classroomBId,
      classroomSyntheticId,
      classroomRaceId,
    ]
      .filter(Boolean)
      .map((id) => new Types.ObjectId(id));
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

    const filters = {
      [feedbackModel.collection.name]: {
        submissionId: { $in: submissionObjectIds },
      },
      [aiFeedbackJobModel.collection.name]: {
        submissionId: { $in: submissionObjectIds },
      },
      [submissionModel.collection.name]: { _id: { $in: submissionObjectIds } },
      [classroomTaskModel.collection.name]: {
        $or: [
          { _id: { $in: classroomTaskIds } },
          { classroomId: { $in: classroomIds } },
        ],
      },
      [taskModel.collection.name]: {
        _id: { $in: taskId ? [new Types.ObjectId(taskId)] : [] },
      },
      [classroomModel.collection.name]: {
        $or: [
          { _id: { $in: classroomIds } },
          {
            courseId: { $in: courseId ? [new Types.ObjectId(courseId)] : [] },
            teacherId,
          },
        ],
      },
      [enrollmentModel.collection.name]: { classroomId: { $in: classroomIds } },
      [courseModel.collection.name]: {
        _id: { $in: courseId ? [new Types.ObjectId(courseId)] : [] },
      },
      [sessionModel.collection.name]: { userId: { $in: userIds } },
      [userModel.collection.name]: { _id: { $in: userIds } },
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
          const db = readbackConnection?.db;
          if (!db)
            throw new Error('Independent AI metrics connection unavailable');
          const residuals = new Map<string, number>();
          await runFixtureSteps(
            Object.fromEntries(
              Object.entries(filters).map(([collection, filter]) => [
                `read ${collection} residual`,
                async () => {
                  const remaining = await db
                    .collection(collection)
                    .countDocuments(filter, {
                      readPreference: 'primary',
                      maxTimeMS: 5000,
                      signal: AbortSignal.timeout(5000),
                    });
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
    const classroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Metrics feedback interleaving' })
      .expect(201);
    const classroomBody = classroom.body as CreatedClassroomResponse;
    classroomRaceId = classroomBody.id;
    const task = await teacherAgent
      .post(`/api/classrooms/${classroomRaceId}/tasks`)
      .send({ taskId })
      .expect(201);
    classroomTaskRaceId = (task.body as CreatedClassroomTaskResponse).id;
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);

    const first = new Types.ObjectId(
      await createSubmissionForClassroomTask(
        classroomRaceId,
        classroomTaskRaceId,
        'export const metricFeedbackSource = 1;',
      ),
    );
    const second = new Types.ObjectId(
      await createSubmissionForClassroomTask(
        classroomRaceId,
        classroomTaskRaceId,
        'export const metricFeedbackSource = 2;',
      ),
    );
    const foreign = new Types.ObjectId(
      await createSubmissionForClassroomTask(
        classroomBId,
        classroomTaskBId,
        'export const foreignMetricFeedbackSource = true;',
      ),
    );
    const db = readbackConnection?.db;
    if (!db) throw new Error('Independent AI metrics connection unavailable');
    const feedbackReadback = db.collection<Feedback>(
      feedbackModel.collection.name,
    );
    const readFeedback = (id: Types.ObjectId) =>
      feedbackReadback.findOne(
        { _id: id },
        {
          readPreference: 'primary',
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      );
    const now = new Date();
    const lowerBound = new Date(now.getTime() - 60 * 60 * 1000);
    const outsideWindow = new Date(lowerBound.getTime() - 1);
    const insertFeedback = (
      submissionId: Types.ObjectId,
      message: string,
      tags: string[],
      createdAt = now,
    ) =>
      feedbackModel.collection.insertOne(
        {
          submissionId,
          source: FeedbackSource.AI,
          type: FeedbackType.Style,
          severity: FeedbackSeverity.Error,
          message,
          tags,
          createdAt,
          updatedAt: now,
        },
        { timeoutMS: 5000 },
      );
    await aiFeedbackJobModel.collection.insertOne({
      submissionId: second,
      classroomTaskId: new Types.ObjectId(classroomTaskRaceId),
      taskId: new Types.ObjectId(taskId),
      studentId,
      status: AiFeedbackJobStatus.Succeeded,
      attempts: 2,
      maxAttempts: 3,
      budgetVersion: null,
      requests: null,
      lastError: null,
      createdAt: outsideWindow,
      updatedAt: now,
    });
    const teacherFeedback = await teacherAgent
      .post(`/api/learning-tasks/submissions/${first.toHexString()}/feedback`)
      .send({
        expectedRevision: 0,
        source: FeedbackSource.Teacher,
        type: FeedbackType.Style,
        severity: FeedbackSeverity.Error,
        message: 'Teacher feedback outside the AI summary',
        tags: ['security'],
      })
      .timeout({ deadline: 15000 })
      .expect(201);
    const teacherFeedbackId = new Types.ObjectId(
      (teacherFeedback.body as { id: string }).id,
    );
    expect(await readFeedback(teacherFeedbackId)).toMatchObject({
      source: FeedbackSource.Teacher,
      tags: ['security'],
      createdAt: expect.any(Date) as unknown,
    });
    const excluded = await insertFeedback(
      first,
      'Outside createdAt window',
      ['outside-window'],
      outsideWindow,
    );
    expect(await readFeedback(excluded.insertedId)).toMatchObject({
      source: FeedbackSource.AI,
      createdAt: outsideWindow,
    });
    await insertFeedback(foreign, 'Outside classroom task', [
      'foreign-classroom',
    ]);

    const getMetrics = async (includeTags = true) => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now.getTime());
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
    const initial = await getMetrics();
    expect(initial.feedback).toEqual(noFeedback);
    expect(initial.summary.jobs).toMatchObject({ total: 1, succeeded: 1 });
    expect(initial.summary.avgAttempts).toBe(2);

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
          const execute = query.exec.bind(query) as typeof query.exec;
          jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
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
    let firstFeedbackId: Types.ObjectId;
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
      const inserted = await insertFeedback(
        first,
        'First qualifying feedback',
        ['naming'],
        lowerBound,
      );
      firstFeedbackId = inserted.insertedId;
      expect(await readFeedback(firstFeedbackId)).toMatchObject({
        submissionId: first,
        source: FeedbackSource.AI,
        tags: ['naming'],
        createdAt: lowerBound,
      });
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
    expect(after.feedback).toEqual({
      totalItems: 1,
      avgItemsPerSubmission: 1,
      topTags: [{ tag: 'naming', count: 1 }],
    });
    expect(during.summary).toEqual(initial.summary);
    expect(after.summary).toEqual(initial.summary);

    await insertFeedback(first, 'Multiple tags count as one item', [
      'naming',
      'readability',
      'performance',
      'lint',
      'design',
      'accessibility',
    ]);
    await insertFeedback(second, 'An item without tags still counts', []);
    const final = await getMetrics();
    expect(final.feedback).toEqual({
      totalItems: 3,
      avgItemsPerSubmission: 1.5,
      topTags: [
        { tag: 'naming', count: 2 },
        { tag: 'accessibility', count: 1 },
        { tag: 'design', count: 1 },
        { tag: 'lint', count: 1 },
        { tag: 'performance', count: 1 },
      ],
    });
    const withoutTags = await getMetrics(false);
    expect(withoutTags.feedback).toEqual({
      ...final.feedback,
      topTags: [],
    });
    expect(withoutTags.summary).toEqual(final.summary);
    expect(final.summary).toEqual(initial.summary);
    console.info(
      'AI metrics feedback interleaving',
      JSON.stringify({
        classroomId: classroomRaceId,
        classroomTaskId: classroomTaskRaceId,
        submissionId: first.toHexString(),
        feedbackId: firstFeedbackId.toHexString(),
        feedbackReadCount,
        during: during.feedback,
        after: after.feedback,
        countingControls: final.feedback,
        jobs: initial.summary.jobs,
      }),
    );
  });

  it('returns classroomTask-scoped AI runtime metrics', async () => {
    resetGuardsState();
    const submissionAId = await createSubmissionForClassroomTask(
      classroomAId,
      classroomTaskAId,
      'function alphaMetric() { return "A"; }',
    );
    const submissionBId = await createSubmissionForClassroomTask(
      classroomBId,
      classroomTaskBId,
      'function betaMetric() { return "B"; }',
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
    expect(processBody.processed).toBeGreaterThanOrEqual(2);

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
    expect(bodyA.summary.jobs.total).toBeGreaterThanOrEqual(1);
    expect(bodyA.summary.jobs.succeeded).toBe(1);
    expect(bodyA.summary.avgAttempts).toBe(1);
    expect(bodyA.feedback.totalItems).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(bodyA.errors)).toBe(true);

    const responseB = await teacherAgent
      .get(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/ai-metrics`,
      )
      .query({ window: '24h' })
      .expect(200);
    const bodyB = responseB.body as AiMetricsResponse;

    expect(bodyB.classroomTaskId).toBe(classroomTaskBId);
    expect(bodyA.summary.jobs.total).toBe(1);
    expect(bodyB.summary.jobs.total).toBe(1);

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
      classroomTaskAId,
      'function limitedMetricOne() { return "L1"; }',
    );
    const secondSubmissionId = await createSubmissionForClassroomTask(
      classroomAId,
      classroomTaskAId,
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
    expect(firstProcess.processed).toBeGreaterThanOrEqual(1);
    expect(secondProcess.processed).toBeGreaterThanOrEqual(1);

    const metrics = await teacherAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/ai-metrics`,
      )
      .query({ window: '24h', includeTags: false })
      .expect(200);
    const metricsBody = metrics.body as AiMetricsResponse;

    const rateLimitLocal = metricsBody.errors.find(
      (item) => item.code === 'RATE_LIMIT_LOCAL',
    );
    expect(rateLimitLocal).toBeDefined();
    expect(rateLimitLocal?.count ?? 0).toBeGreaterThanOrEqual(1);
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
      .send({ taskId })
      .expect(201);
    classroomTaskSyntheticId = (
      classroomTask.body as CreatedClassroomTaskResponse
    ).id;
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
        classroomTaskSyntheticId,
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
      for (const value of [
        'AI_FEEDBACK_BAILIAN: TIMEOUT',
        { code: 'TIMEOUT' },
      ]) {
        await jobs.updateOne(filter, { $set: { lastError: value } });
        await readInvalid();
      }
      await jobs.updateOne(filter, {
        $set: { lastError: 'AI_FEEDBACK: TIMEOUT' },
        $unset: { attempts: 1 },
      });
      await readInvalid();
      await jobs.updateOne(filter, { $set: { updatedAt: new Date(0) } });
      expect((await readMetrics()).summary.jobs.total).toBe(9);
      await jobs.updateOne(filter, {
        $set: {
          updatedAt: new Date(),
          budgetVersion: 1,
          requests: [],
          status: 'FAILED',
          attempts: 4,
          maxAttempts: 3,
        },
      });
      const poisoned = await jobs.findOne(filter);
      await readInvalid();
      await teacherAgent
        .get(`/api/classrooms/${classroomSyntheticId}/weekly-report`)
        .query({ window: '7d' })
        .expect(200);
      expect(await jobs.findOne(filter)).toEqual(poisoned);
    } finally {
      if (stored) await jobs.replaceOne(filter, stored);
    }
  });
});

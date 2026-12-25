import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { isFixtureDeleteUnconfirmed } from './helpers/is-fixture-delete-unconfirmed';
import {
  readFixtureCounts,
  runFixtureSteps,
} from './helpers/run-fixture-steps';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, type mongo, STATES, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import { AiFeedbackJob } from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';

jest.setTimeout(90000);

type CreatedTaskResponse = {
  id: string;
  title: string;
  status: string;
};

type TaskListResponse = {
  items: (CreatedTaskResponse & {
    createdBy: string;
    publisher: { id: string };
  })[];
  total: number;
  page: number;
  limit: number;
};

type CreatedSubmissionResponse = {
  id: string;
  attemptNo: number;
  aiFeedbackStatus?: string;
};

type CreatedFeedbackResponse = {
  id: string;
  createdBy?: string;
  message: string;
  severity?: string;
  tags?: string[];
  scoreHint?: number;
  createdAt?: string;
  updatedAt?: string;
};
type InvalidFeedbackTagsResponse = {
  statusCode: number;
  message: string;
  error: string;
};

type PublishedTaskResponse = {
  status: string;
};

type TaskStatsResponse = {
  submissionsCount: number;
  distinctStudentsCount: number;
  topTags?: string[];
};
type SubmissionDetailResponse = {
  id: string;
  taskId: string;
  classroomTaskId: string | null;
  studentId: string;
  studentName: string | null;
  taskTitle: string | null;
  language: string | null;
  content: {
    language: string | null;
    codeText: string | null;
  };
  submittedAt: string | null;
  attemptNo: number | null;
  isLate: boolean;
  lateBySeconds: number;
  aiFeedbackStatus: string;
};

describe('LearningTasks (e2e)', () => {
  let app: INestApplication<App>;
  let businessConnection: Connection | undefined;
  let readbackConnection: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let feedbackModel: Model<Feedback>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let otherTeacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;

  let teacherId = '';
  let otherTeacherId = '';
  let studentId = '';
  let courseId = '',
    classroomId = '',
    classroomTaskId = '';
  let taskId = '';
  let submissionId = '';
  let feedbackId = '';
  let aiFeedbackId = '';
  const mismatchedFeedbackObjectId = new Types.ObjectId();
  const controlFeedbackObjectId = new Types.ObjectId();
  const deleteFailure = new Error(
    'LEARNING_TASKS_E2E_FORCED_FIRST_DELETE_FAILURE',
  );
  const firstDeleteFault =
    process.env.LEARNING_TASKS_E2E_FORCE_FIRST_DELETE_FAILURE;
  const externalFaultCleanup = firstDeleteFault === 'external';
  const exerciseDeleteFailure =
    firstDeleteFault === '1' || externalFaultCleanup;
  const exerciseReadFailure =
    process.env.LEARNING_TASKS_E2E_FORCE_RESIDUAL_READ_FAILURE === '1';
  const exerciseCleanupFault = exerciseDeleteFailure || exerciseReadFailure;
  const readFailure = new Error(
    'LEARNING_TASKS_E2E_FORCED_RESIDUAL_READ_FAILURE',
  );
  const readFailureEvents: string[] = [];
  let mismatchedFixtureReady = false;

  function independentDatabase() {
    if (!readbackConnection?.db) {
      throw new Error('LearningTasks E2E requires independent readback');
    }
    return readbackConnection.db;
  }

  const teacherEmail = `teacher.${Date.now()}@example.com`;
  const otherTeacherEmail = `other.teacher.${Date.now()}@example.com`;
  const studentEmail = `student.${Date.now()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';
  const scopeKnowledgeModule = `template-retirement-${new Types.ObjectId().toHexString()}`;
  const httpBudget = { response: 10000, deadline: 15000 };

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
    businessConnection = await openAuthTestConnection();
    readbackConnection = await openAuthTestConnection();
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(businessConnection)
      .compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await assertReportSnapshotE2eConnections(app, readbackConnection);
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    otherTeacherAgent = request.agent(app.getHttpServer());
    studentAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    taskModel = app.get(getModelToken(Task.name));
    submissionModel = app.get(getModelToken(Submission.name));
    feedbackModel = app.get(getModelToken(Feedback.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));
    console.log('[e2e] feedback collection =', feedbackModel.collection.name);
    const collections = [
      userModel,
      sessionModel,
      taskModel,
      submissionModel,
      feedbackModel,
      aiFeedbackJobModel,
      app.get<Model<Course>>(getModelToken(Course.name)),
      app.get<Model<Classroom>>(getModelToken(Classroom.name)),
      app.get<Model<ClassroomTask>>(getModelToken(ClassroomTask.name)),
      app.get<Model<Enrollment>>(getModelToken(Enrollment.name)),
    ].map((model) => model.collection.name);
    const existing = await independentDatabase()
      .listCollections({ name: { $in: collections } }, { nameOnly: true })
      .toArray();
    expect(existing.map(({ name }) => name).sort()).toEqual(collections.sort());

    const [teacherHash, otherTeacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    const teacherObjectId = new Types.ObjectId();
    const otherTeacherObjectId = new Types.ObjectId();
    const studentObjectId = new Types.ObjectId();
    teacherId = teacherObjectId.toString();
    otherTeacherId = otherTeacherObjectId.toString();
    studentId = studentObjectId.toString();

    await userModel.create({
      _id: teacherObjectId,
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: otherTeacherObjectId,
      email: otherTeacherEmail,
      passwordHash: otherTeacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: studentObjectId,
      email: studentEmail,
      passwordHash: studentHash,
      roles: ['student'],
    });
  });

  it('rejects unauthorized and role-mismatched access with expected status codes', async () => {
    await request(app.getHttpServer())
      .get('/api/learning-tasks/tasks')
      .expect(401);

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);

    await studentAgent.post('/api/learning-tasks/tasks').send({}).expect(403);

    await teacherAgent
      .get('/api/learning-tasks/tasks')
      .query({ page: 1, limit: 20 })
      .expect(200);
  });

  it('keeps public and auth-only routes aligned with global session guard', async () => {
    await request(app.getHttpServer()).get('/api').expect(200);

    const loginResponse = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: teacherEmail, password: teacherPassword })
      .expect((res) => {
        if (![200, 201].includes(res.status)) {
          throw new Error(
            `Unexpected login status ${res.status}, body=${JSON.stringify(res.body)}`,
          );
        }
      });
    const headers: Record<string, unknown> = loginResponse.headers;
    const rawCookies: unknown = headers['set-cookie'];
    const cookies: string[] =
      rawCookies === undefined
        ? []
        : typeof rawCookies === 'string'
          ? [rawCookies]
          : Array.isArray(rawCookies)
            ? rawCookies.filter(
                (cookie): cookie is string => typeof cookie === 'string',
              )
            : [];

    expect(cookies.some((cookie) => cookie.includes('ef_session='))).toBe(true);

    await request(app.getHttpServer()).get('/api/users/me').expect(401);
    await request(app.getHttpServer()).post('/api/auth/logout').expect(401);

    await login(teacherAgent, teacherEmail, teacherPassword);
    await teacherAgent.get('/api/users/me').expect(200);
    await teacherAgent
      .post('/api/auth/logout')
      .send({})
      .expect((res) => {
        if (![200, 201].includes(res.status)) {
          throw new Error(
            `Unexpected logout status ${res.status}, body=${JSON.stringify(res.body)}`,
          );
        }
      });
  });

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (teacherId) await cleanupOwnedFixtures();
          },
          closeApp: async () => {
            try {
              await app?.close();
            } finally {
              if (
                businessConnection &&
                businessConnection.readyState !== STATES.disconnected
              )
                await businessConnection.close();
            }
            if (exerciseCleanupFault) console.info('58 app closed');
            if (exerciseReadFailure) readFailureEvents.push('app closed');
          },
          closeIndependent: async () => {
            await readbackConnection?.close();
            if (exerciseCleanupFault)
              console.info('58 independent connection closed');
            if (exerciseReadFailure && mismatchedFixtureReady) {
              readFailureEvents.push('independent closed');
              console.info(
                '58 controlled residual read teardown order',
                readFailureEvents,
              );
              expect(readFailureEvents).toEqual([
                'first read rejected',
                'last read dispatched',
                'barrier released',
                'last read ended',
                'original verify error',
                'fallback started',
                'fallback verified',
                'app closed',
                'independent closed',
              ]);
            }
          },
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  async function cleanupOwnedFixtures() {
    const db = independentDatabase();
    const userIds = [teacherId, otherTeacherId, studentId]
      .filter(Boolean)
      .map((id) => new Types.ObjectId(id));
    const targets: Record<
      string,
      { collection: string; filter: mongo.Document }
    > = {
      mismatchedFeedback: {
        collection: feedbackModel.collection.name,
        filter: { _id: mismatchedFeedbackObjectId },
      },
    };
    if (submissionId) {
      const id = new Types.ObjectId(submissionId);
      targets.feedback = {
        collection: feedbackModel.collection.name,
        filter: { submissionId: id },
      };
      targets.jobs = {
        collection: aiFeedbackJobModel.collection.name,
        filter: { submissionId: id },
      };
      targets.submission = {
        collection: submissionModel.collection.name,
        filter: { _id: id },
      };
    }
    if (classroomTaskId) {
      targets.classroomTask = {
        collection: app.get<Model<ClassroomTask>>(
          getModelToken(ClassroomTask.name),
        ).collection.name,
        filter: { _id: new Types.ObjectId(classroomTaskId) },
      };
    }
    if (taskId) {
      targets.task = {
        collection: taskModel.collection.name,
        filter: { _id: new Types.ObjectId(taskId) },
      };
    }
    targets.scopeTasks = {
      collection: taskModel.collection.name,
      filter: {
        knowledgeModule: scopeKnowledgeModule,
        createdBy: { $in: userIds },
      },
    };
    if (classroomId) {
      const id = new Types.ObjectId(classroomId);
      targets.enrollments = {
        collection: app.get<Model<Enrollment>>(getModelToken(Enrollment.name))
          .collection.name,
        filter: { classroomId: id },
      };
    }
    // A committed parent create can outlive its HTTP receipt.
    const owner = new Types.ObjectId(teacherId);
    if (courseId) {
      targets.classroom = {
        collection: app.get<Model<Classroom>>(getModelToken(Classroom.name))
          .collection.name,
        filter: { teacherId: owner, courseId: new Types.ObjectId(courseId) },
      };
    }
    if (taskId) {
      targets.course = {
        collection: app.get<Model<Course>>(getModelToken(Course.name))
          .collection.name,
        filter: { createdBy: owner, code: 'fixture-' + taskId },
      };
    }
    const userFilter = { userId: { $in: userIds } };
    targets.sessions = {
      collection: sessionModel.collection.name,
      filter: userFilter,
    };
    targets.resetTokens = {
      collection: app.get<Model<PasswordResetToken>>(
        getModelToken(PasswordResetToken.name),
      ).collection.name,
      filter: userFilter,
    };
    targets.users = {
      collection: userModel.collection.name,
      filter: { _id: { $in: userIds } },
    };

    const control = {
      collection: feedbackModel.collection.name,
      filter: { _id: controlFeedbackObjectId },
    };
    const count = ({ collection, filter }: (typeof targets)[string]) =>
      db.collection(collection).countDocuments(filter, {
        readPreference: 'primary',
        signal: AbortSignal.timeout(5000),
      });
    const countWithControlledFailure = async () => {
      let release!: () => void;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const barrier = new Promise<void>((resolve, reject) => {
        release = resolve;
        timer = setTimeout(
          () => reject(new Error('Residual read barrier timed out')),
          2000,
        );
      });
      let readSettled = false;
      const checks = readFixtureCounts(targets, async (target) => {
        if (target === targets.mismatchedFeedback) {
          readFailureEvents.push('first read rejected');
          throw readFailure;
        }
        if (target !== targets.submission) return count(target);
        const dispatched = count(target);
        readFailureEvents.push('last read dispatched');
        const [residual, resume] = await Promise.allSettled([
          dispatched,
          barrier,
        ]);
        readFailureEvents.push('last read ended');
        if (residual.status === 'rejected') throw residual.reason;
        if (resume.status === 'rejected') throw resume.reason;
        return residual.value;
      }).finally(() => {
        readSettled = true;
      });
      const finished = Promise.allSettled([checks]);
      let outcome: Awaited<typeof finished>[0];
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(readSettled).toBe(false);
        expect(readFailureEvents).toEqual([
          'first read rejected',
          'last read dispatched',
        ]);
        console.info(
          '58 first residual read rejected while last read remained in flight',
        );
      } finally {
        clearTimeout(timer);
        readFailureEvents.push('barrier released');
        release();
        [outcome] = await finished;
      }
      if (outcome.status === 'fulfilled') return outcome.value;
      expect(outcome.reason).toBe(readFailure);
      readFailureEvents.push('original verify error');
      throw readFailure;
    };
    // Use the suite connection for cleanup and its independent client for verification.
    const writeDb = feedbackModel.db.db;
    if (!writeDb) throw new Error('LearningTasks E2E cleanup database missing');
    const remove = ({ collection, filter }: (typeof targets)[string]) =>
      writeDb.collection(collection).deleteMany(filter, {
        timeoutMS: 5000,
      });
    const forceFailure = exerciseDeleteFailure && mismatchedFixtureReady;
    let unknownDelete = false;
    const steps: Record<string, () => Promise<void>> = {};
    for (const [operation, target] of Object.entries(targets)) {
      steps[`delete ${operation}`] = async () => {
        if (unknownDelete) return;
        if (forceFailure && operation === 'mismatchedFeedback')
          throw deleteFailure;
        try {
          await remove(target);
        } catch (error: unknown) {
          if (isFixtureDeleteUnconfirmed(error)) {
            unknownDelete = true;
            const observed = await count(target).catch(() => 'unavailable');
            console.error('58 unconfirmed scoped delete', {
              operation,
              ...target,
              observed,
            });
          }
          throw error;
        }
      };
    }
    steps.verify = async () => {
      const residual =
        exerciseReadFailure && mismatchedFixtureReady && targets.submission
          ? await countWithControlledFailure()
          : await readFixtureCounts(targets, count);
      if (unknownDelete) {
        console.info(
          '58 independent readback after unconfirmed cleanup',
          residual,
        );
        return;
      }
      if (forceFailure) {
        const controlRemaining = await count(control);
        console.info('58 controlled independent cleanup readback', {
          failedDeleteId: mismatchedFeedbackObjectId.toHexString(),
          controlId: controlFeedbackObjectId.toHexString(),
          residual,
          controlRemaining,
        });
        expect(residual.mismatchedFeedback).toBe(1);
        expect(controlRemaining).toBe(1);
      }
      expect(
        Object.entries(residual).filter(
          ([name, value]) =>
            value !== (forceFailure && name === 'mismatchedFeedback' ? 1 : 0),
        ),
      ).toEqual([]);
      if (!forceFailure)
        console.info('58 independent learning-tasks cleanup residual=0');
    };
    if (exerciseCleanupFault && !(externalFaultCleanup && forceFailure)) {
      steps['remove fault fixture'] = async () => {
        if (unknownDelete) return;
        if (exerciseReadFailure) readFailureEvents.push('fallback started');
        await db.collection(control.collection).deleteMany(
          {
            _id: { $in: [mismatchedFeedbackObjectId, controlFeedbackObjectId] },
          },
          { timeoutMS: 5000 },
        );
        expect(await count(targets.mismatchedFeedback)).toBe(0);
        expect(await count(control)).toBe(0);
        if (exerciseReadFailure) readFailureEvents.push('fallback verified');
        console.info('58 fault and control fixture residual=0');
      };
    }
    await runFixtureSteps(steps, 'serial');
  }

  it('rejects the old template author query and preserves scoped filters and pagination', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(otherTeacherAgent, otherTeacherEmail, teacherPassword);
    const tasksPath = '/api/learning-tasks/tasks';
    const courseLabel = '算法设计与分析';
    const create = async (
      agent: typeof teacherAgent,
      title: string,
      visibility: 'PRIVATE' | 'SHARED',
      status: 'DRAFT' | 'PUBLISHED',
      createdBy: string,
    ) => {
      const res = await agent
        .post(tasksPath)
        .timeout(httpBudget)
        .send({
          title,
          description: 'Fixture template description.',
          knowledgeModule: scopeKnowledgeModule,
          difficulty: 'easy',
          courseLabel,
          visibility,
          status,
        })
        .expect(201);
      const task = res.body as TaskListResponse['items'][number];
      expect(task).toMatchObject({ title, status, visibility, createdBy });
      expect(Types.ObjectId.isValid(task.id)).toBe(true);
      return task;
    };
    const minePrivate = await create(
      teacherAgent,
      'Own private draft',
      'PRIVATE',
      'DRAFT',
      teacherId,
    );
    const mineShared = await create(
      teacherAgent,
      'Own shared template',
      'SHARED',
      'PUBLISHED',
      teacherId,
    );
    const othersShared = await create(
      otherTeacherAgent,
      'Other shared template',
      'SHARED',
      'PUBLISHED',
      otherTeacherId,
    );
    await create(
      otherTeacherAgent,
      'Other private template',
      'PRIVATE',
      'PUBLISHED',
      otherTeacherId,
    );

    const legacy = await teacherAgent
      .get(tasksPath)
      .timeout(httpBudget)
      .query({ createdBy: teacherId })
      .expect(400);
    expect(legacy.body).toMatchObject({
      statusCode: 400,
      message: 'property createdBy should not exist',
    });
    const expectList = async (
      query: Record<string, string | number>,
      templates: TaskListResponse['items'],
    ) => {
      const response = await teacherAgent
        .get(tasksPath)
        .timeout(httpBudget)
        .query({ knowledgeModule: scopeKnowledgeModule, ...query })
        .expect(200);
      const page = response.body as TaskListResponse;
      expect(page).toMatchObject({
        total: templates.length,
        page: 1,
        limit: 20,
      });
      expect(page.items.map(({ id }) => id).sort()).toEqual(
        templates.map(({ id }) => id).sort(),
      );
      for (const template of templates) {
        expect(page.items.find(({ id }) => id === template.id)).toMatchObject({
          createdBy: template.createdBy,
          publisher: { id: template.createdBy },
        });
      }
    };
    await expectList({}, [minePrivate, mineShared]);
    await expectList({ scope: 'mine' }, [minePrivate, mineShared]);
    await expectList({ scope: 'shared' }, [mineShared, othersShared]);
    await expectList({ scope: 'all' }, [minePrivate, mineShared, othersShared]);
    await expectList(
      { scope: 'all', status: 'DRAFT', courseLabel, difficulty: 'easy' },
      [minePrivate],
    );
    await expectList({ scope: 'all', status: 'DRAFT', difficulty: 'hard' }, []);
    const pageIds: string[] = [];
    for (const page of [1, 2]) {
      const response = await teacherAgent
        .get(tasksPath)
        .timeout(httpBudget)
        .query({
          scope: 'shared',
          knowledgeModule: scopeKnowledgeModule,
          page,
          limit: 1,
        })
        .expect(200);
      const result = response.body as TaskListResponse;
      expect(result).toMatchObject({ total: 2, page, limit: 1 });
      expect(result.items).toHaveLength(1);
      pageIds.push(result.items[0].id);
    }
    expect(pageIds.sort()).toEqual([mineShared.id, othersShared.id].sort());
    console.info('Template author query and scopes', {
      createdBy: legacy.status,
      defaultTotal: 2,
      mineTotal: 2,
      sharedTotal: 2,
      allTotal: 3,
      matchingDrafts: 1,
      sharedPageItems: pageIds.length,
    });
  });

  it('teacher creates task, publishes, student submits, teacher feedback, stats', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(otherTeacherAgent, otherTeacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);

    await teacherAgent.get('/api/users/me').expect(200);
    await studentAgent.get('/api/users/me').expect(200);

    const createTaskPayload = {
      title: 'Sorting Lab',
      description: 'Implement quicksort.',
      knowledgeModule: 'algorithms',
      status: 'DRAFT',
    };

    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send(createTaskPayload)
      .expect(201);

    const taskBody = createdTask.body as CreatedTaskResponse;

    expect(typeof taskBody.id).toBe('string');
    expect(typeof taskBody.title).toBe('string');
    expect(typeof taskBody.status).toBe('string');
    taskId = taskBody.id;
    const templatePath = `/api/learning-tasks/tasks/${taskId}`;
    const editedTask = await teacherAgent
      .patch(templatePath)
      .timeout(httpBudget)
      .send({ description: 'Implement quicksort with bounded recursion.' })
      .expect(200);
    expect(editedTask.body).toMatchObject({
      id: taskId,
      status: 'DRAFT',
      description: 'Implement quicksort with bounded recursion.',
    });

    const publishedTask = await teacherAgent
      .post(`${templatePath}/publish`)
      .send({})
      .expect(201);

    const publishedBody = publishedTask.body as PublishedTaskResponse;
    expect(publishedBody.status).toBe('PUBLISHED');

    const independent = independentDatabase();
    const persistedTemplates = independent.collection<{
      _id: Types.ObjectId;
      status: string;
    }>(taskModel.collection.name);
    const taskFilter = { _id: new Types.ObjectId(taskId) };
    const beforeRetiredRoutes = await persistedTemplates.findOne(taskFilter, {
      signal: AbortSignal.timeout(5000),
    });
    expect(beforeRetiredRoutes?.status).toBe('PUBLISHED');
    const persistedSubmissions = independent.collection(
      submissionModel.collection.name,
    );
    const assignmentScope = {
      taskId: taskFilter._id,
      studentId: new Types.ObjectId(studentId),
    };
    expect(
      await persistedSubmissions.countDocuments(assignmentScope, {
        signal: AbortSignal.timeout(5000),
      }),
    ).toBe(0);
    const retiredRestore = await teacherAgent
      .post(`${templatePath}/restore`)
      .timeout(httpBudget)
      .send({})
      .expect(404);
    const retiredDirectSubmit = await studentAgent
      .post(`${templatePath}/submissions`)
      .timeout(httpBudget)
      .send({
        content: { codeText: 'const probe = 1;', language: 'typescript' },
      })
      .expect(404);
    for (const [result, route] of [
      [retiredRestore, `${templatePath}/restore`],
      [retiredDirectSubmit, `${templatePath}/submissions`],
    ] as const) {
      expect(result.body).toMatchObject({
        statusCode: 404,
        path: route,
        message: `Cannot POST ${route}`,
      });
    }
    expect(
      await persistedTemplates.findOne(taskFilter, {
        signal: AbortSignal.timeout(5000),
      }),
    ).toEqual(beforeRetiredRoutes);
    const afterDirectSubmit = await persistedSubmissions.countDocuments(
      assignmentScope,
      { signal: AbortSignal.timeout(5000) },
    );
    expect(afterDirectSubmit).toBe(0);
    console.info('Template retirement routes', {
      restore: retiredRestore.status,
      directSubmit: retiredDirectSubmit.status,
      persistedTemplateUnchanged: true,
      submissionIncrease: afterDirectSubmit,
    });
    const course = await teacherAgent
      .post('/api/courses')
      .send({
        code: 'fixture-' + taskId,
        name: 'Synthetic task course',
        term: '2026',
      })
      .expect(201);
    const courseReceipt = course.body as { id: string; version: number };
    courseId = courseReceipt.id;
    expect(courseReceipt.version).toBe(0);
    const classroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Synthetic task classroom' })
      .expect(201);
    const room = classroom.body as { id: string; joinCode: string };
    classroomId = room.id;
    const instance = await teacherAgent
      .post('/api/classrooms/' + classroomId + '/tasks')
      .send({ taskId })
      .expect(201);
    classroomTaskId = (instance.body as { id: string }).id;
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: room.joinCode })
      .expect(201);

    const submissionPayload = {
      content: {
        codeText: 'function quicksort(arr) { return arr; }',
        language: 'typescript',
      },
    };

    const createdSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send(submissionPayload)
      .expect(201);

    const submissionBody = createdSubmission.body as CreatedSubmissionResponse;
    expect(typeof submissionBody.id).toBe('string');
    submissionId = submissionBody.id;
    expect(submissionBody.attemptNo).toBe(1);
    expect(submissionBody.aiFeedbackStatus).toBe('NOT_REQUESTED');
    expect(
      await persistedSubmissions.findOne(assignmentScope, {
        signal: AbortSignal.timeout(5000),
      }),
    ).toMatchObject({
      _id: new Types.ObjectId(submissionId),
      classroomTaskId: new Types.ObjectId(classroomTaskId),
      attemptNo: 1,
    });
    const teacherList = await teacherAgent
      .get(`${templatePath}/submissions`)
      .timeout(httpBudget)
      .expect(200);
    const studentList = await studentAgent
      .get(`${templatePath}/submissions/mine`)
      .timeout(httpBudget)
      .expect(200);
    expect(teacherList.body).toMatchObject({
      total: 1,
      items: [{ id: submissionId }],
    });
    expect(studentList.body).toMatchObject([{ id: submissionId }]);

    const teacherDetail = await teacherAgent
      .get(`/api/learning-tasks/submissions/${submissionId}`)
      .expect(200);
    const teacherDetailBody = teacherDetail.body as SubmissionDetailResponse;
    expect(teacherDetailBody.id).toBe(submissionId);
    expect(teacherDetailBody.taskId).toBe(taskId);
    expect(teacherDetailBody.classroomTaskId).toBe(classroomTaskId);
    expect(teacherDetailBody.studentId).toBe(studentId);
    expect(teacherDetailBody.taskTitle).toBe('Sorting Lab');
    expect(teacherDetailBody.language).toBe('typescript');
    expect(teacherDetailBody.content.language).toBe('typescript');
    expect(teacherDetailBody.content.codeText).toBe(
      'function quicksort(arr) { return arr; }',
    );
    expect(teacherDetailBody.aiFeedbackStatus).toBe('NOT_REQUESTED');
    expect(teacherDetailBody).not.toHaveProperty('passwordHash');

    const studentDetail = await studentAgent
      .get(`/api/learning-tasks/submissions/${submissionId}`)
      .expect(200);
    const studentDetailBody = studentDetail.body as SubmissionDetailResponse;
    expect(studentDetailBody.id).toBe(submissionId);
    expect(studentDetailBody.studentId).toBe(studentId);
    expect(studentDetailBody.classroomTaskId).toBe(classroomTaskId);

    const invalidFeedbackPayload = {
      source: 'TEACHER',
      severity: 'WARN',
      message: 'Naming could be clearer.',
      tags: ['clarity'],
    };

    const invalidFeedback = await teacherAgent
      .post(`/api/learning-tasks/submissions/${submissionId}/feedback`)
      .send({ expectedRevision: 0, ...invalidFeedbackPayload })
      .expect(400);
    const invalidFeedbackBody =
      invalidFeedback.body as InvalidFeedbackTagsResponse;
    expect(invalidFeedbackBody.message).toBe(
      'Invalid tag(s), please select from predefined tags',
    );

    const feedbackPayload = {
      source: 'TEACHER',
      severity: 'WARN',
      message: 'Naming could be clearer.',
    };

    const feedbackPath = `/api/learning-tasks/submissions/${submissionId}/feedback`;
    for (const denied of [studentAgent, otherTeacherAgent]) {
      await denied
        .post(feedbackPath)
        .timeout(httpBudget)
        .send({ expectedRevision: 0, ...feedbackPayload })
        .expect(403);
    }
    await teacherAgent
      .post(feedbackPath)
      .timeout(httpBudget)
      .send({ expectedRevision: 0, ...feedbackPayload, source: 'AI' })
      .expect(400);
    const scope = { submissionId: new Types.ObjectId(submissionId) };
    expect(
      await independent
        .collection(feedbackModel.collection.name)
        .countDocuments(scope, { signal: AbortSignal.timeout(5000) }),
    ).toBe(0);
    expect(
      await persistedSubmissions.findOne(
        { _id: scope.submissionId },
        { signal: AbortSignal.timeout(5000) },
      ),
    ).not.toHaveProperty('reviewStartedAt');
    const createdFeedback = await teacherAgent
      .post(feedbackPath)
      .send({ expectedRevision: 0, ...feedbackPayload })
      .expect(201);

    const feedbackBody = createdFeedback.body as CreatedFeedbackResponse;

    expect(feedbackBody).not.toHaveProperty('type');
    expect(typeof feedbackBody.id).toBe('string');
    expect(feedbackBody.message).toBe(feedbackPayload.message);
    expect(feedbackBody.tags).toEqual([]);
    expect(feedbackBody.createdBy).toBe(teacherId);
    expect(typeof feedbackBody.createdAt).toBe('string');
    expect(typeof feedbackBody.updatedAt).toBe('string');
    feedbackId = feedbackBody.id;

    const persistedFeedback = await independent
      .collection<Feedback>(feedbackModel.collection.name)
      .findOne(
        { _id: new Types.ObjectId(feedbackId) },
        { signal: AbortSignal.timeout(5000) },
      );
    if (!persistedFeedback) {
      console.log('[e2e] feedback not persisted', {
        id: feedbackId,
        persisted: persistedFeedback,
        collection: feedbackModel.collection.name,
      });
    }
    expect(persistedFeedback).toBeTruthy();
    expect(persistedFeedback).not.toHaveProperty('type');
    expect(persistedFeedback?.message).toBe(feedbackPayload.message);
    expect(persistedFeedback?.tags).toEqual([]);
    expect(persistedFeedback?.createdBy?.toString()).toBe(teacherId);

    await studentAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${feedbackId}`,
      )
      .send({ message: 'Student cannot update teacher feedback.' })
      .expect(403);

    await otherTeacherAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${feedbackId}`,
      )
      .send({ message: 'Other teacher cannot update this feedback.' })
      .expect(403);

    await teacherAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${feedbackId}`,
      )
      .send({})
      .expect(400);

    await teacherAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${feedbackId}`,
      )
      .send({ message: '' })
      .expect(400);

    const invalidUpdate = await teacherAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${feedbackId}`,
      )
      .send({ tags: ['not-in-vocabulary'] })
      .expect(400);
    expect((invalidUpdate.body as InvalidFeedbackTagsResponse).message).toBe(
      'Invalid tag(s), please select from predefined tags',
    );

    const mismatchedFeedback = await feedbackModel.create({
      _id: mismatchedFeedbackObjectId,
      submissionId: new Types.ObjectId(),
      source: FeedbackSource.Teacher,
      createdBy: new Types.ObjectId(teacherId),
      severity: FeedbackSeverity.Warn,
      message: `Mismatched feedback ${Date.now()}`,
      tags: [],
    });
    if (exerciseCleanupFault) {
      await independentDatabase()
        .collection(feedbackModel.collection.name)
        .insertOne(
          {
            _id: controlFeedbackObjectId,
            submissionId: new Types.ObjectId(),
            source: FeedbackSource.Teacher,
            createdBy: new Types.ObjectId(teacherId),
            severity: FeedbackSeverity.Warn,
            message: 'Independent LearningTasks E2E cleanup control',
            tags: [],
          },
          { timeoutMS: 5000 },
        );
      mismatchedFixtureReady = true;
      if (externalFaultCleanup) {
        console.info('58 external fault fixture IDs', {
          failedDeleteId: mismatchedFeedbackObjectId.toHexString(),
          controlId: controlFeedbackObjectId.toHexString(),
        });
      }
    }
    const mismatchedFeedbackId = mismatchedFeedback._id.toString();
    await teacherAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${mismatchedFeedbackId}`,
      )
      .send({ message: 'Should not reveal cross-submission feedback.' })
      .expect(404);

    const sharedMessage = 'Naming and decomposition should be improved.';
    const aiFeedback = await feedbackModel.create({
      submissionId: new Types.ObjectId(submissionId),
      source: FeedbackSource.AI,
      severity: FeedbackSeverity.Error,
      message: sharedMessage,
      tags: ['bug-risk'],
    });
    aiFeedbackId = aiFeedback._id.toString();

    const aiUpdate = await teacherAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${aiFeedbackId}`,
      )
      .send({ message: 'Trying to edit AI feedback.' })
      .expect(403);
    expect((aiUpdate.body as InvalidFeedbackTagsResponse).message).toBe(
      'Only teacher feedback can be updated',
    );

    const updatedFeedback = await teacherAgent
      .patch(
        `/api/learning-tasks/submissions/${submissionId}/feedback/${feedbackId}`,
      )
      .send({
        message: sharedMessage,
        severity: 'ERROR',
        tags: ['readability', 'naming'],
        scoreHint: 72,
        suggestion: '',
      })
      .expect(200);
    const updatedFeedbackBody = updatedFeedback.body as CreatedFeedbackResponse;
    expect(updatedFeedbackBody).not.toHaveProperty('type');
    expect(updatedFeedbackBody.id).toBe(feedbackId);
    expect(updatedFeedbackBody.createdBy).toBe(teacherId);
    expect(updatedFeedbackBody.message).toBe(
      'Naming and decomposition should be improved.',
    );
    expect(updatedFeedbackBody.severity).toBe('ERROR');
    expect(updatedFeedbackBody.tags).toEqual(['readability', 'naming']);
    expect(updatedFeedbackBody.scoreHint).toBe(72);
    expect(typeof updatedFeedbackBody.updatedAt).toBe('string');

    const feedbackList = await teacherAgent.get(feedbackPath).expect(200);

    const list = feedbackList.body as unknown;
    expect(Array.isArray(list)).toBe(true);

    const listArr = list as unknown[];
    expect(listArr).toHaveLength(2);
    expect(listArr).toContainEqual(updatedFeedbackBody);
    expect(listArr).toContainEqual(
      expect.objectContaining({
        id: aiFeedbackId,
        source: 'AI',
        message: sharedMessage,
        severity: 'ERROR',
        tags: ['bug-risk'],
      }),
    );
    for (const item of listArr) expect(item).not.toHaveProperty('type');
    for (const viewer of [studentAgent, teacherAgent]) {
      const combined = await viewer
        .get(`/api/learning-tasks/submissions/${submissionId}/with-feedback`)
        .timeout(httpBudget)
        .expect(200);
      expect(combined.body).toHaveProperty('feedback', listArr);
    }
    const saved = await independent
      .collection<Feedback>(feedbackModel.collection.name)
      .find(scope, { signal: AbortSignal.timeout(5000) })
      .toArray();
    expect(saved).toHaveLength(2);
    expect(saved.map((item) => item.source).sort()).toEqual(['AI', 'TEACHER']);
    for (const item of saved) {
      expect(item).toMatchObject({ message: sharedMessage, severity: 'ERROR' });
      expect(item).not.toHaveProperty('type');
    }
    const updatedListItem = listArr.find((item) => {
      const feedback = item as Record<string, unknown>;
      return feedback.id === feedbackId;
    }) as CreatedFeedbackResponse | undefined;
    expect(updatedListItem?.createdBy).toBe(teacherId);
    expect(updatedListItem?.message).toBe(
      'Naming and decomposition should be improved.',
    );
    expect(typeof updatedListItem?.updatedAt).toBe('string');

    const stats = await teacherAgent
      .get(`/api/learning-tasks/tasks/${taskId}/stats`)
      .expect(200);

    const statsBody = stats.body as TaskStatsResponse;
    expect(statsBody.submissionsCount).toBe(1);
    expect(statsBody.distinctStudentsCount).toBe(1);

    const report = await teacherAgent
      .get(`${templatePath}/reports/common-issues`)
      .timeout(httpBudget)
      .expect(200);
    expect(report.body).not.toHaveProperty('topTypes');
    expect(report.body).toHaveProperty(
      'topTags',
      ['bug-risk', 'naming', 'readability'].map((tag) => ({
        tag,
        count: 1,
        severityBreakdown: { INFO: 0, WARN: 0, ERROR: 1 },
      })),
    );

    const archivedTask = await teacherAgent
      .post(`${templatePath}/archive`)
      .timeout(httpBudget)
      .send({})
      .expect(201);
    expect(archivedTask.body).toMatchObject({ id: taskId, status: 'ARCHIVED' });
    const blockedDraft = await teacherAgent
      .patch(templatePath)
      .timeout(httpBudget)
      .send({ status: 'DRAFT' })
      .expect(400);
    expect(
      await persistedTemplates.findOne(taskFilter, {
        signal: AbortSignal.timeout(5000),
      }),
    ).toMatchObject({ status: 'ARCHIVED' });
    const archivedCourse = await teacherAgent
      .post(`/api/courses/${courseId}/archive`)
      .timeout(httpBudget)
      .send({ expectedVersion: courseReceipt.version })
      .expect(201);
    expect(archivedCourse.body).toMatchObject({
      id: courseId,
      status: 'ARCHIVED',
      version: courseReceipt.version + 1,
    });
    console.info('Template and course HTTP positive controls', {
      edit: editedTask.status,
      publish: publishedTask.status,
      classroomSubmit: createdSubmission.status,
      teacherList: teacherList.status,
      studentList: studentList.status,
      templateArchive: archivedTask.status,
      archivedTemplateDraft: blockedDraft.status,
      courseArchive: archivedCourse.status,
    });
  });
});

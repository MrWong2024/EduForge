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
  version: number;
  title: string;
  status: string;
  createdBy: string;
  publisher: { id: string };
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
};

type TaskListResponse = {
  items: CreatedTaskResponse[];
  total: number;
  page: number;
  limit: number;
};

type CreatedSubmissionResponse = {
  id: string;
  contentRevision: number;
  attemptNo: number;
  aiFeedbackStatus?: string;
};

type CreatedFeedbackResponse = {
  id: string;
  version: number;
  createdBy: string;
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
  let adminAgent: ReturnType<typeof request.agent>;

  let teacherId = '';
  let otherTeacherId = '';
  let studentId = '';
  const adminId = new Types.ObjectId();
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
  const adminEmail = `admin.${adminId.toHexString()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';
  const scopeKnowledgeModule = `template-retirement-${new Types.ObjectId().toHexString()}`;
  const tasksPath = '/api/learning-tasks/tasks';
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
    adminAgent = request.agent(app.getHttpServer());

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
    await userModel.create({
      _id: adminId,
      email: adminEmail,
      passwordHash: teacherHash,
      roles: ['admin'],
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
    const userIds = [
      teacherId,
      otherTeacherId,
      studentId,
      adminId.toHexString(),
    ]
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
        knowledgeModule: { $in: [scopeKnowledgeModule, 'algorithms'] },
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

  const rawTask = (id: string) =>
    independentDatabase()
      .collection(taskModel.collection.name)
      .findOne({ _id: new Types.ObjectId(id) }, { timeoutMS: 5000 });

  async function expectTemplate(value: unknown, expectedVersion: number) {
    const receipt = value as CreatedTaskResponse;
    const {
      id,
      version,
      createdBy,
      createdAt,
      updatedAt,
      publishedAt,
      publisher,
      ...content
    } = receipt;
    expect(version).toBe(expectedVersion);
    expect(publisher).toMatchObject({ id: createdBy });
    for (const key of ['__v', 'coordinationSeq', 'expectedVersion']) {
      expect(receipt).not.toHaveProperty(key);
    }
    expect(await rawTask(id)).toEqual({
      ...content,
      _id: new Types.ObjectId(id),
      __v: version,
      createdBy: new Types.ObjectId(createdBy),
      createdAt: new Date(createdAt),
      updatedAt: new Date(updatedAt),
      ...(publishedAt !== undefined && { publishedAt: new Date(publishedAt) }),
    });
    return receipt;
  }

  it('rejects the old template author query and preserves scoped filters and pagination', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(otherTeacherAgent, otherTeacherEmail, teacherPassword);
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
      const task = await expectTemplate(res.body, 0);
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
    const sharedStart = await create(
      otherTeacherAgent,
      'Other shared template',
      'SHARED',
      'PUBLISHED',
      otherTeacherId,
    );
    const othersPrivate = await create(
      otherTeacherAgent,
      'Other private template',
      'PRIVATE',
      'PUBLISHED',
      otherTeacherId,
    );
    const edited = await otherTeacherAgent
      .patch(`${tasksPath}/${sharedStart.id}`)
      .timeout(httpBudget)
      .send({
        description: 'Updated shared template',
        expectedVersion: sharedStart.version,
      })
      .expect(200);
    const othersShared = await expectTemplate(
      edited.body,
      sharedStart.version + 1,
    );
    await teacherAgent
      .get(`${tasksPath}/${othersPrivate.id}`)
      .timeout(httpBudget)
      .expect(404);
    for (const template of [minePrivate, mineShared, othersShared]) {
      const detail = await teacherAgent
        .get(`${tasksPath}/${template.id}`)
        .timeout(httpBudget)
        .expect(200);
      await expectTemplate(detail.body, template.version);
      expect(detail.body).toMatchObject({ id: template.id });
    }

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
        const row = page.items.find(({ id }) => id === template.id);
        expect(row).toMatchObject({
          createdBy: template.createdBy,
          publisher: { id: template.createdBy },
        });
        await expectTemplate(row, template.version);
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

  const templateInput = {
    title: 'Versioned assignment',
    description: 'Describe the algorithm.',
    knowledgeModule: scopeKnowledgeModule,
  };
  const actions = ['edit', 'publish', 'archive'] as const;
  const writeTemplate = (
    agent: typeof teacherAgent,
    path: string,
    action: (typeof actions)[number],
  ) =>
    (action === 'edit'
      ? agent.patch(path)
      : agent.post(`${path}/${action}`)
    ).timeout(httpBudget);

  it('requires a safe integer in the body and rejects old and server-owned template fields', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    const scope = {
      createdBy: {
        $in: [teacherId, otherTeacherId].map((id) => new Types.ObjectId(id)),
      },
      knowledgeModule: scopeKnowledgeModule,
    };
    const count = () =>
      independentDatabase()
        .collection(taskModel.collection.name)
        .countDocuments(scope, { timeoutMS: 5000 });
    const countBefore = await count();
    const forged = {
      __v: 0,
      version: 0,
      createdBy: otherTeacherId,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      publishedAt: new Date(0).toISOString(),
    };
    for (const [key, value] of Object.entries({
      ...forged,
      expectedVersion: 0,
    })) {
      await teacherAgent
        .post(tasksPath)
        .timeout(httpBudget)
        .send({ ...templateInput, [key]: value })
        .expect(400);
    }
    expect(await count()).toBe(countBefore);
    const created = await teacherAgent
      .post(tasksPath)
      .timeout(httpBudget)
      .send({ ...templateInput, status: 'PUBLISHED' })
      .expect(201);
    const { id, version } = await expectTemplate(created.body, 0);
    const path = `${tasksPath}/${id}`;
    const before = await rawTask(id);
    for (const action of actions) {
      const send = () => writeTemplate(teacherAgent, path, action);
      for (const expectedVersion of [
        undefined,
        null,
        '0',
        false,
        -1,
        0.5,
        Number.MAX_SAFE_INTEGER + 1,
        [0],
        {},
      ]) {
        await send().send({ expectedVersion }).expect(400);
      }
      await send().query({ expectedVersion: version }).send({}).expect(400);
      for (const [key, value] of Object.entries(forged)) {
        await send()
          .send({ expectedVersion: version, [key]: value })
          .expect(400);
      }
    }
    for (const expected of [
      { description: { value: templateInput.description } },
      {},
      null,
    ]) {
      const rejected = await teacherAgent
        .patch(path)
        .timeout(httpBudget)
        .send({ expectedVersion: version, expected, description: 'Rejected' })
        .expect(400);
      expect(rejected.body).toMatchObject({
        message: 'property expected should not exist',
      });
    }
    expect(await rawTask(id)).toEqual(before);
  });

  it('keeps identity, role and ownership checks independent of the submitted version', async () => {
    await login(adminAgent, adminEmail, teacherPassword);
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(otherTeacherAgent, otherTeacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    const anonymous = request.agent(app.getHttpServer());
    const missing = `${tasksPath}/${new Types.ObjectId().toHexString()}`;
    for (const visibility of ['PRIVATE', 'SHARED']) {
      const created = await teacherAgent
        .post(tasksPath)
        .timeout(httpBudget)
        .send({ ...templateInput, status: 'PUBLISHED', visibility })
        .expect(201);
      const { id, version } = await expectTemplate(created.body, 0);
      const path = `${tasksPath}/${id}`;
      const before = await rawTask(id);
      for (const agent of [adminAgent, otherTeacherAgent]) {
        await agent
          .get(path)
          .timeout(httpBudget)
          .expect(visibility === 'SHARED' ? 200 : 404);
        for (const action of actions) {
          for (const expectedVersion of [version, version + 1]) {
            const response = await writeTemplate(agent, path, action)
              .send({ expectedVersion })
              .expect(action === 'archive' ? 403 : 404);
            expect(response.body).toMatchObject({
              message:
                action === 'archive'
                  ? 'Not allowed to archive task'
                  : 'Task not found',
            });
            expect(response.body).not.toHaveProperty('version');
            expect(response.body).not.toHaveProperty('code');
          }
        }
      }
      for (const action of actions) {
        const body = { expectedVersion: version + 1 };
        await writeTemplate(anonymous, path, action).send(body).expect(401);
        await writeTemplate(studentAgent, path, action).send(body).expect(403);
        await writeTemplate(teacherAgent, missing, action)
          .send(body)
          .expect(404);
        const mismatch = await writeTemplate(teacherAgent, path, action)
          .set('X-Expected-User-Id', otherTeacherId)
          .send(body)
          .expect(409);
        expect(mismatch.body).toMatchObject({
          code: 'PAGE_ACCOUNT_MISMATCH',
          message: '当前登录账号与此页面不一致，请重新打开页面后再操作。',
        });
        const conflict = await writeTemplate(teacherAgent, path, action)
          .send(body)
          .expect(409);
        expect(conflict.body).toEqual({
          statusCode: 409,
          code: 'RECORD_VERSION_CONFLICT',
          message: '记录版本不一致，请核对最新内容后再操作。',
          path: action === 'edit' ? path : `${path}/${action}`,
          timestamp: expect.any(String) as unknown,
        });
      }
      expect(await rawTask(id)).toEqual(before);
    }
    const created = await adminAgent
      .post(tasksPath)
      .timeout(httpBudget)
      .send(templateInput)
      .expect(201);
    let current = await expectTemplate(created.body, 0);
    expect(current).toMatchObject({
      createdBy: adminId.toHexString(),
      status: 'DRAFT',
    });
    for (const action of actions) {
      const saved = await writeTemplate(
        adminAgent,
        `${tasksPath}/${current.id}`,
        action,
      )
        .send({
          expectedVersion: current.version,
          ...(action === 'edit' && { title: 'Edited by administrator' }),
        })
        .expect(action === 'edit' ? 200 : 201);
      current = await expectTemplate(saved.body, current.version + 1);
    }
    expect(current.status).toBe('ARCHIVED');
  });

  function expectInternalError(response: request.Response) {
    expect(response.body).toEqual({
      statusCode: 500,
      message: 'Internal server error',
      path: expect.any(String) as unknown,
      timestamp: expect.any(String) as unknown,
    });
  }

  it.each(['DRAFT', 'PUBLISHED'])(
    'reads a maximum %s version and rejects only operations that must increment it',
    async (status) => {
      await login(teacherAgent, teacherEmail, teacherPassword);
      const created = await teacherAgent
        .post(tasksPath)
        .timeout(httpBudget)
        .send({ ...templateInput, status })
        .expect(201);
      const { id } = await expectTemplate(created.body, 0);
      const scope = {
        _id: new Types.ObjectId(id),
        createdBy: new Types.ObjectId(teacherId),
      };
      const native = independentDatabase().collection(
        taskModel.collection.name,
      );
      expect(
        await native.updateOne(
          scope,
          { $set: { __v: Number.MAX_SAFE_INTEGER } },
          { timeoutMS: 5000 },
        ),
      ).toMatchObject({ modifiedCount: 1 });
      const path = `${tasksPath}/${id}`;
      const before = await rawTask(id);
      const detail = await teacherAgent
        .get(path)
        .timeout(httpBudget)
        .expect(200);
      const { version } = await expectTemplate(
        detail.body,
        Number.MAX_SAFE_INTEGER,
      );
      const body = { expectedVersion: version };
      const unchanged = await writeTemplate(teacherAgent, path, 'edit')
        .send(body)
        .expect(200);
      await expectTemplate(unchanged.body, version);
      if (status === 'PUBLISHED') {
        const repeated = await writeTemplate(teacherAgent, path, 'publish')
          .send(body)
          .expect(201);
        await expectTemplate(repeated.body, version);
      }
      expectInternalError(
        await writeTemplate(teacherAgent, path, 'edit')
          .send({ ...body, title: 'Version would overflow' })
          .expect(500),
      );
      expectInternalError(
        await writeTemplate(
          teacherAgent,
          path,
          status === 'DRAFT' ? 'publish' : 'archive',
        )
          .send(body)
          .expect(500),
      );
      expect(await rawTask(id)).toEqual(before);
    },
  );

  it('fails reads and authorized writes on missing or invalid persisted versions without repair', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    const created = await teacherAgent
      .post(tasksPath)
      .timeout(httpBudget)
      .send({ ...templateInput, status: 'PUBLISHED' })
      .expect(201);
    const { id, version } = await expectTemplate(created.body, 0);
    const path = `${tasksPath}/${id}`;
    const scope = {
      _id: new Types.ObjectId(id),
      createdBy: new Types.ObjectId(teacherId),
    };
    const native = independentDatabase().collection(taskModel.collection.name);
    try {
      for (const update of [
        { $unset: { __v: '' } },
        { $set: { __v: '0' } },
        { $set: { __v: [0] } },
        { $set: { __v: Number.MAX_SAFE_INTEGER + 1 } },
      ]) {
        expect(
          await native.updateOne(scope, update, { timeoutMS: 5000 }),
        ).toMatchObject({
          modifiedCount: 1,
        });
        const before = await rawTask(id);
        expectInternalError(
          await teacherAgent.get(path).timeout(httpBudget).expect(500),
        );
        expectInternalError(
          await teacherAgent
            .get(tasksPath)
            .timeout(httpBudget)
            .query({ knowledgeModule: scopeKnowledgeModule, scope: 'mine' })
            .expect(500),
        );
        for (const action of actions) {
          expectInternalError(
            await writeTemplate(teacherAgent, path, action)
              .send({
                expectedVersion: version,
                ...(action === 'edit' && { title: 'Must not be saved' }),
              })
              .expect(500),
          );
        }
        expect(await rawTask(id)).toEqual(before);
      }
    } finally {
      await native.updateOne(
        scope,
        { $set: { __v: version } },
        { timeoutMS: 5000 },
      );
    }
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

    const taskBody = await expectTemplate(createdTask.body, 0);

    expect(typeof taskBody.id).toBe('string');
    expect(typeof taskBody.title).toBe('string');
    expect(typeof taskBody.status).toBe('string');
    taskId = taskBody.id;
    const templatePath = `/api/learning-tasks/tasks/${taskId}`;
    const editedTask = await teacherAgent
      .patch(templatePath)
      .timeout(httpBudget)
      .send({
        description: 'Implement quicksort with bounded recursion.',
        expectedVersion: taskBody.version,
      })
      .expect(200);
    const edited = await expectTemplate(editedTask.body, taskBody.version + 1);
    expect(editedTask.body).toMatchObject({
      id: taskId,
      status: 'DRAFT',
      description: 'Implement quicksort with bounded recursion.',
    });

    const publishedTask = await teacherAgent
      .post(`${templatePath}/publish`)
      .send({ expectedVersion: edited.version })
      .expect(201);

    const publishedBody = await expectTemplate(
      publishedTask.body,
      edited.version + 1,
    );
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
      .send({ taskId, expectedTaskVersion: publishedBody.version })
      .expect(201);
    const publishedInstance = instance.body as { id: string; version: number };
    classroomTaskId = publishedInstance.id;
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: room.joinCode })
      .expect(201);

    const submissionPayload = {
      expectedClassroomTaskVersion: publishedInstance.version,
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
    const initialVersion = { version: 0, contentRevision: 0 };
    expect(submissionBody).toMatchObject(initialVersion);
    expect(
      await persistedSubmissions.findOne(assignmentScope, {
        signal: AbortSignal.timeout(5000),
      }),
    ).toMatchObject({
      _id: new Types.ObjectId(submissionId),
      classroomTaskId: new Types.ObjectId(classroomTaskId),
      attemptNo: 1,
      __v: 0,
      contentRevision: 0,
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
      items: [{ id: submissionId, ...initialVersion }],
    });
    expect(studentList.body).toMatchObject([
      { id: submissionId, ...initialVersion },
    ]);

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
    for (const detail of [teacherDetailBody, studentDetailBody]) {
      expect(detail).toMatchObject({
        ...initialVersion,
        classroomTaskVersion: publishedInstance.version,
      });
    }

    const invalidFeedbackPayload = {
      source: 'TEACHER',
      severity: 'WARN',
      message: 'Naming could be clearer.',
      tags: ['clarity'],
    };

    const expectedRevision = submissionBody.contentRevision;
    const invalidFeedback = await teacherAgent
      .post(`/api/learning-tasks/submissions/${submissionId}/feedback`)
      .send({ expectedRevision, ...invalidFeedbackPayload })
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
        .send({ expectedRevision, ...feedbackPayload })
        .expect(403);
    }
    await teacherAgent
      .post(feedbackPath)
      .timeout(httpBudget)
      .send({ expectedRevision, ...feedbackPayload, source: 'AI' })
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
      .send({ expectedRevision, ...feedbackPayload })
      .expect(201);

    const feedbackBody = createdFeedback.body as CreatedFeedbackResponse;

    expect(feedbackBody).not.toHaveProperty('type');
    expect(feedbackBody.version).toBe(0);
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
    expect(persistedFeedback).toHaveProperty('__v', feedbackBody.version);
    expect(persistedFeedback).not.toHaveProperty('type');
    expect(persistedFeedback?.message).toBe(feedbackPayload.message);
    expect(persistedFeedback?.tags).toEqual([]);
    expect(persistedFeedback?.createdBy?.toString()).toBe(teacherId);

    const expectedVersion = feedbackBody.version;
    const editPath = `${feedbackPath}/${feedbackId}`;
    const patch = { expectedVersion, message: 'Must not replace feedback' };
    await request(app.getHttpServer()).patch(editPath).send(patch).expect(401);
    await studentAgent.patch(editPath).send(patch).expect(403);
    await otherTeacherAgent.patch(editPath).send(patch).expect(403);
    const unauthorized = await otherTeacherAgent
      .patch(editPath)
      .send({ ...patch, expectedVersion: expectedVersion + 1 })
      .expect(403);
    expect(unauthorized.body).not.toHaveProperty('code');

    const missing = new Types.ObjectId().toHexString();
    const missingFeedback = await teacherAgent
      .patch(`${feedbackPath}/${missing}`)
      .send(patch)
      .expect(404);
    expect(missingFeedback.body).toHaveProperty(
      'message',
      'Feedback not found',
    );
    const missingSubmission = await teacherAgent
      .patch(
        `/api/learning-tasks/submissions/${missing}/feedback/${feedbackId}`,
      )
      .send(patch)
      .expect(404);
    expect(missingSubmission.body).toHaveProperty(
      'message',
      'Submission not found',
    );

    const empty = await teacherAgent
      .patch(editPath)
      .send({ expectedVersion })
      .expect(400);
    expect(empty.body).toHaveProperty(
      'message',
      'At least one feedback field is required',
    );

    await teacherAgent
      .patch(editPath)
      .send({ expectedVersion, message: '' })
      .expect(400);

    const invalidUpdate = await teacherAgent
      .patch(editPath)
      .send({ expectedVersion, tags: ['not-in-vocabulary'] })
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
    const readFeedback = (id: Types.ObjectId) =>
      independent
        .collection(feedbackModel.collection.name)
        .findOne({ _id: id }, { signal: AbortSignal.timeout(5000) });
    const beforeMismatch = await readFeedback(mismatchedFeedback._id);
    await teacherAgent
      .patch(`${feedbackPath}/${mismatchedFeedback._id.toString()}`)
      .send(patch)
      .expect(404);
    expect(await readFeedback(mismatchedFeedback._id)).toEqual(beforeMismatch);

    const sharedMessage = 'Naming and decomposition should be improved.';
    const aiFeedback = await feedbackModel.create({
      submissionId: new Types.ObjectId(submissionId),
      source: FeedbackSource.AI,
      severity: FeedbackSeverity.Error,
      message: sharedMessage,
      tags: ['bug-risk'],
    });
    aiFeedbackId = aiFeedback._id.toString();

    const beforeAi = await readFeedback(aiFeedback._id);
    const aiUpdate = await teacherAgent
      .patch(`${feedbackPath}/${aiFeedbackId}`)
      .send(patch)
      .expect(403);
    expect((aiUpdate.body as InvalidFeedbackTagsResponse).message).toBe(
      'Only teacher feedback can be updated',
    );

    expect(await readFeedback(aiFeedback._id)).toEqual(beforeAi);
    expect(await readFeedback(new Types.ObjectId(feedbackId))).toEqual(
      persistedFeedback,
    );

    const updatedFeedback = await teacherAgent
      .patch(editPath)
      .send({
        expectedVersion,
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
    expect(updatedFeedbackBody.version).toBe(expectedVersion + 1);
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
    for (const item of listArr) {
      expect(item).not.toHaveProperty('type');
      expect(item).not.toHaveProperty('__v');
      if (
        item &&
        typeof item === 'object' &&
        'source' in item &&
        item.source === 'AI'
      ) {
        expect(item).not.toHaveProperty('version');
      }
    }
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
    expect(
      saved.find((item) => item.source === FeedbackSource.Teacher),
    ).toHaveProperty('__v', updatedFeedbackBody.version);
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
      .send({ expectedVersion: publishedBody.version })
      .expect(201);
    const archived = await expectTemplate(
      archivedTask.body,
      publishedBody.version + 1,
    );
    expect(archivedTask.body).toMatchObject({ id: taskId, status: 'ARCHIVED' });
    const blockedDraft = await teacherAgent
      .patch(templatePath)
      .timeout(httpBudget)
      .send({ status: 'DRAFT', expectedVersion: archived.version })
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

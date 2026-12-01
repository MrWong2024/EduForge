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
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, type mongo, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
  FeedbackType,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import { AiFeedbackJob } from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';

jest.setTimeout(90000);

type CreatedTaskResponse = {
  id: string;
  title: string;
  status: string;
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
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    readbackConnection = await openAuthTestConnection();
    await assertReportSnapshotE2eConnections(app, readbackConnection);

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
            await app?.close();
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
    if (classroomId) {
      const id = new Types.ObjectId(classroomId);
      targets.enrollments = {
        collection: app.get<Model<Enrollment>>(getModelToken(Enrollment.name))
          .collection.name,
        filter: { classroomId: id },
      };
      targets.classroom = {
        collection: app.get<Model<Classroom>>(getModelToken(Classroom.name))
          .collection.name,
        filter: { _id: id },
      };
    }
    if (courseId) {
      targets.course = {
        collection: app.get<Model<Course>>(getModelToken(Course.name))
          .collection.name,
        filter: { _id: new Types.ObjectId(courseId) },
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

    const publishedTask = await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({})
      .expect(201);

    const publishedBody = publishedTask.body as PublishedTaskResponse;
    expect(publishedBody.status).toBe('PUBLISHED');
    const course = await teacherAgent
      .post('/api/courses')
      .send({
        code: 'fixture-' + taskId,
        name: 'Synthetic task course',
        term: '2026',
      })
      .expect(201);
    courseId = (course.body as { id: string }).id;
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
    expect(submissionBody.attemptNo).toBe(1);
    submissionId = submissionBody.id;
    expect(submissionBody.aiFeedbackStatus).toBe('NOT_REQUESTED');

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
      type: 'STYLE',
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
      type: 'STYLE',
      severity: 'WARN',
      message: 'Naming could be clearer.',
    };

    const createdFeedback = await teacherAgent
      .post(`/api/learning-tasks/submissions/${submissionId}/feedback`)
      .send({ expectedRevision: 0, ...feedbackPayload })
      .expect(201);

    const feedbackBody = createdFeedback.body as CreatedFeedbackResponse;

    expect(typeof feedbackBody.id).toBe('string');
    expect(typeof feedbackBody.message).toBe('string');
    expect(feedbackBody.createdBy).toBe(teacherId);
    expect(typeof feedbackBody.createdAt).toBe('string');
    expect(typeof feedbackBody.updatedAt).toBe('string');
    feedbackId = feedbackBody.id;

    const persistedFeedback = await feedbackModel
      .findById(feedbackId)
      .lean()
      .exec();
    if (!persistedFeedback) {
      console.log('[e2e] feedback not persisted', {
        id: feedbackId,
        persisted: persistedFeedback,
        collection: feedbackModel.collection.name,
      });
    }
    expect(persistedFeedback).toBeTruthy();
    expect(persistedFeedback?.tags).toEqual(['other']);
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
      type: FeedbackType.Style,
      severity: FeedbackSeverity.Warn,
      message: `Mismatched feedback ${Date.now()}`,
      tags: ['other'],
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
            type: FeedbackType.Style,
            severity: FeedbackSeverity.Warn,
            message: 'Independent LearningTasks E2E cleanup control',
            tags: ['other'],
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

    const aiFeedback = await feedbackModel.create({
      submissionId: new Types.ObjectId(submissionId),
      source: FeedbackSource.AI,
      type: FeedbackType.Bug,
      severity: FeedbackSeverity.Error,
      message: `AI readonly feedback ${Date.now()}`,
      tags: ['logic'],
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
        message: 'Naming and decomposition should be improved.',
        severity: 'ERROR',
        tags: ['readability', 'naming'],
        scoreHint: 72,
        suggestion: '',
      })
      .expect(200);
    const updatedFeedbackBody = updatedFeedback.body as CreatedFeedbackResponse;
    expect(updatedFeedbackBody.id).toBe(feedbackId);
    expect(updatedFeedbackBody.createdBy).toBe(teacherId);
    expect(updatedFeedbackBody.message).toBe(
      'Naming and decomposition should be improved.',
    );
    expect(updatedFeedbackBody.severity).toBe('ERROR');
    expect(updatedFeedbackBody.tags).toEqual(['readability', 'naming']);
    expect(updatedFeedbackBody.scoreHint).toBe(72);
    expect(typeof updatedFeedbackBody.updatedAt).toBe('string');

    const feedbackList = await teacherAgent
      .get(`/api/learning-tasks/submissions/${submissionId}/feedback`)
      .expect(200);

    const list = feedbackList.body as unknown;
    expect(Array.isArray(list)).toBe(true);

    const listArr = list as unknown[];
    expect(listArr.length).toBeGreaterThanOrEqual(1);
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
    expect(statsBody.submissionsCount).toBeGreaterThanOrEqual(1);
    expect(statsBody.distinctStudentsCount).toBeGreaterThanOrEqual(1);
  });
});

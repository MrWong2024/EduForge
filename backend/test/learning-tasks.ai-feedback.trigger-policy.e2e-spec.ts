import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { runConcurrentOperations } from './helpers/run-concurrent-operations';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, mongo, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import { Feedback } from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';

jest.setTimeout(30000);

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
  version: number;
  attemptNo: number;
  contentRevision: number;
  aiFeedbackStatus: string;
  content: { submissionNote: string };
};

type RequestAiFeedbackResponse = {
  submissionId: string;
  jobId: string;
  status: string;
  aiFeedbackStatus: string;
};

type SubmissionListItem = {
  id: string;
  aiFeedbackStatus: string;
};

type SubmissionDetailResponse = {
  id: string;
  version: number;
  aiFeedbackStatus: string;
  aiReview: {
    usage: {
      reservedRequests: number;
      reportedRequests: number;
      totalTokens: number;
    };
  };
  content?: {
    codeText?: string | null;
  };
};

describe('LearningTasks AI Feedback Trigger Policy (e2e)', () => {
  let app: INestApplication<App>;
  let independentConnection: Connection;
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

  let courseId = '';
  let classroomId = '';
  let classroomTaskId = '';
  let expectedClassroomTaskVersion: number;
  let taskId = '';
  let fixtureWritesAllowed = false;
  const submissionIds: string[] = [];
  const teacherId = new Types.ObjectId();
  const studentId = new Types.ObjectId();

  const teacherEmail = `teacher.policy.${Date.now()}@example.com`;
  const studentEmail = `student.policy.${Date.now()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';

  const waitMs = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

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

  const findSubmission = (items: SubmissionListItem[], id: string) =>
    items.find((item) => item.id === id);

  const expectStoredJobAssociation = async (
    jobId: string,
    submissionId: string,
  ) => {
    const reader = independentConnection.db;
    if (!reader) throw new Error('AI feedback independent database required');
    const jobs = await reader
      .collection<AiFeedbackJob & { __v: number }>(
        aiFeedbackJobModel.collection.name,
      )
      .find(
        { submissionId: new Types.ObjectId(submissionId) },
        {
          readPreference: 'primary',
          signal: AbortSignal.timeout(5000),
        },
      )
      .toArray();
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job?.classroomTaskId).toBeInstanceOf(Types.ObjectId);
    expect(job).toMatchObject({
      _id: new Types.ObjectId(jobId),
      classroomTaskId: new Types.ObjectId(classroomTaskId),
      submissionId: new Types.ObjectId(submissionId),
      taskId: new Types.ObjectId(taskId),
      studentId,
      budgetVersion: 1,
      maxAttempts: 3,
      requests: [],
    });
    return job;
  };

  beforeAll(async () => {
    process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';
    process.env.AI_FEEDBACK_DEBUG_ENABLED = 'false';
    process.env.AI_FEEDBACK_AUTO_ON_SUBMIT = 'true';
    process.env.AI_FEEDBACK_AUTO_ON_FIRST_ATTEMPT_ONLY = 'true';

    const moduleFixture: TestingModule = await Test.createTestingModule({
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
    independentConnection = await openAuthTestConnection();
    await assertReportSnapshotE2eConnections(app, independentConnection);
    await app.init();
    app.get(ConfigService).set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);

    teacherAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });
    studentAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });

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

    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.EDUFORGE_DATABASE_PURPOSE).toBe('standard_test');
    expect(userModel.db.name).toBe('eduforge_test');
    userModel.db.set('maxTimeMS', 10000);
    expect(app.get(ConfigService).get('AI_FEEDBACK_PROVIDER')).toBe('stub');
    expect(app.get(ConfigService).get('MAIL_PROVIDER')).toBe('log');
    console.info('Manual request database gate: standard_test / eduforge_test');

    const [teacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    fixtureWritesAllowed = true;
    await userModel.create({
      _id: teacherId,
      email: teacherEmail,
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
    await login(studentAgent, studentEmail, studentPassword);

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `POLICY${Date.now()}`,
        name: 'Trigger Policy',
        term: '2026-Spring',
      })
      .expect(201);
    const courseBody = createdCourse.body as CreatedCourseResponse;
    courseId = courseBody.id;

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Policy-Classroom' })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    classroomId = classroomBody.id;

    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Trigger Policy Task',
        description: 'Validate manual requests on every attempt.',
        knowledgeModule: 'ai-policy',
        status: 'DRAFT',
      })
      .expect(201);
    const taskBody = createdTask.body as CreatedTaskResponse;
    taskId = taskBody.id;

    const publishedTemplate = await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({ expectedVersion: taskBody.version })
      .expect(201);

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

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (!fixtureWritesAllowed) return;
            const writer = userModel.db.db;
            const reader = independentConnection?.db;
            if (!writer || !reader)
              throw new Error('AI feedback scoped cleanup databases required');
            const owned = (...ids: string[]) => ({
              $in: ids.filter(Boolean).map((id) => new Types.ObjectId(id)),
            });
            const submissions = owned(...submissionIds);
            const classrooms = owned(classroomId);
            const enrollments = app.get<Model<Enrollment>>(
              getModelToken(Enrollment.name),
            );
            const accounts = { $in: [teacherId, studentId] };
            await cleanupFixtureRows(
              writer,
              reader,
              {
                feedback: [
                  feedbackModel.collection.name,
                  { submissionId: submissions },
                ],
                jobs: [
                  aiFeedbackJobModel.collection.name,
                  { submissionId: submissions },
                ],
                submissions: [
                  submissionModel.collection.name,
                  { _id: submissions },
                ],
                instances: [
                  classroomTaskModel.collection.name,
                  { _id: owned(classroomTaskId) },
                ],
                tasks: [taskModel.collection.name, { _id: owned(taskId) }],
                enrollments: [
                  enrollments.collection.name,
                  { classroomId: classrooms, userId: studentId },
                ],
                classrooms: [
                  classroomModel.collection.name,
                  { _id: classrooms },
                ],
                courses: [
                  courseModel.collection.name,
                  { _id: owned(courseId) },
                ],
                sessions: [sessionModel.collection.name, { userId: accounts }],
                resets: ['passwordresettokens', { userId: accounts }],
                users: [userModel.collection.name, { _id: accounts }],
              },
              'AI feedback trigger policy',
            );
          },
          closeApp: () => app?.close(),
          closeIndependent: () => independentConnection?.close(),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('never auto-enqueues even with retired flags set, edits the same attempt, and admits teacher and student manual requests', async () => {
    const firstSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion,
        content: {
          codeText: 'function firstAttemptPolicy() { return 1; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const firstBody = firstSubmission.body as CreatedSubmissionResponse;
    submissionIds.push(firstBody.id);
    expect(firstBody.attemptNo).toBe(1);
    expect(firstBody.aiFeedbackStatus).toBe('NOT_REQUESTED');
    expect(firstBody.content.submissionNote).toBe('');

    const secondSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion,
        content: {
          codeText: 'function secondAttemptPolicy() { return 2; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const secondBody = secondSubmission.body as CreatedSubmissionResponse;
    submissionIds.push(secondBody.id);
    expect(secondBody.attemptNo).toBe(2);
    expect(secondBody.aiFeedbackStatus).toBe('NOT_REQUESTED');

    const secondDetailBeforeRequest = await studentAgent
      .get(`/api/learning-tasks/submissions/${secondBody.id}`)
      .expect(200);
    expect(
      (secondDetailBeforeRequest.body as SubmissionDetailResponse)
        .aiFeedbackStatus,
    ).toBe('NOT_REQUESTED');

    const [firstJobCount, secondJobCount] = await Promise.all([
      aiFeedbackJobModel.countDocuments({
        submissionId: new Types.ObjectId(firstBody.id),
      }),
      aiFeedbackJobModel.countDocuments({
        submissionId: new Types.ObjectId(secondBody.id),
      }),
    ]);
    expect(firstJobCount).toBe(0);
    expect(secondJobCount).toBe(0);

    for (const id of [firstBody.id, secondBody.id]) {
      const stored = await submissionModel.collection.findOne({
        _id: new Types.ObjectId(id),
      });
      expect(stored).not.toHaveProperty('reviewStartedAt');
    }
    const editedResponse = await studentAgent
      .patch('/api/learning-tasks/submissions/' + secondBody.id)
      .send({
        expectedVersion: secondBody.version,
        expectedClassroomTaskVersion,
        content: {
          codeText: 'function secondAttemptPolicy() { return 3; }',
          language: 'typescript',
        },
      })
      .expect(200);
    const edited = editedResponse.body as CreatedSubmissionResponse;
    expect(edited.id).toBe(secondBody.id);
    expect(edited.attemptNo).toBe(2);
    expect(edited.contentRevision).toBe(secondBody.contentRevision + 1);
    expect(edited.version).toBe(secondBody.version + 1);
    const requestFirst = (agent: typeof teacherAgent) =>
      agent
        .post(
          `/api/learning-tasks/submissions/${firstBody.id}/ai-feedback/request`,
        )
        .send({ expectedRevision: firstBody.contentRevision })
        .expect(200);
    // Let both real requests reach insert before either can observe a winner.
    const jobs = aiFeedbackJobModel.collection;
    const insert = jobs.insertOne.bind(jobs) as typeof jobs.insertOne;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const duplicates: unknown[] = [];
    const spy = jest
      .spyOn(jobs, 'insertOne')
      .mockImplementation(async (document, options) => {
        if (
          !(document.submissionId instanceof Types.ObjectId) ||
          !document.submissionId.equals(firstBody.id)
        )
          return insert(document, options);
        if (++attempts === 2) release();
        await ready;
        try {
          return await insert(document, options);
        } catch (error) {
          if (error instanceof mongo.MongoServerError && error.code === 11000)
            duplicates.push(error.keyPattern);
          throw error;
        }
      });
    const timeout = setTimeout(release, 5000);
    const [firstRequest, concurrentRequest] = await runConcurrentOperations(
      [() => requestFirst(teacherAgent), () => requestFirst(studentAgent)],
      release,
    ).finally(() => {
      clearTimeout(timeout);
      release();
      spy.mockRestore();
    });
    expect(attempts).toBe(2);
    expect(duplicates).toEqual([{ submissionId: 1 }]);
    const firstRequestBody = firstRequest.body as RequestAiFeedbackResponse;
    expect(typeof firstRequestBody.jobId).toBe('string');
    const firstJob = await expectStoredJobAssociation(
      firstRequestBody.jobId,
      firstBody.id,
    );
    expect(firstRequestBody).toEqual({
      submissionId: firstBody.id,
      jobId: firstJob._id.toHexString(),
      status: 'PENDING',
      aiFeedbackStatus: 'PENDING',
    });
    expect(concurrentRequest.body).toEqual(firstRequestBody);
    expect(firstJob).toMatchObject({ status: 'PENDING', attempts: 0, __v: 0 });
    expect(firstJob.notBefore).toBeInstanceOf(Date);

    const requestResult = await studentAgent
      .post(
        `/api/learning-tasks/submissions/${secondBody.id}/ai-feedback/request`,
      )
      .send({
        expectedRevision: edited.contentRevision,
        reason: 'Need AI feedback for second attempt',
      })
      .expect(200);
    const requestBody = requestResult.body as RequestAiFeedbackResponse;
    expect(requestBody.submissionId).toBe(secondBody.id);
    expect(typeof requestBody.jobId).toBe('string');
    expect(requestBody.status).toBe('PENDING');
    expect(requestBody.aiFeedbackStatus).toBe('PENDING');
    const pending = await expectStoredJobAssociation(
      requestBody.jobId,
      secondBody.id,
    );
    expect(pending).toMatchObject({ status: 'PENDING', attempts: 0, __v: 0 });
    const requestPath = `/api/learning-tasks/submissions/${secondBody.id}/ai-feedback/request`;
    const stale = await teacherAgent
      .post(requestPath)
      .send({ expectedRevision: secondBody.contentRevision })
      .expect(409);
    expect(stale.body).toMatchObject({ code: 'SUBMISSION_REVISION_CONFLICT' });

    const requestAgain = await studentAgent
      .post(
        `/api/learning-tasks/submissions/${secondBody.id}/ai-feedback/request`,
      )
      .send({
        expectedRevision: edited.contentRevision,
        reason: 'Idempotency check',
      })
      .expect(200);
    const requestAgainBody = requestAgain.body as RequestAiFeedbackResponse;
    expect(requestAgainBody.jobId).toBe(requestBody.jobId);
    expect(
      await expectStoredJobAssociation(requestAgainBody.jobId, secondBody.id),
    ).toEqual(pending);

    const secondDetailAfterRequest = await studentAgent
      .get(`/api/learning-tasks/submissions/${secondBody.id}`)
      .expect(200);
    const fixed = secondDetailAfterRequest.body as SubmissionDetailResponse;
    expect(fixed).toMatchObject({
      aiFeedbackStatus: 'PENDING',
      version: edited.version + 1,
      contentRevision: edited.contentRevision,
    });

    const mineAfterRequest = await studentAgent
      .get(`/api/learning-tasks/tasks/${taskId}/submissions/mine`)
      .expect(200);
    const mineAfterRequestItems = mineAfterRequest.body as SubmissionListItem[];
    const secondAfterRequest = findSubmission(
      mineAfterRequestItems,
      secondBody.id,
    );
    expect(secondAfterRequest?.aiFeedbackStatus).toBe('PENDING');
    expect(secondAfterRequest).toMatchObject({
      version: fixed.version,
      contentRevision: edited.contentRevision,
    });

    await studentAgent
      .patch('/api/learning-tasks/submissions/' + secondBody.id)
      .send({
        expectedVersion: fixed.version,
        expectedClassroomTaskVersion,
        content: {
          codeText: 'cannot replace admitted work',
          language: 'typescript',
        },
      })
      .expect(409);
    expect(
      await aiFeedbackJobModel.countDocuments({
        submissionId: new Types.ObjectId(secondBody.id),
      }),
    ).toBe(1);
    expect(
      (await submissionModel.findById(secondBody.id).lean().exec())
        ?.contentRevision,
    ).toBe(edited.contentRevision);
    await teacherAgent
      .post(`/api/learning-tasks/submissions/${firstBody.id}/feedback`)
      .send({
        expectedRevision: firstBody.contentRevision,
        source: 'TEACHER',
        severity: 'INFO',
        message: 'Teacher before processing',
      })
      .expect(201);
    const db = independentConnection.db;
    if (!db) throw new Error('AI feedback independent database required');
    const relatedRecords = () =>
      Promise.all([
        db
          .collection(submissionModel.collection.name)
          .findOne(
            { _id: new Types.ObjectId(secondBody.id) },
            { timeoutMS: 5000 },
          ),
        db
          .collection(taskModel.collection.name)
          .findOne({ _id: new Types.ObjectId(taskId) }, { timeoutMS: 5000 }),
        db
          .collection(classroomTaskModel.collection.name)
          .findOne(
            { _id: new Types.ObjectId(classroomTaskId) },
            { timeoutMS: 5000 },
          ),
        db.collection(feedbackModel.collection.name).findOne(
          {
            submissionId: new Types.ObjectId(firstBody.id),
            source: 'TEACHER',
          },
          { timeoutMS: 5000 },
        ),
      ]);
    const pinned = await relatedRecords();
    expect(pinned[0]).toMatchObject({
      __v: fixed.version,
      contentRevision: edited.contentRevision,
    });
    expect(pinned[0]?.reviewStartedAt).toBeInstanceOf(Date);
    expect(typeof pinned[1]?.__v).toBe('number');
    expect(pinned[2]?.__v).toBe(expectedClassroomTaskVersion);
    expect(pinned[3]).toMatchObject({
      __v: 0,
      message: 'Teacher before processing',
    });
    expect(
      await aiFeedbackJobModel.countDocuments({
        submissionId: {
          $nin: submissionIds.map((id) => new Types.ObjectId(id)),
        },
        status: {
          $in: [
            AiFeedbackJobStatus.Pending,
            AiFeedbackJobStatus.Failed,
            AiFeedbackJobStatus.Running,
          ],
        },
      }),
    ).toBe(0);
    expect(await aiFeedbackProcessor.processOnce(5)).toEqual({
      processed: 2,
      succeeded: 2,
      failed: 0,
      dead: 0,
    });
    expect(
      await expectStoredJobAssociation(firstRequestBody.jobId, firstBody.id),
    ).toMatchObject({
      status: 'SUCCEEDED',
      attempts: 1,
      __v: 3,
    });

    let secondFinalStatus = '';
    for (let index = 0; index < 5; index += 1) {
      const mine = await studentAgent
        .get(`/api/learning-tasks/tasks/${taskId}/submissions/mine`)
        .expect(200);
      const mineItems = mine.body as SubmissionListItem[];
      secondFinalStatus =
        findSubmission(mineItems, secondBody.id)?.aiFeedbackStatus ?? '';
      if (secondFinalStatus === 'SUCCEEDED') {
        break;
      }
      await aiFeedbackProcessor.processOnce(5);
      await waitMs(60);
    }
    expect(secondFinalStatus).toBe('SUCCEEDED');

    const secondDetailAfterProcess = await studentAgent
      .get(`/api/learning-tasks/submissions/${secondBody.id}`)
      .expect(200);
    const detailBody =
      secondDetailAfterProcess.body as SubmissionDetailResponse;
    expect(detailBody.aiFeedbackStatus).toBe('SUCCEEDED');
    expect(detailBody).toMatchObject({
      version: fixed.version,
      contentRevision: edited.contentRevision,
    });
    expect(detailBody.aiReview.usage).toMatchObject({
      reservedRequests: 0,
      reportedRequests: 0,
      totalTokens: 0,
    });
    expect(detailBody.content?.codeText).toContain('secondAttemptPolicy');
    expect(detailBody).not.toHaveProperty('__v');
    expect(detailBody).not.toHaveProperty('jobVersion');
    for (const field of ['version', '__v', 'jobVersion']) {
      expect(detailBody.aiReview).not.toHaveProperty(field);
    }

    const feedbackList = await studentAgent
      .get(`/api/learning-tasks/submissions/${secondBody.id}/feedback`)
      .expect(200);
    const feedbackItems = feedbackList.body as unknown[];
    expect(Array.isArray(feedbackItems)).toBe(true);
    expect(feedbackItems.length).toBeGreaterThanOrEqual(1);
    for (const row of feedbackItems) {
      expect(row).toMatchObject({ source: 'AI' });
      expect(row).not.toHaveProperty('__v');
      expect(row).not.toHaveProperty('version');
      expect(row).not.toHaveProperty('jobVersion');
    }
    const job = await expectStoredJobAssociation(
      requestBody.jobId,
      secondBody.id,
    );
    expect(job).toMatchObject({
      status: 'SUCCEEDED',
      budgetVersion: 1,
      __v: 3,
      attempts: 1,
    });
    expect(job?.requests).toEqual([]);
    const finalRequest = await teacherAgent
      .post(
        '/api/learning-tasks/submissions/' +
          secondBody.id +
          '/ai-feedback/request',
      )
      .send({ expectedRevision: edited.contentRevision })
      .expect(200);
    const finalRequestBody = finalRequest.body as RequestAiFeedbackResponse;
    expect(finalRequestBody).toMatchObject({
      jobId: requestBody.jobId,
      status: 'SUCCEEDED',
    });
    expect(
      await expectStoredJobAssociation(finalRequestBody.jobId, secondBody.id),
    ).toEqual(job);
    expect(await relatedRecords()).toEqual(pinned);
    console.info(
      'Manual chain verified: publish -> submit -> no job/unlocked -> edit same attempt -> manual request -> pinned revision -> same job -> stub feedback/usage',
    );
  });
});

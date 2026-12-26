import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import {
  assertAuthTestWritesConfirmed,
  runAuthTestWrite,
} from './helpers/auth-test-writes';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { isDeepStrictEqual } from 'node:util';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Aggregate, type Connection, Model, type mongo, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import {
  Enrollment,
  EnrollmentStatus,
} from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { EnrollmentService } from '../src/modules/classrooms/enrollments/services/enrollment.service';
import { AiFeedbackMetricsAggregator } from '../src/modules/classrooms/classroom-tasks/services/ai-feedback-metrics-aggregator.service';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import {
  Submission,
  SubmissionStatus,
} from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';

jest.setTimeout(90000);

async function waitFor<T>(operation: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type CreatedCourseResponse = { id: string };
type CreatedClassroomResponse = { id: string; joinCode: string };
type CreatedTaskResponse = { id: string; version: number };
type CreatedClassroomTaskResponse = { id: string; version: number };
type CreatedSubmissionResponse = { id: string };

type WeeklyReportJob = Pick<
  AiFeedbackJob,
  'submissionId' | 'taskId' | 'classroomTaskId' | 'studentId' | 'status'
> & { _id: Types.ObjectId };

type WeeklyReportResponse = {
  window: string;
  generatedAt: string;
  progress: {
    studentsCount: number;
    publishedClassroomTasks: number;
    dueClassroomTasks: number;
    distinctStudentsSubmitted: number;
    submissionRate: number;
    lateSubmissionsCount: number;
    lateStudentsCount: number;
  };
  atRisk: {
    notSubmittedStudentsCount: number;
    sampleStudentIds: string[];
  };
  aiHealth: {
    jobs: {
      total: number;
      succeeded: number;
      failed: number;
      dead: number;
      pending: number;
      running: number;
    };
    successRate: number;
    errors: Array<{ code: string; count: number }>;
  };
  topTags: Array<{ tag: string; count: number }>;
};

describe('Classroom Weekly Report (e2e)', () => {
  let app: INestApplication<App>;
  let moduleFixture: TestingModule | undefined;
  let businessConnection: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let resetTokenModel: Model<PasswordResetToken>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let enrollmentModel: Model<Enrollment>;
  let classroomTaskModel: Model<ClassroomTask>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let feedbackModel: Model<Feedback>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;
  let aiFeedbackProcessor: AiFeedbackProcessor;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;
  let independentConnection: Connection;
  let transactionConnection: Connection;
  let databaseVerified = false;

  let teacherId = '';
  let studentId = '';
  let pendingStudentId = '';
  let removedStudentId = '';

  const stamp = Date.now();
  const teacherEmail = `teacher.weekly.${stamp}@example.com`;
  const studentEmail = `student.weekly.${stamp}@example.com`;
  const removedStudentEmail = `student.weekly.removed.${stamp}@example.com`;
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
    businessConnection = await openAuthTestConnection();
    independentConnection = await openAuthTestConnection();
    const { AppModule } =
      jest.requireActual<typeof import('../src/app.module')>(
        '../src/app.module',
      );
    moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(businessConnection)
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
    await assertReportSnapshotE2eConnections(app, independentConnection);
    transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    resetTokenModel = app.get(getModelToken(PasswordResetToken.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    enrollmentModel = app.get(getModelToken(Enrollment.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    taskModel = app.get(getModelToken(Task.name));
    submissionModel = app.get(getModelToken(Submission.name));
    feedbackModel = app.get(getModelToken(Feedback.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));
    aiFeedbackProcessor = app.get(AiFeedbackProcessor);
    databaseVerified = true;
    await app.init();

    teacherAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });
    studentAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });

    const [teacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    const teacherObjectId = new Types.ObjectId();
    const studentObjectId = new Types.ObjectId();
    const pendingStudentObjectId = new Types.ObjectId();
    const removedStudentObjectId = new Types.ObjectId();
    teacherId = teacherObjectId.toString();
    studentId = studentObjectId.toString();
    pendingStudentId = pendingStudentObjectId.toString();
    removedStudentId = removedStudentObjectId.toString();

    await userModel.create({
      _id: teacherObjectId,
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: studentObjectId,
      email: studentEmail,
      passwordHash: studentHash,
      roles: ['student'],
    });
    await userModel.insertMany([
      {
        _id: pendingStudentObjectId,
        email: `student.weekly.pending.${stamp}@example.com`,
        passwordHash: studentHash,
        roles: ['student'],
      },
      {
        _id: removedStudentObjectId,
        email: removedStudentEmail,
        passwordHash: studentHash,
        roles: ['student'],
      },
    ]);
  });

  afterAll(async () => {
    const cleanup = async () => {
      const db = independentConnection?.db;
      if (databaseVerified && db && teacherId) {
        assertAuthTestWritesConfirmed(db);
        const teacher = new Types.ObjectId(teacherId);
        const users = [teacherId, studentId, pendingStudentId, removedStudentId]
          .filter(Boolean)
          .map((id) => new Types.ObjectId(id));
        const primary = {
          readPreference: 'primary',
          timeoutMS: 3000,
        } as const;
        const classroomScope = { teacherId: teacher };
        const rooms = await db
          .collection<{ _id: Types.ObjectId }>(classroomModel.collection.name)
          .find(classroomScope, { ...primary, projection: { _id: 1 } })
          .toArray();
        const inRooms = {
          classroomId: { $in: rooms.map((room) => room._id) },
        };
        const instances = await db
          .collection<{ _id: Types.ObjectId }>(
            classroomTaskModel.collection.name,
          )
          .find(inRooms, { ...primary, projection: { _id: 1 } })
          .toArray();
        const inInstances = {
          classroomTaskId: { $in: instances.map((instance) => instance._id) },
        };
        const attempts = await db
          .collection<{ _id: Types.ObjectId }>(submissionModel.collection.name)
          .find(inInstances, { ...primary, projection: { _id: 1 } })
          .toArray();
        const inAttempts = {
          submissionId: { $in: attempts.map((attempt) => attempt._id) },
        };
        const targets: [string, mongo.Filter<mongo.Document>][] = [
          [feedbackModel.collection.name, inAttempts],
          [
            aiFeedbackJobModel.collection.name,
            { $or: [inInstances, inAttempts] },
          ],
          [submissionModel.collection.name, inInstances],
          [enrollmentModel.collection.name, inRooms],
          [classroomTaskModel.collection.name, inRooms],
          [taskModel.collection.name, { createdBy: teacher }],
          [classroomModel.collection.name, classroomScope],
          [courseModel.collection.name, { createdBy: teacher }],
          [sessionModel.collection.name, { userId: { $in: users } }],
          [resetTokenModel.collection.name, { userId: { $in: users } }],
          [userModel.collection.name, { _id: { $in: users } }],
        ];
        await runFixtureSteps(
          Object.fromEntries(
            targets.map(([collection, filter]) => [
              `clean ${collection}`,
              async () => {
                await db
                  .collection(collection)
                  .deleteMany(filter, { timeoutMS: 3000 });
                expect(
                  await db
                    .collection(collection)
                    .countDocuments(filter, primary),
                ).toBe(0);
              },
            ]),
          ),
          'serial',
        );
        console.info(
          'Weekly report independent cleanup verified zero owned rows in 11 collections',
        );
      }
    };
    await runFixtureSteps(
      {
        'close application': async () => {
          await (app ? app.close() : moduleFixture?.close());
          if (userModel) expect(userModel.db.readyState).toBe(0);
          if (transactionConnection)
            expect(transactionConnection.readyState).toBe(0);
        },
        'close business connection': () => businessConnection?.close(),
        'clean weekly report fixtures': cleanup,
        'close independent connection': async () => {
          if (independentConnection) {
            await independentConnection.close();
            expect(independentConnection.readyState).toBe(0);
          }
        },
        'restore test environment': () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  const publishFixture = async (name: string, dueAt?: string) => {
    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `WEEKLY${name}${stamp}`,
        name: `Weekly Report ${name} Course`,
        term: '2026-Spring',
      })
      .expect(201);
    const courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: `Weekly Report ${name} Classroom`,
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    const classroomId = classroomBody.id;

    const task = await publishTask(classroomId, name, dueAt);
    return { courseId, classroomId, joinCode: classroomBody.joinCode, ...task };
  };

  const publishTask = async (
    classroomId: string,
    name: string,
    dueAt?: string,
  ) => {
    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: `Weekly Report ${name} Task`,
        description: 'Task for classroom weekly report e2e.',
        knowledgeModule: 'weekly-report',
        status: 'DRAFT',
      })
      .expect(201);
    const taskId = (createdTask.body as CreatedTaskResponse).id;

    const publishedTemplate = await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({
        expectedVersion: (createdTask.body as CreatedTaskResponse).version,
      })
      .expect(201);

    const createdClassroomTask = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .send({
        taskId,
        expectedTaskVersion: (publishedTemplate.body as CreatedTaskResponse)
          .version,
        dueAt,
      })
      .expect(201);
    const { id: classroomTaskId, version } =
      createdClassroomTask.body as CreatedClassroomTaskResponse;
    return { classroomTaskId, taskId, version };
  };

  it('uses a single active roster for weekly progress and carries it into the snapshot', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    const dueAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    const { classroomId, classroomTaskId, taskId, joinCode, version } =
      await publishFixture('ROSTER', dueAt);

    const emptyReport = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: '7d', includeRiskStudentIds: true })
      .expect(200);
    expect(emptyReport.body).toMatchObject({
      topTags: [],
      progress: {
        studentsCount: 0,
        distinctStudentsSubmitted: 0,
        submissionRate: 0,
        lateSubmissionsCount: 0,
        lateStudentsCount: 0,
      },
      atRisk: { notSubmittedStudentsCount: 0, sampleStudentIds: [] },
    });

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode })
      .expect(201);

    const createdSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: version,
        content: {
          codeText: 'function weeklyReportCheck() { return "ok"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionId = (createdSubmission.body as CreatedSubmissionResponse)
      .id;

    const classroomObjectId = new Types.ObjectId(classroomId);
    const removedStudentObjectId = new Types.ObjectId(removedStudentId);
    await enrollmentModel.create({
      classroomId: classroomObjectId,
      userId: pendingStudentId,
      status: EnrollmentStatus.Active,
    });
    const removedStudentAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });
    await login(removedStudentAgent, removedStudentEmail, studentPassword);
    const joined = await removedStudentAgent
      .post('/api/classrooms/join')
      .send({ joinCode })
      .expect(201);
    const classroomTaskPath = `/api/classrooms/${classroomId}/tasks/${classroomTaskId}`;
    const shifted = await teacherAgent
      .patch(classroomTaskPath)
      .send({
        expectedVersion: version,
        dueAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      })
      .expect(200);
    const removedSubmission = await removedStudentAgent
      .post(`${classroomTaskPath}/submissions`)
      .send({
        expectedClassroomTaskVersion: (
          shifted.body as CreatedClassroomTaskResponse
        ).version,
        content: {
          codeText: 'const historicalAttempt = true;',
          language: 'typescript',
        },
      })
      .expect(201);
    const removedSubmissionId = (
      removedSubmission.body as CreatedSubmissionResponse
    ).id;
    await teacherAgent
      .patch(classroomTaskPath)
      .send({
        expectedVersion: (shifted.body as CreatedClassroomTaskResponse).version,
        dueAt,
      })
      .expect(200);
    await teacherAgent
      .post(
        `/api/classrooms/${classroomId}/students/${removedStudentId}/remove`,
      )
      .send({
        expectedVersion: (joined.body as { enrollment: { version: number } })
          .enrollment.version,
      })
      .expect(201);
    expect(
      await enrollmentModel.exists({
        classroomId: classroomObjectId,
        userId: removedStudentObjectId,
        status: EnrollmentStatus.Removed,
      }),
    ).not.toBeNull();
    expect(
      await submissionModel.exists({
        _id: new Types.ObjectId(removedSubmissionId),
        studentId: removedStudentObjectId,
        isLate: true,
      }),
    ).not.toBeNull();

    await teacherAgent
      .post(
        `/api/learning-tasks/submissions/${submissionId}/ai-feedback/request`,
      )
      .send({ expectedRevision: 0 })
      .expect(200);

    const jobs = await aiFeedbackJobModel
      .find({ submissionId: new Types.ObjectId(submissionId) })
      .select('_id submissionId taskId classroomTaskId studentId status')
      .lean<WeeklyReportJob[]>()
      .exec();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].submissionId.toString()).toBe(submissionId);
    expect(jobs[0].taskId.toString()).toBe(taskId);
    expect(jobs[0].classroomTaskId?.toString()).toBe(classroomTaskId);
    expect(jobs[0].studentId.toString()).toBe(studentId);
    expect(jobs[0].status).toBe(AiFeedbackJobStatus.Pending);

    expect(
      await aiFeedbackJobModel
        .exists({
          _id: { $ne: jobs[0]._id },
          status: {
            $in: [
              AiFeedbackJobStatus.Pending,
              AiFeedbackJobStatus.Failed,
              AiFeedbackJobStatus.Running,
            ],
          },
        })
        .maxTimeMS(5000)
        .exec(),
    ).toBeNull();
    const processed = await aiFeedbackProcessor.processOnce(1);
    expect(processed.succeeded).toBe(1);
    const completedJob = await aiFeedbackJobModel
      .findById(jobs[0]._id)
      .select('status -_id')
      .lean<Pick<AiFeedbackJob, 'status'>>()
      .exec();
    expect(completedJob?.status).toBe(AiFeedbackJobStatus.Succeeded);

    const enrollmentService = app.get(EnrollmentService);
    const listActiveStudentIds = jest.spyOn(
      enrollmentService,
      'listActiveStudentIds',
    );
    const countStudents = jest.spyOn(enrollmentService, 'countStudents');
    let body: WeeklyReportResponse;
    try {
      const report = await teacherAgent
        .get(`/api/classrooms/${classroomId}/weekly-report`)
        .query({ window: '7d', includeRiskStudentIds: true })
        .expect(200);
      expect(listActiveStudentIds).toHaveBeenCalledTimes(1);
      const [observedClassroomId, snapshot] =
        listActiveStudentIds.mock.calls[0];
      expect(observedClassroomId).toEqual(classroomObjectId);
      expect(snapshot?.session).toBeDefined();
      expect(countStudents).not.toHaveBeenCalled();
      body = report.body as WeeklyReportResponse;
    } finally {
      listActiveStudentIds.mockRestore();
      countStudents.mockRestore();
    }

    expect(body.window).toBe('7d');
    expect(body.progress).toMatchObject({
      studentsCount: 2,
      publishedClassroomTasks: 1,
      distinctStudentsSubmitted: 1,
      submissionRate: 0.5,
      lateSubmissionsCount: 0,
      lateStudentsCount: 0,
    });
    expect(body.atRisk).toEqual({
      notSubmittedStudentsCount: 1,
      sampleStudentIds: [pendingStudentId],
    });
    expect(
      body.progress.distinctStudentsSubmitted +
        body.atRisk.notSubmittedStudentsCount,
    ).toBe(body.progress.studentsCount);
    expect(body.aiHealth.jobs.total).toBe(1);
    expect(body.aiHealth.jobs.succeeded).toBe(1);
    expect(body.aiHealth.successRate).toBe(1);
    expect(body.topTags).toEqual([]);

    const snapshot = await teacherAgent
      .get(`/api/classrooms/${classroomId}/export/snapshot`)
      .query({ window: '7d', includePerTask: false })
      .expect(200);
    const snapshotSummary = snapshot.body as {
      summary: { progress: WeeklyReportResponse['progress'] };
    };
    expect(snapshotSummary.summary.progress).toEqual(body.progress);

    const defaultWindowReport = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .expect(200);
    const defaultWindowBody = defaultWindowReport.body as WeeklyReportResponse;
    expect(defaultWindowBody.window).toBe('all');

    const allWindowReport = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: 'all' })
      .expect(200);
    const allWindowBody = allWindowReport.body as WeeklyReportResponse;

    expect(defaultWindowBody.progress).toEqual(allWindowBody.progress);
    expect(allWindowBody.atRisk).toEqual({
      notSubmittedStudentsCount: 1,
      sampleStudentIds: [],
    });
    expect(defaultWindowBody.aiHealth.jobs).toEqual(
      allWindowBody.aiHealth.jobs,
    );
  });

  it('includes a submission at the weekly window lower bound and excludes one millisecond before it', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    const hourMs = 60 * 60 * 1000;
    const dueAt = new Date(Date.now() - 2 * hourMs);
    const fixture = await publishFixture('WINDOW', dueAt.toISOString());
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: fixture.joinCode })
      .expect(201);
    const classroomTaskId = new Types.ObjectId(fixture.classroomTaskId);
    await enrollmentModel.create({
      classroomId: new Types.ObjectId(fixture.classroomId),
      userId: new Types.ObjectId(pendingStudentId),
      status: EnrollmentStatus.Active,
    });

    const now = new Date();
    const lowerBound = new Date(now.getTime() - hourMs);
    const boundaryRows = [
      {
        studentId: new Types.ObjectId(pendingStudentId),
        createdAt: new Date(lowerBound.getTime() - 1),
      },
      { studentId: new Types.ObjectId(studentId), createdAt: lowerBound },
    ];
    await submissionModel.create(
      boundaryRows.map(({ studentId, createdAt }) => ({
        studentId,
        classroomTaskId,
        taskId: new Types.ObjectId(fixture.taskId),
        attemptNo: 1,
        submittedAt: createdAt,
        createdAt,
        updatedAt: createdAt,
        isLate: true,
        lateBySeconds: Math.floor(
          (createdAt.getTime() - dueAt.getTime()) / 1000,
        ),
        content: {
          codeText: 'const weeklyBoundary = true;',
          language: 'typescript',
        },
        contentRevision: 0,
        status: SubmissionStatus.Submitted,
      })),
    );
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent weekly report connection');
    const actualRows = await db
      .collection(submissionModel.collection.name)
      .find(
        { classroomTaskId },
        {
          projection: { _id: 0, studentId: 1, createdAt: 1 },
          readPreference: 'primary',
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      )
      .sort({ createdAt: 1 })
      .toArray();
    expect(actualRows).toEqual(boundaryRows);

    jest.useFakeTimers({
      now,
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
      const path = `/api/classrooms/${fixture.classroomId}/weekly-report`;
      const finite = await teacherAgent
        .get(path)
        .query({ window: '1h', includeRiskStudentIds: true })
        .expect(200);
      expect(finite.body).toMatchObject({
        window: '1h',
        generatedAt: now.toISOString(),
        progress: {
          studentsCount: 2,
          publishedClassroomTasks: 1,
          dueClassroomTasks: 1,
          distinctStudentsSubmitted: 1,
          submissionRate: 0.5,
          lateSubmissionsCount: 1,
          lateStudentsCount: 1,
        },
        atRisk: {
          notSubmittedStudentsCount: 1,
          sampleStudentIds: [pendingStudentId],
        },
      });
      const all = await teacherAgent
        .get(path)
        .query({ window: 'all', includeRiskStudentIds: true })
        .expect(200);
      expect(all.body).toMatchObject({
        window: 'all',
        progress: {
          distinctStudentsSubmitted: 2,
          submissionRate: 1,
          lateSubmissionsCount: 2,
          lateStudentsCount: 2,
        },
        atRisk: { notSubmittedStudentsCount: 0, sampleStudentIds: [] },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('uses independent task and AI feedback window boundaries for weekly tags and due counts', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    const now = new Date();
    const lowerBound = new Date(now.getTime() - 60 * 60 * 1000);
    const beforeLowerBound = new Date(lowerBound.getTime() - 1);
    const fixture = await publishFixture('TAGWINDOW', now.toISOString());
    const older = await publishTask(
      fixture.classroomId,
      'TAGOLDER',
      lowerBound.toISOString(),
    );
    await publishTask(
      fixture.classroomId,
      'TAGFUTURE',
      new Date(now.getTime() + 1).toISOString(),
    );
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: fixture.joinCode })
      .expect(201);

    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent weekly report connection');
    const primary = { readPreference: 'primary', timeoutMS: 5000 } as const;
    const taskDates = [
      {
        _id: new Types.ObjectId(older.classroomTaskId),
        createdAt: beforeLowerBound,
      },
      {
        _id: new Types.ObjectId(fixture.classroomTaskId),
        createdAt: lowerBound,
      },
    ];
    const classroomId = new Types.ObjectId(fixture.classroomId);
    const taskScope = {
      classroomId,
      _id: { $in: taskDates.map(({ _id }) => _id) },
    };
    const write = await runAuthTestWrite(
      db,
      {
        update: classroomTaskModel.collection.name,
        updates: taskDates.map(({ _id, createdAt }) => ({
          q: { classroomId, _id },
          u: { $set: { createdAt } },
        })),
      },
      { collection: classroomTaskModel.collection.name, filter: taskScope },
    );
    expect(write).toMatchObject({ n: 2, nModified: 2 });
    const taskDatesRead = await db
      .collection(classroomTaskModel.collection.name)
      .find(taskScope, { ...primary, projection: { createdAt: 1 } })
      .sort({ createdAt: 1 })
      .toArray();
    expect(taskDatesRead).toEqual(taskDates);

    const submit = async ({
      classroomTaskId,
      version,
    }: {
      classroomTaskId: string;
      version: number;
    }) => {
      const response = await studentAgent
        .post(
          `/api/classrooms/${fixture.classroomId}/tasks/${classroomTaskId}/submissions`,
        )
        .send({
          expectedClassroomTaskVersion: version,
          content: {
            codeText: 'const weeklyTags = true;',
            language: 'typescript',
          },
        })
        .expect(201);
      return new Types.ObjectId(
        (response.body as CreatedSubmissionResponse).id,
      );
    };
    const selectedSubmissionId = await submit(fixture);
    const olderTaskSubmissionId = await submit(older);
    type DatedFeedbackFixture = Feedback & { createdAt: Date };
    const uncountedFeedback: DatedFeedbackFixture[] = [
      {
        severity: FeedbackSeverity.Info,
        submissionId: selectedSubmissionId,
        source: FeedbackSource.AI,
        message: 'Empty tags fixture',
        tags: [],
        createdAt: now,
      },
      {
        severity: FeedbackSeverity.Warn,
        submissionId: selectedSubmissionId,
        source: FeedbackSource.Teacher,
        createdBy: new Types.ObjectId(teacherId),
        message: 'Teacher tag fixture',
        tags: ['security'],
        createdAt: now,
      },
    ];
    await feedbackModel.create(uncountedFeedback);

    jest.useFakeTimers({
      now,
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
      const read = async (window: '1h' | 'all') => {
        const response = await teacherAgent
          .get(`/api/classrooms/${fixture.classroomId}/weekly-report`)
          .query({ window })
          .expect(200);
        return response.body as WeeklyReportResponse;
      };
      const empty = await read('1h');
      expect(empty.topTags).toEqual([]);
      expect(empty.progress).toMatchObject({
        publishedClassroomTasks: 2,
        dueClassroomTasks: 1,
      });

      const problem = {
        severity: FeedbackSeverity.Warn,
        source: FeedbackSource.AI,
      };
      const taggedFeedback: DatedFeedbackFixture[] = [
        {
          ...problem,
          submissionId: selectedSubmissionId,
          message:
            'Repeated nested checks make the code hard to follow and maintain.',
          tags: ['maintainability', 'readability'],
          createdAt: beforeLowerBound,
        },
        {
          ...problem,
          submissionId: selectedSubmissionId,
          message: 'Ambiguous grouping hides an incorrect boundary comparison.',
          tags: ['correctness', 'readability'],
          createdAt: lowerBound,
        },
        {
          ...problem,
          submissionId: selectedSubmissionId,
          message: 'Inconsistent indentation obscures the loop body.',
          tags: ['readability', 'style'],
          createdAt: now,
        },
        {
          ...problem,
          submissionId: olderTaskSubmissionId,
          message: 'The required input validation is missing.',
          tags: ['validation'],
          createdAt: now,
        },
      ];
      const [beforeFeedback, atFeedback] =
        await feedbackModel.create(taggedFeedback);
      const feedbackDates = await db
        .collection(feedbackModel.collection.name)
        .find(
          {
            _id: { $in: [beforeFeedback._id, atFeedback._id] },
            submissionId: selectedSubmissionId,
          },
          { ...primary, projection: { _id: 0, createdAt: 1 } },
        )
        .sort({ createdAt: 1 })
        .toArray();
      expect(feedbackDates).toEqual([
        { createdAt: beforeLowerBound },
        { createdAt: lowerBound },
      ]);

      const finite = await read('1h');
      expect(finite.generatedAt).toBe(now.toISOString());
      expect(finite.topTags).toEqual([
        { tag: 'readability', count: 2 },
        { tag: 'correctness', count: 1 },
        { tag: 'style', count: 1 },
      ]);
      const all = await read('all');
      expect(all.progress).toMatchObject({
        publishedClassroomTasks: 3,
        dueClassroomTasks: 2,
      });
      expect(all.topTags).toEqual([
        { tag: 'readability', count: 3 },
        { tag: 'correctness', count: 1 },
        { tag: 'maintainability', count: 1 },
        { tag: 'style', count: 1 },
        { tag: 'validation', count: 1 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('53A keeps the weekly submission, risk roster and Job counts on one read snapshot', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    const fixture = await publishFixture('RACE');
    const joined = await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: fixture.joinCode })
      .expect(201);

    const classroomTaskId = new Types.ObjectId(fixture.classroomTaskId);
    const studentObjectId = new Types.ObjectId(studentId);
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent weekly report connection');
    const primary = { readPreference: 'primary', timeoutMS: 3000 } as const;
    const submissions = db.collection<Submission>(
      submissionModel.collection.name,
    );
    const jobs = db.collection<AiFeedbackJob>(
      aiFeedbackJobModel.collection.name,
    );
    const feedback = db.collection<Feedback>(feedbackModel.collection.name);
    expect(await submissions.countDocuments({ classroomTaskId }, primary)).toBe(
      0,
    );
    expect(await jobs.countDocuments({ classroomTaskId }, primary)).toBe(0);

    const read = async () => {
      const result = await teacherAgent
        .get(`/api/classrooms/${fixture.classroomId}/weekly-report`)
        .query({ window: 'all', includeRiskStudentIds: true })
        .expect(200);
      return result.body as WeeklyReportResponse;
    };
    const counts = (report: WeeklyReportResponse) => ({
      submitted: report.progress.distinctStudentsSubmitted,
      rate: report.progress.submissionRate,
      risk: report.atRisk.notSubmittedStudentsCount,
      sample: report.atRisk.sampleStudentIds,
      jobs: report.aiHealth.jobs.total,
    });
    const empty = {
      submitted: 0,
      rate: 0,
      risk: 1,
      sample: [studentId],
      jobs: 0,
    };
    const before = await read();
    expect(before.progress.studentsCount).toBe(1);
    expect(before.progress.publishedClassroomTasks).toBe(1);
    expect(before.progress.dueClassroomTasks).toBe(0);
    expect(counts(before)).toEqual(empty);

    type ReadObservation = {
      connection: string;
      rows: unknown;
      session: boolean;
    };
    let observe: (observation: ReadObservation) => void = () => undefined;
    const observed = new Promise<ReadObservation>((resolve) => {
      observe = resolve;
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const originalExec = Object.getOwnPropertyDescriptor(
      Aggregate.prototype,
      'exec',
    )?.value as (this: Aggregate<unknown>) => Promise<unknown>;
    const submissionRead = jest
      .spyOn(Aggregate.prototype, 'exec')
      .mockImplementation(async function (this: Aggregate<unknown>) {
        const rows: unknown = await originalExec.call(this);
        const [stage] = this.pipeline();
        const model = this.model();
        if (
          !held &&
          model.modelName === Submission.name &&
          stage &&
          '$match' in stage &&
          isDeepStrictEqual(stage.$match, {
            classroomTaskId: { $in: [classroomTaskId] },
            studentId: { $in: [studentObjectId] },
          })
        ) {
          held = true;
          observe({
            connection:
              model.db === transactionConnection ? 'named' : 'default',
            rows,
            session: Boolean(this.options.session),
          });
          await waitFor(released, 'Timed out releasing weekly submission read');
        }
        return rows;
      });
    const aggregateJobs = jest.spyOn(
      app.get(AiFeedbackMetricsAggregator),
      'aggregateJobsByClassroomTaskIds',
    );
    const pending = read();
    let inFlight: WeeklyReportResponse;
    let barrier: ReadObservation;
    let submissionId: Types.ObjectId;
    let jobId: Types.ObjectId;
    try {
      barrier = await waitFor(
        Promise.race([
          observed,
          pending.then(() => {
            throw new Error('Weekly report returned before submission barrier');
          }),
        ]),
        'Timed out observing the real weekly submission aggregation',
      );
      expect(barrier.rows).toEqual([]);
      expect(aggregateJobs).not.toHaveBeenCalled();
      const created = await studentAgent
        .post(
          `/api/classrooms/${fixture.classroomId}/tasks/${fixture.classroomTaskId}/submissions`,
        )
        .send({
          expectedClassroomTaskVersion: fixture.version,
          content: {
            codeText: 'const weeklyRace = true;',
            language: 'typescript',
          },
        })
        .expect(201);
      submissionId = new Types.ObjectId(
        (created.body as CreatedSubmissionResponse).id,
      );
      await studentAgent
        .post(
          `/api/learning-tasks/submissions/${submissionId.toString()}/ai-feedback/request`,
        )
        .send({ expectedRevision: 0 })
        .expect(200);
      const ownership = {
        classroomTaskId,
        taskId: new Types.ObjectId(fixture.taskId),
        studentId: studentObjectId,
      };
      const ownSubmissions = await submissions
        .find({ classroomTaskId }, primary)
        .toArray();
      const ownJobs = await jobs.find({ classroomTaskId }, primary).toArray();
      expect(ownSubmissions).toHaveLength(1);
      expect(ownSubmissions[0]).toMatchObject({
        _id: submissionId,
        ...ownership,
        contentRevision: 0,
      });
      expect(ownJobs).toHaveLength(1);
      expect(ownJobs[0]).toMatchObject({
        submissionId,
        ...ownership,
        status: AiFeedbackJobStatus.Pending,
      });
      expect(await feedback.countDocuments({ submissionId }, primary)).toBe(0);
      jobId = ownJobs[0]._id;
      release();
      inFlight = await pending;
    } finally {
      release();
      await Promise.allSettled([pending]);
      aggregateJobs.mockRestore();
      submissionRead.mockRestore();
    }

    const next = await read();
    await teacherAgent
      .post(
        `/api/classrooms/${fixture.classroomId}/students/${studentId}/remove`,
      )
      .send({
        expectedVersion: (joined.body as { enrollment: { version: number } })
          .enrollment.version,
      })
      .expect(201);
    const removed = await read();
    console.info('53A weekly report interleave', {
      courseId: fixture.courseId,
      classroomId: fixture.classroomId,
      classroomTaskId: fixture.classroomTaskId,
      studentId,
      submissionId: submissionId.toString(),
      jobId: jobId.toString(),
      independent: { submissions: 1, pendingJobs: 1, aiFeedback: 0 },
      barrier,
      before: counts(before),
      inFlight: counts(inFlight),
      next: counts(next),
      removed: counts(removed),
    });
    expect(counts(inFlight)).toEqual(empty);
    expect(barrier).toEqual({ connection: 'named', rows: [], session: true });
    expect(counts(next)).toEqual({
      submitted: 1,
      rate: 1,
      risk: 0,
      sample: [],
      jobs: 1,
    });
    expect(counts(removed)).toEqual({
      submitted: 0,
      rate: 0,
      risk: 0,
      sample: [],
      jobs: 1,
    });
  });
});

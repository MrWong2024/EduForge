import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, STATES, Types } from 'mongoose';
import { runClassroomTaskTransaction } from '../src/lib/classroom-task-transaction';
import * as bcrypt from 'bcryptjs';
import { configureApp } from '../src/app.setup';
import request from 'supertest';
import { App } from 'supertest/types';
process.env.LEARNING_TASK_SUBMISSION_COOLDOWN_MS = '0';

import { AppModule } from '../src/app.module';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
  FeedbackType,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackJobService } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service';
import { ClassroomTasksService } from '../src/modules/classrooms/classroom-tasks/services/classroom-tasks.service';
import { ClassroomsModule } from '../src/modules/classrooms/classrooms.module';
import { LearningTasksModule } from '../src/modules/learning-tasks/learning-tasks.module';
import type { StudentLearningDashboardService } from '../src/modules/classrooms/services/student-learning-dashboard.service';
import type { SubmissionDetailResponseDto } from '../src/modules/learning-tasks/dto/submission-detail-response.dto';
import type { FeedbackResponseDto } from '../src/modules/learning-tasks/dto/feedback-response.dto';

jest.setTimeout(30000);

type CreatedCourseResponse = { id: string };
type CreatedClassroomResponse = { id: string; joinCode: string };
type CreatedTaskResponse = { id: string };
type CreatedClassroomTaskResponse = { id: string };
type CreatedSubmissionResponse = { id: string; attemptNo: number };
type ClassroomTaskSubmissionListResponse = {
  items: Array<{
    id: string;
    taskId: string;
    classroomTaskId: string;
    student: {
      id: string;
      email: string;
      roles: string[];
      status: string;
      name: string | null;
      studentNo: string | null;
      employeeNo: string | null;
    };
    attemptNo: number;
    submittedAt: string;
    isLate: boolean;
    lateBySeconds: number;
    status: string;
    aiFeedbackStatus: string;
    feedbackCount: number;
  }>;
  total: number;
  page: number;
  limit: number;
};
type SubmissionDetailResponse = {
  id: string;
  taskId: string;
  classroomTaskId: string | null;
  studentId: string;
  studentName: string | null;
  taskTitle: string | null;
  language: string;
  content: {
    language: string;
    codeText: string;
  };
  submittedAt: string;
  attemptNo: number;
  isLate: boolean;
  lateBySeconds: number;
  aiFeedbackStatus: string;
};

type ReadObservation = {
  submissionId: string;
  job: string | null;
  count: number;
  fields?: Record<string, unknown>;
};

type AiReadSurface =
  | 'submissions'
  | 'trajectory'
  | 'trajectory without attempts'
  | 'my-task-detail'
  | 'dashboard'
  | 'with-feedback';

type FeedbackGateMethod =
  | 'getFeedbackCountsBySubmissionIds'
  | 'getFeedbackStatsBySubmissionIds'
  | 'getCompletionFeedbacksBySubmissionId';

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

describe('Classroom Task Submissions List (e2e)', () => {
  let app: INestApplication<App>;
  let businessConnection: Connection | undefined;
  let independentConnection: Connection;
  let databaseVerified = false;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let classroomTaskModel: Model<ClassroomTask>;
  let enrollmentModel: Model<Enrollment>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let feedbackModel: Model<Feedback>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;

  let ownerTeacherAgent: ReturnType<typeof request.agent>;
  let otherTeacherAgent: ReturnType<typeof request.agent>;
  let studentAAgent: ReturnType<typeof request.agent>;
  let studentBAgent: ReturnType<typeof request.agent>;

  let courseId = '';
  let classroomAId = '';
  let classroomBId = '';
  let classroomTaskAId = '';
  let classroomTaskBId = '';
  let taskId = '';
  let submissionAId = '';
  let submissionAInClassBId = '';
  let submissionBId = '';
  let submissionASecondId = '';
  let submissionAThirdId = '';
  let studentAId = '';
  const createdUserIds: string[] = [];
  const interleavedSubmissionIds: string[] = [];

  const ownerTeacherObjectId = new Types.ObjectId();
  const ownerTeacherEmail = `teacher.sub.list.owner.${Date.now()}@example.com`;
  const otherTeacherEmail = `teacher.sub.list.other.${Date.now()}@example.com`;
  const studentAEmail = `student.sub.list.a.${Date.now()}@example.com`;
  const studentBEmail = `student.sub.list.b.${Date.now()}@example.com`;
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
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(businessConnection)
      .compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await assertReportSnapshotE2eConnections(app, independentConnection);
    databaseVerified = true;
    await app.init();

    ownerTeacherAgent = request.agent(app.getHttpServer());
    otherTeacherAgent = request.agent(app.getHttpServer());
    studentAAgent = request.agent(app.getHttpServer());
    studentBAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    enrollmentModel = app.get(getModelToken(Enrollment.name));
    taskModel = app.get(getModelToken(Task.name));
    submissionModel = app.get(getModelToken(Submission.name));
    feedbackModel = app.get(getModelToken(Feedback.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));

    const [ownerTeacherHash, otherTeacherHash, studentAHash, studentBHash] =
      await Promise.all([
        bcrypt.hash(teacherPassword, 10),
        bcrypt.hash(teacherPassword, 10),
        bcrypt.hash(studentPassword, 10),
        bcrypt.hash(studentPassword, 10),
      ]);

    const otherTeacherObjectId = new Types.ObjectId();
    const studentAObjectId = new Types.ObjectId();
    const studentBObjectId = new Types.ObjectId();
    studentAId = studentAObjectId.toString();
    createdUserIds.push(
      ownerTeacherObjectId.toString(),
      otherTeacherObjectId.toString(),
      studentAId,
      studentBObjectId.toString(),
    );

    await userModel.create({
      _id: ownerTeacherObjectId,
      email: ownerTeacherEmail,
      passwordHash: ownerTeacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: otherTeacherObjectId,
      email: otherTeacherEmail,
      passwordHash: otherTeacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: studentAObjectId,
      email: studentAEmail,
      passwordHash: studentAHash,
      roles: ['student'],
      name: 'Student Alpha',
      studentNo: 'A0001',
    });
    await userModel.create({
      _id: studentBObjectId,
      email: studentBEmail,
      passwordHash: studentBHash,
      roles: ['student'],
      name: 'Student Beta',
      studentNo: 'B0001',
    });

    await login(ownerTeacherAgent, ownerTeacherEmail, teacherPassword);
    await login(otherTeacherAgent, otherTeacherEmail, teacherPassword);
    await login(studentAAgent, studentAEmail, studentPassword);
    await login(studentBAgent, studentBEmail, studentPassword);

    const createdCourse = await ownerTeacherAgent
      .post('/api/courses')
      .send({
        code: `SUBLIST${Date.now()}`,
        name: 'Submission List Course',
        term: '2026-Spring',
      })
      .expect(201);
    courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createdClassroomA = await ownerTeacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Submission List Classroom A' })
      .expect(201);
    const classroomABody = createdClassroomA.body as CreatedClassroomResponse;
    classroomAId = classroomABody.id;

    const createdClassroomB = await ownerTeacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Submission List Classroom B' })
      .expect(201);
    const classroomBBody = createdClassroomB.body as CreatedClassroomResponse;
    classroomBId = classroomBBody.id;

    const createdTask = await ownerTeacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Shared Submission Task',
        description: 'A shared task for classroomTaskId isolation.',
        knowledgeModule: 'isolation',
        status: 'DRAFT',
      })
      .expect(201);
    taskId = (createdTask.body as CreatedTaskResponse).id;

    await ownerTeacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({})
      .expect(201);

    const createdClassroomTaskA = await ownerTeacherAgent
      .post(`/api/classrooms/${classroomAId}/tasks`)
      .send({ taskId })
      .expect(201);
    classroomTaskAId = (
      createdClassroomTaskA.body as CreatedClassroomTaskResponse
    ).id;

    const createdClassroomTaskB = await ownerTeacherAgent
      .post(`/api/classrooms/${classroomBId}/tasks`)
      .send({ taskId })
      .expect(201);
    classroomTaskBId = (
      createdClassroomTaskB.body as CreatedClassroomTaskResponse
    ).id;

    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomABody.joinCode })
      .expect(201);
    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBBody.joinCode })
      .expect(201);
    await studentBAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBBody.joinCode })
      .expect(201);

    const createdSubmissionA = await studentAAgent
      .post(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function classA() { return "A"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionABody =
      createdSubmissionA.body as CreatedSubmissionResponse;
    submissionAId = submissionABody.id;
    expect(submissionABody.attemptNo).toBe(1);

    const createdSubmissionAInClassB = await studentAAgent
      .post(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function classBByStudentA() { return "AB"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionAInClassBBody =
      createdSubmissionAInClassB.body as CreatedSubmissionResponse;
    submissionAInClassBId = submissionAInClassBBody.id;
    expect(submissionAInClassBBody.attemptNo).toBe(1);

    const createdSubmissionB = await studentBAgent
      .post(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function classB() { return "B"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionBBody =
      createdSubmissionB.body as CreatedSubmissionResponse;
    submissionBId = submissionBBody.id;
    expect(submissionBBody.attemptNo).toBe(1);
  });

  const cleanupOwnedFixtures = async () => {
    await assertAuthTestConnection(independentConnection);
    const reader = independentConnection.db;
    const writer = userModel.db.db;
    if (!writer || !reader)
      throw new Error('Missing scoped submission cleanup databases');
    const owned = (...ids: string[]) => ({
      $in: ids.filter(Boolean).map((id) => new Types.ObjectId(id)),
    });
    const users = owned(...createdUserIds);
    const classes = owned(classroomAId, classroomBId);
    const instances = owned(classroomTaskAId, classroomTaskBId);
    const ownedSubmissions = await reader
      .collection(submissionModel.collection.name)
      .find(
        { studentId: users },
        {
          projection: { _id: 1 },
          readPreference: 'primary',
          signal: AbortSignal.timeout(5000),
        },
      )
      .toArray();
    const submissions = owned(
      submissionAId,
      submissionAInClassBId,
      submissionBId,
      submissionASecondId,
      submissionAThirdId,
      ...interleavedSubmissionIds,
      ...ownedSubmissions.map(({ _id }) => _id.toHexString()),
    );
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
        submissions: [submissionModel.collection.name, { studentId: users }],
        instances: [classroomTaskModel.collection.name, { _id: instances }],
        enrollments: [
          enrollmentModel.collection.name,
          { classroomId: classes },
        ],
        classrooms: [classroomModel.collection.name, { _id: classes }],
        tasks: [taskModel.collection.name, { _id: owned(taskId) }],
        courses: [courseModel.collection.name, { _id: owned(courseId) }],
        sessions: [sessionModel.collection.name, { userId: users }],
        resets: ['passwordresettokens', { userId: users }],
        users: [userModel.collection.name, { _id: users }],
      },
      'Submission read independent business/auth cleanup',
    );
  };

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (databaseVerified) await cleanupOwnedFixtures();
          },
          closeApp: async () => {
            try {
              await app?.close();
            } finally {
              if (
                businessConnection &&
                businessConnection.readyState !== STATES.disconnected
              ) {
                await businessConnection.close();
              }
            }
          },
          closeIndependent: () => independentConnection?.close(),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('owner teacher lists submissions by classroomTaskId only (no cross-class taskId mix)', async () => {
    const response = await ownerTeacherAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .query({ page: 1, limit: 20 })
      .expect(200);
    const body = response.body as ClassroomTaskSubmissionListResponse;

    expect(body.total).toBe(1);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.items.length).toBe(1);

    const item = body.items[0];
    expect(item.id).toBe(submissionAId);
    expect(item.taskId).toBe(taskId);
    expect(item.classroomTaskId).toBe(classroomTaskAId);
    expect(item.classroomTaskId).not.toBe(classroomTaskBId);
    expect(item.id).not.toBe(submissionBId);

    expect(item.student.id).toBe(studentAId);
    expect(item.student.email).toBe(studentAEmail);
    expect(item.student.roles).toEqual(expect.arrayContaining(['student']));
    expect(item.student.name).toBe('Student Alpha');
    expect(item.student.studentNo).toBe('A0001');

    expect(item.attemptNo).toBe(1);
    expect(typeof item.submittedAt).toBe('string');
    expect(typeof item.isLate).toBe('boolean');
    expect(typeof item.lateBySeconds).toBe('number');
    expect(item.status).toBe('SUBMITTED');
    expect(item.aiFeedbackStatus).toBe('NOT_REQUESTED');
    expect(item.feedbackCount).toBe(0);

    expect(item).not.toHaveProperty('passwordHash');
    expect(item).not.toHaveProperty('content');
    expect(item).not.toHaveProperty('content.codeText');
  });

  it('keeps attemptNo isolated by classroomTask for same student under shared taskId', async () => {
    const response = await ownerTeacherAgent
      .get(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/submissions`,
      )
      .query({ page: 1, limit: 20 })
      .expect(200);
    const body = response.body as ClassroomTaskSubmissionListResponse;
    expect(body.total).toBe(2);

    const itemsById = new Map(body.items.map((item) => [item.id, item]));
    expect(itemsById.get(submissionAInClassBId)?.attemptNo).toBe(1);
    expect(itemsById.get(submissionBId)?.attemptNo).toBe(1);
  });

  it('uses persisted first-submission facts for the list and validates only projected facts for the trajectory', async () => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent submission database');
    const collection = db.collection(submissionModel.collection.name);
    const scope = {
      _id: new Types.ObjectId(submissionAId),
      classroomTaskId: new Types.ObjectId(classroomTaskAId),
    };
    const stored = await collection.findOne(scope, { maxTimeMS: 5000 });
    if (!stored) throw new Error('Missing owned submission fixture');
    const instanceUrl = `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}`;
    const listUrl = instanceUrl + '/submissions';
    const trajectoryUrl = instanceUrl + '/learning-trajectory';
    const epoch = new Date(0);
    try {
      expect(
        await collection.updateOne(
          scope,
          { $set: { submittedAt: epoch } },
          { timeoutMS: 5000 },
        ),
      ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
      const list = await ownerTeacherAgent.get(listUrl).expect(200);
      expect(
        (list.body as ClassroomTaskSubmissionListResponse).items,
      ).toContainEqual(
        expect.objectContaining({
          id: submissionAId,
          submittedAt: '1970-01-01T00:00:00.000Z',
          isLate: false,
          lateBySeconds: 0,
        }),
      );

      await collection.updateOne(
        scope,
        { $unset: { submittedAt: '' } },
        { timeoutMS: 5000 },
      );
      const invalidDate = await ownerTeacherAgent.get(listUrl).expect(500);
      expect(invalidDate.body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
      await ownerTeacherAgent
        .get(trajectoryUrl)
        .query({ window: 'all', includeAttempts: true })
        .expect(200);

      await collection.updateOne(
        scope,
        { $set: { submittedAt: epoch, isLate: false, lateBySeconds: 1 } },
        { timeoutMS: 5000 },
      );
      const badPair = await collection.findOne(scope, { maxTimeMS: 5000 });
      for (const response of [
        await ownerTeacherAgent.get(listUrl).expect(500),
        await ownerTeacherAgent
          .get(trajectoryUrl)
          .query({ window: 'all', includeAttempts: true })
          .expect(500),
      ]) {
        expect(response.body).toMatchObject({
          statusCode: 500,
          message: 'Internal server error',
        });
        expect(response.body).not.toHaveProperty('code');
      }
      await ownerTeacherAgent
        .get(trajectoryUrl)
        .query({ window: 'all', includeAttempts: false })
        .expect(200);
      await otherTeacherAgent.get(listUrl).expect(404);
      expect(await collection.findOne(scope, { maxTimeMS: 5000 })).toEqual(
        badPair,
      );
    } finally {
      await collection.replaceOne(scope, stored, { timeoutMS: 5000 });
    }
  });

  it('rejects a missing historical attempt number across authorized projections without demanding source in the compact list', async () => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent submission database');
    const submissions = db.collection(submissionModel.collection.name);
    const scope = {
      _id: new Types.ObjectId(submissionAInClassBId),
      classroomTaskId: new Types.ObjectId(classroomTaskBId),
      studentId: new Types.ObjectId(studentAId),
    };
    const options = { timeoutMS: 5000 };
    const original = await submissions.findOne(scope, options);
    if (!original) throw new Error('Missing owned historical submission');

    const instanceUrl = `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}`;
    const listUrl = instanceUrl + '/submissions';
    const second = await studentAAgent
      .post(listUrl)
      .send({ content: { codeText: 'return 2;', language: 'unknown' } })
      .expect(201);
    const latest = second.body as CreatedSubmissionResponse;
    interleavedSubmissionIds.push(latest.id);
    expect(latest.attemptNo).toBe(2);

    try {
      expect(
        await submissions.updateOne(
          scope,
          { $unset: { 'content.codeText': '' } },
          options,
        ),
      ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
      const list = await ownerTeacherAgent.get(listUrl).expect(200);
      const row = (list.body as ClassroomTaskSubmissionListResponse).items.find(
        (item) => item.id === submissionAInClassBId,
      );
      expect(row?.attemptNo).toBe(1);
      expect(row).not.toHaveProperty('content');

      expect(
        await submissions.updateOne(
          scope,
          { $unset: { attemptNo: '' } },
          options,
        ),
      ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
      const corrupted = await submissions.findOne(scope, options);
      expect(corrupted).not.toHaveProperty('attemptNo');
      for (const [agent, path] of [
        [ownerTeacherAgent, listUrl],
        [
          ownerTeacherAgent,
          instanceUrl + '/learning-trajectory?window=all&includeAttempts=false',
        ],
        [ownerTeacherAgent, instanceUrl + '/review-pack?window=all'],
        [studentAAgent, instanceUrl + '/my-task-detail'],
        [studentAAgent, '/api/classrooms/mine/dashboard'],
      ] as const) {
        const response = await agent
          .get(path)
          .timeout({ response: 9000, deadline: 12000 })
          .expect(500);
        expect(response.body).toMatchObject({
          statusCode: 500,
          message: 'Internal server error',
        });
        expect(response.body).not.toHaveProperty('code');
      }
      await otherTeacherAgent.get(listUrl).expect(404);
      expect(await submissions.findOne(scope, options)).toEqual(corrupted);
    } finally {
      await submissions.replaceOne(scope, original, options);
    }
  });

  it('returns feedbackCount for submissions with and without feedback', async () => {
    const createdSubmission = await studentAAgent
      .post(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function classASecondAttempt() { return "A2"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const secondSubmissionBody =
      createdSubmission.body as CreatedSubmissionResponse;
    submissionASecondId = secondSubmissionBody.id;
    expect(secondSubmissionBody.attemptNo).toBe(2);

    await feedbackModel.insertMany([
      {
        submissionId: new Types.ObjectId(submissionAId),
        source: FeedbackSource.Teacher,
        createdBy: ownerTeacherObjectId,
        type: FeedbackType.Style,
        severity: FeedbackSeverity.Info,
        message: `Teacher feedback ${Date.now()}`,
      },
      {
        submissionId: new Types.ObjectId(submissionAId),
        source: FeedbackSource.AI,
        type: FeedbackType.Other,
        severity: FeedbackSeverity.Warn,
        message: `AI feedback ${Date.now()}`,
      },
    ]);

    const response = await ownerTeacherAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .query({ page: 1, limit: 20 })
      .expect(200);
    const body = response.body as ClassroomTaskSubmissionListResponse;
    const itemsById = new Map(body.items.map((item) => [item.id, item]));
    const withFeedback = itemsById.get(submissionAId);
    const withoutFeedback = itemsById.get(submissionASecondId);

    expect(withFeedback).toBeDefined();
    expect(withFeedback?.feedbackCount).toBeGreaterThan(0);
    expect(withoutFeedback).toBeDefined();
    expect(withoutFeedback?.feedbackCount).toBe(0);
  });

  it('increments attemptNo continuously within same classroomTask', async () => {
    const createdSubmission = await studentAAgent
      .post(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function classAThirdAttempt() { return "A3"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const thirdSubmissionBody =
      createdSubmission.body as CreatedSubmissionResponse;
    submissionAThirdId = thirdSubmissionBody.id;
    expect(thirdSubmissionBody.attemptNo).toBe(3);
  });

  it('non-owner teacher cannot access and gets 404', async () => {
    await otherTeacherAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .query({ page: 1, limit: 20 })
      .expect(404);
  });

  it('non-teacher cannot access and gets 403', async () => {
    await studentAAgent
      .get(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .query({ page: 1, limit: 20 })
      .expect(403);
  });

  it('submission detail: classroom owner teacher can read and sees codeText + NOT_REQUESTED', async () => {
    const response = await ownerTeacherAgent
      .get(`/api/learning-tasks/submissions/${submissionAId}`)
      .expect(200);
    const body = response.body as SubmissionDetailResponse;

    expect(body.id).toBe(submissionAId);
    expect(body.taskId).toBe(taskId);
    expect(body.classroomTaskId).toBe(classroomTaskAId);
    expect(body.studentId).toBe(studentAId);
    expect(body.studentName).toBe('Student Alpha');
    expect(body.taskTitle).toBe('Shared Submission Task');
    expect(body.language).toBe('typescript');
    expect(body.content.language).toBe('typescript');
    expect(body.content.codeText).toBe('function classA() { return "A"; }');
    expect(typeof body.submittedAt).toBe('string');
    expect(body.attemptNo).toBe(1);
    expect(typeof body.isLate).toBe('boolean');
    expect(typeof body.lateBySeconds).toBe('number');
    expect(body.aiFeedbackStatus).toBe('NOT_REQUESTED');
    expect(body).not.toHaveProperty('passwordHash');
    expect(body).not.toHaveProperty('feedback');
    expect(body).not.toHaveProperty('feedbackItems');
  });

  it('submission detail: owner student can read own submission', async () => {
    const response = await studentAAgent
      .get(`/api/learning-tasks/submissions/${submissionAId}`)
      .expect(200);
    const body = response.body as SubmissionDetailResponse;

    expect(body.id).toBe(submissionAId);
    expect(body.studentId).toBe(studentAId);
    expect(body.content.codeText).toBe('function classA() { return "A"; }');
  });

  it('submission detail: non-owner teacher gets 403', async () => {
    await otherTeacherAgent
      .get(`/api/learning-tasks/submissions/${submissionAId}`)
      .expect(403);
  });

  it('submission detail: non-owner student gets 403', async () => {
    await studentBAgent
      .get(`/api/learning-tasks/submissions/${submissionAId}`)
      .expect(403);
  });

  it('submission detail: missing submission gets 404', async () => {
    await ownerTeacherAgent
      .get(`/api/learning-tasks/submissions/${new Types.ObjectId().toString()}`)
      .expect(404);
  });

  const readAiSurface = async (
    surface: AiReadSurface,
    submissionId: string,
  ): Promise<ReadObservation> => {
    const classroomPath = `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}`;
    const read = (agent: ReturnType<typeof request.agent>, path: string) =>
      agent.get(path).timeout({ response: 9000, deadline: 12000 }).expect(200);
    if (surface === 'submissions') {
      const result = await read(
        ownerTeacherAgent,
        `${classroomPath}/submissions`,
      );
      const row = (
        result.body as ClassroomTaskSubmissionListResponse
      ).items.find((item) => item.id === submissionId);
      if (!row) throw new Error('Missing list row');
      return {
        submissionId: row.id,
        job: row.aiFeedbackStatus,
        count: row.feedbackCount,
      };
    }
    if (surface === 'trajectory' || surface === 'trajectory without attempts') {
      const show = surface === 'trajectory';
      const result = await read(
        ownerTeacherAgent,
        `${classroomPath}/learning-trajectory?includeAttempts=${show}`,
      );
      const body = result.body as Awaited<
        ReturnType<ClassroomTasksService['getLearningTrajectory']>
      >;
      const row = body.items.find((item) => item.studentId === studentAId);
      if (!row) throw new Error('Missing trajectory row');
      const attempt = row.attempts.find(
        (item) => item.submissionId === submissionId,
      );
      if (show && !attempt) throw new Error('Missing trajectory attempt');
      return {
        submissionId: attempt?.submissionId ?? submissionId,
        job: row.latestAiFeedbackStatus,
        count: row.trend.errorCountLatest ?? 0,
        fields: show
          ? {
              attemptJob: attempt?.aiFeedbackStatus,
              feedbackCount: attempt?.feedbackCount,
              aiSummary: attempt?.feedbackSummary.totalItems,
              trendErrors: row.trend.errorCountLatest,
            }
          : { attempts: row.attempts, trendErrors: row.trend.errorCountLatest },
      };
    }
    if (surface === 'my-task-detail') {
      const result = await read(
        studentAAgent,
        `${classroomPath}/my-task-detail?includeFeedbackItems=true&feedbackLimit=1`,
      );
      const body = result.body as Awaited<
        ReturnType<ClassroomTasksService['getMyTaskDetail']>
      >;
      const { latest, completionStatus } = body;
      const row = body.submissions.find((item) => item.id === submissionId);
      if (!latest || !row) throw new Error('Missing student detail/latest row');
      expect(latest.submissionId).toBe(row.id);
      expect(latest.feedbackSummary).toEqual(row.feedbackSummary);
      expect(completionStatus.latestSubmissionId).toBe(row.id);
      return {
        submissionId: row.id,
        job: latest.aiFeedbackStatus,
        count: completionStatus.aiFeedbackCount,
        fields: {
          attemptJob: row.aiFeedbackStatus,
          summary: row.feedbackSummary.totalItems,
          preview: row.feedbackItems?.length,
          completion: completionStatus.status,
        },
      };
    }
    if (surface === 'dashboard') {
      const result = await read(
        studentAAgent,
        '/api/classrooms/mine/dashboard',
      );
      const body = result.body as Awaited<
        ReturnType<StudentLearningDashboardService['getMyLearningDashboard']>
      >;
      const row = body.items
        .find(({ classroom }) => classroom.id === classroomAId)
        ?.tasks.find((item) => item.classroomTaskId === classroomTaskAId);
      if (!row?.myLatestSubmission)
        throw new Error('Missing dashboard latest row');
      expect(row.completionStatus.latestSubmissionId).toBe(
        row.myLatestSubmission.submissionId,
      );
      return {
        submissionId: row.myLatestSubmission.submissionId,
        job: row.myLatestSubmission.aiFeedbackStatus,
        count: row.completionStatus.aiFeedbackCount,
        fields: { completion: row.completionStatus.status },
      };
    }
    const result = await read(
      studentAAgent,
      `/api/learning-tasks/submissions/${submissionId}/with-feedback`,
    );
    const { detail, feedback } = result.body as {
      detail: SubmissionDetailResponseDto;
      feedback: FeedbackResponseDto[];
    };
    return {
      submissionId: detail.id,
      job: detail.aiFeedbackStatus,
      count: feedback.length,
      fields: {
        revision: detail.contentRevision,
        editing: detail.editing,
        aiReview: detail.aiReview,
        feedback: feedback.map(({ id, submissionId, source, severity }) => ({
          id,
          submissionId,
          source,
          severity,
        })),
      },
    };
  };

  const classroomFeedbackGates: Partial<
    Record<AiReadSurface, FeedbackGateMethod>
  > = {
    submissions: 'getFeedbackCountsBySubmissionIds',
    trajectory: 'getFeedbackStatsBySubmissionIds',
    'trajectory without attempts': 'getFeedbackStatsBySubmissionIds',
    'my-task-detail': 'getCompletionFeedbacksBySubmissionId',
  };

  const readSurfaces: AiReadSurface[] = [
    'submissions',
    'trajectory',
    'trajectory without attempts',
    'my-task-detail',
    'dashboard',
    'with-feedback',
  ];

  it.each(readSurfaces)(
    '50 %s reads Job and feedback at one time',
    async (surface) => {
      const create = await studentAAgent
        .post(
          `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
        )
        .send({
          content: {
            language: 'typescript',
            codeText: 'function race() { return 50; }',
          },
        })
        .timeout({ response: 5000, deadline: 8000 })
        .expect(201);
      const { id, contentRevision } = create.body as {
        id: string;
        contentRevision: number;
      };
      interleavedSubmissionIds.push(id);
      const submissionId = new Types.ObjectId(id);
      const detailPath = `/api/learning-tasks/submissions/${id}`;
      const jobRequest = await studentAAgent
        .post(`${detailPath}/ai-feedback/request`)
        .send({ expectedRevision: contentRevision })
        .timeout({ response: 5000, deadline: 8000 })
        .expect(200);
      const jobId = new Types.ObjectId(
        (jobRequest.body as { jobId: string }).jobId,
      );
      const db = independentConnection.db;
      if (!db) throw new Error('Missing independent submission database');
      const jobs = db.collection<AiFeedbackJob>(
        aiFeedbackJobModel.collection.name,
      );
      const feedback = db.collection<Feedback>(feedbackModel.collection.name);
      const lockOwner = 'submission-ai-read-snapshot';
      const claim = {
        _id: jobId,
        submissionId,
        status: AiFeedbackJobStatus.Running,
        attempts: 1,
        lockOwner,
      };
      const claimed = await jobs.updateOne(
        {
          _id: jobId,
          submissionId,
          status: AiFeedbackJobStatus.Pending,
          attempts: 0,
        },
        {
          $set: {
            status: claim.status,
            attempts: claim.attempts,
            lockOwner,
            lockedAt: new Date(),
          },
        },
        { maxTimeMS: 5000 },
      );
      expect(claimed.modifiedCount).toBe(1);
      const readStored = async () => {
        const rows = await jobs
          .find({ submissionId }, { maxTimeMS: 5000 })
          .toArray();
        expect(rows).toHaveLength(1);
        expect(rows[0]._id).toEqual(jobId);
        const items = await feedback
          .find({ submissionId }, { maxTimeMS: 5000 })
          .toArray();
        return {
          job: rows[0].status,
          feedback: items.map((row) => ({
            id: row._id.toString(),
            submissionId: row.submissionId.toString(),
            source: row.source,
            severity: row.severity,
          })),
        };
      };
      const beforeStored = await readStored();
      expect(beforeStored).toEqual({ job: 'RUNNING', feedback: [] });
      const before = await readAiSurface(surface, id);
      expect(before).toMatchObject({
        submissionId: id,
        job: 'RUNNING',
        count: 0,
      });

      const jobRead = latch();
      const resume = latch();
      const jobService = app
        .select(
          surface === 'with-feedback' ? LearningTasksModule : ClassroomsModule,
        )
        .get<AiFeedbackJobService>(AiFeedbackJobService, { strict: true });
      const statusMap = jobService.getStatusMapBySubmissionIds.bind(
        jobService,
      ) as AiFeedbackJobService['getStatusMapBySubmissionIds'];
      const job = jobService.getReviewJob.bind(
        jobService,
      ) as AiFeedbackJobService['getReviewJob'];
      const jobSpy =
        surface === 'with-feedback'
          ? jest
              .spyOn(jobService, 'getReviewJob')
              .mockImplementation(async (...args) => {
                const row = await job(...args);
                if (args[0].equals(submissionId)) {
                  expect(row?.status).toBe('RUNNING');
                  jobRead.release();
                  await resume.promise;
                }
                return row;
              })
          : jest
              .spyOn(jobService, 'getStatusMapBySubmissionIds')
              .mockImplementation(async (...args) => {
                const map = await statusMap(...args);
                if (map.has(id)) {
                  expect(map.get(id)).toBe('RUNNING');
                  jobRead.release();
                  await resume.promise;
                }
                return map;
              });
      const method = classroomFeedbackGates[surface];
      const classroomService = app.get<ClassroomTasksService>(
        ClassroomTasksService,
      ) as unknown as Record<
        FeedbackGateMethod,
        (...args: unknown[]) => Promise<unknown>
      >;
      const executeFeedback = method
        ? (classroomService[method].bind(classroomService) as (
            ...args: unknown[]
          ) => Promise<unknown>)
        : undefined;
      const feedbackSpy =
        method && executeFeedback
          ? jest
              .spyOn(classroomService, method)
              .mockImplementation(async (...args) => {
                await resume.promise;
                return executeFeedback(...args);
              })
          : undefined;
      const pending = readAiSurface(surface, id);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let during: ReadObservation;
      let insertedId: string;
      try {
        await Promise.race([
          jobRead.promise,
          pending.then(() => {
            throw new Error('HTTP completed before the Job read barrier');
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Job read barrier timed out')),
              5000,
            );
          }),
        ]);
        insertedId = await runClassroomTaskTransaction(
          independentConnection,
          async (transaction) => {
            const result = await transaction
              .model(aiFeedbackJobModel)
              .updateOne(
                claim,
                {
                  $set: {
                    status: AiFeedbackJobStatus.Succeeded,
                    lastError: null,
                    failureCode: null,
                  },
                  $unset: { lockOwner: 1, lockedAt: 1 },
                },
                { session: transaction.session, ...transaction.readOptions() },
              )
              .exec();
            expect(result.modifiedCount).toBe(1);
            const [item] = await transaction.model(feedbackModel).insertMany(
              [
                {
                  submissionId,
                  source: FeedbackSource.AI,
                  type: FeedbackType.Bug,
                  severity: FeedbackSeverity.Error,
                  message: 'First AI error committed with Job completion',
                  tags: ['snapshot'],
                },
              ],
              { session: transaction.session, ordered: true },
            );
            return item._id.toString();
          },
        );
        resume.release();
        during = await pending;
      } finally {
        clearTimeout(timer);
        resume.release();
        await Promise.allSettled([pending]);
        jobSpy.mockRestore();
        feedbackSpy?.mockRestore();
      }
      const next = await readAiSurface(surface, id);
      const afterStored = await readStored();
      console.info('50 AI Job and feedback HTTP interleave', {
        surface,
        jobId: jobId.toString(),
        before,
        during,
        next,
        beforeStored,
        afterStored,
      });
      const firstItem = {
        id: insertedId,
        submissionId: id,
        source: 'AI',
        severity: 'ERROR',
      };
      expect(afterStored).toEqual({ job: 'SUCCEEDED', feedback: [firstItem] });
      expect(next).toMatchObject({
        submissionId: id,
        job: 'SUCCEEDED',
        count: 1,
      });
      expect(during).toEqual(before);
      if (surface === 'trajectory') {
        expect(next.fields).toEqual({
          attemptJob: 'SUCCEEDED',
          feedbackCount: 1,
          aiSummary: 1,
          trendErrors: 1,
        });
      }
      if (surface === 'trajectory without attempts') {
        expect(next.fields).toEqual({ attempts: [], trendErrors: 1 });
      }
      if (surface === 'my-task-detail') {
        expect(next.fields).toEqual({
          attemptJob: 'SUCCEEDED',
          summary: 1,
          preview: 1,
          completion: 'UNQUALIFIED',
        });
      }
      if (surface === 'dashboard') {
        expect(next.fields).toEqual({ completion: 'UNQUALIFIED' });
      }
      if (surface === 'with-feedback') {
        expect(next.fields).toEqual({
          revision: contentRevision,
          editing: {
            canEdit: false,
            reason: 'REVIEW_STARTED',
            message: '本次提交已进入评阅，不能修改作品。',
          },
          aiReview: {
            provider: null,
            canRequest: false,
            requestBlockReason: '该提交已有 AI 评阅任务，不能重复创建。',
            failure: null,
            retryScheduled: false,
            nextRetryAt: null,
            inputCoverage: 'NOT_SENT',
            usage: {
              reservedRequests: 0,
              reportedRequests: 0,
              unreportedRequests: 0,
              promptTokens: 0,
              inputTextTokens: 0,
              cachedInputTokens: 0,
              uncachedInputTokens: 0,
              completionTokens: 0,
              outputTextTokens: 0,
              reasoningTokens: 0,
              answerTokens: 0,
              totalTokens: 0,
            },
          },
          feedback: [firstItem],
        });
        const teacher = await ownerTeacherAgent
          .get(`${detailPath}/with-feedback`)
          .expect(200);
        const legacyDetail = await ownerTeacherAgent
          .get(detailPath)
          .expect(200);
        const legacyFeedback = await ownerTeacherAgent
          .get(`${detailPath}/feedback`)
          .expect(200);
        expect(teacher.body).toEqual({
          detail: legacyDetail.body as unknown,
          feedback: legacyFeedback.body as unknown,
        });
        for (const agent of [otherTeacherAgent, studentBAgent]) {
          for (const path of [
            detailPath,
            `${detailPath}/feedback`,
            `${detailPath}/with-feedback`,
          ]) {
            await agent.get(path).expect(403);
          }
        }
      }
    },
  );
});

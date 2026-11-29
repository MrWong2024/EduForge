import {
  assertAuthTestConnection,
  authTestEnvironment,
} from './helpers/auth-test-environment';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, Types } from 'mongoose';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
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
import { AiFeedbackJob } from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';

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

describe('Classroom Task Submissions List (e2e)', () => {
  let app: INestApplication<App>;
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
    await assertAuthTestConnection(app.get<Connection>(getConnectionToken()));
    await assertAuthTestConnection(
      app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      ),
    );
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

    const ownerTeacherObjectId = new Types.ObjectId();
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
    const cleanup: Record<string, () => unknown> = {};
    if (
      submissionAId ||
      submissionAInClassBId ||
      submissionBId ||
      submissionASecondId ||
      submissionAThirdId
    ) {
      const submissionIds = [
        submissionAId,
        submissionAInClassBId,
        submissionBId,
        submissionASecondId,
        submissionAThirdId,
      ]
        .filter(Boolean)
        .map((id) => new Types.ObjectId(id));
      cleanup.feedback = () =>
        feedbackModel
          .deleteMany({
            submissionId: { $in: submissionIds },
          })
          .exec();
      cleanup.jobs = () =>
        aiFeedbackJobModel
          .deleteMany({
            submissionId: { $in: submissionIds },
          })
          .exec();
      cleanup.submissions = () =>
        submissionModel.deleteMany({ _id: { $in: submissionIds } }).exec();
    }
    if (classroomTaskAId || classroomTaskBId) {
      cleanup.classroomTasks = () =>
        classroomTaskModel
          .deleteMany({
            _id: {
              $in: [classroomTaskAId, classroomTaskBId]
                .filter(Boolean)
                .map((id) => new Types.ObjectId(id)),
            },
          })
          .exec();
    }
    if (classroomAId || classroomBId) {
      const classroomIds = [classroomAId, classroomBId]
        .filter(Boolean)
        .map((id) => new Types.ObjectId(id));
      cleanup.enrollments = () =>
        enrollmentModel
          .deleteMany({
            classroomId: { $in: classroomIds },
          })
          .exec();
      cleanup.classrooms = () =>
        classroomModel.deleteMany({ _id: { $in: classroomIds } }).exec();
    }
    if (taskId) {
      cleanup.task = () =>
        taskModel.deleteOne({ _id: new Types.ObjectId(taskId) }).exec();
    }
    if (courseId) {
      cleanup.course = () =>
        courseModel.deleteOne({ _id: new Types.ObjectId(courseId) }).exec();
    }
    if (createdUserIds.length > 0) {
      const userObjectIds = createdUserIds.map((id) => new Types.ObjectId(id));
      cleanup.sessions = () =>
        sessionModel.deleteMany({ userId: { $in: userObjectIds } }).exec();
      cleanup.users = () =>
        userModel.deleteMany({ _id: { $in: userObjectIds } }).exec();
    }
    await runFixtureSteps(cleanup, 'parallel');
  };

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (databaseVerified) await cleanupOwnedFixtures();
          },
          closeApp: () => app?.close(),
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
});

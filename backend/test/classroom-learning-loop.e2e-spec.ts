import {
  assertAuthTestConnection,
  authTestEnvironment,
} from './helpers/auth-test-environment';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, Types } from 'mongoose';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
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
import { AiFeedbackJob } from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';

type CreatedCourseResponse = {
  id: string;
  code: string;
};

type CreatedClassroomResponse = {
  id: string;
  joinCode: string;
};

type CreatedTaskResponse = {
  id: string;
  status: string;
};

type CreatedClassroomTaskResponse = {
  id: string;
  taskId: string;
};

type CreatedSubmissionResponse = {
  contentRevision: number;
  id: string;
  attemptNo: number;
  aiFeedbackStatus?: string;
};

type CommonIssuesReport = {
  topTags: Array<{ tag: string; count: number }>;
};

describe('Classroom Learning Loop (e2e)', () => {
  jest.setTimeout(30000);
  let app: INestApplication<App>;
  let databaseVerified = false;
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

  let teacherId = '';
  let studentId = '';
  let courseId = '';
  let classroomId = '';
  let classroomTaskId = '';
  let taskId = '';
  let submissionId = '';

  const teacherEmail = `teacher.loop.${Date.now()}@example.com`;
  const studentEmail = `student.loop.${Date.now()}@example.com`;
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
    process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';
    process.env.AI_FEEDBACK_DEBUG_ENABLED = 'true';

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

    const [teacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    const teacherObjectId = new Types.ObjectId();
    const studentObjectId = new Types.ObjectId();
    teacherId = teacherObjectId.toString();
    studentId = studentObjectId.toString();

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
  });

  const cleanupOwnedFixtures = async () => {
    const cleanup: Record<string, () => unknown> = {};
    const userIds = [teacherId, studentId]
      .filter(Boolean)
      .map((id) => new Types.ObjectId(id));

    if (submissionId) {
      const submissionObjectId = new Types.ObjectId(submissionId);
      cleanup.feedback = () =>
        feedbackModel.deleteMany({ submissionId: submissionObjectId }).exec();
      cleanup.jobs = () =>
        aiFeedbackJobModel
          .deleteMany({ submissionId: submissionObjectId })
          .exec();
      cleanup.submissions = () =>
        submissionModel.deleteOne({ _id: submissionObjectId }).exec();
    }
    if (classroomTaskId) {
      cleanup.classroomTask = () =>
        classroomTaskModel
          .deleteOne({
            _id: new Types.ObjectId(classroomTaskId),
          })
          .exec();
    }
    if (taskId) {
      cleanup.task = () =>
        taskModel.deleteOne({ _id: new Types.ObjectId(taskId) }).exec();
    }
    if (classroomId) {
      cleanup.classroom = () =>
        classroomModel
          .deleteOne({ _id: new Types.ObjectId(classroomId) })
          .exec();
    }
    if (courseId) {
      cleanup.course = () =>
        courseModel.deleteOne({ _id: new Types.ObjectId(courseId) }).exec();
    }
    if (userIds.length > 0) {
      cleanup.sessions = () =>
        sessionModel.deleteMany({ userId: { $in: userIds } }).exec();
      cleanup.users = () =>
        userModel.deleteMany({ _id: { $in: userIds } }).exec();
    }

    await runFixtureSteps(
      {
        enrollments: () => {
          if (classroomId) {
            return app
              .get<Model<Enrollment>>(getModelToken(Enrollment.name))
              .deleteMany({ classroomId: new Types.ObjectId(classroomId) })
              .exec();
          }
        },
        remainingFixtures: () => runFixtureSteps(cleanup, 'parallel'),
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
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('teacher publishes task to classroom, student joins and submits, report includes tags', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `CS${Date.now()}`,
        name: 'Algorithms',
        term: '2026-Spring',
      })
      .expect(201);
    const courseBody = createdCourse.body as CreatedCourseResponse;
    expect(typeof courseBody.id).toBe('string');
    courseId = courseBody.id;

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: 'A1',
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    expect(typeof classroomBody.id).toBe('string');
    expect(typeof classroomBody.joinCode).toBe('string');
    classroomId = classroomBody.id;

    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Sorting Lab',
        description: 'Implement quicksort.',
        knowledgeModule: 'algorithms',
        status: 'DRAFT',
      })
      .expect(201);
    const taskBody = createdTask.body as CreatedTaskResponse;
    taskId = taskBody.id;

    await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({})
      .expect(201);

    const createdClassroomTask = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .send({
        taskId,
        dueAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        settings: {
          allowLate: false,
        },
      })
      .expect(201);
    const classroomTaskBody =
      createdClassroomTask.body as CreatedClassroomTaskResponse;
    expect(typeof classroomTaskBody.id).toBe('string');
    expect(classroomTaskBody.taskId).toBe(taskId);
    classroomTaskId = classroomTaskBody.id;

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);

    const createdSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function quicksort(arr) { return arr; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionBody = createdSubmission.body as CreatedSubmissionResponse;
    expect(typeof submissionBody.id).toBe('string');
    expect(submissionBody.attemptNo).toBe(1);
    submissionId = submissionBody.id;
    await studentAgent
      .post(
        '/api/learning-tasks/submissions/' +
          submissionBody.id +
          '/ai-feedback/request',
      )
      .send({ expectedRevision: submissionBody.contentRevision })
      .expect(200);

    await aiFeedbackProcessor.processOnce();

    await teacherAgent
      .post(`/api/learning-tasks/submissions/${submissionId}/feedback`)
      .send({
        expectedRevision: 0,
        source: 'TEACHER',
        type: 'STYLE',
        severity: 'WARN',
        message: 'Use clearer naming.',
        tags: ['readability'],
      })
      .expect(201);

    const report = await teacherAgent
      .get(`/api/learning-tasks/tasks/${taskId}/reports/common-issues`)
      .query({ limit: 10 })
      .expect(200);
    const reportBody = report.body as CommonIssuesReport;
    const tags = reportBody.topTags.map((item) => item.tag);
    expect(tags.length).toBeGreaterThanOrEqual(1);
    expect(tags).toContain('readability');
  });
});

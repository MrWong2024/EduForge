import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { INestApplication, ValidationPipe } from '@nestjs/common';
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
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import { AiFeedbackJob } from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';

jest.setTimeout(30000);

type CreatedCourseResponse = { id: string };
type CreatedClassroomResponse = { id: string; joinCode: string };
type CreatedTaskResponse = { id: string };
type CreatedClassroomTaskResponse = { id: string };
type CreatedSubmissionResponse = {
  id: string;
  isLate: boolean;
  lateBySeconds: number;
};
type WeeklyReportResponse = {
  progress: {
    lateSubmissionsCount: number;
    lateStudentsCount: number;
  };
};

describe('Classroom Task Deadline Rules (e2e)', () => {
  let app: INestApplication<App>;
  let databaseVerified = false;
  let independentConnection: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let classroomTaskModel: Model<ClassroomTask>;
  let enrollmentModel: Model<Enrollment>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;

  let teacherId = '';
  let studentId = '';
  let courseId = '';
  let classroomId = '';

  const createdTaskIds: string[] = [];
  const createdClassroomTaskIds: string[] = [];
  const createdSubmissionIds: string[] = [];

  const teacherEmail = `teacher.deadline.${Date.now()}@example.com`;
  const studentEmail = `student.deadline.${Date.now()}@example.com`;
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

  const createPublishedClassroomTask = async (options?: {
    dueAt?: string;
    allowLate?: boolean;
  }) => {
    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: `Deadline Task ${Date.now()}-${Math.random()}`,
        description: 'Deadline rule test task.',
        knowledgeModule: 'deadline',
        status: 'DRAFT',
      })
      .expect(201);
    const taskId = (createdTask.body as CreatedTaskResponse).id;
    createdTaskIds.push(taskId);

    await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({})
      .expect(201);

    const payload: {
      taskId: string;
      dueAt?: string;
      settings?: { allowLate: boolean };
    } = {
      taskId,
    };
    if (options?.dueAt) {
      payload.dueAt = options.dueAt;
    }
    if (options?.allowLate !== undefined) {
      payload.settings = { allowLate: options.allowLate };
    }

    const createdClassroomTask = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .send(payload)
      .expect(201);
    const classroomTaskId = (
      createdClassroomTask.body as CreatedClassroomTaskResponse
    ).id;
    createdClassroomTaskIds.push(classroomTaskId);

    return { taskId, classroomTaskId };
  };

  beforeAll(async () => {
    process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';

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
    databaseVerified = true;
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    studentAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    enrollmentModel = app.get(getModelToken(Enrollment.name));
    taskModel = app.get(getModelToken(Task.name));
    submissionModel = app.get(getModelToken(Submission.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));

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

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `DL${Date.now()}`,
        name: 'Deadline Rules',
        term: '2026-Spring',
      })
      .expect(201);
    courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: 'Deadline-1',
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    classroomId = classroomBody.id;

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);
  });

  const cleanupOwnedFixtures = async () => {
    const cleanup: Record<string, () => unknown> = {};
    if (createdSubmissionIds.length > 0) {
      cleanup.jobs = () =>
        aiFeedbackJobModel
          .deleteMany({
            submissionId: {
              $in: createdSubmissionIds.map((id) => new Types.ObjectId(id)),
            },
          })
          .exec();
      cleanup.submissions = () =>
        submissionModel
          .deleteMany({
            _id: {
              $in: createdSubmissionIds.map((id) => new Types.ObjectId(id)),
            },
          })
          .exec();
    }
    if (createdClassroomTaskIds.length > 0) {
      cleanup.classroomTasks = () =>
        classroomTaskModel
          .deleteMany({
            _id: {
              $in: createdClassroomTaskIds.map((id) => new Types.ObjectId(id)),
            },
          })
          .exec();
    }
    if (createdTaskIds.length > 0) {
      cleanup.tasks = () =>
        taskModel
          .deleteMany({
            _id: { $in: createdTaskIds.map((id) => new Types.ObjectId(id)) },
          })
          .exec();
    }
    if (classroomId) {
      cleanup.enrollments = () =>
        enrollmentModel
          .deleteMany({
            classroomId: new Types.ObjectId(classroomId),
          })
          .exec();
      cleanup.classroom = () =>
        classroomModel
          .deleteOne({ _id: new Types.ObjectId(classroomId) })
          .exec();
    }
    if (courseId) {
      cleanup.course = () =>
        courseModel.deleteOne({ _id: new Types.ObjectId(courseId) }).exec();
    }
    const userIds = [teacherId, studentId]
      .filter(Boolean)
      .map((id) => new Types.ObjectId(id));
    if (userIds.length > 0) {
      cleanup.sessions = () =>
        sessionModel.deleteMany({ userId: { $in: userIds } }).exec();
      cleanup.users = () =>
        userModel.deleteMany({ _id: { $in: userIds } }).exec();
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
          verifyCleanup: async () => {
            if (!databaseVerified) return;
            const db = independentConnection?.db;
            if (!db) throw new Error('Independent database is required');
            const scope = { classroomId: new Types.ObjectId(classroomId) };
            expect(
              await db.collection('classroomtasks').countDocuments(scope),
            ).toBe(0);
            expect(
              await db.collection('enrollments').countDocuments(scope),
            ).toBe(0);
            expect(
              await db.collection('submissions').countDocuments({
                classroomTaskId: {
                  $in: createdClassroomTaskIds.map(
                    (id) => new Types.ObjectId(id),
                  ),
                },
              }),
            ).toBe(0);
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

  it('rejects a persisted Boolean deadline without saving and accepts an epoch date', async () => {
    const { classroomTaskId } = await createPublishedClassroomTask({
      allowLate: true,
    });
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    const tasks = db.collection('classroomtasks');
    const submissions = db.collection('submissions');
    const task = { _id: new Types.ObjectId(classroomTaskId) };
    const submissionScope = { classroomTaskId: task._id };
    const taskUrl = `/api/classrooms/${classroomId}/tasks/${classroomTaskId}`;
    const content = { codeText: 'epoch deadline', language: 'typescript' };

    const published = await tasks.findOne(task);
    expect(published?.publishedAt).toBeInstanceOf(Date);
    expect(published).not.toHaveProperty('dueAt');
    await tasks.updateOne(task, { $set: { dueAt: false } });
    const before = await tasks.findOne(task);
    expect(before?.dueAt).toBe(false);
    const rejectedSubmit = await studentAgent
      .post(`${taskUrl}/submissions`)
      .send({ content });
    const unconfirmedId = (
      rejectedSubmit.body as Partial<CreatedSubmissionResponse>
    ).id;
    if (unconfirmedId) createdSubmissionIds.push(unconfirmedId);
    expect(rejectedSubmit.status).toBe(500);
    expect(await submissions.countDocuments(submissionScope)).toBe(0);
    expect(await tasks.findOne(task)).toEqual(before);

    await teacherAgent
      .patch(taskUrl)
      .send({ dueAt: new Date(0).toISOString() })
      .expect(200);
    expect(await tasks.findOne(task)).toMatchObject({ dueAt: new Date(0) });
    const accepted = await studentAgent
      .post(`${taskUrl}/submissions`)
      .send({ content })
      .expect(201);
    const saved = accepted.body as CreatedSubmissionResponse;
    createdSubmissionIds.push(saved.id);
    expect(saved).toMatchObject({ isLate: true });
    expect(saved.lateBySeconds).toBeGreaterThan(0);

    const savedFilter = { _id: new Types.ObjectId(saved.id) };
    const beforeEdit = await submissions.findOne(savedFilter);
    await tasks.updateOne(task, { $set: { dueAt: false } });
    await studentAgent
      .patch(`/api/learning-tasks/submissions/${saved.id}`)
      .send({
        content: { ...content, codeText: 'should not be saved' },
        expectedRevision: 0,
      })
      .expect(500);
    expect(await submissions.findOne(savedFilter)).toEqual(beforeEdit);

    await teacherAgent.patch(taskUrl).send({ dueAt: null }).expect(200);
    expect(await tasks.findOne(task)).not.toHaveProperty('dueAt');
  });

  it('guards retained publication and deadline dates at the classroom write', async () => {
    const { classroomTaskId } = await createPublishedClassroomTask({
      allowLate: true,
    });
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    const tasks = db.collection('classroomtasks');
    const filter = { _id: new Types.ObjectId(classroomTaskId) };
    const taskUrl = `/api/classrooms/${classroomId}/tasks/${classroomTaskId}`;
    const before = await tasks.findOne(filter);
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = classroomTaskModel.collection;
    const write = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const badDeadline = [new Date(0)];
    let result: mongo.Document | null | undefined;
    const intercept = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (scope, update, options) => {
        expect(scope._id).toEqual(filter._id);
        expect(
          (await tasks.updateOne(filter, { $set: { dueAt: badDeadline } }))
            .modifiedCount,
        ).toBe(1);
        const outcome = await write(scope, update, options);
        result = outcome;
        return outcome;
      });
    try {
      const failure = await teacherAgent
        .patch(`${taskUrl}/status`)
        .send({ status: 'CLOSED' })
        .expect(500);
      expect(failure.body).toEqual({
        statusCode: 500,
        message: 'Internal Server Error',
      });
      expect(intercept).toHaveBeenCalledTimes(1);
      expect(result).toBeNull();
      expect(await tasks.findOne(filter)).toEqual({
        ...before,
        dueAt: badDeadline,
      });
    } finally {
      intercept.mockRestore();
    }
    // An explicit deadline overwrite follows the ordinary settings contract.
    await teacherAgent
      .patch(taskUrl)
      .send({ dueAt: null, allowLate: false })
      .expect(200);
    expect(await tasks.findOne(filter)).not.toHaveProperty('dueAt');

    const dateText = new Date(0).toISOString();
    await tasks.updateOne(filter, { $set: { publishedAt: dateText } });
    const corrupted = await tasks.findOne(filter);
    expect(corrupted?.publishedAt).toBe(dateText);
    await teacherAgent.get(taskUrl).expect(500);
    await teacherAgent.get(`/api/classrooms/${classroomId}/tasks`).expect(500);
    await teacherAgent.patch(taskUrl).send({ allowLate: true }).expect(500);
    expect(await tasks.findOne(filter)).toEqual(corrupted);

    await tasks.updateOne(filter, { $set: { publishedAt: new Date(-1) } });
    const restored = await teacherAgent.get(taskUrl).expect(200);
    expect(restored.body).toMatchObject({
      publishedAt: new Date(-1).toISOString(),
    });
  });

  it('treats submission at the exact deadline as on time', async () => {
    const deadline = new Date(Date.now() + 60_000);
    deadline.setUTCMilliseconds(123);
    const { classroomTaskId } = await createPublishedClassroomTask({
      dueAt: deadline.toISOString(),
      allowLate: false,
    });
    const url = `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`;
    const db = independentConnection?.db;
    if (!db) throw new Error('Independent database is required');
    const [storedDeadline] = await db
      .collection('classroomtasks')
      .aggregate<{ dueAt: Date; dueAtType: string }>(
        [
          { $match: { _id: new Types.ObjectId(classroomTaskId) } },
          { $project: { dueAt: 1, dueAtType: { $type: '$dueAt' } } },
        ],
        { timeoutMS: 5000 },
      )
      .toArray();
    expect(storedDeadline).toMatchObject({
      dueAt: deadline,
      dueAtType: 'date',
    });
    jest.useFakeTimers({
      now: deadline,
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
      const response = await studentAgent
        .post(url)
        .send({
          content: { codeText: 'at the cutoff', language: 'typescript' },
        })
        .expect(201);
      const receipt = response.body as CreatedSubmissionResponse;
      createdSubmissionIds.push(receipt.id);
      expect(receipt).toMatchObject({ isLate: false, lateBySeconds: 0 });
      const row = await db.collection('submissions').findOne({
        _id: new Types.ObjectId(receipt.id),
      });
      expect(row).toMatchObject({
        submittedAt: deadline,
        isLate: false,
        lateBySeconds: 0,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('enforces deadline gate and records late markers', async () => {
    const noDueTask = await createPublishedClassroomTask();
    const noDueSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${noDueTask.classroomTaskId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function onTimeWithoutDue() { return 1; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const noDueBody = noDueSubmission.body as CreatedSubmissionResponse;
    createdSubmissionIds.push(noDueBody.id);
    expect(noDueBody.isLate).toBe(false);
    expect(noDueBody.lateBySeconds).toBe(0);

    const allowLateTask = await createPublishedClassroomTask({
      dueAt: new Date(Date.now() - 60 * 1000).toISOString(),
      allowLate: true,
    });
    const allowLateSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${allowLateTask.classroomTaskId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function lateAllowed() { return 2; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const allowLateBody = allowLateSubmission.body as CreatedSubmissionResponse;
    createdSubmissionIds.push(allowLateBody.id);
    expect(allowLateBody.isLate).toBe(true);
    expect(allowLateBody.lateBySeconds).toBeGreaterThan(0);

    const weeklyReport = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: '7d' })
      .expect(200);
    const weeklyBody = weeklyReport.body as WeeklyReportResponse;
    expect(weeklyBody.progress.lateSubmissionsCount).toBeGreaterThanOrEqual(1);
    expect(weeklyBody.progress.lateStudentsCount).toBeGreaterThanOrEqual(1);

    const denyLateTask = await createPublishedClassroomTask({
      dueAt: new Date(Date.now() - 60 * 1000).toISOString(),
      allowLate: false,
    });
    const denied = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${denyLateTask.classroomTaskId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function lateDenied() { return 3; }',
          language: 'typescript',
        },
      });

    expect(denied.status).toBe(403);

    const deniedBody = denied.body as { code?: string };
    expect(deniedBody.code).toBe('LATE_SUBMISSION_NOT_ALLOWED');
  });
});

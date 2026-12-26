import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { deleteFixtureRows } from './helpers/delete-fixture-rows';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import {
  Aggregate,
  Model,
  STATES,
  Types,
  type Connection,
  type mongo,
} from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSource,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';

jest.setTimeout(30000);

type CreatedCourseResponse = { id: string };
type CreatedClassroomResponse = { id: string; joinCode: string };
type CreatedTaskResponse = { id: string; version: number };
type CreatedClassroomTaskResponse = { id: string; version: number };
type CreatedSubmissionResponse = { id: string; contentRevision: number };
type ValidationErrorResponse = { message?: unknown };

type CourseOverviewResponse = {
  window: string;
  page: number;
  limit: number;
  total: number;
  items: Array<{
    classroomId: string;
    name: string;
    studentsCount: number;
    publishedClassroomTasks: number;
    distinctStudentsSubmitted: number;
    submissionRate: number;
    overallSubmissionCoverage: number;
    lateSubmissionsCount: number;
    lateStudentsCount: number;
    ai: {
      jobsTotal: number;
      pendingJobs: number;
      failedJobs: number;
      aiSuccessRate: number | null;
      topErrors: Array<{ code: string; count: number }>;
    };
  }>;
};

async function waitForCourseOverview<T>(promise: Promise<T>, phase: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(phase)), 6000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('Course Overview (e2e)', () => {
  let app: INestApplication<App>;
  let connection: Connection | undefined;
  let independentConnection: Connection | undefined;
  let transactionConnection: Connection;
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
  let studentAAgent: ReturnType<typeof request.agent>;
  let studentBAgent: ReturnType<typeof request.agent>;

  let teacherId = '';
  let studentAId = '';
  let studentBId = '';
  let studentCId = '';
  let courseId = '';
  let taskId = '';
  let secondaryTaskId = '';
  let classroomAId = '';
  let classroomAJoinCode = '';
  let studentAEnrollmentVersion: number;
  let studentBEnrollmentVersion: number;
  let classroomBId = '';
  let classroomCId = '';
  let classroomTaskAId = '';
  let instanceA: CreatedClassroomTaskResponse;
  let classroomTaskASecondId = '';
  let classroomTaskBId = '';
  let classroomTaskCId = '';
  const submissionIds: string[] = [];
  const interleave = {
    code: `RACE53B-${new Types.ObjectId().toString()}`,
    courseId: '',
    classroomId: '',
    templateId: '',
    classroomTaskId: '',
  };

  const teacherEmail = `teacher.course.overview.${Date.now()}@example.com`;
  const studentAEmail = `studentA.course.overview.${Date.now()}@example.com`;
  const studentBEmail = `studentB.course.overview.${Date.now()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentAPassword = 'StudentPass123!';
  const studentBPassword = 'StudentPass123!';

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
    process.env.AI_FEEDBACK_DEBUG_ENABLED = 'true';

    connection = await openAuthTestConnection();
    independentConnection = await openAuthTestConnection();
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .compile();

    app = moduleFixture.createNestApplication();
    await assertReportSnapshotE2eConnections(app, independentConnection);
    transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.use(cookieParser());
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    studentAAgent = request.agent(app.getHttpServer());
    studentBAgent = request.agent(app.getHttpServer());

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

    const [teacherHash, studentAHash, studentBHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentAPassword, 10),
      bcrypt.hash(studentBPassword, 10),
    ]);

    teacherId = new Types.ObjectId().toString();
    studentAId = new Types.ObjectId().toString();
    studentBId = new Types.ObjectId().toString();
    await userModel.create({
      _id: new Types.ObjectId(teacherId),
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: new Types.ObjectId(studentAId),
      email: studentAEmail,
      passwordHash: studentAHash,
      roles: ['student'],
    });
    await userModel.create({
      _id: new Types.ObjectId(studentBId),
      email: studentBEmail,
      passwordHash: studentBHash,
      roles: ['student'],
    });

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAAgent, studentAEmail, studentAPassword);
    await login(studentBAgent, studentBEmail, studentBPassword);
  });

  afterAll(async () => {
    const cleanup = async () => {
      if (independentConnection && teacherId) {
        await assertAuthTestConnection(independentConnection);
        const db = independentConnection.db;
        if (!db) throw new Error('Course overview cleanup requires MongoDB.');

        const lookupOptions = () => ({
          projection: { _id: 1 },
          signal: AbortSignal.timeout(5000),
        });
        const owner = new Types.ObjectId(teacherId);
        const raceCourse = await db
          .collection(courseModel.collection.name)
          .findOne(
            { createdBy: owner, code: interleave.code },
            lookupOptions(),
          );
        const raceClassroom =
          raceCourse &&
          (await db.collection(classroomModel.collection.name).findOne(
            {
              teacherId: owner,
              courseId: raceCourse._id,
              name: '53B classroom',
            },
            lookupOptions(),
          ));
        const raceTemplate = await db
          .collection(taskModel.collection.name)
          .findOne(
            { createdBy: owner, title: interleave.code },
            lookupOptions(),
          );
        const raceClassroomTask =
          raceClassroom &&
          raceTemplate &&
          (await db
            .collection(classroomTaskModel.collection.name)
            .findOne(
              { classroomId: raceClassroom._id, taskId: raceTemplate._id },
              lookupOptions(),
            ));
        const raceClassroomTaskId =
          raceClassroomTask?._id.toString() ?? interleave.classroomTaskId;
        const objectIds = (ids: string[]) =>
          [...new Set(ids.filter(Boolean))].map((id) => new Types.ObjectId(id));
        const classroomIds = objectIds([
          classroomAId,
          classroomBId,
          classroomCId,
          raceClassroom?._id.toString() ?? interleave.classroomId,
        ]);
        const classroomTaskIds = objectIds([
          classroomTaskAId,
          classroomTaskASecondId,
          classroomTaskBId,
          classroomTaskCId,
          raceClassroomTaskId,
        ]);
        const taskIds = objectIds([
          taskId,
          secondaryTaskId,
          raceTemplate?._id.toString() ?? interleave.templateId,
        ]);
        const userIds = objectIds([
          teacherId,
          studentAId,
          studentBId,
          studentCId,
        ]);
        const lateInterleaveRows = raceClassroomTaskId
          ? await db
              .collection<{ _id: Types.ObjectId }>(
                submissionModel.collection.name,
              )
              .find(
                {
                  classroomTaskId: new Types.ObjectId(raceClassroomTaskId),
                  studentId: new Types.ObjectId(studentAId),
                },
                { projection: { _id: 1 }, signal: AbortSignal.timeout(5000) },
              )
              .toArray()
          : [];
        const submissionObjectIds = objectIds([
          ...submissionIds,
          ...lateInterleaveRows.map(({ _id }) => _id.toString()),
        ]);
        const targets: Array<[string, mongo.Document]> = [];
        const addTargets = (
          ids: Types.ObjectId[],
          ...collections: Array<[name: string, idField: string]>
        ) => {
          if (!ids.length) return;
          for (const [name, idField] of collections) {
            targets.push([name, { [idField]: { $in: ids } }]);
          }
        };
        addTargets(
          submissionObjectIds,
          [feedbackModel.collection.name, 'submissionId'],
          [aiFeedbackJobModel.collection.name, 'submissionId'],
          [submissionModel.collection.name, '_id'],
        );
        addTargets(objectIds([raceClassroomTaskId]), [
          aiFeedbackJobModel.collection.name,
          'classroomTaskId',
        ]);
        addTargets(classroomTaskIds, [
          classroomTaskModel.collection.name,
          '_id',
        ]);
        addTargets(taskIds, [taskModel.collection.name, '_id']);
        addTargets(
          classroomIds,
          [enrollmentModel.collection.name, 'classroomId'],
          [classroomModel.collection.name, '_id'],
        );
        addTargets(
          objectIds([
            courseId,
            raceCourse?._id.toString() ?? interleave.courseId,
          ]),
          [courseModel.collection.name, '_id'],
        );
        addTargets(
          userIds,
          [sessionModel.collection.name, 'userId'],
          [resetTokenModel.collection.name, 'userId'],
          [userModel.collection.name, '_id'],
        );
        await runFixtureSteps(
          Object.fromEntries(
            targets.map(([collectionName, filter]) => [
              `clean ${collectionName} by ${Object.keys(filter).join(', ')}`,
              async () => {
                const collection = db.collection(collectionName);
                const ownedRows = await collection
                  .find(filter, {
                    projection: { _id: 1 },
                    signal: AbortSignal.timeout(5000),
                  })
                  .toArray();
                if (ownedRows.length) {
                  await deleteFixtureRows(
                    db,
                    collectionName,
                    { _id: { $in: ownedRows.map(({ _id }) => _id) } },
                    0,
                  );
                }
                const residual = await collection.countDocuments(filter, {
                  signal: AbortSignal.timeout(5000),
                });
                expect(residual).toBe(0);
              },
            ]),
          ),
          'serial',
        );
        console.info('Course overview fixture cleanup verified zero residual.');
      }
    };
    await runFixtureSteps(
      {
        'clean course overview fixtures': cleanup,
        'close application': () => app?.close(),
        'close default connection': async () => {
          if (connection && connection.readyState !== STATES.disconnected)
            await connection.close();
        },
        'close independent connection': () => independentConnection?.close(),
        'restore test environment': () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('returns course overview with multi-classroom metrics, sorting and pagination', async () => {
    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `OVERVIEW${Date.now()}`,
        name: 'Course Overview',
        term: '2026-Spring',
      })
      .expect(201);
    courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createClassroom = async (name: string) => {
      const response = await teacherAgent
        .post('/api/classrooms')
        .send({ courseId, name })
        .expect(201);
      return response.body as CreatedClassroomResponse;
    };
    const classroomABody = await createClassroom('Overview-Classroom-A');
    classroomAId = classroomABody.id;
    classroomAJoinCode = classroomABody.joinCode;
    const classroomBBody = await createClassroom('Overview-Classroom-B');
    classroomBId = classroomBBody.id;
    const classroomCBody = await createClassroom('Overview-Classroom-C');
    classroomCId = classroomCBody.id;

    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Course Overview Task',
        description: 'Task for cross-classroom overview aggregation.',
        knowledgeModule: 'course-overview',
        status: 'DRAFT',
      })
      .expect(201);
    taskId = (createdTask.body as CreatedTaskResponse).id;

    const primaryPublication = await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({
        expectedVersion: (createdTask.body as CreatedTaskResponse).version,
      })
      .expect(201);

    const secondaryTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Course Overview Task Secondary',
        description: 'Secondary task for classroom-level submission coverage.',
        knowledgeModule: 'course-overview-secondary',
        status: 'DRAFT',
      })
      .expect(201);
    secondaryTaskId = (secondaryTask.body as CreatedTaskResponse).id;

    const secondaryPublication = await teacherAgent
      .post(`/api/learning-tasks/tasks/${secondaryTaskId}/publish`)
      .send({
        expectedVersion: (secondaryTask.body as CreatedTaskResponse).version,
      })
      .expect(201);

    const publishTask = async (
      classroomId: string,
      template: CreatedTaskResponse,
      dueAt?: string,
    ) => {
      const response = await teacherAgent
        .post(`/api/classrooms/${classroomId}/tasks`)
        .send({
          taskId: template.id,
          expectedTaskVersion: template.version,
          dueAt,
          settings: { allowLate: true },
        })
        .expect(201);
      return response.body as CreatedClassroomTaskResponse;
    };
    const pastDue = new Date(Date.now() - 60_000).toISOString();
    const primary = primaryPublication.body as CreatedTaskResponse;
    const secondary = secondaryPublication.body as CreatedTaskResponse;
    instanceA = await publishTask(classroomAId, primary, pastDue);
    classroomTaskAId = instanceA.id;
    const instanceB = await publishTask(classroomBId, primary, pastDue);
    classroomTaskBId = instanceB.id;
    classroomTaskASecondId = (await publishTask(classroomAId, secondary)).id;
    classroomTaskCId = (await publishTask(classroomCId, primary)).id;

    const joinedA = await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomABody.joinCode })
      .expect(201);
    studentAEnrollmentVersion = (
      joinedA.body as { enrollment: { version: number } }
    ).enrollment.version;
    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBBody.joinCode })
      .expect(201);
    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomCBody.joinCode })
      .expect(201);
    const joinedB = await studentBAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomABody.joinCode })
      .expect(201);
    studentBEnrollmentVersion = (
      joinedB.body as { enrollment: { version: number } }
    ).enrollment.version;

    const createdSubmissionA1 = await studentAAgent
      .post(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: instanceA.version,
        content: {
          codeText: 'function overviewAStudentOne() { return "A1"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionA1 = createdSubmissionA1.body as CreatedSubmissionResponse;
    submissionIds.push(submissionA1.id);

    const createdSubmissionB1 = await studentAAgent
      .post(
        `/api/classrooms/${classroomBId}/tasks/${classroomTaskBId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: instanceB.version,
        content: {
          codeText: 'function overviewBStudentOne() { return "B1"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionB1 = createdSubmissionB1.body as CreatedSubmissionResponse;
    submissionIds.push(submissionB1.id);

    const createdSubmissionA2 = await studentBAgent
      .post(
        `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: instanceA.version,
        content: {
          codeText: 'function overviewAStudentTwo() { return "A2"; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionA2 = createdSubmissionA2.body as CreatedSubmissionResponse;
    submissionIds.push(submissionA2.id);

    await studentAAgent
      .post(
        `/api/learning-tasks/submissions/${submissionA1.id}/ai-feedback/request`,
      )
      .send({ expectedRevision: submissionA1.contentRevision })
      .expect(200);
    await studentAAgent
      .post(
        `/api/learning-tasks/submissions/${submissionB1.id}/ai-feedback/request`,
      )
      .send({ expectedRevision: submissionB1.contentRevision })
      .expect(200);
    await studentBAgent
      .post(
        `/api/learning-tasks/submissions/${submissionA2.id}/ai-feedback/request`,
      )
      .send({ expectedRevision: submissionA2.contentRevision })
      .expect(200);

    // The production batch processor can claim any unfinished job in this DB.
    const foreignJob = await aiFeedbackJobModel
      .exists({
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
      })
      .maxTimeMS(5000)
      .exec();
    if (foreignJob)
      throw new Error('Course overview requires a fixture-only AI queue.');
    expect(await aiFeedbackProcessor.processOnce(20)).toEqual({
      processed: 3,
      succeeded: 3,
      failed: 0,
      dead: 0,
    });

    const overview = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({ window: '7d' })
      .expect(200);
    const overviewBody = overview.body as CourseOverviewResponse;

    expect(overviewBody.total).toBe(3);
    expect(overviewBody.items).toHaveLength(3);

    const classroomAOverview = overviewBody.items.find(
      (item) => item.classroomId === classroomAId,
    );
    const classroomBOverview = overviewBody.items.find(
      (item) => item.classroomId === classroomBId,
    );
    const classroomCOverview = overviewBody.items.find(
      (item) => item.classroomId === classroomCId,
    );
    expect(classroomAOverview).toBeDefined();
    expect(classroomBOverview).toBeDefined();
    expect(classroomCOverview).toBeDefined();

    // Legacy compatibility: submissionRate still means distinct submitted students coverage.
    expect(classroomAOverview?.submissionRate).toBe(1);
    expect(classroomBOverview?.submissionRate).toBe(1);
    expect(classroomCOverview?.submissionRate).toBe(0);

    // New metric: overall coverage across all published classroom tasks.
    expect(classroomAOverview?.overallSubmissionCoverage).toBe(0.5);
    expect(classroomBOverview?.overallSubmissionCoverage).toBe(1);
    expect(classroomCOverview?.overallSubmissionCoverage).toBe(0);

    // AI success rate nullability and formula:
    // jobsTotal = 0 -> null; jobsTotal > 0 -> succeededJobs/jobsTotal.
    expect(classroomAOverview?.ai.jobsTotal).toBe(2);
    expect(classroomAOverview?.ai.aiSuccessRate).toBe(1);
    expect(classroomBOverview?.ai.jobsTotal).toBe(1);
    expect(classroomBOverview?.ai.aiSuccessRate).toBe(1);
    expect(classroomCOverview?.ai.jobsTotal).toBe(0);
    expect(classroomCOverview?.ai.aiSuccessRate).toBeNull();

    for (const item of overviewBody.items) {
      expect(typeof item.submissionRate).toBe('number');
      expect(typeof item.overallSubmissionCoverage).toBe('number');
      if (item.ai.jobsTotal === 0) {
        expect(item.ai.aiSuccessRate).toBeNull();
      } else {
        expect(typeof item.ai.aiSuccessRate).toBe('number');
      }
    }

    const sortedByStudents = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({
        window: '7d',
        sort: 'studentsCount',
        order: 'desc',
      })
      .expect(200);
    const sortedBody = sortedByStudents.body as CourseOverviewResponse;
    expect(sortedBody.items.map(({ studentsCount }) => studentsCount)).toEqual([
      2, 1, 1,
    ]);
    expect(sortedBody.items[0]?.classroomId).toBe(classroomAId);

    const sortedByOverallSubmissionCoverage = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({
        window: '7d',
        sort: 'overallSubmissionCoverage',
        order: 'desc',
      })
      .expect(200);
    const sortedCoverageBody =
      sortedByOverallSubmissionCoverage.body as CourseOverviewResponse;
    const topCoverageClassroom = sortedCoverageBody.items[0];
    const secondCoverageClassroom = sortedCoverageBody.items[1];
    expect(topCoverageClassroom?.classroomId).toBe(classroomBId);
    expect(topCoverageClassroom?.overallSubmissionCoverage).toBe(1);
    expect(secondCoverageClassroom?.classroomId).toBe(classroomAId);
    expect(secondCoverageClassroom?.overallSubmissionCoverage).toBe(0.5);

    const pageLimited = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({
        window: '7d',
        page: 1,
        limit: 1,
      })
      .expect(200);
    const pageLimitedBody = pageLimited.body as CourseOverviewResponse;
    expect(pageLimitedBody.total).toBe(3);
    expect(pageLimitedBody.items.length).toBe(1);

    const limit100 = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({
        window: '7d',
        page: 1,
        limit: 100,
      })
      .expect(200);
    const limit100Body = limit100.body as CourseOverviewResponse;
    expect(limit100Body.limit).toBe(100);
    expect(limit100Body.items.length).toBe(3);

    await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({
        window: '7d',
        page: 1,
        limit: 101,
      })
      .expect(400);
  });

  it('supports window=all and defaults to all while preserving legacy windows', async () => {
    const legacyWindowOverview = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({ window: '24h' })
      .expect(200);
    const legacyWindowBody =
      legacyWindowOverview.body as CourseOverviewResponse;
    expect(legacyWindowBody.window).toBe('24h');

    const defaultWindowOverview = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .expect(200);
    const defaultWindowBody =
      defaultWindowOverview.body as CourseOverviewResponse;
    expect(defaultWindowBody.window).toBe('all');

    const readback = independentConnection?.db;
    const writer = connection?.db;
    if (!readback || !writer)
      throw new Error('Course overview requires MongoDB.');
    const referenceTime = new Date();
    const lowerBound = new Date(referenceTime.getTime() - 7 * 86_400_000);
    const beforeBound = new Date(lowerBound.getTime() - 1);
    const taskCollection = classroomTaskModel.collection.name;
    const submissionCollection = submissionModel.collection.name;
    const fixtures = [
      { name: taskCollection, id: classroomTaskAId, createdAt: lowerBound },
      {
        name: taskCollection,
        id: classroomTaskASecondId,
        createdAt: beforeBound,
      },
      {
        name: submissionCollection,
        id: submissionIds[0],
        createdAt: lowerBound,
      },
      {
        name: submissionCollection,
        id: submissionIds[2],
        createdAt: beforeBound,
      },
    ];
    const readCreatedAt = async (name: string, id: string) => {
      const row = await readback
        .collection<{ createdAt: Date }>(name)
        .findOne(
          { _id: new Types.ObjectId(id) },
          { projection: { createdAt: 1 }, signal: AbortSignal.timeout(5000) },
        );
      if (!row?.createdAt || !(row.createdAt instanceof Date)) {
        throw new Error('Missing course overview fixture date');
      }
      return row.createdAt;
    };
    const setCreatedAt = async (name: string, id: string, createdAt: Date) => {
      const result = await writer
        .collection(name)
        .updateOne(
          { _id: new Types.ObjectId(id) },
          { $set: { createdAt } },
          { maxTimeMS: 5000 },
        );
      expect(result.matchedCount).toBe(1);
      expect(await readCreatedAt(name, id)).toEqual(createdAt);
    };
    const originals = await Promise.all(
      fixtures.map(async ({ name, id }) => ({
        name,
        id,
        createdAt: await readCreatedAt(name, id),
      })),
    );
    const getClassroom = async (window: 'all' | '7d', now: Date) => {
      const response = await teacherAgent
        .get(`/api/courses/${courseId}/overview`)
        .query({ window })
        .timeout({ response: 5000, deadline: 10000 })
        .expect(200);
      expect(response.body).toMatchObject({
        window,
        generatedAt: now.toISOString(),
      });
      return (response.body as CourseOverviewResponse).items.find(
        (item) => item.classroomId === classroomAId,
      );
    };
    try {
      for (const { name, id, createdAt } of fixtures) {
        await setCreatedAt(name, id, createdAt);
      }
      jest.useFakeTimers({
        now: referenceTime,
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
      expect(await getClassroom('7d', referenceTime)).toMatchObject({
        publishedClassroomTasks: 1,
        distinctStudentsSubmitted: 1,
        overallSubmissionCoverage: 0.5,
        lateStudentsCount: 1,
        lateSubmissionsCount: 1,
      });
      expect(await getClassroom('all', referenceTime)).toMatchObject({
        publishedClassroomTasks: 2,
        distinctStudentsSubmitted: 2,
      });
      const afterBound = new Date(referenceTime.getTime() + 1);
      jest.setSystemTime(afterBound);
      expect(await getClassroom('7d', afterBound)).toMatchObject({
        publishedClassroomTasks: 0,
        distinctStudentsSubmitted: 0,
        overallSubmissionCoverage: 0,
        lateStudentsCount: 0,
        lateSubmissionsCount: 0,
      });
    } finally {
      jest.useRealTimers();
      for (const { name, id, createdAt } of originals) {
        await setCreatedAt(name, id, createdAt);
      }
    }
  });

  it('rejects invalid course overview window', async () => {
    const invalidWindowResponse = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({ window: 'not-supported' })
      .expect(400);

    const invalidWindowBody =
      invalidWindowResponse.body as ValidationErrorResponse;
    const message = invalidWindowBody.message;
    if (Array.isArray(message)) {
      const combinedMessage = message.map((item) => String(item)).join(' | ');
      expect(combinedMessage).toContain(
        'window must be one of the following values',
      );
      expect(combinedMessage).toContain('all');
      return;
    }
    expect(String(message)).toContain(
      'window must be one of the following values',
    );
    expect(String(message)).toContain('all');
  });

  it('restricts submission metrics to each classroom roster after removal and retains historical work', async () => {
    const studentCEmail = `studentC.course.overview.${Date.now()}@example.com`;
    const studentCHash = await bcrypt.hash(studentAPassword, 10);
    studentCId = new Types.ObjectId().toString();
    await userModel.create({
      _id: new Types.ObjectId(studentCId),
      email: studentCEmail,
      passwordHash: studentCHash,
      roles: ['student'],
    });
    const studentCAgent = request.agent(app.getHttpServer());
    await login(studentCAgent, studentCEmail, studentAPassword);
    await studentCAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomAJoinCode })
      .expect(201);

    const config = app.get(ConfigService);
    const cooldownKey = 'LEARNING_TASK_SUBMISSION_COOLDOWN_MS';
    const originalCooldown = config.get<number>(cooldownKey);
    config.set(cooldownKey, 0);
    try {
      const repeat = await studentAAgent
        .post(
          `/api/classrooms/${classroomAId}/tasks/${classroomTaskAId}/submissions`,
        )
        .send({
          expectedClassroomTaskVersion: instanceA.version,
          content: {
            codeText: 'const overviewRevisedAnswer = 2;',
            language: 'typescript',
          },
        })
        .expect(201);
      submissionIds.push((repeat.body as CreatedSubmissionResponse).id);
    } finally {
      config.set(cooldownKey, originalCooldown);
    }

    const getHistory = () =>
      submissionModel
        .find({ classroomTaskId: new Types.ObjectId(classroomTaskAId) })
        .select('_id studentId attemptNo isLate')
        .sort({ studentId: 1, attemptNo: 1 })
        .lean()
        .exec();
    const initialHistory = await getHistory();
    expect(
      initialHistory.map(({ studentId, attemptNo, isLate }) => ({
        studentId: studentId.toString(),
        attemptNo,
        isLate,
      })),
    ).toEqual([
      { studentId: studentAId, attemptNo: 1, isLate: true },
      { studentId: studentAId, attemptNo: 2, isLate: true },
      { studentId: studentBId, attemptNo: 1, isLate: true },
    ]);
    const historyFilter = {
      submissionId: { $in: initialHistory.map(({ _id }) => _id) },
    };
    const getFeedback = () =>
      feedbackModel
        .find(historyFilter)
        .select('_id')
        .sort({ _id: 1 })
        .lean()
        .exec();
    const initialFeedback = await getFeedback();
    expect(initialFeedback).toHaveLength(2);

    const getOverview = async () => {
      const result = await teacherAgent
        .get(`/api/courses/${courseId}/overview`)
        .query({ window: 'all' })
        .expect(200);
      const getMetrics = (classroomId: string) => {
        const row = (result.body as CourseOverviewResponse).items.find(
          (item) => item.classroomId === classroomId,
        );
        if (!row) throw new Error('Course overview classroom missing.');
        return {
          studentsCount: row.studentsCount,
          publishedClassroomTasks: row.publishedClassroomTasks,
          distinctStudentsSubmitted: row.distinctStudentsSubmitted,
          submissionRate: row.submissionRate,
          overallSubmissionCoverage: row.overallSubmissionCoverage,
          lateStudentsCount: row.lateStudentsCount,
          lateSubmissionsCount: row.lateSubmissionsCount,
          jobsTotal: row.ai.jobsTotal,
        };
      };
      return { A: getMetrics(classroomAId), B: getMetrics(classroomBId) };
    };
    const expectedB = {
      studentsCount: 1,
      publishedClassroomTasks: 1,
      distinctStudentsSubmitted: 1,
      submissionRate: 1,
      overallSubmissionCoverage: 1,
      lateStudentsCount: 1,
      lateSubmissionsCount: 1,
      jobsTotal: 1,
    };
    const before = await getOverview();
    expect(before).toEqual({
      A: {
        studentsCount: 3,
        publishedClassroomTasks: 2,
        distinctStudentsSubmitted: 2,
        submissionRate: 2 / 3,
        overallSubmissionCoverage: 1 / 3,
        lateStudentsCount: 2,
        lateSubmissionsCount: 3,
        jobsTotal: 2,
      },
      B: expectedB,
    });

    await teacherAgent
      .post(`/api/classrooms/${classroomAId}/students/${studentAId}/remove`)
      .send({ expectedVersion: studentAEnrollmentVersion })
      .expect(201);
    const afterFirstRemoval = await getOverview();
    expect(afterFirstRemoval).toEqual({
      A: {
        studentsCount: 2,
        publishedClassroomTasks: 2,
        distinctStudentsSubmitted: 1,
        submissionRate: 0.5,
        overallSubmissionCoverage: 0.25,
        lateStudentsCount: 1,
        lateSubmissionsCount: 1,
        jobsTotal: 2,
      },
      B: expectedB,
    });

    await teacherAgent
      .post(`/api/classrooms/${classroomAId}/students/${studentBId}/remove`)
      .send({ expectedVersion: studentBEnrollmentVersion })
      .expect(201);
    const afterSecondRemoval = await getOverview();
    expect(afterSecondRemoval).toEqual({
      A: {
        studentsCount: 1,
        publishedClassroomTasks: 2,
        distinctStudentsSubmitted: 0,
        submissionRate: 0,
        overallSubmissionCoverage: 0,
        lateStudentsCount: 0,
        lateSubmissionsCount: 0,
        jobsTotal: 2,
      },
      B: expectedB,
    });
    expect(await getHistory()).toEqual(initialHistory);
    expect(await getFeedback()).toEqual(initialFeedback);
    expect(await aiFeedbackJobModel.countDocuments(historyFilter)).toBe(2);
    console.info(
      'Course overview membership metrics',
      JSON.stringify({ before, afterFirstRemoval, afterSecondRemoval }),
    );
  });

  it('53B keeps the first submission and pending AI request in the same course overview snapshot', async () => {
    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({ code: interleave.code, name: '53B course', term: '2026-Spring' })
      .expect(201);
    interleave.courseId = (createdCourse.body as CreatedCourseResponse).id;
    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId: interleave.courseId, name: '53B classroom' })
      .expect(201);
    const classroom = createdClassroom.body as CreatedClassroomResponse;
    interleave.classroomId = classroom.id;
    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: interleave.code,
        description: 'Course overview first submission and AI request.',
        knowledgeModule: 'course-overview',
        status: 'DRAFT',
      })
      .expect(201);
    interleave.templateId = (createdTask.body as CreatedTaskResponse).id;
    const publishedTemplate = await teacherAgent
      .post(`/api/learning-tasks/tasks/${interleave.templateId}/publish`)
      .send({
        expectedVersion: (createdTask.body as CreatedTaskResponse).version,
      })
      .expect(201);
    const published = await teacherAgent
      .post(`/api/classrooms/${classroom.id}/tasks`)
      .send({
        taskId: interleave.templateId,
        expectedTaskVersion: (publishedTemplate.body as CreatedTaskResponse)
          .version,
      })
      .expect(201);
    const raceInstance = published.body as CreatedClassroomTaskResponse;
    interleave.classroomTaskId = raceInstance.id;
    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroom.joinCode })
      .expect(201);

    const overview = async () => {
      const response = await teacherAgent
        .get(`/api/courses/${interleave.courseId}/overview`)
        .query({ window: 'all' })
        .timeout({ response: 10000, deadline: 14000 })
        .expect(200);
      const { items, total } = response.body as CourseOverviewResponse;
      expect(total).toBe(1);
      expect(items).toHaveLength(1);
      const item = items[0];
      expect(item).toMatchObject({
        classroomId: classroom.id,
        studentsCount: 1,
        publishedClassroomTasks: 1,
      });
      return {
        distinctStudentsSubmitted: item.distinctStudentsSubmitted,
        submissionRate: item.submissionRate,
        overallSubmissionCoverage: item.overallSubmissionCoverage,
        jobsTotal: item.ai.jobsTotal,
        pendingJobs: item.ai.pendingJobs,
      };
    };
    const empty = {
      distinctStudentsSubmitted: 0,
      submissionRate: 0,
      overallSubmissionCoverage: 0,
      jobsTotal: 0,
      pendingJobs: 0,
    };
    const before = await overview();
    expect(before).toEqual(empty);

    const db = independentConnection?.db;
    if (!db)
      throw new Error('53B requires the independent readback connection');
    const opts = () => ({ maxTimeMS: 3500, signal: AbortSignal.timeout(4000) });
    const classroomTaskId = new Types.ObjectId(interleave.classroomTaskId);
    const member = new Types.ObjectId(studentAId);
    const scope = { classroomTaskId };
    expect(
      await db
        .collection(submissionModel.collection.name)
        .countDocuments(scope, opts()),
    ).toBe(0);
    expect(
      await db
        .collection(aiFeedbackJobModel.collection.name)
        .countDocuments(scope, opts()),
    ).toBe(0);

    let observeSubmission: (data: {
      rows: unknown;
      named: boolean;
      session: boolean;
    }) => void = () => undefined;
    const observed = new Promise<{
      rows: unknown;
      named: boolean;
      session: boolean;
    }>((resolve) => {
      observeSubmission = resolve;
    });
    let releaseSubmission: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      releaseSubmission = resolve;
    });
    let held = false;
    let jobReadStarted = false;
    const originalExec = Object.getOwnPropertyDescriptor(
      Aggregate.prototype,
      'exec',
    )?.value as (this: Aggregate<unknown>) => Promise<unknown>;
    const spy = jest
      .spyOn(Aggregate.prototype, 'exec')
      .mockImplementation(async function (this: Aggregate<unknown>) {
        const [match, group] = this.pipeline();
        const taskIds =
          match && '$match' in match
            ? (match.$match as { classroomTaskId?: { $in?: unknown[] } })
                .classroomTaskId?.$in
            : undefined;
        const target =
          taskIds?.length === 1 &&
          String(taskIds[0]) === classroomTaskId.toString();
        const model = this.model();
        if (target && model.modelName === AiFeedbackJob.name) {
          jobReadStarted = true;
        }
        const rows: unknown = await originalExec.call(this);
        if (
          !held &&
          target &&
          model.modelName === Submission.name &&
          group &&
          '$group' in group &&
          'hasLate' in group.$group
        ) {
          held = true;
          observeSubmission({
            rows,
            named: model.db === transactionConnection,
            session: !!this.options.session,
          });
          await waitForCourseOverview(released, 'Release 53B submission read');
        }
        return rows;
      });
    const inFlight = overview();
    void inFlight.catch(() => undefined);
    let during: Awaited<typeof inFlight>;
    let barrier: Awaited<typeof observed>;
    let submitted: mongo.WithId<Submission>;
    let pending: mongo.WithId<AiFeedbackJob>;
    try {
      barrier = await waitForCourseOverview(
        Promise.race([
          observed,
          inFlight.then(() => {
            throw new Error(
              '53B overview completed before the real submission aggregate',
            );
          }),
        ]),
        'Read the first 53B submission aggregate',
      );
      expect(barrier.rows).toEqual([]);
      expect(jobReadStarted).toBe(false);

      const submittedResponse = await studentAAgent
        .post(
          `/api/classrooms/${classroom.id}/tasks/${interleave.classroomTaskId}/submissions`,
        )
        .send({
          expectedClassroomTaskVersion: raceInstance.version,
          content: { codeText: 'const report53B = 1;', language: 'typescript' },
        })
        .timeout({ response: 5000, deadline: 6000 })
        .expect(201);
      const submission = submittedResponse.body as CreatedSubmissionResponse;
      submissionIds.push(submission.id);
      expect(submission.contentRevision).toBe(0);
      await studentAAgent
        .post(
          `/api/learning-tasks/submissions/${submission.id}/ai-feedback/request`,
        )
        .send({ expectedRevision: 0 })
        .timeout({ response: 5000, deadline: 6000 })
        .expect(200);

      const submissionObjectId = new Types.ObjectId(submission.id);
      const records = await db
        .collection<Submission>(submissionModel.collection.name)
        .find(scope, opts())
        .toArray();
      const jobs = await db
        .collection<AiFeedbackJob>(aiFeedbackJobModel.collection.name)
        .find(scope, opts())
        .toArray();
      expect(records).toHaveLength(1);
      expect(jobs).toHaveLength(1);
      [submitted] = records;
      [pending] = jobs;
      expect(submitted).toMatchObject({
        _id: submissionObjectId,
        studentId: member,
        classroomTaskId,
        attemptNo: 1,
        contentRevision: 0,
      });
      expect(pending).toMatchObject({
        submissionId: submissionObjectId,
        studentId: member,
        classroomTaskId,
        status: AiFeedbackJobStatus.Pending,
      });
      expect(
        await db
          .collection(feedbackModel.collection.name)
          .countDocuments(
            { submissionId: submissionObjectId, source: FeedbackSource.AI },
            opts(),
          ),
      ).toBe(0);
      expect(jobReadStarted).toBe(false);
      releaseSubmission();
      during = await inFlight;
      expect(jobReadStarted).toBe(true);
    } finally {
      releaseSubmission();
      await Promise.allSettled([inFlight]);
      spy.mockRestore();
    }
    const next = await overview();
    console.info(
      '53B course snapshot interleave',
      JSON.stringify({
        courseId: interleave.courseId,
        classroomId: classroom.id,
        classroomTaskId,
        studentId: studentAId,
        submissionId: submitted._id,
        attemptNo: submitted.attemptNo,
        contentRevision: submitted.contentRevision,
        jobId: pending._id,
        status: pending.status,
        barrier,
        before,
        during,
        next,
      }),
    );
    expect(next).toEqual({
      distinctStudentsSubmitted: 1,
      submissionRate: 1,
      overallSubmissionCoverage: 1,
      jobsTotal: 1,
      pendingJobs: 1,
    });
    expect(during).toEqual(empty);
    expect(barrier).toMatchObject({ named: true, session: true });
  });
});

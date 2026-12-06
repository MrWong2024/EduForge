import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import {
  Enrollment,
  EnrollmentStatus,
} from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { EnrollmentService } from '../src/modules/classrooms/enrollments/services/enrollment.service';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import {
  Aggregate,
  Connection,
  Model,
  Types,
  type AggregateOptions,
  type PipelineStage,
} from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
process.env.AI_FEEDBACK_DEBUG_ENABLED = 'true';
import { AppModule } from '../src/app.module';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
  runClassroomTaskTransaction,
} from '../src/lib/classroom-task-transaction';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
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
  FeedbackType,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackJobService } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service';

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
  createdAt: string;
  id: string;
  attemptNo: number;
  aiFeedbackStatus?: string;
};

type RequestAiFeedbackResponse = {
  submissionId: string;
  jobId: string;
  status: string;
  aiFeedbackStatus: string;
};

type StoredSubmission = Submission & { _id: Types.ObjectId; createdAt: Date };

type TopTag = { tag: string; count: number };

type TeacherDashboardResponse = {
  summary: { studentsCount: number; publishedTasksCount: number };
  archiveSuggestion: {
    suggested: boolean;
    reason: string | null;
    lastSubmissionAt: string | null;
  };
  tasks: Array<{
    classroomTaskId: string;
    taskId: string;
    submissionsCount: number;
    distinctStudentsSubmitted: number;
    lateSubmissionsCount: number;
    topTags: TopTag[];
    aiFeedback: {
      pending: number;
      running: number;
      succeeded: number;
      failed: number;
      dead: number;
      notRequested: number;
    };
  }>;
};

type AiMetricsResponse = {
  summary: { jobs: { running: number; succeeded: number } };
  feedback: {
    totalItems: number;
    avgItemsPerSubmission: number;
    topTags: TopTag[];
  };
};

async function waitForDashboardBarrier<T>(
  signal: Promise<T>,
  phase: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      signal,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(phase)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type StudentDashboardResponse = {
  items: Array<{
    classroom: { id: string; name: string; courseId: string; status: string };
    tasks: Array<{
      classroomTaskId: string;
      taskId: string;
      myLatestSubmission: {
        submissionId: string;
        attemptNo: number;
        createdAt: string;
        aiFeedbackStatus: string;
      } | null;
      mySubmissionsCount: number;
      completionStatus: {
        status: string;
        source: FeedbackSource | null;
        latestSubmissionId: string | null;
        teacherFeedbackCount: number;
        aiFeedbackCount: number;
      };
    }>;
  }>;
};

type StudentTaskSnapshotResponse = {
  latest: { submissionId: string; attemptNo: number } | null;
  completionStatus: StudentDashboardResponse['items'][number]['tasks'][number]['completionStatus'];
  submissions: Array<{
    id: string;
    attemptNo: number;
    feedbackItems?: Array<{ source: FeedbackSource }>;
  }>;
};

describe('Classroom Dashboards (e2e)', () => {
  jest.setTimeout(30000);
  let app: INestApplication<App>;
  let moduleFixture: TestingModule | undefined;
  let businessConnection: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let classroomTaskModel: Model<ClassroomTask>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let feedbackModel: Model<Feedback>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;

  const teacherId = new Types.ObjectId();
  const studentId = new Types.ObjectId();
  let courseId = '';
  let classroomId = '';
  let classroomTaskId = '';
  let taskId = '';
  const ownedCourseIds: Types.ObjectId[] = [];
  const ownedClassroomIds: Types.ObjectId[] = [];
  const ownedTaskIds: Types.ObjectId[] = [];
  const ownedInstanceIds: Types.ObjectId[] = [];
  const ownedSubmissionIds: Types.ObjectId[] = [];
  const ownedUserIds = [teacherId, studentId];
  let racePublication:
    | {
        classroomId: Types.ObjectId;
        taskId: Types.ObjectId;
        createdBy: Types.ObjectId;
      }
    | undefined;
  const raceSubmissionScopes: Array<{
    classroomTaskId: Types.ObjectId;
    studentId: Types.ObjectId;
  }> = [];
  let readbackConnection: Connection | undefined;
  const transactionModel = <T>(model: Model<T>) =>
    getClassroomTaskTransactionModel(
      app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      ),
      model,
    );
  let databaseVerified = false;

  const teacherEmail = `teacher.dashboard.${Date.now()}@example.com`;
  const studentEmail = `student.dashboard.${Date.now()}@example.com`;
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

  const createAdditionalTask = async (
    title: string,
    targetClassroomId = classroomId,
  ) => {
    const response = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title,
        description: 'Check dashboard aggregation.',
        knowledgeModule: 'basics',
        status: 'DRAFT',
      })
      .expect(201);
    const template = response.body as CreatedTaskResponse;
    ownedTaskIds.push(new Types.ObjectId(template.id));
    await teacherAgent
      .post(`/api/learning-tasks/tasks/${template.id}/publish`)
      .send({})
      .expect(201);
    const published = await teacherAgent
      .post(`/api/classrooms/${targetClassroomId}/tasks`)
      .send({ taskId: template.id })
      .expect(201);
    const instance = published.body as CreatedClassroomTaskResponse;
    ownedInstanceIds.push(new Types.ObjectId(instance.id));
    return instance;
  };

  beforeAll(async () => {
    businessConnection = await openAuthTestConnection();
    readbackConnection = await openAuthTestConnection();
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
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.use(cookieParser());
    userModel = app.get(getModelToken(User.name));
    await assertReportSnapshotE2eConnections(app, readbackConnection);
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    studentAgent = request.agent(app.getHttpServer());

    sessionModel = app.get(getModelToken(Session.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    taskModel = app.get(getModelToken(Task.name));
    submissionModel = app.get(getModelToken(Submission.name));
    feedbackModel = app.get(getModelToken(Feedback.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));
    databaseVerified = true;

    const [teacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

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
  });

  afterAll(async () => {
    const cleanup = async () => {
      if (!databaseVerified) return;
      await assertAuthTestConnection(userModel.db);
      const db = readbackConnection?.db;
      const writer = userModel.db.db;
      if (!db || !writer)
        throw new Error('Missing guarded dashboard cleanup connection');
      if (raceSubmissionScopes.length > 0) {
        const submissions = await db
          .collection(submissionModel.collection.name)
          .find(
            { $or: raceSubmissionScopes },
            {
              projection: { _id: 1 },
              readPreference: 'primary',
              timeoutMS: 5000,
            },
          )
          .toArray();
        ownedSubmissionIds.push(...submissions.map(({ _id }) => _id));
      }
      const ownedSubmissionRef = { submissionId: { $in: ownedSubmissionIds } };
      const ownedSubmissionFilter = {
        $or: [{ _id: { $in: ownedSubmissionIds } }, ...raceSubmissionScopes],
      };
      const ownedInstanceFilter = {
        $or: [
          { _id: { $in: ownedInstanceIds } },
          ...(racePublication ? [racePublication] : []),
        ],
      };
      const resetTokenModel = app.get<Model<PasswordResetToken>>(
        getModelToken(PasswordResetToken.name),
      );
      const ownedAuthRef = { userId: { $in: ownedUserIds } };
      const enrollmentModel = app.get<Model<Enrollment>>(
        getModelToken(Enrollment.name),
      );
      await cleanupFixtureRows(
        writer,
        db,
        {
          feedback: [feedbackModel.collection.name, ownedSubmissionRef],
          aiJobs: [aiFeedbackJobModel.collection.name, ownedSubmissionRef],
          submissions: [submissionModel.collection.name, ownedSubmissionFilter],
          classroomTasks: [
            classroomTaskModel.collection.name,
            ownedInstanceFilter,
          ],
          tasks: [taskModel.collection.name, { _id: { $in: ownedTaskIds } }],
          enrollments: [
            enrollmentModel.collection.name,
            { classroomId: { $in: ownedClassroomIds } },
          ],
          classrooms: [
            classroomModel.collection.name,
            { _id: { $in: ownedClassroomIds } },
          ],
          courses: [
            courseModel.collection.name,
            { _id: { $in: ownedCourseIds } },
          ],
          sessions: [sessionModel.collection.name, ownedAuthRef],
          passwordResetTokens: [resetTokenModel.collection.name, ownedAuthRef],
          users: [userModel.collection.name, { _id: { $in: ownedUserIds } }],
        },
        'Dashboard',
      );
    };
    await runFixtureSteps(
      {
        cleanup,
        closeApp: () => (app ? app.close() : moduleFixture?.close()),
        closeBusiness: () => businessConnection?.close(),
        closeReadback: () => readbackConnection?.close(),
        restoreEnvironment: () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('reads publication dates only for visibility or the returned dashboard page', async () => {
    const db = readbackConnection?.db;
    if (!db)
      throw new Error('Missing independent dashboard fixture connection');

    const timingStudentId = new Types.ObjectId();
    ownedUserIds.push(timingStudentId);
    const timingStudentEmail = `student.dashboard.dates.${timingStudentId.toHexString()}@example.com`;
    await userModel.create({
      _id: timingStudentId,
      email: timingStudentEmail,
      passwordHash: await bcrypt.hash(studentPassword, 10),
      roles: ['student'],
    });
    const dateStudent = request.agent(app.getHttpServer());
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(dateStudent, timingStudentEmail, studentPassword);

    const dateCourseCode = `DD${timingStudentId.toHexString()}`;
    const course = await teacherAgent
      .post('/api/courses')
      .send({
        code: dateCourseCode,
        name: 'Dashboard publication dates',
        term: '2026-Spring',
      })
      .expect(201);
    const { id: dateCourseId } = course.body as CreatedCourseResponse;
    ownedCourseIds.push(new Types.ObjectId(dateCourseId));

    const createAndJoin = async (name: string) => {
      const response = await teacherAgent
        .post('/api/classrooms')
        .send({ courseId: dateCourseId, name })
        .expect(201);
      const { id, joinCode } = response.body as CreatedClassroomResponse;
      ownedClassroomIds.push(new Types.ObjectId(id));
      await dateStudent
        .post('/api/classrooms/join')
        .send({ joinCode })
        .expect(201);
      return id;
    };
    const [currentClassroom, laterClassroom] = [
      await createAndJoin('First dashboard tie'),
      await createAndJoin('Second dashboard tie'),
    ].sort();
    const hiddenClassroom = await createAndJoin('Hidden dashboard page');
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const sharedCreatedAt = new Date(now - 60 * day);
    const visibleClassroomIds = [currentClassroom, laterClassroom].map(
      (id) => new Types.ObjectId(id),
    );
    const classrooms = db.collection<{ _id: Types.ObjectId; createdAt: Date }>(
      classroomModel.collection.name,
    );
    expect(
      await classrooms.updateMany(
        { _id: { $in: visibleClassroomIds }, teacherId },
        { $set: { createdAt: sharedCreatedAt } },
        { maxTimeMS: 5000 },
      ),
    ).toMatchObject({ matchedCount: 2, modifiedCount: 2 });
    const storedClassrooms = await classrooms
      .find(
        {
          _id: {
            $in: [...visibleClassroomIds, new Types.ObjectId(hiddenClassroom)],
          },
          teacherId,
        },
        {
          projection: { _id: 1, createdAt: 1 },
          readPreference: 'primary',
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      )
      .toArray();
    expect(storedClassrooms).toHaveLength(3);
    const classroomDates = new Map(
      storedClassrooms.map(({ _id, createdAt }) => [
        _id.toHexString(),
        createdAt,
      ]),
    );
    expect(classroomDates.get(currentClassroom)).toEqual(sharedCreatedAt);
    expect(classroomDates.get(laterClassroom)).toEqual(sharedCreatedAt);
    expect(classroomDates.get(hiddenClassroom)?.getTime()).toBeGreaterThan(
      sharedCreatedAt.getTime(),
    );

    const current = await createAdditionalTask(
      'Current due date',
      currentClassroom,
    );
    const historical = await createAdditionalTask(
      'Historical due date',
      currentClassroom,
    );
    const offPage = await createAdditionalTask(
      'Off-page due date',
      laterClassroom,
    );
    const instances = db.collection(classroomTaskModel.collection.name);
    const setDates = async (
      id: string,
      publishedAt: Date | string,
      dueAt?: Date,
    ) => {
      const result = await instances.updateOne(
        { _id: new Types.ObjectId(id) },
        dueAt === undefined
          ? { $set: { publishedAt }, $unset: { dueAt: '' } }
          : { $set: { publishedAt, dueAt } },
        { timeoutMS: 5000 },
      );
      expect(result.matchedCount).toBe(1);
    };
    const publication = new Date(now - 45 * day);
    const badPublication = publication.toISOString();
    const pastDeadline = new Date(now - 31 * day);
    const futureDeadline = new Date(now + day);
    const dashboard = (page = 1, includeHistorical = false) =>
      dateStudent.get('/api/classrooms/mine/dashboard').query({
        page,
        limit: 1,
        ...(includeHistorical ? { includeHistorical } : {}),
      });

    await setDates(historical.id, badPublication, pastDeadline);
    expect(
      await instances
        .aggregate(
          [
            { $match: { _id: new Types.ObjectId(historical.id) } },
            {
              $project: {
                _id: 0,
                publishedAt: { $type: '$publishedAt' },
                dueAt: { $type: '$dueAt' },
              },
            },
          ],
          { readPreference: 'primary', timeoutMS: 5000 },
        )
        .toArray(),
    ).toEqual([{ publishedAt: 'string', dueAt: 'date' }]);
    const defaultWithHidden = await dashboard();
    const includeHistoricalWithBadDate = await dashboard(1, true);

    await setDates(historical.id, badPublication);
    const requiredForVisibility = await dashboard();
    await setDates(historical.id, publication, pastDeadline);
    const restoredDefault = await dashboard();
    const restoredHistory = await dashboard(1, true);

    await setDates(offPage.id, badPublication, futureDeadline);
    const differentPage = await dashboard();
    const requestedBadPage = await dashboard(2);
    await setDates(offPage.id, publication, futureDeadline);
    const restoredSecondPage = await dashboard(2);

    expect({
      defaultWithHidden: defaultWithHidden.status,
      includeHistorical: includeHistoricalWithBadDate.status,
      requiredForVisibility: requiredForVisibility.status,
      restoredDefault: restoredDefault.status,
      restoredHistory: restoredHistory.status,
      differentPage: differentPage.status,
      requestedBadPage: requestedBadPage.status,
      restoredSecondPage: restoredSecondPage.status,
    }).toEqual({
      defaultWithHidden: 200,
      includeHistorical: 500,
      requiredForVisibility: 500,
      restoredDefault: 200,
      restoredHistory: 200,
      differentPage: 200,
      requestedBadPage: 500,
      restoredSecondPage: 200,
    });

    for (const response of [
      includeHistoricalWithBadDate,
      requiredForVisibility,
      requestedBadPage,
    ]) {
      expect(response.body).toEqual({
        statusCode: 500,
        message: 'Internal Server Error',
      });
    }
    const expectPage = (
      response: request.Response,
      room: string,
      ids: string[],
    ) => {
      expect(response.body).toMatchObject({ total: 2, limit: 1 });
      const { items } = response.body as StudentDashboardResponse;
      expect(items.map(({ classroom }) => classroom.id)).toEqual([room]);
      expect(items[0].classroom).toMatchObject({
        courseId: dateCourseId,
        status: 'ACTIVE',
        course: {
          id: dateCourseId,
          code: dateCourseCode,
          name: 'Dashboard publication dates',
          term: '2026-Spring',
        },
        teacher: { id: teacherId.toHexString(), name: null, employeeNo: null },
      });
      expect(
        items[0].tasks.map(({ classroomTaskId }) => classroomTaskId),
      ).toEqual(ids);
    };
    for (const response of [
      defaultWithHidden,
      restoredDefault,
      differentPage,
    ]) {
      expectPage(response, currentClassroom, [current.id]);
    }
    expectPage(restoredHistory, currentClassroom, [current.id, historical.id]);
    expectPage(restoredSecondPage, laterClassroom, [offPage.id]);
    const beyondVisiblePages = await dashboard(3).expect(200);
    expect(beyondVisiblePages.body).toMatchObject({
      total: 2,
      page: 3,
      items: [],
    });
  });

  it('keeps the task list and archive advice on the same read during publication', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    const courseResponse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `D34-${teacherId.toHexString()}`,
        name: 'Dashboard publication race',
        term: 'e2e',
      })
      .expect(201);
    const raceCourse = courseResponse.body as CreatedCourseResponse;
    ownedCourseIds.push(new Types.ObjectId(raceCourse.id));
    const classroomResponse = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId: raceCourse.id, name: 'Old empty classroom' })
      .expect(201);
    const raceClassroom = classroomResponse.body as CreatedClassroomResponse;
    const raceClassroomId = new Types.ObjectId(raceClassroom.id);
    ownedClassroomIds.push(raceClassroomId);
    const backdated = await classroomModel.collection.updateOne(
      { _id: raceClassroomId, teacherId },
      { $set: { createdAt: new Date('2024-01-01T00:00:00.000Z') } },
      { timeoutMS: 5000 },
    );
    expect(backdated.modifiedCount).toBe(1);

    const templateResponse = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Publish during a dashboard read',
        description: 'Synthetic template for the dashboard consistency check.',
        knowledgeModule: 'basics',
        status: 'PUBLISHED',
      })
      .expect(201);
    const template = templateResponse.body as CreatedTaskResponse;
    const templateId = new Types.ObjectId(template.id);
    ownedTaskIds.push(templateId);
    racePublication = {
      classroomId: raceClassroomId,
      taskId: templateId,
      createdBy: teacherId,
    };
    const db = readbackConnection?.db;
    if (!db) throw new Error('Missing guarded dashboard publication readback');

    const getDashboard = () =>
      teacherAgent
        .get(`/api/classrooms/${raceClassroom.id}/dashboard`)
        .timeout({ deadline: 18000 })
        .expect(200);
    const summarize = (body: TeacherDashboardResponse) => ({
      taskIds: body.tasks.map((task) => task.classroomTaskId),
      publishedTasksCount: body.summary.publishedTasksCount,
      suggested: body.archiveSuggestion.suggested,
      reason: body.archiveSuggestion.reason,
    });
    const expectedEmpty = {
      taskIds: [],
      publishedTasksCount: 0,
      suggested: true,
      reason: 'NO_ACTIVE_TASKS_AND_NO_RECENT_SUBMISSIONS',
    };
    const before = summarize(
      (await getDashboard()).body as TeacherDashboardResponse,
    );
    expect(before).toEqual(expectedEmpty);

    let readCompleted!: (ids: string[]) => void;
    const observedRead = new Promise<string[]>((resolve) => {
      readCompleted = resolve;
    });
    let releaseRead!: () => void;
    const readReleased = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const taskReadModel = transactionModel(classroomTaskModel);
    const aggregate = taskReadModel.aggregate.bind(
      taskReadModel,
    ) as typeof classroomTaskModel.aggregate;
    let held = false;
    const aggregateSpy = jest
      .spyOn(taskReadModel, 'aggregate')
      .mockImplementation(
        (pipeline?: PipelineStage[], options?: AggregateOptions) => {
          const query = aggregate<{ _id: Types.ObjectId }>(pipeline, options);
          const match = query.pipeline()[0];
          if (!held && match && '$match' in match) {
            const target: unknown = match.$match.classroomId;
            if (
              target instanceof Types.ObjectId &&
              target.equals(raceClassroomId)
            ) {
              held = true;
              const execute = query.exec.bind(query) as typeof query.exec;
              jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
                const rows = await execute();
                readCompleted(rows.map(({ _id }) => _id.toHexString()));
                await waitForDashboardBarrier(
                  readReleased,
                  'Release dashboard task read',
                  12000,
                );
                return rows;
              });
            }
          }
          return query;
        },
      );
    const pending = getDashboard().then((response) => response);

    let published!: CreatedClassroomTaskResponse;
    let persisted!: { id: string; status: string; dueAt: Date | null };
    let taskIdsRead!: string[];
    try {
      taskIdsRead = await waitForDashboardBarrier(
        Promise.race([
          observedRead,
          pending.then(() => {
            throw new Error(
              'Dashboard responded before the task read was held',
            );
          }),
        ]),
        'Read actual classroom task aggregation',
        5000,
      );
      expect(taskIdsRead).toEqual([]);
      const publication = await teacherAgent
        .post(`/api/classrooms/${raceClassroom.id}/tasks`)
        .send({ taskId: template.id })
        .timeout({ deadline: 6000 })
        .expect(201);
      published = publication.body as CreatedClassroomTaskResponse;
      const instanceId = new Types.ObjectId(published.id);
      ownedInstanceIds.push(instanceId);
      const instance = await db
        .collection<ClassroomTask>(classroomTaskModel.collection.name)
        .findOne(
          { _id: instanceId, ...racePublication },
          { readPreference: 'primary', timeoutMS: 5000 },
        );
      if (!instance)
        throw new Error(
          'Published instance was missing from independent Mongo readback',
        );
      expect(instance.status).toBe('ACTIVE');
      expect(instance.dueAt ?? null).toBeNull();
      persisted = {
        id: instance._id.toHexString(),
        status: instance.status,
        dueAt: instance.dueAt ?? null,
      };
    } finally {
      releaseRead();
      await Promise.allSettled([pending]);
      aggregateSpy.mockRestore();
    }

    const during = summarize((await pending).body as TeacherDashboardResponse);
    const after = summarize(
      (await getDashboard()).body as TeacherDashboardResponse,
    );
    console.info(
      'Dashboard publication race:',
      JSON.stringify({
        before,
        taskIdsRead,
        publication: { httpStatus: 201, id: published.id },
        persisted,
        during,
        after,
      }),
    );
    expect(after).toEqual({
      taskIds: [published.id],
      publishedTasksCount: 1,
      suggested: false,
      reason: null,
    });
    expect(during).toEqual(expectedEmpty);

    // Legacy history can reference an instance whose template no longer exists.
    const orphanInstanceId = new Types.ObjectId();
    const orphanTemplateId = new Types.ObjectId();
    const recentSubmissionAt = new Date();
    const recentSubmissionId = new Types.ObjectId();
    ownedInstanceIds.push(orphanInstanceId);
    ownedSubmissionIds.push(recentSubmissionId);
    await classroomTaskModel.collection.insertOne({
      _id: orphanInstanceId,
      classroomId: raceClassroomId,
      taskId: orphanTemplateId,
      status: 'ACTIVE',
      publishedAt: recentSubmissionAt,
      createdBy: teacherId,
      taskSnapshot: {
        title: 'Orphaned published task',
        description: 'Published instructions for the historical submission.',
        knowledgeModule: 'History',
      },
    });
    await submissionModel.collection.insertOne({
      _id: recentSubmissionId,
      studentId,
      classroomTaskId: orphanInstanceId,
      taskId: orphanTemplateId,
      content: { codeText: 'return true;', language: 'typescript' },
      contentRevision: 0,
      attemptNo: 1,
      status: SubmissionStatus.Submitted,
      submittedAt: recentSubmissionAt,
      createdAt: recentSubmissionAt,
      updatedAt: recentSubmissionAt,
      isLate: false,
      lateBySeconds: 0,
    });
    const legacy = (await getDashboard()).body as TeacherDashboardResponse;
    expect(summarize(legacy)).toEqual(after);
    expect(legacy.archiveSuggestion.lastSubmissionAt).toBe(
      recentSubmissionAt.toISOString(),
    );
    console.info(
      'Dashboard missing-template history:',
      JSON.stringify({
        orphanInstanceId,
        displayedTaskIds: summarize(legacy).taskIds,
        lastSubmissionAt: legacy.archiveSuggestion.lastSubmissionAt,
      }),
    );
  });

  it('keeps task submission counts, AI scope, and archive advice consistent during the first late submission', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    const courseResponse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `D52-${teacherId.toHexString()}`,
        name: 'Dashboard submission race',
        term: 'e2e',
      })
      .expect(201);
    const course = courseResponse.body as CreatedCourseResponse;
    ownedCourseIds.push(new Types.ObjectId(course.id));
    const classroomResponse = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId: course.id, name: 'Classroom with an old deadline' })
      .expect(201);
    const classroom = classroomResponse.body as CreatedClassroomResponse;
    const classroomObjectId = new Types.ObjectId(classroom.id);
    ownedClassroomIds.push(classroomObjectId);
    const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const backdated = await classroomModel.collection.updateOne(
      { _id: classroomObjectId, teacherId },
      { $set: { createdAt: oldDate } },
      { timeoutMS: 5000 },
    );
    expect(backdated.modifiedCount).toBe(1);
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroom.joinCode })
      .expect(201);
    const templateResponse = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'First late submission during dashboard read',
        description: 'Synthetic template for the submission consistency check.',
        knowledgeModule: 'basics',
        status: 'PUBLISHED',
      })
      .expect(201);
    const template = templateResponse.body as CreatedTaskResponse;
    ownedTaskIds.push(new Types.ObjectId(template.id));
    const publication = await teacherAgent
      .post(`/api/classrooms/${classroom.id}/tasks`)
      .send({
        taskId: template.id,
        dueAt: oldDate.toISOString(),
        settings: { allowLate: true },
      })
      .expect(201);
    const instance = publication.body as CreatedClassroomTaskResponse;
    const instanceId = new Types.ObjectId(instance.id);
    ownedInstanceIds.push(instanceId);
    const submissionScope = { classroomTaskId: instanceId, studentId };
    raceSubmissionScopes.push(submissionScope);
    const db = readbackConnection?.db;
    if (!db) throw new Error('Missing guarded dashboard submission readback');
    const submissions = db.collection<StoredSubmission>(
      submissionModel.collection.name,
    );
    const jobs = db.collection<AiFeedbackJob>(
      aiFeedbackJobModel.collection.name,
    );
    const readOptions = { readPreference: 'primary', timeoutMS: 5000 } as const;

    const getDashboard = () =>
      teacherAgent
        .get(`/api/classrooms/${classroom.id}/dashboard`)
        .timeout({ deadline: 18000 })
        .expect(200);
    const summarize = (body: TeacherDashboardResponse) => {
      const row = body.tasks.find(
        (task) => task.classroomTaskId === instance.id,
      );
      return {
        submissionsCount: row?.submissionsCount,
        distinctStudentsSubmitted: row?.distinctStudentsSubmitted,
        lateSubmissionsCount: row?.lateSubmissionsCount,
        aiFeedback: row?.aiFeedback,
        lastSubmissionAt: body.archiveSuggestion.lastSubmissionAt,
        suggested: body.archiveSuggestion.suggested,
      };
    };
    const before = summarize(
      (await getDashboard()).body as TeacherDashboardResponse,
    );
    const emptyAiCounts = {
      pending: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
      notRequested: 0,
    };
    expect(before).toEqual({
      submissionsCount: 0,
      distinctStudentsSubmitted: 0,
      lateSubmissionsCount: 0,
      aiFeedback: emptyAiCounts,
      lastSubmissionAt: null,
      suggested: true,
    });
    expect(await submissions.countDocuments(submissionScope, readOptions)).toBe(
      0,
    );

    let readCompleted!: () => void;
    const observedRead = new Promise<void>((resolve) => {
      readCompleted = resolve;
    });
    let releaseRead!: () => void;
    const readReleased = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const submissionReadModel = transactionModel(submissionModel);
    const aggregate = submissionReadModel.aggregate.bind(
      submissionReadModel,
    ) as typeof submissionModel.aggregate;
    let held = false;
    const readSpy = jest
      .spyOn(submissionReadModel, 'aggregate')
      .mockImplementation(
        (pipeline?: PipelineStage[], options?: AggregateOptions) => {
          const query = aggregate<unknown>(pipeline, options);
          const match = query.pipeline()[0];
          const taskIds =
            match && '$match' in match
              ? (match.$match.classroomTaskId as { $in?: Types.ObjectId[] })
                  ?.$in
              : undefined;
          if (!held && taskIds?.length === 1 && instanceId.equals(taskIds[0])) {
            held = true;
            const execute = query.exec.bind(query) as typeof query.exec;
            jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
              const rows = await execute();
              expect(rows).toEqual([]);
              readCompleted();
              await waitForDashboardBarrier(
                readReleased,
                'Release dashboard submission read',
                12000,
              );
              return rows;
            });
          }
          return query;
        },
      );
    const pending = getDashboard().then((response) => response);

    let submitted: CreatedSubmissionResponse;
    let requested: RequestAiFeedbackResponse;
    let submissionHttpStatus: number;
    let aiRequestHttpStatus: number;
    try {
      await waitForDashboardBarrier(
        Promise.race([
          observedRead,
          pending.then(() => {
            throw new Error(
              'Dashboard responded before the Submission read was held',
            );
          }),
        ]),
        'Read actual dashboard submissions from Mongo',
        5000,
      );
      const submission = await studentAgent
        .post(
          `/api/classrooms/${classroom.id}/tasks/${instance.id}/submissions`,
        )
        .send({ content: { codeText: 'return 52;', language: 'typescript' } })
        .timeout({ deadline: 6000 })
        .expect(201);
      submissionHttpStatus = submission.status;
      submitted = submission.body as CreatedSubmissionResponse;
      ownedSubmissionIds.push(new Types.ObjectId(submitted.id));
      const aiRequest = await studentAgent
        .post(
          `/api/learning-tasks/submissions/${submitted.id}/ai-feedback/request`,
        )
        .send({ expectedRevision: submitted.contentRevision })
        .timeout({ deadline: 5000 })
        .expect(200);
      aiRequestHttpStatus = aiRequest.status;
      requested = aiRequest.body as RequestAiFeedbackResponse;
      expect(requested).toMatchObject({
        submissionId: submitted.id,
        status: AiFeedbackJobStatus.Pending,
        aiFeedbackStatus: 'PENDING',
      });
    } finally {
      releaseRead();
      await Promise.allSettled([pending]);
      readSpy.mockRestore();
    }
    const submissionId = new Types.ObjectId(submitted.id);
    const [persisted, job] = await Promise.all([
      submissions.findOne(
        { _id: submissionId, ...submissionScope },
        readOptions,
      ),
      jobs.findOne({ submissionId }, readOptions),
    ]);
    if (!persisted || !job) {
      throw new Error(
        'Missing independently verified late submission or AI job',
      );
    }
    expect(persisted).toMatchObject({
      _id: submissionId,
      taskId: new Types.ObjectId(template.id),
      ...submissionScope,
      createdAt: new Date(submitted.createdAt),
      isLate: true,
      attemptNo: 1,
    });
    expect(job).toMatchObject({
      _id: new Types.ObjectId(requested.jobId),
      submissionId,
      taskId: persisted.taskId,
      ...submissionScope,
      status: AiFeedbackJobStatus.Pending,
    });
    const during = summarize((await pending).body as TeacherDashboardResponse);
    const after = summarize(
      (await getDashboard()).body as TeacherDashboardResponse,
    );
    const createdAt = persisted.createdAt.toISOString();
    console.info(
      'Dashboard submission race:',
      JSON.stringify({
        classroomId: classroom.id,
        before,
        submission: {
          httpStatus: submissionHttpStatus,
          id: persisted._id,
          classroomTaskId: persisted.classroomTaskId,
          taskId: persisted.taskId,
          studentId: persisted.studentId,
          createdAt,
          isLate: persisted.isLate,
        },
        job: {
          httpStatus: aiRequestHttpStatus,
          id: job._id,
          submissionId: job.submissionId,
          classroomTaskId: job.classroomTaskId,
          taskId: job.taskId,
          studentId: job.studentId,
          status: job.status,
        },
        during,
        after,
      }),
    );
    expect(after).toEqual({
      submissionsCount: 1,
      distinctStudentsSubmitted: 1,
      lateSubmissionsCount: 1,
      aiFeedback: { ...emptyAiCounts, pending: 1 },
      lastSubmissionAt: createdAt,
      suggested: false,
    });
    expect(during).toEqual(before);
  });

  it('teacher and student dashboards reflect classroom task and AI status change', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `CS${Date.now()}`,
        name: 'Dashboard 101',
        term: '2026-Spring',
      })
      .expect(201);
    const courseBody = createdCourse.body as CreatedCourseResponse;
    courseId = courseBody.id;
    ownedCourseIds.push(new Types.ObjectId(courseId));

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: 'Dash-A',
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    classroomId = classroomBody.id;
    ownedClassroomIds.push(new Types.ObjectId(classroomId));

    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Dashboard Lab',
        description: 'Check dashboard aggregation.',
        knowledgeModule: 'basics',
        status: 'DRAFT',
      })
      .expect(201);
    const taskBody = createdTask.body as CreatedTaskResponse;
    taskId = taskBody.id;
    ownedTaskIds.push(new Types.ObjectId(taskId));

    await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({})
      .expect(201);

    const createdClassroomTask = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .send({
        taskId,
        dueAt: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
        settings: {
          allowLate: true,
        },
      })
      .expect(201);
    const classroomTaskBody =
      createdClassroomTask.body as CreatedClassroomTaskResponse;
    classroomTaskId = classroomTaskBody.id;
    ownedInstanceIds.push(new Types.ObjectId(classroomTaskId));

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);

    const teacherDashboard = await teacherAgent
      .get(`/api/classrooms/${classroomId}/dashboard`)
      .expect(200);
    const teacherBody = teacherDashboard.body as TeacherDashboardResponse;
    expect(teacherBody.summary.studentsCount).toBeGreaterThanOrEqual(1);
    const teacherTaskIds = teacherBody.tasks.map(
      (task) => task.classroomTaskId,
    );
    expect(teacherTaskIds).toContain(classroomTaskId);

    const createdSubmission = await studentAgent
      .post(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/submissions`,
      )
      .send({
        content: {
          codeText: 'function dashboardLab() { return true; }',
          language: 'typescript',
        },
      })
      .expect(201);
    const submissionBody = createdSubmission.body as CreatedSubmissionResponse;
    const submissionId = submissionBody.id;
    const oldSubmissionId = new Types.ObjectId(submissionId);
    ownedSubmissionIds.push(oldSubmissionId);
    await studentAgent
      .post(
        '/api/learning-tasks/submissions/' +
          submissionBody.id +
          '/ai-feedback/request',
      )
      .send({ expectedRevision: submissionBody.contentRevision })
      .expect(200);

    const studentDashboardBefore = await studentAgent
      .get('/api/classrooms/mine/dashboard')
      .query({ status: 'ACTIVE', page: 1, limit: 20 })
      .expect(200);
    const studentBodyBefore =
      studentDashboardBefore.body as StudentDashboardResponse;
    const studentClassroom = studentBodyBefore.items.find(
      (item) => item.classroom.id === classroomId,
    );
    expect(studentClassroom).toBeDefined();
    const studentTaskBefore = studentClassroom?.tasks.find(
      (task) => task.classroomTaskId === classroomTaskId,
    );
    expect(studentTaskBefore).toBeDefined();
    expect(studentTaskBefore?.mySubmissionsCount).toBe(1);
    expect(studentTaskBefore?.myLatestSubmission?.submissionId).toBe(
      submissionId,
    );
    expect(studentTaskBefore?.myLatestSubmission?.aiFeedbackStatus).toBe(
      'PENDING',
    );

    // The real processor can claim from the entire test database by default.
    const findOneAndUpdate = aiFeedbackJobModel.findOneAndUpdate.bind(
      aiFeedbackJobModel,
    ) as typeof aiFeedbackJobModel.findOneAndUpdate;
    const ownJob = jest
      .spyOn(aiFeedbackJobModel, 'findOneAndUpdate')
      .mockImplementation((...args) =>
        findOneAndUpdate(...args)
          .where('submissionId')
          .equals(oldSubmissionId),
      );
    try {
      await teacherAgent
        .post('/api/learning-tasks/ai-feedback/jobs/process-once')
        .send({ batchSize: 1 })
        .expect(201);
    } finally {
      ownJob.mockRestore();
    }

    const studentDashboardAfter = await studentAgent
      .get('/api/classrooms/mine/dashboard')
      .query({ status: 'ACTIVE', page: 1, limit: 20 })
      .expect(200);
    const studentBodyAfter =
      studentDashboardAfter.body as StudentDashboardResponse;
    const studentClassroomAfter = studentBodyAfter.items.find(
      (item) => item.classroom.id === classroomId,
    );
    const studentTaskAfter = studentClassroomAfter?.tasks.find(
      (task) => task.classroomTaskId === classroomTaskId,
    );
    expect(studentTaskAfter?.myLatestSubmission?.aiFeedbackStatus).toBe(
      'SUCCEEDED',
    );

    await teacherAgent
      .post(`/api/learning-tasks/submissions/${submissionId}/feedback`)
      .send({
        expectedRevision: submissionBody.contentRevision,
        source: 'TEACHER',
        type: 'BUG',
        severity: 'ERROR',
        message: 'Synthetic error belonging to the old attempt',
      })
      .expect(201);

    const olderCreatedAt = new Date('2024-01-01T00:00:00.000Z');
    // Seed a known historical row and a skipped attempt without bypassing any indexes.
    const storedHistory = await submissionModel.updateOne(
      { _id: oldSubmissionId },
      {
        $set: {
          status: SubmissionStatus.Evaluated,
          'content.codeText': '/* historical dashboard source */\n'.repeat(512),
          'content.submissionNote': 'Historical dashboard note\n'.repeat(256),
        },
      },
    );
    expect(storedHistory.matchedCount).toBe(1);
    expect(new Date(submissionBody.createdAt).getTime()).toBeGreaterThan(
      olderCreatedAt.getTime(),
    );
    const latestSubmissionId = new Types.ObjectId();
    ownedSubmissionIds.push(latestSubmissionId);
    await submissionModel.collection.insertOne({
      _id: latestSubmissionId,
      studentId,
      taskId: new Types.ObjectId(taskId),
      classroomTaskId: new Types.ObjectId(classroomTaskId),
      attemptNo: 4,
      createdAt: olderCreatedAt,
      updatedAt: olderCreatedAt,
      submittedAt: olderCreatedAt,
      isLate: false,
      lateBySeconds: 0,
      status: SubmissionStatus.Submitted,
      contentRevision: 0,
      content: { codeText: 'return 4;', language: 'typescript' },
    });

    const { id: pendingTaskId } = await createAdditionalTask(
      'Pending dashboard lab',
    );
    const { id: emptyTaskId } = await createAdditionalTask(
      'Empty dashboard lab',
    );
    const pendingResponse = await studentAgent
      .post(`/api/classrooms/${classroomId}/tasks/${pendingTaskId}/submissions`)
      .send({ content: { codeText: 'return 1;', language: 'typescript' } })
      .expect(201);
    const pending = pendingResponse.body as CreatedSubmissionResponse;
    const pendingSubmissionId = new Types.ObjectId(pending.id);
    ownedSubmissionIds.push(pendingSubmissionId);
    await studentAgent
      .post(`/api/learning-tasks/submissions/${pending.id}/ai-feedback/request`)
      .send({ expectedRevision: pending.contentRevision })
      .expect(200);

    const matchingRows = await submissionModel.countDocuments({
      studentId,
      classroomTaskId: {
        $in: [classroomTaskId, pendingTaskId, emptyTaskId].map(
          (id) => new Types.ObjectId(id),
        ),
      },
    });
    expect(matchingRows).toBe(3);

    const aggregateSpy = jest.spyOn(
      transactionModel(submissionModel),
      'aggregate',
    );
    const execSpy = jest.spyOn(Aggregate.prototype, 'exec');
    const statusSpy = jest.spyOn(
      app.get(AiFeedbackJobService),
      'getStatusMapBySubmissionIds',
    );
    try {
      const dashboard = await studentAgent
        .get('/api/classrooms/mine/dashboard')
        .query({ status: 'ACTIVE', page: 1, limit: 20 })
        .expect(200);
      const body = dashboard.body as StudentDashboardResponse;
      const tasks = body.items.find(
        (item) => item.classroom.id === classroomId,
      )?.tasks;
      expect(tasks).toHaveLength(3);
      const findTask = (id: string) =>
        tasks?.find((task) => task.classroomTaskId === id);
      expect(findTask(classroomTaskId)).toMatchObject({
        mySubmissionsCount: 2,
        myLatestSubmission: {
          submissionId: latestSubmissionId.toString(),
          attemptNo: 4,
          createdAt: olderCreatedAt.toISOString(),
          aiFeedbackStatus: 'NOT_REQUESTED',
        },
        completionStatus: {
          status: 'NO_FEEDBACK',
          latestSubmissionId: latestSubmissionId.toString(),
          teacherFeedbackCount: 0,
          aiFeedbackCount: 0,
        },
      });
      expect(findTask(pendingTaskId)).toMatchObject({
        mySubmissionsCount: 1,
        myLatestSubmission: {
          submissionId: pending.id,
          attemptNo: 1,
          aiFeedbackStatus: 'PENDING',
        },
        completionStatus: {
          status: 'NO_FEEDBACK',
          latestSubmissionId: pending.id,
        },
      });
      expect(findTask(emptyTaskId)).toMatchObject({
        mySubmissionsCount: 0,
        myLatestSubmission: null,
        completionStatus: {
          status: 'NOT_SUBMITTED',
          latestSubmissionId: null,
        },
      });

      expect(aggregateSpy).toHaveBeenCalledTimes(1);
      const aggregation: unknown = aggregateSpy.mock.results[0]?.value;
      const execIndex = execSpy.mock.contexts.indexOf(aggregation);
      const result = execSpy.mock.results[execIndex];
      if (result?.type !== 'return') {
        throw new Error('The dashboard did not execute the submission query');
      }
      const aggregateRows: unknown = await result.value;
      if (!Array.isArray(aggregateRows)) {
        throw new Error('Expected a row list from MongoDB');
      }
      expect(aggregateRows).toHaveLength(2);
      expect(aggregateRows).toEqual(
        expect.arrayContaining([
          {
            _id: new Types.ObjectId(classroomTaskId),
            count: 2,
            hasInvalidCreatedAt: false,
            latest: {
              _id: latestSubmissionId,
              attemptNo: 4,
              createdAt: olderCreatedAt,
            },
          },
          {
            _id: new Types.ObjectId(pendingTaskId),
            count: 1,
            hasInvalidCreatedAt: false,
            latest: {
              _id: pendingSubmissionId,
              attemptNo: 1,
              createdAt: new Date(pending.createdAt),
            },
          },
        ]),
      );
      expect(statusSpy).toHaveBeenCalledTimes(1);
      expect(statusSpy).toHaveBeenCalledWith(
        expect.arrayContaining([latestSubmissionId, pendingSubmissionId]),
        'primary',
        expect.anything(),
      );
      expect(statusSpy.mock.calls[0]?.[2]?.referenceTime).toBeInstanceOf(Date);
      const queriedIds = statusSpy.mock.calls[0]?.[0];
      expect(queriedIds).toHaveLength(2);
      const firstRow = aggregateRows[0] as {
        latest: { _id: Types.ObjectId; attemptNo: number; createdAt: Date };
      };
      console.info(
        JSON.stringify({
          dashboardSubmissionEvidence: {
            matchingRows,
            aggregationRows: aggregateRows.length,
            fields: Object.keys(firstRow),
            latestFields: Object.keys(firstRow.latest),
            previousSubmissionId: submissionId,
            latestSubmissionIds: queriedIds?.map((id) => id.toString()),
            statusBatches: statusSpy.mock.calls.length,
            skippedAttemptLatest: latestSubmissionId.toString(),
            pendingLatest: pending.id,
          },
        }),
      );
    } finally {
      statusSpy.mockRestore();
      execSpy.mockRestore();
      aggregateSpy.mockRestore();
    }
  });

  it('enforces classroom member-or-owner and role access boundaries', async () => {
    const outsiderEmail = `student.outsider.${Date.now()}@example.com`;
    const outsiderPassword = 'StudentPass123!';
    const outsiderAgent = request.agent(app.getHttpServer());

    const outsiderHash = await bcrypt.hash(outsiderPassword, 10);
    const outsider = await userModel.create({
      _id: new Types.ObjectId(),
      email: outsiderEmail,
      passwordHash: outsiderHash,
      roles: ['student'],
    });
    ownedUserIds.push(outsider._id);

    try {
      await login(teacherAgent, teacherEmail, teacherPassword);
      await login(studentAgent, studentEmail, studentPassword);
      await login(outsiderAgent, outsiderEmail, outsiderPassword);

      const createdCourse = await teacherAgent
        .post('/api/courses')
        .send({
          code: `CS${Date.now()}`,
          name: 'RBAC Class',
          term: '2026-Spring',
        })
        .expect(201);
      const createdCourseBody = createdCourse.body as CreatedCourseResponse;
      courseId = createdCourseBody.id;
      ownedCourseIds.push(new Types.ObjectId(courseId));

      const createdClassroom = await teacherAgent
        .post('/api/classrooms')
        .send({
          courseId,
          name: 'RBAC-A',
        })
        .expect(201);
      const createdClassroomBody =
        createdClassroom.body as CreatedClassroomResponse;
      classroomId = createdClassroomBody.id;
      ownedClassroomIds.push(new Types.ObjectId(classroomId));

      const createdTask = await teacherAgent
        .post('/api/learning-tasks/tasks')
        .send({
          title: 'RBAC Task',
          description: 'Check member-or-owner guard',
          knowledgeModule: 'basics',
          status: 'DRAFT',
        })
        .expect(201);
      const createdTaskBody = createdTask.body as CreatedTaskResponse;
      taskId = createdTaskBody.id;
      ownedTaskIds.push(new Types.ObjectId(taskId));

      await teacherAgent
        .post(`/api/learning-tasks/tasks/${taskId}/publish`)
        .send({})
        .expect(201);

      const createdClassroomTask = await teacherAgent
        .post(`/api/classrooms/${classroomId}/tasks`)
        .send({ taskId })
        .expect(201);
      const createdClassroomTaskBody =
        createdClassroomTask.body as CreatedClassroomTaskResponse;
      classroomTaskId = createdClassroomTaskBody.id;
      ownedInstanceIds.push(new Types.ObjectId(classroomTaskId));

      await studentAgent
        .post('/api/classrooms/join')
        .send({ joinCode: createdClassroomBody.joinCode })
        .expect(201);

      await outsiderAgent.get(`/api/classrooms/${classroomId}`).expect(403);
      await outsiderAgent
        .get(`/api/classrooms/${classroomId}/tasks`)
        .expect(403);
      await outsiderAgent
        .get(`/api/classrooms/${classroomId}/tasks/${classroomTaskId}`)
        .expect(403);
      const classroomsPath = `/api/classrooms/${classroomId}`;
      const taskPath = `${classroomsPath}/tasks/${classroomTaskId}`;
      for (const agent of [teacherAgent, studentAgent]) {
        const classroomDetail = await agent.get(classroomsPath).expect(200);
        expect(classroomDetail.body).toMatchObject({
          id: classroomId,
          course: { id: courseId, name: 'RBAC Class' },
        });
        const taskDetail = await agent.get(taskPath).expect(200);
        expect(taskDetail.body).toMatchObject({
          id: classroomTaskId,
          taskId,
          task: { title: 'RBAC Task' },
          taskPublisher: { id: teacherId.toHexString() },
        });
        const list = await agent.get(`${classroomsPath}/tasks`).expect(200);
        expect(list.body).toMatchObject({
          total: 1,
          items: [{ id: classroomTaskId }],
        });
      }
      await teacherAgent
        .get(`/api/classrooms/${new Types.ObjectId().toHexString()}`)
        .expect(404);
      await teacherAgent
        .get(`${classroomsPath}/tasks/${new Types.ObjectId().toHexString()}`)
        .expect(404);
      const detailPath = `${classroomsPath}/tasks/${classroomTaskId}/my-task-detail`;
      const detail = await studentAgent.get(detailPath).expect(200);
      expect(detail.body).toMatchObject({
        classroomTask: { id: classroomTaskId },
        participationStatus: { reason: 'ACTIVE', canSubmit: true },
      });
      await outsiderAgent.get(detailPath).expect(403);
      const memberDashboard = await studentAgent
        .get('/api/classrooms/mine/dashboard')
        .expect(200);
      const memberDashboardBody =
        memberDashboard.body as StudentDashboardResponse;
      const memberClassroom = memberDashboardBody.items.find(
        (row) => row.classroom.id === classroomId,
      );
      expect(memberClassroom?.tasks).toMatchObject([{ classroomTaskId }]);
      const outsiderDashboard = await outsiderAgent
        .get('/api/classrooms/mine/dashboard')
        .expect(200);
      expect(outsiderDashboard.body).toMatchObject({ total: 0, items: [] });
      await studentAgent
        .get(`/api/classrooms/${classroomId}/dashboard`)
        .expect(403);
      await request(app.getHttpServer())
        .get(`/api/classrooms/${classroomId}`)
        .expect(401);

      const db = readbackConnection?.db;
      if (!db) throw new Error('Missing independent classroom readback');
      const courses = db.collection<Course>(courseModel.collection.name);
      const users = db.collection<User>(userModel.collection.name);
      const primary = { readPreference: 'primary', timeoutMS: 5000 } as const;
      const publisherBefore = await users.findOne({ _id: teacherId }, primary);
      const enrollments = app.get<EnrollmentService>(EnrollmentService);
      const active = enrollments.isStudentActiveInClassroom.bind(
        enrollments,
      ) as EnrollmentService['isStudentActiveInClassroom'];
      let observed!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        observed = resolve;
      });
      let release!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sessions: unknown[] = [];
      const spy = jest
        .spyOn(enrollments, 'isStudentActiveInClassroom')
        .mockImplementation(async (...args) => {
          const member = await active(...args);
          if (
            String(args[0]) === classroomId &&
            args[1] === studentId.toHexString()
          ) {
            expect(member).toBe(true);
            sessions.push(args[2]?.session);
            if (sessions.length === 2) observed();
            await waitForDashboardBarrier(
              resume,
              'Release authorized detail reads',
              8000,
            );
          }
          return member;
        });
      const requests = [
        studentAgent
          .get(classroomsPath)
          .timeout({ deadline: 12000 })
          .expect(200),
        studentAgent.get(taskPath).timeout({ deadline: 12000 }).expect(200),
      ].map((read) => read.then((response) => response));
      const pending = Promise.all(requests);
      const settlePending = Promise.allSettled(requests);
      try {
        await waitForDashboardBarrier(
          Promise.race([
            bothRead,
            pending.then(() => {
              throw new Error(
                'Student detail completed before the membership barrier',
              );
            }),
          ]),
          'Both detail requests have read ACTIVE membership',
          5000,
        );
        expect(sessions).toHaveLength(2);
        expect(sessions.every(Boolean)).toBe(true);
        await teacherAgent
          .post(`${classroomsPath}/students/${studentId.toHexString()}/remove`)
          .timeout({ deadline: 5000 })
          .expect(201);
        const updatedCourse = await courses.updateOne(
          { _id: new Types.ObjectId(courseId), createdBy: teacherId },
          { $set: { name: 'Course after removal' } },
          { timeoutMS: 5000 },
        );
        expect(updatedCourse.modifiedCount).toBe(1);
        await users.updateOne(
          { _id: teacherId },
          { $set: { name: 'Publisher after removal' } },
          { timeoutMS: 5000 },
        );
        expect(
          await courses.findOne({ _id: new Types.ObjectId(courseId) }, primary),
        ).toMatchObject({ name: 'Course after removal' });
        expect(await users.findOne({ _id: teacherId }, primary)).toMatchObject({
          name: 'Publisher after removal',
        });
        release();
        const [classroomDuring, taskDuring] = await pending;
        expect(classroomDuring.body).toMatchObject({
          course: { name: 'RBAC Class' },
        });
        expect(taskDuring.body).toMatchObject({
          taskId,
          task: { title: 'RBAC Task' },
        });
        const taskBody = taskDuring.body as {
          taskPublisher: { name?: string };
        };
        expect(taskBody.taskPublisher.name).toBe(
          publisherBefore?.name?.trim() || undefined,
        );
      } finally {
        release();
        await settlePending;
        spy.mockRestore();
        await users.updateOne(
          { _id: teacherId, name: 'Publisher after removal' },
          publisherBefore?.name === undefined
            ? { $unset: { name: 1 } }
            : { $set: { name: publisherBefore.name } },
          { timeoutMS: 5000 },
        );
      }
      await studentAgent.get(classroomsPath).expect(403);
      await studentAgent.get(taskPath).expect(403);
      console.info(
        '73 student detail snapshot before and after member removal',
        {
          classroom: [200, 403],
          task: [200, 403],
          course: 'RBAC Class',
        },
      );
    } finally {
      await sessionModel.deleteMany({ userId: outsider._id });
      await userModel.deleteOne({ _id: outsider._id });
    }
  });

  it('74 reads each student entry’s latest attempt and feedback together', async () => {
    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    const course = await teacherAgent
      .post('/api/courses')
      .send({
        code: `D74-${new Types.ObjectId().toHexString()}`,
        name: 'Latest student attempt',
        term: 'e2e',
      })
      .expect(201);
    const { id: courseId } = course.body as CreatedCourseResponse;
    ownedCourseIds.push(new Types.ObjectId(courseId));
    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Latest student attempt' })
      .expect(201);
    const classroom = createdClassroom.body as CreatedClassroomResponse;
    ownedClassroomIds.push(new Types.ObjectId(classroom.id));
    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroom.joinCode })
      .expect(201);
    const instance = await createAdditionalTask(
      'Latest student attempt',
      classroom.id,
    );
    const submissionScope = {
      classroomTaskId: new Types.ObjectId(instance.id),
      studentId,
    };
    raceSubmissionScopes.push(submissionScope);
    const path = `/api/classrooms/${classroom.id}/tasks/${instance.id}`;
    const createAttempt = async (codeText: string) => {
      const result = await studentAgent
        .post(`${path}/submissions`)
        .send({ content: { codeText, language: 'typescript' } })
        .timeout({ deadline: 5000 })
        .expect(201);
      const attempt = result.body as CreatedSubmissionResponse;
      ownedSubmissionIds.push(new Types.ObjectId(attempt.id));
      return attempt;
    };
    const readDashboard = async () => {
      const result = await studentAgent
        .get('/api/classrooms/mine/dashboard')
        .timeout({ deadline: 12000 })
        .expect(200);
      const dashboard = result.body as StudentDashboardResponse;
      const row = dashboard.items
        .find((item) => item.classroom.id === classroom.id)
        ?.tasks.find((task) => task.classroomTaskId === instance.id);
      if (!row) throw new Error('Student dashboard omitted the instance');
      return row;
    };
    const readDetail = async () => {
      const result = await studentAgent
        .get(`${path}/my-task-detail`)
        .query({ includeFeedbackItems: true })
        .timeout({ deadline: 12000 })
        .expect(200);
      return result.body as StudentTaskSnapshotResponse;
    };
    const first = await createAttempt('return 74;');
    expect(first.attemptNo).toBe(1);
    const firstId = new Types.ObjectId(first.id);
    const db = readbackConnection?.db;
    if (!db) throw new Error('Missing guarded student history readback');
    const feedback = db.collection<Feedback & { createdAt: Date }>(
      feedbackModel.collection.name,
    );
    const submissions = db.collection<Submission>(
      submissionModel.collection.name,
    );
    const mongoRead = { timeoutMS: 5000, readPreference: 'primary' } as const;
    expect(
      await feedback.countDocuments({ submissionId: firstId }, mongoRead),
    ).toBe(0);
    const config = app.get<ConfigService>(ConfigService);
    const previousCooldown = config.get<number>(
      'LEARNING_TASK_SUBMISSION_COOLDOWN_MS',
    );
    const jobService = app.get<AiFeedbackJobService>(AiFeedbackJobService);
    const getStatuses = jobService.getStatusMapBySubmissionIds.bind(
      jobService,
    ) as typeof jobService.getStatusMapBySubmissionIds;
    let observeReads!: () => void;
    const readsReady = new Promise<void>((resolve) => {
      observeReads = resolve;
    });
    let releaseReads!: () => void;
    const readsReleased = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const sessions = new Set<unknown>();
    const jobReads = jest
      .spyOn(jobService, 'getStatusMapBySubmissionIds')
      .mockImplementation(async (...args) => {
        const [ids, , snapshot] = args;
        if (ids.some((id) => firstId.equals(id)) && snapshot) {
          sessions.add(snapshot.session);
          if (sessions.size === 2) observeReads();
          await waitForDashboardBarrier(
            readsReleased,
            'Release both student attempt reads',
            8000,
          );
        }
        return getStatuses(...args);
      });
    const dashboardPending = readDashboard();
    const detailPending = readDetail();
    let second: CreatedSubmissionResponse;
    const historicalFeedbackId = new Types.ObjectId();
    try {
      await waitForDashboardBarrier(
        Promise.race([
          readsReady,
          dashboardPending.then(() => {
            throw new Error('Dashboard finished before the attempt barrier');
          }),
          detailPending.then(() => {
            throw new Error('Task detail finished before the attempt barrier');
          }),
        ]),
        'Both student entries selected their latest attempt',
        5000,
      );
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
      second = await createAttempt('return 75;');
      expect(second.attemptNo).toBe(2);
      await feedback.insertOne(
        {
          _id: historicalFeedbackId,
          submissionId: firstId,
          source: FeedbackSource.AI,
          type: FeedbackType.Bug,
          severity: FeedbackSeverity.Error,
          message: 'Feedback arriving after the second attempt',
          tags: ['historical-attempt'],
          createdAt: new Date(),
        },
        { timeoutMS: 5000 },
      );
      expect(
        await submissions.findOne(
          { ...submissionScope, _id: new Types.ObjectId(second.id) },
          mongoRead,
        ),
      ).toMatchObject({ attemptNo: 2 });
      expect(
        await feedback.findOne(
          { _id: historicalFeedbackId, submissionId: firstId },
          mongoRead,
        ),
      ).toMatchObject({ source: FeedbackSource.AI });
    } finally {
      releaseReads();
      await Promise.allSettled([dashboardPending, detailPending]);
      jobReads.mockRestore();
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', previousCooldown);
    }
    const expectLatest = (
      view: {
        latest: StudentTaskSnapshotResponse['latest'];
        completionStatus: StudentTaskSnapshotResponse['completionStatus'];
      },
      attempt: CreatedSubmissionResponse,
    ) => {
      expect(view.latest).toMatchObject({
        submissionId: attempt.id,
        attemptNo: attempt.attemptNo,
      });
      expect(view.completionStatus).toMatchObject({
        latestSubmissionId: attempt.id,
        status: 'NO_FEEDBACK',
        source: null,
      });
    };
    const dashboardDuring = await dashboardPending;
    const detailDuring = await detailPending;
    expectLatest(
      {
        latest: dashboardDuring.myLatestSubmission,
        completionStatus: dashboardDuring.completionStatus,
      },
      first,
    );
    expectLatest(detailDuring, first);
    const dashboardAfter = await readDashboard();
    const detailAfter = await readDetail();
    expectLatest(
      {
        latest: dashboardAfter.myLatestSubmission,
        completionStatus: dashboardAfter.completionStatus,
      },
      second,
    );
    expectLatest(detailAfter, second);
    expect(detailAfter.submissions).toMatchObject([
      {
        id: first.id,
        attemptNo: 1,
        feedbackItems: [{ source: FeedbackSource.AI }],
      },
      { id: second.id, attemptNo: 2, feedbackItems: [] },
    ]);
    console.info('74 student latest attempt snapshot', {
      dashboardDuring: dashboardDuring.myLatestSubmission,
      detailDuring: detailDuring.latest,
      dashboardAfter: dashboardAfter.myLatestSubmission,
      detailAfter: detailAfter.latest,
      historical: {
        submissionId: first.id,
        attemptNo: 1,
        feedbackId: historicalFeedbackId.toHexString(),
        source: FeedbackSource.AI,
      },
    });
  });

  it.each([
    'dashboard',
    'ai-metrics',
    'dashboard-after-member-removal',
    'submissions',
    'submissions-after-member-removal',
  ] as const)(
    '%s keeps report scope, Job state and first AI feedback on one read',
    async (report) => {
      const listSubmissions =
        report === 'submissions' ||
        report === 'submissions-after-member-removal';
      const removeMember =
        report === 'dashboard-after-member-removal' ||
        report === 'submissions-after-member-removal';
      await login(teacherAgent, teacherEmail, teacherPassword);
      await login(studentAgent, studentEmail, studentPassword);
      const course = await teacherAgent
        .post('/api/courses')
        .send({
          code: `D71-${new Types.ObjectId().toHexString()}`,
          name: 'AI completion',
          term: 'e2e',
        })
        .expect(201);
      const reportCourseId = (course.body as CreatedCourseResponse).id;
      ownedCourseIds.push(new Types.ObjectId(reportCourseId));
      const createdClassroom = await teacherAgent
        .post('/api/classrooms')
        .send({ courseId: reportCourseId, name: 'AI completion report' })
        .expect(201);
      const classroom = createdClassroom.body as CreatedClassroomResponse;
      ownedClassroomIds.push(new Types.ObjectId(classroom.id));
      await studentAgent
        .post('/api/classrooms/join')
        .send({ joinCode: classroom.joinCode })
        .expect(201);
      const instance = await createAdditionalTask(
        'First AI feedback',
        classroom.id,
      );
      const classroomTaskId = new Types.ObjectId(instance.id);
      raceSubmissionScopes.push({ classroomTaskId, studentId });
      const submitted = await studentAgent
        .post(
          `/api/classrooms/${classroom.id}/tasks/${instance.id}/submissions`,
        )
        .send({
          content: {
            codeText: 'const completion = 71;',
            language: 'typescript',
          },
        })
        .expect(201);
      const submission = submitted.body as CreatedSubmissionResponse;
      const submissionId = new Types.ObjectId(submission.id);
      ownedSubmissionIds.push(submissionId);
      const requested = await studentAgent
        .post(
          `/api/learning-tasks/submissions/${submission.id}/ai-feedback/request`,
        )
        .send({ expectedRevision: submission.contentRevision })
        .expect(200);
      const jobId = new Types.ObjectId(
        (requested.body as RequestAiFeedbackResponse).jobId,
      );
      const scope = {
        submissionId,
        taskId: new Types.ObjectId(instance.taskId),
        classroomTaskId,
        studentId,
      };
      const feedbackScope = { submissionId, source: FeedbackSource.AI };
      const db = readbackConnection?.db;
      if (!readbackConnection || !db)
        throw new Error(
          'Missing isolated report write and readback connection',
        );
      const jobs = db.collection<AiFeedbackJob & { updatedAt: Date }>(
        aiFeedbackJobModel.collection.name,
      );
      const feedback = db.collection<
        Feedback & { createdAt: Date; updatedAt: Date }
      >(feedbackModel.collection.name);
      const lockOwner = 'report-completion-race';
      const runningJob = {
        status: AiFeedbackJobStatus.Running,
        lockedAt: new Date(),
        lockOwner,
      };
      expect(
        (
          await jobs.updateOne(
            { _id: jobId, ...scope, status: AiFeedbackJobStatus.Pending },
            { $set: { ...runningJob, attempts: 1 } },
            { timeoutMS: 5000 },
          )
        ).modifiedCount,
      ).toBe(1);
      const primary = { readPreference: 'primary', timeoutMS: 5000 } as const;
      expect(
        await jobs.findOne({ _id: jobId, ...scope }, primary),
      ).toMatchObject({
        status: AiFeedbackJobStatus.Running,
        attempts: 1,
      });
      expect(await feedback.countDocuments(feedbackScope, primary)).toBe(0);

      const classroomPath = `/api/classrooms/${classroom.id}`;
      const getReport = async () => {
        if (listSubmissions) {
          const response = await teacherAgent
            .get(`${classroomPath}/tasks/${instance.id}/submissions`)
            .timeout({ deadline: 15000 })
            .expect(200);
          const { total, items } = response.body as {
            total: number;
            items: Array<{
              id: string;
              aiFeedbackStatus: string;
              feedbackCount: number;
            }>;
          };
          expect(items.every((item) => item.id === submission.id)).toBe(true);
          return {
            total,
            items: items.map((item) => ({
              id: item.id,
              job: item.aiFeedbackStatus,
              count: item.feedbackCount,
            })),
          };
        }
        if (report !== 'ai-metrics') {
          const response = await teacherAgent
            .get(`${classroomPath}/dashboard`)
            .timeout({ deadline: 15000 })
            .expect(200);
          const body = response.body as TeacherDashboardResponse;
          const task = body.tasks.find(
            (row) => row.classroomTaskId === instance.id,
          );
          if (!task) throw new Error('Report omitted its classroom task');
          const { running, succeeded } = task.aiFeedback;
          if (!removeMember) expect(task.submissionsCount).toBe(1);
          return {
            running,
            succeeded,
            topTags: task.topTags,
            ...(removeMember
              ? {
                  studentsCount: body.summary.studentsCount,
                  submissionsCount: task.submissionsCount,
                  lastSubmissionAt: body.archiveSuggestion.lastSubmissionAt,
                }
              : {}),
          };
        }
        const response = await teacherAgent
          .get(`${classroomPath}/tasks/${instance.id}/ai-metrics`)
          .query({ window: '1h', includeTags: true })
          .timeout({ deadline: 15000 })
          .expect(200);
        const body = response.body as AiMetricsResponse;
        const { running, succeeded } = body.summary.jobs;
        return { running, succeeded, ...body.feedback };
      };
      const before = listSubmissions
        ? { total: 1, items: [{ id: submission.id, job: 'RUNNING', count: 0 }] }
        : {
            running: 1,
            succeeded: 0,
            topTags: [],
            ...(report === 'ai-metrics'
              ? { totalItems: 0, avgItemsPerSubmission: 0 }
              : {}),
            ...(removeMember
              ? {
                  studentsCount: 1,
                  submissionsCount: 1,
                  lastSubmissionAt: submission.createdAt,
                }
              : {}),
          };
      expect(await getReport()).toEqual(before);

      let observeRows!: (rows: unknown) => void;
      const selectionRead = new Promise<unknown>((resolve) => {
        observeRows = resolve;
      });
      let release!: () => void;
      const completion = new Promise<void>((resolve) => {
        release = resolve;
      });
      const originalExec = Object.getOwnPropertyDescriptor(
        Aggregate.prototype,
        'exec',
      )?.value as (this: Aggregate<unknown>) => Promise<unknown>;
      const reads: Array<{
        model: string;
        connection: Connection;
        session: unknown;
      }> = [];
      const transactionConnection = app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      );
      const readSpy = listSubmissions
        ? undefined
        : jest
            .spyOn(Aggregate.prototype, 'exec')
            .mockImplementation(async function (this: Aggregate<unknown>) {
              const model = this.model();
              if (model.modelName === Feedback.name) {
                await waitForDashboardBarrier(
                  completion,
                  'Release report feedback read after Job completion',
                  8000,
                );
              }
              const rows: unknown = await Reflect.apply(originalExec, this, []);
              if (
                model.modelName === AiFeedbackJob.name ||
                model.modelName === Feedback.name ||
                (removeMember && model.modelName === Submission.name)
              ) {
                reads.push({
                  model: model.modelName,
                  connection: model.db,
                  session: this.options.session,
                });
              }
              if (
                model.modelName ===
                (removeMember ? Submission.name : AiFeedbackJob.name)
              ) {
                observeRows(rows);
                await waitForDashboardBarrier(
                  completion,
                  'Release the report snapshot after completion',
                  8000,
                );
              }
              return rows;
            });
      const enrollment = app.get<EnrollmentService>(EnrollmentService);
      const listActive = enrollment.listActiveStudentIds.bind(
        enrollment,
      ) as EnrollmentService['listActiveStudentIds'];
      const memberSpy = listSubmissions
        ? jest
            .spyOn(enrollment, 'listActiveStudentIds')
            .mockImplementation(async (...args) => {
              const members = await listActive(...args);
              if (String(args[0]) === classroom.id) {
                expect(args[1]?.session).toBeDefined();
                expect(members).toEqual([studentId.toHexString()]);
                observeRows(members);
                await waitForDashboardBarrier(
                  completion,
                  'Release the submission list after membership read',
                  8000,
                );
              }
              return members;
            })
        : undefined;
      const pending = getReport();
      const feedbackId = new Types.ObjectId();
      const tag = 'first-ai-feedback';
      let during: Awaited<ReturnType<typeof getReport>>;
      try {
        const rows = await waitForDashboardBarrier(
          Promise.race([
            selectionRead,
            pending.then(() => {
              throw new Error(
                'Report completed before the selected Mongo read',
              );
            }),
          ]),
          'Read the submissions or running Job before completion',
          5000,
        );
        const statusRow = {
          _id: { classroomTaskId, status: AiFeedbackJobStatus.Running },
          count: 1,
        };
        if (removeMember) {
          expect(rows).toMatchObject(
            listSubmissions
              ? [studentId.toHexString()]
              : [
                  {
                    _id: classroomTaskId,
                    countedSubmissionIds: [submissionId],
                  },
                ],
          );
          await teacherAgent
            .post(`${classroomPath}/students/${studentId.toHexString()}/remove`)
            .timeout({ deadline: 5000 })
            .expect(201);
          const enrollmentModel = app.get<Model<Enrollment>>(
            getModelToken(Enrollment.name),
          );
          expect(
            await db
              .collection<Enrollment>(enrollmentModel.collection.name)
              .findOne(
                {
                  classroomId: new Types.ObjectId(classroom.id),
                  userId: studentId,
                },
                primary,
              ),
          ).toMatchObject({ status: EnrollmentStatus.Removed });
          expect(
            await jobs.findOne({ _id: jobId, ...scope }, primary),
          ).toMatchObject({ status: AiFeedbackJobStatus.Running });
        } else {
          expect(rows).toMatchObject(
            listSubmissions ? [studentId.toHexString()] : [statusRow],
          );
        }
        await runClassroomTaskTransaction(
          readbackConnection,
          async (transaction) => {
            const options = {
              session: transaction.session,
              timeoutMS: transaction.remainingMs(),
            };
            const completedAt = new Date();
            const updated = await jobs.updateOne(
              {
                _id: jobId,
                ...scope,
                status: AiFeedbackJobStatus.Running,
                lockOwner,
              },
              {
                $set: {
                  status: AiFeedbackJobStatus.Succeeded,
                  lastError: null,
                  failureCode: null,
                  updatedAt: completedAt,
                },
                $unset: { lockedAt: 1, lockOwner: 1 },
              },
              options,
            );
            expect(updated.modifiedCount).toBe(1);
            await feedback.insertOne(
              {
                _id: feedbackId,
                ...feedbackScope,
                tags: [tag],
                type: FeedbackType.Bug,
                severity: FeedbackSeverity.Error,
                message: 'First feedback committed with Job completion',
                createdAt: completedAt,
                updatedAt: completedAt,
              },
              {
                session: transaction.session,
                timeoutMS: transaction.remainingMs(),
              },
            );
          },
        );
        release();
        during = await pending;
      } finally {
        release();
        await Promise.allSettled([pending]);
        readSpy?.mockRestore();
        memberSpy?.mockRestore();
      }
      if (!listSubmissions) {
        expect(reads.map((read) => read.model)).toEqual([
          ...(removeMember ? [Submission.name] : []),
          AiFeedbackJob.name,
          Feedback.name,
        ]);
        expect(reads[0].session).toBeDefined();
        for (const read of reads) {
          expect(read.connection).toBe(transactionConnection);
          expect(read.session).toBe(reads[0].session);
        }
      }
      const after = listSubmissions
        ? removeMember
          ? { total: 0, items: [] }
          : {
              total: 1,
              items: [{ id: submission.id, job: 'SUCCEEDED', count: 1 }],
            }
        : removeMember
          ? {
              running: 0,
              succeeded: 0,
              topTags: [],
              studentsCount: 0,
              submissionsCount: 0,
              lastSubmissionAt: submission.createdAt,
            }
          : {
              running: 0,
              succeeded: 1,
              topTags: [{ tag, count: 1 }],
              ...(report === 'ai-metrics'
                ? { totalItems: 1, avgItemsPerSubmission: 1 }
                : {}),
            };
      expect(during).toEqual(before);
      expect(await getReport()).toEqual(after);
      expect(
        await jobs.findOne({ _id: jobId, ...scope }, primary),
      ).toMatchObject({ status: AiFeedbackJobStatus.Succeeded });
      expect(await feedback.countDocuments(feedbackScope, primary)).toBe(1);
      expect(
        await feedback.findOne({ _id: feedbackId, ...feedbackScope }, primary),
      ).toMatchObject({ tags: [tag] });

      if (removeMember || listSubmissions) {
        console.info(
          listSubmissions
            ? '50 submission list snapshot'
            : '71 removed member snapshot',
          {
            ...scope,
            jobId,
            feedbackId,
            before,
            during,
            after,
            removed: removeMember,
          },
        );
        return;
      }

      // A current in-flight Job can still have historical AI feedback.
      expect(
        (
          await jobs.updateOne(
            { _id: jobId, ...scope, status: AiFeedbackJobStatus.Succeeded },
            { $set: { ...runningJob, lockedAt: new Date() } },
            { timeoutMS: 5000 },
          )
        ).modifiedCount,
      ).toBe(1);
      const historical = await getReport();
      expect(historical).toEqual({ ...after, running: 1, succeeded: 0 });
      console.info('71 report completion interleave', {
        report,
        ...scope,
        jobId,
        feedbackId,
        before,
        during,
        after,
        historical,
        independent: {
          job: AiFeedbackJobStatus.Succeeded,
          feedbackCount: 1,
          tag,
        },
      });
    },
  );
});

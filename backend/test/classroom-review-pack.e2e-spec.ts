import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { assertAuthTestWritesConfirmed } from './helpers/auth-test-writes';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import {
  Connection,
  Model,
  Types,
  type AggregateOptions,
  type PipelineStage,
} from 'mongoose';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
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
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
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
import { AiFeedbackMetricsAggregator } from '../src/modules/classrooms/classroom-tasks/services/ai-feedback-metrics-aggregator.service';
import { ClassReviewPackService } from '../src/modules/classrooms/classroom-tasks/services/class-review-pack.service';

jest.setTimeout(30000);

async function waitForBarrier<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 5000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out: ${label}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type CreatedCourseResponse = { id: string };
type CreatedClassroomResponse = { id: string; joinCode: string };
type CreatedTaskResponse = { id: string };
type CreatedClassroomTaskResponse = { id: string };
type ReviewPackResponse = {
  window: string;
  overview: {
    studentsCount: number;
    submittedStudentsCount: number;
    submissionRate: number;
    ai: { jobsTotal: number };
  };
  commonIssues: {
    topTags: Array<{ tag: string; count: number }>;
  };
  examples: Array<{
    feedbackId: string;
    submissionId: string;
    attemptNo: number;
    severity: string;
    type: string;
    message: string;
    suggestion?: string;
    source: string;
    primaryTag: string;
    matchedTags: string[];
    tags: string[];
  }>;
  studentTiers: {
    good: Array<{
      studentId: string;
      studentName: string;
      studentNo: string | null;
      attemptsCount: number;
      latestErrorCount: number;
    }>;
    watch: Array<{
      studentId: string;
      studentName: string;
      studentNo: string | null;
      attemptsCount: number;
      latestErrorCount: number;
    }>;
    notSubmitted: Array<{
      studentId: string;
      studentName: string;
      studentNo: string | null;
    }>;
  };
};

describe('Classroom Review Pack (e2e)', () => {
  let app: INestApplication<App>;
  let moduleFixture: TestingModule | undefined;
  let businessConnection: Connection | undefined;
  let independentConnection: Connection;
  let transactionConnection: Connection;
  let databaseVerified = false;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let resetTokenModel: Model<PasswordResetToken>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let classroomTaskModel: Model<ClassroomTask>;
  let enrollmentModel: Model<Enrollment>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let feedbackModel: Model<Feedback>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAAgent: ReturnType<typeof request.agent>;
  let studentBAgent: ReturnType<typeof request.agent>;

  const teacherId = new Types.ObjectId().toString();
  const studentAId = new Types.ObjectId().toString();
  const studentBId = new Types.ObjectId().toString();
  const extraStudentIds = Array.from({ length: 3 }, () => new Types.ObjectId());
  const scope = new Types.ObjectId().toHexString();
  const courseCode = `RP${scope}`;
  const classroomName = `Review Pack Classroom ${scope}`;
  const snapshotClassroomName = `Review Pack Snapshot ${scope}`;
  const taskTitle = `Review Pack Task ${scope}`;
  const raceTaskTitle = `Review Pack Race ${scope}`;
  const snapshotTaskTitle = `Review Pack Snapshot ${scope}`;
  const dateScopeTaskTitle = `Review Pack Date Scope ${scope}`;
  const teacherEmail = `teacher.review.pack.${scope}@example.com`;
  const studentAEmail = `studentA.review.pack.${scope}@example.com`;
  const studentBEmail = `studentB.review.pack.${scope}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';
  let classroomId: string;
  let testCourseId: string;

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
    moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(businessConnection)
      .compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    resetTokenModel = app.get(getModelToken(PasswordResetToken.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    enrollmentModel = app.get(getModelToken(Enrollment.name));
    taskModel = app.get(getModelToken(Task.name));
    submissionModel = app.get(getModelToken(Submission.name));
    feedbackModel = app.get(getModelToken(Feedback.name));
    aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));

    transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    await assertReportSnapshotE2eConnections(app, independentConnection);
    databaseVerified = true;
    await app.init();
    teacherAgent = request.agent(app.getHttpServer());
    studentAAgent = request.agent(app.getHttpServer());
    studentBAgent = request.agent(app.getHttpServer());

    const [teacherHash, studentAHash, studentBHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    await userModel.create(
      [
        {
          _id: teacherId,
          email: teacherEmail,
          passwordHash: teacherHash,
          roles: ['teacher'],
        },
        {
          _id: studentAId,
          email: studentAEmail,
          passwordHash: studentAHash,
          roles: ['student'],
          name: 'Student Alpha',
          studentNo: 'S-A-0001',
        },
        {
          _id: studentBId,
          email: studentBEmail,
          passwordHash: studentBHash,
          roles: ['student'],
          name: 'Student Beta',
          studentNo: 'S-B-0001',
        },
      ],
      { ordered: true },
    );

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAAgent, studentAEmail, studentPassword);
    await login(studentBAgent, studentBEmail, studentPassword);

    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: courseCode,
        name: 'Review Pack Course',
        term: '2026-Spring',
      })
      .expect(201);
    const { id: courseId } = createdCourse.body as CreatedCourseResponse;
    testCourseId = courseId;
    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: classroomName })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    classroomId = classroomBody.id;
    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);
    await studentBAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);
  });

  afterAll(async () => {
    const cleanup = async () => {
      const db = independentConnection?.db;
      if (!databaseVerified || !db) return;
      assertAuthTestWritesConfirmed(db);
      const teacherObjectId = new Types.ObjectId(teacherId);
      const userIds = [
        teacherObjectId,
        new Types.ObjectId(studentAId),
        new Types.ObjectId(studentBId),
        ...extraStudentIds,
      ];
      const courseFilter = { code: courseCode, createdBy: teacherObjectId };
      const classroomFilter = {
        name: { $in: [classroomName, snapshotClassroomName] },
        teacherId: teacherObjectId,
      };
      const taskFilter = {
        title: {
          $in: [
            taskTitle,
            raceTaskTitle,
            snapshotTaskTitle,
            dateScopeTaskTitle,
          ],
        },
        createdBy: teacherObjectId,
      };
      const ownedClassrooms = await classroomModel
        .find(classroomFilter)
        .select('_id')
        .maxTimeMS(5000)
        .lean()
        .exec();
      const classroomScope = {
        classroomId: { $in: ownedClassrooms.map(({ _id }) => _id) },
      };
      const ownedClassroomTasks = await classroomTaskModel
        .find(classroomScope)
        .select('_id')
        .maxTimeMS(5000)
        .lean()
        .exec();
      const classroomTaskScope = {
        classroomTaskId: { $in: ownedClassroomTasks.map(({ _id }) => _id) },
      };
      const ownedSubmissions = await submissionModel
        .find(classroomTaskScope)
        .select('_id')
        .maxTimeMS(5000)
        .lean()
        .exec();
      const submissionScope = {
        submissionId: { $in: ownedSubmissions.map(({ _id }) => _id) },
      };
      const userScope = { userId: { $in: userIds } };
      const ownedRows = [
        [feedbackModel.collection.name, submissionScope],
        [aiFeedbackJobModel.collection.name, classroomTaskScope],
        [submissionModel.collection.name, classroomTaskScope],
        [enrollmentModel.collection.name, classroomScope],
        [classroomTaskModel.collection.name, classroomScope],
        [taskModel.collection.name, taskFilter],
        [classroomModel.collection.name, classroomFilter],
        [courseModel.collection.name, courseFilter],
        [sessionModel.collection.name, userScope],
        [resetTokenModel.collection.name, userScope],
        [userModel.collection.name, { _id: { $in: userIds } }],
      ] as const;
      const residual: Record<string, number> = {};
      await runFixtureSteps(
        Object.fromEntries(
          ownedRows.map(([collection, filter]) => [
            `clean ${collection}`,
            async () => {
              await db
                .collection(collection)
                .deleteMany(filter, { timeoutMS: 5000 });
              const count = await db
                .collection(collection)
                .countDocuments(filter, {
                  timeoutMS: 5000,
                  readPreference: 'primary',
                });
              residual[collection] = count;
              expect(count).toBe(0);
            },
          ]),
        ),
        'serial',
      );
      console.info('Review pack scoped residual:', residual);
    };
    await runFixtureSteps(
      {
        'clean review pack fixtures': cleanup,
        'close application': () => (app ? app.close() : moduleFixture?.close()),
        'close business connection': () => businessConnection?.close(),
        'close independent connection': () => independentConnection?.close(),
        'restore test environment': () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  const publishClassroomTask = async (
    title: string,
    targetClassroomId = classroomId,
  ) => {
    const createdTask = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title,
        description: 'Generate classroom review pack.',
        knowledgeModule: 'review-pack',
        status: 'DRAFT',
      })
      .expect(201);
    const { id: taskId } = createdTask.body as CreatedTaskResponse;

    await teacherAgent
      .post(`/api/learning-tasks/tasks/${taskId}/publish`)
      .send({})
      .expect(201);

    const createdClassroomTask = await teacherAgent
      .post(`/api/classrooms/${targetClassroomId}/tasks`)
      .send({ taskId })
      .expect(201);
    return {
      taskId: new Types.ObjectId(taskId),
      classroomTaskId: new Types.ObjectId(
        (createdClassroomTask.body as CreatedClassroomTaskResponse).id,
      ),
    };
  };

  it('validates feedback dates only in the selected review-pack sample groups', async () => {
    const db = independentConnection.db;
    if (!db || !app) throw new Error('Missing review pack connections');
    const { classroomTaskId } = await publishClassroomTask(dateScopeTaskTitle);
    const taskPath = `/api/classrooms/${classroomId}/tasks/${classroomTaskId.toHexString()}`;
    const submission = (
      await studentAAgent
        .post(`${taskPath}/submissions`)
        .send({
          content: { codeText: 'const answer = 19;', language: 'typescript' },
        })
        .timeout({ deadline: 18000 })
        .expect(201)
    ).body as { id: string };
    const submissionId = new Types.ObjectId(submission.id);
    const feedback = db.collection(feedbackModel.collection.name);
    const older = {
      _id: new Types.ObjectId(),
      createdAt: new Date('2026-01-01T09:00:00Z'),
      tags: ['performance'],
      type: FeedbackType.Performance,
      message: 'Older performance sample',
    };
    const newer = {
      _id: new Types.ObjectId(),
      createdAt: new Date('2026-01-01T10:00:00Z'),
      tags: ['performance'],
      type: FeedbackType.Performance,
      message: 'Newer performance sample',
    };
    const security = {
      _id: new Types.ObjectId(),
      createdAt: new Date('2026-01-01T11:00:00Z'),
      tags: ['security'],
      type: FeedbackType.Security,
      message: 'Security sample',
    };
    await feedback.insertMany(
      [older, newer, security].map((row) => ({
        ...row,
        submissionId,
        source: FeedbackSource.Teacher,
        createdBy: new Types.ObjectId(teacherId),
        severity: FeedbackSeverity.Warn,
        updatedAt: row.createdAt,
      })),
      { timeoutMS: 5000 },
    );
    const readPack = (examplesPerTag: number) =>
      teacherAgent
        .get(`${taskPath}/review-pack`)
        .query({ window: 'all', topK: 1, examplesPerTag })
        .timeout({ deadline: 18000 });
    const expectOrderedSamples = async () => {
      const response = await readPack(2).expect(200);
      const body = response.body as ReviewPackResponse;
      expect(body.commonIssues.topTags).toEqual([
        { tag: 'performance', count: 2 },
      ]);
      expect(
        body.examples.map(({ feedbackId, primaryTag }) => ({
          feedbackId,
          primaryTag,
        })),
      ).toEqual([
        { feedbackId: older._id.toHexString(), primaryTag: 'performance' },
        { feedbackId: newer._id.toHexString(), primaryTag: 'performance' },
      ]);
      const limited = (await readPack(1).expect(200))
        .body as ReviewPackResponse;
      expect(limited.examples.map(({ feedbackId }) => feedbackId)).toEqual([
        newer._id.toHexString(),
      ]);
    };
    const writeDate = async (
      row: typeof older,
      createdAt: Date | string | null,
      bsonType: 'date' | 'string' | 'null',
    ) => {
      const filter = { _id: row._id, submissionId };
      const result = await feedback.updateOne(
        filter,
        { $set: { createdAt } },
        { timeoutMS: 5000 },
      );
      expect(result.modifiedCount).toBe(1);
      const types = await feedback
        .aggregate(
          [
            { $match: filter },
            { $project: { _id: 0, dateType: { $type: '$createdAt' } } },
          ],
          { readPreference: 'primary', timeoutMS: 5000 },
        )
        .toArray();
      expect(types).toEqual([{ dateType: bsonType }]);
    };
    const expectDateError = async () => {
      const response = await readPack(1).expect(500);
      expect(response.body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
    };

    await expectOrderedSamples();
    await writeDate(security, security.createdAt.toISOString(), 'string');
    await expectOrderedSamples();
    await writeDate(older, null, 'null');
    await expectDateError();
    const counts = await app
      .get(ClassReviewPackService)
      .aggregateCommonIssuesBySubmissionIds([submissionId], 2);
    expect(counts.topTags).toEqual([
      { tag: 'performance', count: 2 },
      { tag: 'security', count: 1 },
    ]);
    await writeDate(older, older.createdAt, 'date');
    await expectOrderedSamples();

    const overlap = await feedback.updateOne(
      { _id: security._id, submissionId },
      { $set: { tags: ['security', 'performance'] } },
      { timeoutMS: 5000 },
    );
    expect(overlap.modifiedCount).toBe(1);
    await expectDateError();
  });

  it('53C keeps submissions, student tiers and Job totals at one read point', async () => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent review pack connection');
    const created = (
      await teacherAgent
        .post('/api/classrooms')
        .send({ courseId: testCourseId, name: snapshotClassroomName })
        .expect(201)
    ).body as CreatedClassroomResponse;
    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: created.joinCode })
      .expect(201);
    const { classroomTaskId, taskId } = await publishClassroomTask(
      snapshotTaskTitle,
      created.id,
    );
    const studentId = new Types.ObjectId(studentAId);
    const scoped = { classroomTaskId };
    const options = { readPreference: 'primary', timeoutMS: 5000 } as const;
    const submissions = db.collection<Submission>(
      submissionModel.collection.name,
    );
    const jobs = db.collection<AiFeedbackJob>(
      aiFeedbackJobModel.collection.name,
    );
    const feedback = db.collection<Feedback>(feedbackModel.collection.name);
    expect(await submissions.countDocuments(scoped, options)).toBe(0);
    expect(await jobs.countDocuments(scoped, options)).toBe(0);

    const base = `/api/classrooms/${created.id}/tasks/${classroomTaskId.toHexString()}`;
    const readPack = () =>
      teacherAgent
        .get(`${base}/review-pack`)
        .query({ window: 'all' })
        .timeout({ deadline: 18000 })
        .expect(200);
    const present = ({ overview, studentTiers }: ReviewPackResponse) => ({
      studentsCount: overview.studentsCount,
      submitted: overview.submittedStudentsCount,
      rate: overview.submissionRate,
      jobs: overview.ai.jobsTotal,
      good: studentTiers.good.map((row) => row.studentId),
      watch: studentTiers.watch.map(
        ({ studentId, attemptsCount, latestErrorCount }) => ({
          studentId,
          attemptsCount,
          latestErrorCount,
        }),
      ),
      notSubmitted: studentTiers.notSubmitted.map((row) => row.studentId),
    });
    const before = present((await readPack()).body as ReviewPackResponse);
    const oldPack = {
      studentsCount: 1,
      submitted: 0,
      rate: 0,
      jobs: 0,
      good: [],
      watch: [],
      notSubmitted: [studentAId],
    };
    expect(before).toEqual(oldPack);

    let reportRead!: (count: number) => void;
    const read = new Promise<number>((resolve) => {
      reportRead = resolve;
    });
    let releaseRead!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readModel = getClassroomTaskTransactionModel(
      transactionConnection,
      submissionModel,
    );
    expect(readModel.db).toBe(transactionConnection);
    const find = readModel.find.bind(readModel) as typeof readModel.find;
    const submissionSpy = jest
      .spyOn(readModel, 'find')
      .mockImplementationOnce((filter) => {
        const query = find(filter);
        expect(query.getFilter()).toEqual({
          ...scoped,
          studentId: { $in: [studentId] },
        });
        const execute = query.exec.bind(query) as typeof query.exec;
        jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
          expect(query.getOptions().session?.inTransaction()).toBe(true);
          const rows = await execute();
          reportRead(rows.length);
          await waitForBarrier(
            released,
            'release review pack submissions',
            8000,
          );
          return rows;
        });
        return query;
      });
    const jobSpy = jest.spyOn(
      app.get(AiFeedbackMetricsAggregator),
      'aggregateJobsByClassroomTaskIds',
    );
    const inFlight = readPack().then((response) => response);
    let evidence: { submissionId: string; jobId: string } | undefined;
    try {
      const readCount = await Promise.race([
        waitForBarrier(read, 'read actual review pack submissions'),
        inFlight.then(() => {
          throw new Error(
            'Review pack returned before the submission read was paused.',
          );
        }),
      ]);
      expect(readCount).toBe(0);
      expect(jobSpy).not.toHaveBeenCalled();

      const submitted = (
        await studentAAgent
          .post(`${base}/submissions`)
          .send({
            content: { codeText: 'const answer = 53;', language: 'typescript' },
          })
          .timeout({ deadline: 5000 })
          .expect(201)
      ).body as { id: string; attemptNo: number; contentRevision: number };
      expect(submitted).toMatchObject({ attemptNo: 1, contentRevision: 0 });
      await studentAAgent
        .post(
          `/api/learning-tasks/submissions/${submitted.id}/ai-feedback/request`,
        )
        .send({ expectedRevision: 0 })
        .timeout({ deadline: 5000 })
        .expect(200);
      const submissionId = new Types.ObjectId(submitted.id);
      expect(await submissions.countDocuments(scoped, options)).toBe(1);
      expect(
        await submissions.findOne(
          { _id: submissionId, ...scoped, taskId, studentId },
          options,
        ),
      ).toMatchObject({ attemptNo: 1, contentRevision: 0 });
      expect(await jobs.countDocuments(scoped, options)).toBe(1);
      const job = await jobs.findOne(
        { submissionId, ...scoped, taskId, studentId },
        options,
      );
      expect(job?.status).toBe(AiFeedbackJobStatus.Pending);
      expect(
        await feedback.countDocuments(
          { submissionId, source: FeedbackSource.AI },
          options,
        ),
      ).toBe(0);
      if (!job) throw new Error('Missing the independently read PENDING Job');
      evidence = { submissionId: submitted.id, jobId: job._id.toHexString() };
    } finally {
      releaseRead();
      await Promise.allSettled([inFlight]);
      submissionSpy.mockRestore();
      jobSpy.mockRestore();
    }

    const during = present((await inFlight).body as ReviewPackResponse);
    const after = present((await readPack()).body as ReviewPackResponse);
    await teacherAgent
      .post(`/api/classrooms/${created.id}/students/${studentAId}/remove`)
      .expect(201);
    const afterRemoval = present((await readPack()).body as ReviewPackResponse);
    console.info(
      '53C review pack submission/Job read:',
      JSON.stringify({
        classroomId: created.id,
        classroomTaskId: classroomTaskId.toHexString(),
        studentId: studentAId,
        readConnection:
          readModel.db === transactionConnection ? 'named' : 'default',
        submissionReadCount: 0,
        jobsStartedBeforeRelease: false,
        http: { before: 200, submit: 201, apply: 200, during: 200, after: 200 },
        database: {
          ...evidence,
          submissions: 1,
          pendingJobs: 1,
          aiFeedback: 0,
        },
        before,
        during,
        after,
        afterRemoval,
      }),
    );
    expect(after).toEqual({
      ...oldPack,
      submitted: 1,
      rate: 1,
      jobs: 1,
      watch: [{ studentId: studentAId, attemptsCount: 1, latestErrorCount: 0 }],
      notSubmitted: [],
    });
    expect(afterRemoval).toEqual({
      ...oldPack,
      studentsCount: 0,
      jobs: 1,
      notSubmitted: [],
    });
    expect(during).toEqual(oldPack);
  });

  it('builds stable student tiers by latest submission with AI status and AI error count', async () => {
    const { taskId: taskObjectId, classroomTaskId: classroomTaskObjectId } =
      await publishClassroomTask(taskTitle);
    const classroomTaskId = classroomTaskObjectId.toHexString();
    const [studentC, studentD, studentE] = await userModel.create(
      [
        {
          _id: extraStudentIds[0],
          email: `studentC.review.pack.${scope}@example.com`,
          passwordHash: await bcrypt.hash(studentPassword, 10),
          roles: ['student'],
          name: 'Student Gamma',
          studentNo: 'S-C-0001',
        },
        {
          _id: extraStudentIds[1],
          email: `studentD.review.pack.${scope}@example.com`,
          passwordHash: await bcrypt.hash(studentPassword, 10),
          roles: ['student'],
          name: 'Student Delta',
          studentNo: 'S-D-0001',
        },
        {
          _id: extraStudentIds[2],
          email: `studentE.review.pack.${scope}@example.com`,
          passwordHash: await bcrypt.hash(studentPassword, 10),
          roles: ['student'],
        },
      ],
      { ordered: true },
    );

    await enrollmentModel.create(
      [
        {
          classroomId: new Types.ObjectId(classroomId),
          userId: studentC._id,
        },
        {
          classroomId: new Types.ObjectId(classroomId),
          userId: studentD._id,
        },
        {
          classroomId: new Types.ObjectId(classroomId),
          userId: studentE._id,
        },
      ],
      { ordered: true },
    );

    const createSubmission = async (
      studentId: string,
      attemptNo: number,
      codeText: string,
    ) =>
      submissionModel.create({
        taskId: taskObjectId,
        classroomTaskId: classroomTaskObjectId,
        studentId: new Types.ObjectId(studentId),
        attemptNo,
        contentRevision: 0,
        submittedAt: new Date(),
        isLate: false,
        lateBySeconds: 0,
        content: {
          codeText,
          language: 'typescript',
        },
        status: SubmissionStatus.Submitted,
      });

    const studentAAttempt1 = await createSubmission(
      studentAId,
      1,
      'function studentAAttempt1(){return 1;}',
    );
    const studentAAttempt2 = await createSubmission(
      studentAId,
      2,
      'function studentAAttempt2(){return 2;}',
    );
    const studentBLatest = await createSubmission(
      studentBId,
      1,
      'function studentBLatest(){return 1;}',
    );
    const studentCLatest = await createSubmission(
      studentC._id.toString(),
      1,
      'function studentCLatest(){return 1;}',
    );
    const studentDLatest = await createSubmission(
      studentD._id.toString(),
      1,
      'function studentDLatest(){return 1;}',
    );
    const studentELatest = await createSubmission(
      studentE._id.toString(),
      1,
      'function studentELatest(){return 1;}',
    );
    const oldSubmissionDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const backdateResult = await submissionModel.collection.updateOne(
      { _id: studentELatest._id },
      {
        $set: {
          createdAt: oldSubmissionDate,
          submittedAt: oldSubmissionDate,
        },
      },
    );
    expect(backdateResult.matchedCount).toBe(1);
    expect(backdateResult.modifiedCount).toBe(1);
    const backdatedStudentESubmission =
      await submissionModel.collection.findOne<{
        createdAt?: Date;
        submittedAt?: Date;
      }>(
        { _id: studentELatest._id },
        { projection: { createdAt: 1, submittedAt: 1 } },
      );
    expect(backdatedStudentESubmission).toBeDefined();
    expect(backdatedStudentESubmission?.createdAt?.getTime()).toBe(
      oldSubmissionDate.getTime(),
    );
    expect(backdatedStudentESubmission?.submittedAt?.getTime()).toBe(
      oldSubmissionDate.getTime(),
    );
    expect(backdatedStudentESubmission?.createdAt?.getTime() ?? 0).toBeLessThan(
      Date.now() - 30 * 24 * 60 * 60 * 1000,
    );

    const jobLedger = {
      budgetVersion: 1,
      requests: [],
      attempts: 1,
      maxAttempts: 3,
    } satisfies Pick<
      AiFeedbackJob,
      'budgetVersion' | 'requests' | 'attempts' | 'maxAttempts'
    >;
    await aiFeedbackJobModel.create(
      [
        {
          submissionId: studentAAttempt2._id,
          taskId: taskObjectId,
          classroomTaskId: classroomTaskObjectId,
          studentId: studentAAttempt2.studentId,
          status: AiFeedbackJobStatus.Succeeded,
          ...jobLedger,
          lastError: null,
          failureCode: null,
        },
        {
          submissionId: studentBLatest._id,
          taskId: taskObjectId,
          classroomTaskId: classroomTaskObjectId,
          studentId: studentBLatest.studentId,
          status: AiFeedbackJobStatus.Succeeded,
          ...jobLedger,
          lastError: null,
          failureCode: null,
        },
        {
          submissionId: studentCLatest._id,
          taskId: taskObjectId,
          classroomTaskId: classroomTaskObjectId,
          studentId: studentCLatest.studentId,
          status: AiFeedbackJobStatus.Succeeded,
          ...jobLedger,
          lastError: null,
          failureCode: null,
        },
        {
          submissionId: studentDLatest._id,
          taskId: taskObjectId,
          classroomTaskId: classroomTaskObjectId,
          studentId: studentDLatest.studentId,
          status: AiFeedbackJobStatus.Succeeded,
          ...jobLedger,
          lastError: null,
          failureCode: null,
        },
        {
          submissionId: studentELatest._id,
          taskId: taskObjectId,
          classroomTaskId: classroomTaskObjectId,
          studentId: studentELatest.studentId,
          status: AiFeedbackJobStatus.Failed,
          ...jobLedger,
          lastError: 'AI_FEEDBACK: TIMEOUT',
          failureCode: 'UPSTREAM_UNAVAILABLE',
        },
      ],
      { ordered: true },
    );

    await feedbackModel.create(
      [
        {
          submissionId: studentAAttempt1._id,
          source: FeedbackSource.AI,
          type: FeedbackType.Bug,
          severity: FeedbackSeverity.Error,
          message: 'A old attempt has an AI error',
          tags: ['logic'],
        },
        {
          submissionId: studentDLatest._id,
          source: FeedbackSource.AI,
          type: FeedbackType.Bug,
          severity: FeedbackSeverity.Error,
          message: 'D latest attempt has a multi-tag AI error',
          tags: ['correctness', 'bug-risk'],
        },
        {
          submissionId: studentCLatest._id,
          source: FeedbackSource.Teacher,
          createdBy: new Types.ObjectId(teacherId),
          type: FeedbackType.Style,
          severity: FeedbackSeverity.Error,
          message: 'Teacher error feedback should not affect latestErrorCount',
          tags: ['readability'],
        },
      ],
      { ordered: true },
    );

    const reviewPack = await teacherAgent
      .get(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/review-pack`,
      )
      .query({
        window: 'all',
        examplesPerTag: 2,
        topK: 10,
      })
      .expect(200);
    const body = reviewPack.body as ReviewPackResponse;
    expect(body.window).toBe('all');

    expect(body.overview.studentsCount).toBe(5);
    expect(body.overview.submittedStudentsCount).toBe(5);
    expect(body.overview.submissionRate).toBeGreaterThanOrEqual(0);
    expect(body.overview.submissionRate).toBeLessThanOrEqual(1);
    expect(Array.isArray(body.commonIssues.topTags)).toBe(true);
    expect(Array.isArray(body.examples)).toBe(true);
    for (const sample of body.examples) {
      expect((sample as Record<string, unknown>).codeText).toBeUndefined();
    }
    const topTagsCountByTag = new Map(
      body.commonIssues.topTags.map((item) => [item.tag, item.count]),
    );
    expect(topTagsCountByTag.get('correctness')).toBe(1);
    expect(topTagsCountByTag.get('bug-risk')).toBe(1);
    const duplicatedMultiTagExample = body.examples.filter(
      (example) =>
        example.message === 'D latest attempt has a multi-tag AI error',
    );
    expect(duplicatedMultiTagExample).toHaveLength(1);
    expect(duplicatedMultiTagExample[0]?.matchedTags.sort()).toEqual([
      'bug-risk',
      'correctness',
    ]);
    expect(duplicatedMultiTagExample[0]?.tags).toEqual([
      'correctness',
      'bug-risk',
    ]);
    for (const item of body.studentTiers.good) {
      expect(typeof item.studentName).toBe('string');
      expect(item.studentName.length).toBeGreaterThan(0);
      expect(
        item.studentNo === null || typeof item.studentNo === 'string',
      ).toBe(true);
    }
    for (const item of body.studentTiers.watch) {
      expect(typeof item.studentName).toBe('string');
      expect(item.studentName.length).toBeGreaterThan(0);
      expect(
        item.studentNo === null || typeof item.studentNo === 'string',
      ).toBe(true);
    }
    for (const item of body.studentTiers.notSubmitted) {
      expect(typeof item.studentName).toBe('string');
      expect(item.studentName.length).toBeGreaterThan(0);
      expect(
        item.studentNo === null || typeof item.studentNo === 'string',
      ).toBe(true);
    }
    expect(body.studentTiers.notSubmitted).toHaveLength(0);

    const goodByStudentId = new Map(
      body.studentTiers.good.map((item) => [item.studentId, item]),
    );
    const watchByStudentId = new Map(
      body.studentTiers.watch.map((item) => [item.studentId, item]),
    );

    expect(Array.from(goodByStudentId.keys()).sort()).toEqual(
      [studentAId, studentBId, studentC._id.toString()].sort(),
    );
    expect(Array.from(watchByStudentId.keys()).sort()).toEqual(
      [studentD._id.toString(), studentE._id.toString()].sort(),
    );
    expect(goodByStudentId.get(studentAId)?.studentName).toBe('Student Alpha');
    expect(goodByStudentId.get(studentAId)?.studentNo).toBe('S-A-0001');
    expect(goodByStudentId.get(studentBId)?.studentName).toBe('Student Beta');
    expect(goodByStudentId.get(studentBId)?.studentNo).toBe('S-B-0001');
    expect(watchByStudentId.get(studentD._id.toString())?.studentName).toBe(
      'Student Delta',
    );
    expect(watchByStudentId.get(studentD._id.toString())?.studentNo).toBe(
      'S-D-0001',
    );
    expect(watchByStudentId.get(studentE._id.toString())?.studentName).toBe(
      '未知学生',
    );
    expect(watchByStudentId.get(studentE._id.toString())?.studentNo).toBeNull();
    expect(goodByStudentId.get(studentAId)?.latestErrorCount).toBe(0);
    expect(goodByStudentId.get(studentAId)?.attemptsCount).toBe(2);
    expect(
      watchByStudentId.get(studentD._id.toString())?.latestErrorCount,
    ).toBe(1);
    expect(
      watchByStudentId.get(studentE._id.toString())?.latestErrorCount,
    ).toBe(0);

    const totalTierCount =
      body.studentTiers.good.length +
      body.studentTiers.watch.length +
      body.studentTiers.notSubmitted.length;
    expect(totalTierCount).toBe(5);
    expect(body.studentTiers.good.length + body.studentTiers.watch.length).toBe(
      body.overview.submittedStudentsCount,
    );

    expect((body as Record<string, unknown>).actionItems).toBeUndefined();
    expect((body as Record<string, unknown>).teacherScript).toBeUndefined();

    const reviewPack7d = await teacherAgent
      .get(
        `/api/classrooms/${classroomId}/tasks/${classroomTaskId}/review-pack`,
      )
      .query({
        window: '7d',
        examplesPerTag: 2,
        topK: 10,
      })
      .expect(200);
    const body7d = reviewPack7d.body as ReviewPackResponse;
    expect(body7d.window).toBe('7d');
    expect(body7d.overview.submittedStudentsCount).toBe(4);
    expect(
      body7d.studentTiers.notSubmitted.some(
        (item) => item.studentId === studentE._id.toString(),
      ),
    ).toBe(true);
  });

  it('keeps a student in watch when their first AI review completes during the feedback read', async () => {
    const db = independentConnection.db;
    if (!db) throw new Error('Review pack fixture connection is unavailable.');
    const { classroomTaskId, taskId } =
      await publishClassroomTask(raceTaskTitle);
    const studentId = new Types.ObjectId(studentAId);
    const submission = await submissionModel.create({
      classroomTaskId,
      taskId,
      studentId,
      attemptNo: 1,
      contentRevision: 0,
      submittedAt: new Date(),
      isLate: false,
      lateBySeconds: 0,
      content: { codeText: 'return 1;', language: 'typescript' },
      status: SubmissionStatus.Submitted,
    });
    const lockOwner = `review-pack-race:${scope}`;
    const job = await aiFeedbackJobModel.create({
      submissionId: submission._id,
      classroomTaskId,
      taskId,
      studentId,
      status: AiFeedbackJobStatus.Running,
      attempts: 1,
      maxAttempts: 3,
      budgetVersion: 1,
      requests: [],
      lockOwner,
      lockedAt: new Date(),
    });
    const feedbackCollection = feedbackModel.collection.name;
    const jobCollection = aiFeedbackJobModel.collection.name;
    const errorFilter = {
      submissionId: submission._id,
      source: FeedbackSource.AI,
      severity: FeedbackSeverity.Error,
    };
    const readDatabase = async () => {
      const options = { timeoutMS: 5000, readPreference: 'primary' } as const;
      const [jobRow, errors] = await Promise.all([
        db
          .collection<AiFeedbackJob>(jobCollection)
          .findOne({ _id: job._id, submissionId: submission._id }, options),
        db.collection(feedbackCollection).countDocuments(errorFilter, options),
      ]);
      return { jobStatus: jobRow?.status, errors };
    };
    const getReviewPack = () =>
      teacherAgent
        .get(
          `/api/classrooms/${classroomId}/tasks/${classroomTaskId.toHexString()}/review-pack`,
        )
        .query({ window: 'all' })
        .timeout({ deadline: 18000 })
        .expect(200);
    const readStudentTiers = ({ studentTiers }: ReviewPackResponse) =>
      (
        [
          ['good', studentTiers.good],
          ['watch', studentTiers.watch],
          ['notSubmitted', studentTiers.notSubmitted],
        ] as const
      ).flatMap(([tier, students]) =>
        students
          .filter((student) => student.studentId === studentAId)
          .map((student) => ({
            studentId: student.studentId,
            tier,
            latestErrorCount:
              'latestErrorCount' in student ? student.latestErrorCount : null,
          })),
      );
    const expectedWatch = (latestErrorCount: number) => [
      { studentId: studentAId, tier: 'watch', latestErrorCount },
    ];

    const jobService = app.get<AiFeedbackJobService>(AiFeedbackJobService);
    const readJobStatus = jobService.getStatusMapBySubmissionIds.bind(
      jobService,
    ) as typeof jobService.getStatusMapBySubmissionIds;
    const requestJobStatuses: Array<string | undefined> = [];
    const jobStatusSpy = jest
      .spyOn(jobService, 'getStatusMapBySubmissionIds')
      .mockImplementation(async (...args) => {
        const states = await readJobStatus(...args);
        requestJobStatuses.push(states.get(submission._id.toHexString()));
        return states;
      });
    try {
      const beforeDb = await readDatabase();
      expect(beforeDb).toEqual({ jobStatus: 'RUNNING', errors: 0 });
      const before = await getReviewPack();
      expect(readStudentTiers(before.body as ReviewPackResponse)).toEqual(
        expectedWatch(0),
      );

      type ErrorFacet = {
        latestErrorCountsBySubmission: Array<{
          _id: Types.ObjectId;
          count: number;
        }>;
      };
      let reportFacet!: (rows: ErrorFacet[]) => void;
      const facetRead = new Promise<ErrorFacet[]>((resolve) => {
        reportFacet = resolve;
      });
      let releaseFacet!: () => void;
      const released = new Promise<void>((resolve) => {
        releaseFacet = resolve;
      });

      const readModel = getClassroomTaskTransactionModel(
        transactionConnection,
        feedbackModel,
      );
      expect(readModel.db).toBe(transactionConnection);
      const aggregate = readModel.aggregate.bind(
        readModel,
      ) as typeof readModel.aggregate;
      const aggregateSpy = jest
        .spyOn(readModel, 'aggregate')
        .mockImplementationOnce(
          (pipeline?: PipelineStage[], options?: AggregateOptions) => {
            const query = aggregate<ErrorFacet>(pipeline, options);
            expect(query.pipeline()[0]).toEqual({
              $match: { submissionId: { $in: [submission._id] } },
            });
            const execute = query.exec.bind(query) as typeof query.exec;
            jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
              expect(query.options.session?.inTransaction()).toBe(true);
              const rows = await execute();
              reportFacet(rows);
              await waitForBarrier(
                released,
                'release feedback aggregation',
                12000,
              );
              return rows;
            });
            return query;
          },
        );
      const pending = getReviewPack().then((response) => response);
      try {
        const rows = await Promise.race([
          waitForBarrier(facetRead, 'read actual feedback aggregation'),
          pending.then(() => {
            throw new Error('Review pack responded before feedback was held.');
          }),
        ]);
        expect(rows).toHaveLength(1);
        const readErrorCount =
          rows[0].latestErrorCountsBySubmission.find(({ _id }) =>
            _id.equals(submission._id),
          )?.count ?? 0;
        expect(readErrorCount).toBe(0);

        // Commit the claimed Job and its feedback together while the read is paused.
        await runClassroomTaskTransaction(
          transactionConnection,
          async (transaction) => {
            const { session } = transaction;
            const complete = await transaction
              .model(aiFeedbackJobModel)
              .updateOne(
                {
                  _id: job._id,
                  status: AiFeedbackJobStatus.Running,
                  attempts: job.attempts,
                  lockOwner,
                },
                {
                  $set: {
                    status: AiFeedbackJobStatus.Succeeded,
                    lastError: null,
                    failureCode: null,
                  },
                  $unset: { lockedAt: 1, lockOwner: 1 },
                },
                { session, maxTimeMS: transaction.remainingMs() },
              )
              .exec();
            expect(complete.matchedCount).toBe(1);
            expect(complete.modifiedCount).toBe(1);
            const inserted = await transaction.model(feedbackModel).insertMany(
              [
                {
                  ...errorFilter,
                  type: FeedbackType.Bug,
                  message: 'AI review completes during the review-pack read',
                  tags: ['logic', 'correctness'],
                },
              ],
              { session, ordered: true },
            );
            expect(inserted).toHaveLength(1);
          },
        );
      } finally {
        releaseFacet();
        await Promise.allSettled([pending]);
        aggregateSpy.mockRestore();
      }

      const during = await pending;
      const after = await getReviewPack();
      const afterDb = await readDatabase();
      const duringTiers = readStudentTiers(during.body as ReviewPackResponse);
      const afterTiers = readStudentTiers(after.body as ReviewPackResponse);
      const observed = {
        classroomTaskId: classroomTaskId.toHexString(),
        studentId: studentAId,
        submissionId: submission._id.toHexString(),
        jobId: job._id.toHexString(),
        feedbackReadConnection: 'named',
        before: {
          status: before.status,
          tiers: readStudentTiers(before.body as ReviewPackResponse),
          requestJob: requestJobStatuses[0],
          database: beforeDb,
        },
        during: {
          status: during.status,
          tiers: duringTiers,
          requestJob: requestJobStatuses[1],
        },
        after: {
          status: after.status,
          tiers: afterTiers,
          requestJob: requestJobStatuses[2],
          database: afterDb,
        },
      };
      console.info('Review pack AI completion race:', JSON.stringify(observed));
      expect(afterDb).toEqual({ jobStatus: 'SUCCEEDED', errors: 1 });
      expect(afterTiers).toEqual(expectedWatch(1));
      expect(duringTiers).toEqual(expectedWatch(0));
      expect(requestJobStatuses).toEqual(['RUNNING', 'RUNNING', 'SUCCEEDED']);
    } finally {
      jobStatusSpy.mockRestore();
    }
  });
});

import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Connection, Model, Types, mongo } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { App } from 'supertest/types';
import { configureApp } from '../src/app.setup';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
  runClassroomReadSnapshot,
  runClassroomTaskTransaction,
} from '../src/lib/classroom-task-transaction';
import {
  Course,
  CourseStatus,
} from '../src/modules/courses/schemas/course.schema';
import {
  Classroom,
  ClassroomStatus,
} from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { snapshotTask } from '../src/modules/classrooms/classroom-tasks/classroom-task-content';
import {
  Enrollment,
  EnrollmentRole,
  EnrollmentStatus,
} from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import {
  Task,
  TaskStatus,
} from '../src/modules/learning-tasks/schemas/task.schema';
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
import { User } from '../src/modules/users/schemas/user.schema';

jest.setTimeout(90000);

async function waitForRead<T>(read: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out: ${label}`)),
          8000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type EvidenceSummary = {
  sourceUncertainComparableCount: number;
  modelChangedComparableCount: number;
  simulatedExcludedSampleCount: number;
};
type ReviewEndpoint = {
  submissionId: string;
  attemptNo: number;
  contentRevision: number;
  submittedAt: string | null;
  lastEditedAt: string | null;
  contentVersionAt: string | null;
  feedbackCompletedAt: string | null;
  provider: string | null;
  model: string | null;
};
type Submitted = {
  id: string;
  attemptNo: number;
  contentRevision: number;
  submittedAt: string;
  lastEditedAt: string | null;
};
type AnalyticsOverview = {
  context: {
    classroomId: string;
    courseId: string;
    window: string;
    effectiveTaskCount: number;
    excludedTaskIds: string[];
    generatedAt: string;
  };
  methodology: {
    scope: string;
    version: string;
    sampleUnit: string;
    qualityProxy: string;
    disclaimer: string;
  };
  summary: {
    activeStudentsCount: number;
    submittedStudentTaskCount: number;
    aiRequestedStudentTaskCount: number;
    aiDeliveredStudentTaskCount: number;
    postFeedbackResubmittedStudentTaskCount: number;
    postFeedbackRevisedStudentTaskCount: number;
    evidenceSummary: EvidenceSummary;
    postFeedbackCodeChangedStudentTaskCount: number;
    qualityComparableStudentTaskCount: number;
    improvedStudentTaskCount: number;
    remainedCleanStudentTaskCount: number;
    unchangedWithIssuesStudentTaskCount: number;
    stableStudentTaskCount: number;
    regressedStudentTaskCount: number;
    aiStudentCoverageRate: number | null;
    aiTaskCoverageRate: number | null;
    aiDeliveryRate: number | null;
    postFeedbackResubmissionRate: number | null;
    postFeedbackRevisionRate: number | null;
    postFeedbackCodeChangeRate: number | null;
    qualityComparableRate: number | null;
    improvedRate: number | null;
    remainedCleanRate: number | null;
    unchangedWithIssuesRate: number | null;
    regressedRate: number | null;
    averageIssueLoadBefore: number | null;
    averageIssueLoadAfter: number | null;
    averageIssueLoadDelta: number | null;
  };
  taskTrends: Array<{
    classroomTaskId: string;
    submittedStudentCount: number;
    aiRequestedStudentCount: number;
    aiDeliveredStudentCount: number;
    postFeedbackResubmittedStudentCount: number;
    postFeedbackRevisedStudentCount: number;
    evidenceSummary: EvidenceSummary;
    postFeedbackCodeChangedStudentCount: number;
    qualityComparableStudentCount: number;
    improvedStudentCount: number;
    remainedCleanStudentCount: number;
    unchangedWithIssuesStudentCount: number;
    stableStudentCount: number;
    regressedStudentCount: number;
    remainedCleanRate: number | null;
    unchangedWithIssuesRate: number | null;
    regressedRate: number | null;
    publishedAt: string;
  }>;
};

type AnalyticsStudentList = {
  context: AnalyticsOverview['context'];
  page: number;
  limit: number;
  total: number;
  activeStudentsTotal: number;
  filters: {
    q: string | null;
    overallOutcome: string | null;
    engagementStatus: string | null;
  };
  items: Array<{
    studentId: string;
    studentName: string;
    studentNo: string | null;
    submittedTasksCount: number;
    aiRequestedTasksCount: number;
    aiDeliveredTasksCount: number;
    postFeedbackResubmittedTasksCount: number;
    postFeedbackRevisedTasksCount: number;
    postFeedbackRevisionRate: number | null;
    evidenceSummary: EvidenceSummary;
    postFeedbackCodeChangedTasksCount: number;
    qualityComparableTasksCount: number;
    improvedTasksCount: number;
    remainedCleanTasksCount: number;
    unchangedWithIssuesTasksCount: number;
    stableTasksCount: number;
    regressedTasksCount: number;
    overallOutcome: string;
    engagementStatus: string;
    growthTrend: string;
  }>;
};

type AnalyticsStudentDetail = {
  student: {
    studentId: string;
    studentName: string;
    studentNo: string | null;
  };
  summary: Omit<
    AnalyticsStudentList['items'][number],
    'studentId' | 'studentName' | 'studentNo'
  >;
  taskPoints: Array<{
    classroomTaskId: string;
    attemptsCount: number;
    aiRequested: boolean;
    aiDelivered: boolean;
    postFeedbackResubmitted: boolean;
    postFeedbackRevised: boolean;
    baselineReview: ReviewEndpoint | null;
    comparisonReview: ReviewEndpoint | null;
    latestRevision: ReviewEndpoint | null;
    hasNewerUncomparedRevision: boolean | null;
    comparisonWarnings: string[];
    postFeedbackCodeChanged: boolean;
    qualityComparable: boolean;
    issueLoadBefore: number | null;
    issueLoadAfter: number | null;
    issueLoadDelta: number | null;
    detailedOutcome: string;
    outcome: string;
  }>;
};

type AnalyticsReport = {
  overview: AnalyticsOverview;
  students: AnalyticsStudentList;
};

function holdAfterFind<T>(models: Model<T>[], label: string) {
  type Rows = Awaited<ReturnType<ReturnType<Model<T>['find']>['exec']>>;
  let release!: () => void;
  const mayReturn = new Promise<void>((resolve) => (release = resolve));
  let report!: (result: Rows) => void;
  const observed = new Promise<Rows>((resolve) => (report = resolve));
  const spies = models.map((model) => {
    const find = model.find.bind(model) as typeof model.find;
    return jest.spyOn(model, 'find').mockImplementationOnce((...args) => {
      const query = find(...args);
      const execute = query.exec.bind(query) as typeof query.exec;
      jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
        const rows = await execute();
        report(rows);
        await waitForRead(mayReturn, label);
        return rows;
      });
      return query;
    });
  });
  return {
    observed,
    release,
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

describe('Classroom AI learning analytics (e2e)', () => {
  let app: INestApplication<App>;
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
  let otherTeacherAgent: ReturnType<typeof request.agent>;
  let activeStudentAgent: ReturnType<typeof request.agent>;

  const createdUserIds: Types.ObjectId[] = [];
  const createdCourseIds: Types.ObjectId[] = [];
  const createdClassroomIds: Types.ObjectId[] = [];
  const createdTaskIds: Types.ObjectId[] = [];
  const createdClassroomTaskIds: Types.ObjectId[] = [];
  const createdSubmissionIds: Types.ObjectId[] = [];

  let teacherId: Types.ObjectId;
  let otherTeacherId: Types.ObjectId;
  let activeStudentId: Types.ObjectId;
  let zeroSubmissionStudentId: Types.ObjectId;
  let submittedWithoutAiStudentId: Types.ObjectId;
  let requestedWithoutDeliveryStudentId: Types.ObjectId;
  let deliveredWithoutResubmissionStudentId: Types.ObjectId;
  let resubmittedWithoutComparableStudentId: Types.ObjectId;
  let removedStudentId: Types.ObjectId;
  let foreignStudentId: Types.ObjectId;
  let courseId: Types.ObjectId;
  let classroomId: Types.ObjectId;
  let otherClassroomId: Types.ObjectId;
  let improvedClassroomTaskId: Types.ObjectId;
  let stableClassroomTaskId: Types.ObjectId;
  let regressedClassroomTaskId: Types.ObjectId;
  let zeroSubmissionClassroomTaskId: Types.ObjectId;
  let failedClassroomTaskId: Types.ObjectId;
  let earlyOnlyClassroomTaskId: Types.ObjectId;
  let unchangedWithIssuesClassroomTaskId: Types.ObjectId;
  let otherClassroomTaskId: Types.ObjectId;

  const teacherEmail = `teacher.ai.analytics.${Date.now()}@example.com`;
  const otherTeacherEmail = `teacher.other.ai.analytics.${Date.now()}@example.com`;
  const activeStudentEmail = `student.active.ai.analytics.${Date.now()}@example.com`;
  const zeroStudentEmail = `student.zero.ai.analytics.${Date.now()}@example.com`;
  const submittedWithoutAiEmail = `student.submitted.ai.analytics.${Date.now()}@example.com`;
  const requestedWithoutDeliveryEmail = `student.requested.ai.analytics.${Date.now()}@example.com`;
  const deliveredWithoutResubmissionEmail = `student.delivered.ai.analytics.${Date.now()}@example.com`;
  const resubmittedWithoutComparableEmail = `student.resubmitted.ai.analytics.${Date.now()}@example.com`;
  const removedStudentEmail = `student.removed.ai.analytics.${Date.now()}@example.com`;
  const foreignStudentEmail = `student.foreign.ai.analytics.${Date.now()}@example.com`;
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
      .expect((response) => {
        if (![200, 201].includes(response.status)) {
          throw new Error(
            `Unexpected login status ${response.status}: ${JSON.stringify(response.body)}`,
          );
        }
      });
  };

  const createSubmission = async (params: {
    classroomTaskId: Types.ObjectId;
    taskId: Types.ObjectId;
    studentId: Types.ObjectId;
    attemptNo: number;
    submittedAt: Date;
    codeText: string;
  }) => {
    const created = await submissionModel.create({
      classroomTaskId: params.classroomTaskId,
      taskId: params.taskId,
      studentId: params.studentId,
      attemptNo: params.attemptNo,
      submittedAt: params.submittedAt,
      contentRevision: 0,
      isLate: false,
      lateBySeconds: 0,
      content: {
        codeText: params.codeText,
        language: 'typescript',
      },
      status: SubmissionStatus.Submitted,
    });
    createdSubmissionIds.push(created._id);
    return created;
  };

  const insertJob = async (params: {
    submissionId: Types.ObjectId;
    taskId: Types.ObjectId;
    classroomTaskId: Types.ObjectId;
    studentId: Types.ObjectId;
    status: AiFeedbackJobStatus;
    updatedAt: Date;
  }) => {
    await aiFeedbackJobModel.collection.insertOne({
      _id: new Types.ObjectId(),
      submissionId: params.submissionId,
      taskId: params.taskId,
      classroomTaskId: params.classroomTaskId,
      studentId: params.studentId,
      status: params.status,
      budgetVersion: params.status === AiFeedbackJobStatus.Succeeded ? null : 1,
      requests: params.status === AiFeedbackJobStatus.Succeeded ? null : [],
      attempts: params.status === AiFeedbackJobStatus.Failed ? 1 : 0,
      maxAttempts: 3,
      notBefore: null,
      createdAt: new Date(params.updatedAt.getTime() - 1000),
      updatedAt: params.updatedAt,
    });
  };

  const insertFeedback = async (params: {
    submissionId: Types.ObjectId;
    severity: FeedbackSeverity;
    source?: FeedbackSource;
  }) => {
    await feedbackModel.create({
      submissionId: params.submissionId,
      source: params.source ?? FeedbackSource.AI,
      ...(params.source === FeedbackSource.Teacher
        ? { createdBy: teacherId }
        : {}),
      type: FeedbackType.Other,
      severity: params.severity,
      message: `Controlled analytics feedback ${new Types.ObjectId().toString()}`,
    });
  };

  const publishOwnedTask = async (
    title: string,
    targetClassroom = classroomId,
  ) => {
    const task = (
      await teacherAgent
        .post('/api/learning-tasks/tasks')
        .send({
          title,
          description: 'Synthetic V1.2 analytics requirements',
          knowledgeModule: 'analytics-v1.2',
          status: 'PUBLISHED',
          visibility: 'PRIVATE',
        })
        .expect(201)
    ).body as { id: string };
    createdTaskIds.push(new Types.ObjectId(task.id));
    const instance = (
      await teacherAgent
        .post('/api/classrooms/' + targetClassroom.toString() + '/tasks')
        .send({ taskId: task.id })
        .expect(201)
    ).body as { id: string };
    createdClassroomTaskIds.push(new Types.ObjectId(instance.id));
    return { taskId: task.id, id: instance.id };
  };

  const createReadRaceFixture = async (name: string) => {
    const classroomId = new Types.ObjectId();
    createdClassroomIds.push(classroomId);
    const joinCode = `AIR${classroomId.toString().slice(-5).toUpperCase()}`;
    await classroomModel.create({
      _id: classroomId,
      courseId,
      name,
      teacherId,
      joinCode,
      status: ClassroomStatus.Active,
    });
    const instance = await publishOwnedTask(name, classroomId);
    const classroomTaskId = new Types.ObjectId(instance.id);
    const taskId = new Types.ObjectId(instance.taskId);
    const base = `/api/classrooms/${classroomId.toString()}/ai-learning-analytics`;
    const joinAndSubmit = async () => {
      await activeStudentAgent
        .post('/api/classrooms/join')
        .send({ joinCode })
        .expect(201);
      const submitted = (
        await activeStudentAgent
          .post(
            `/api/classrooms/${classroomId.toString()}/tasks/${instance.id}/submissions`,
          )
          .send({
            content: {
              codeText: 'const version = "A";',
              language: 'typescript',
            },
          })
          .expect(201)
      ).body as Submitted;
      createdSubmissionIds.push(new Types.ObjectId(submitted.id));
      expect(submitted).toMatchObject({ attemptNo: 1, contentRevision: 0 });
      return submitted;
    };
    return { classroomId, classroomTaskId, taskId, base, joinAndSubmit };
  };

  const completeFirstReview = async (
    fixture: Awaited<ReturnType<typeof createReadRaceFixture>>,
    submission: Submitted,
  ) => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent analytics read connection');
    const submissionId = new Types.ObjectId(submission.id);
    const scope = {
      submissionId,
      classroomTaskId: fixture.classroomTaskId,
      taskId: fixture.taskId,
      studentId: activeStudentId,
    };
    await activeStudentAgent
      .post(
        `/api/learning-tasks/submissions/${submission.id}/ai-feedback/request`,
      )
      .send({ expectedRevision: submission.contentRevision })
      .expect(200);
    const primary = { readPreference: 'primary', timeoutMS: 5000 } as const;
    const jobs = db.collection<
      AiFeedbackJob & { _id: Types.ObjectId; updatedAt: Date }
    >(aiFeedbackJobModel.collection.name);
    const feedback = db.collection(feedbackModel.collection.name);
    const pending = await jobs.findOne(scope, primary);
    if (!pending) throw new Error('Formal AI admission omitted its Job');
    expect(pending.status).toBe(AiFeedbackJobStatus.Pending);
    expect(await feedback.countDocuments({ submissionId }, primary)).toBe(0);
    const completedAt = new Date();
    const feedbackId = new Types.ObjectId();
    const model = 'synthetic-analytics-race';
    await runClassroomTaskTransaction(
      independentConnection,
      async (transaction) => {
        const options = {
          session: transaction.session,
          timeoutMS: transaction.remainingMs(),
        };
        const result = await jobs.updateOne(
          { ...scope, _id: pending._id, status: AiFeedbackJobStatus.Pending },
          {
            $set: {
              status: AiFeedbackJobStatus.Succeeded,
              provider: 'bailian',
              budgetVersion: 1,
              attempts: 1,
              updatedAt: completedAt,
              requests: [
                {
                  claimNo: 1,
                  provider: 'bailian',
                  model,
                  reservedAt: completedAt,
                  inputBytes: 10,
                  maxOutputTokens: 10,
                  usage: null,
                },
              ],
            },
          },
          options,
        );
        expect(result.modifiedCount).toBe(1);
        await feedback.insertOne(
          {
            _id: feedbackId,
            submissionId,
            source: FeedbackSource.AI,
            type: FeedbackType.Bug,
            severity: FeedbackSeverity.Error,
            message: 'First synthetic analytics AI ERROR',
            createdAt: completedAt,
            updatedAt: completedAt,
          },
          options,
        );
      },
    );
    const stored = await db
      .collection<Submission>(submissionModel.collection.name)
      .findOne(
        {
          _id: submissionId,
          classroomTaskId: fixture.classroomTaskId,
          studentId: activeStudentId,
        },
        primary,
      );
    expect(stored).toMatchObject({
      _id: submissionId,
      attemptNo: submission.attemptNo,
      contentRevision: submission.contentRevision,
      submittedAt: new Date(submission.submittedAt),
    });
    expect(stored?.lastEditedAt ?? null).toEqual(
      submission.lastEditedAt ? new Date(submission.lastEditedAt) : null,
    );
    const completedJob = await jobs.findOne({ _id: pending._id }, primary);
    expect(completedJob).toMatchObject({
      ...scope,
      status: AiFeedbackJobStatus.Succeeded,
      updatedAt: completedAt,
    });
    expect(completedJob?.requests).toHaveLength(1);
    expect(completedJob?.requests?.[0]).toMatchObject({
      claimNo: 1,
      provider: 'bailian',
      model,
    });
    expect(await feedback.findOne({ _id: feedbackId }, primary)).toMatchObject({
      submissionId,
      source: FeedbackSource.AI,
      severity: FeedbackSeverity.Error,
      createdAt: completedAt,
    });
    return {
      stored,
      jobId: pending._id.toString(),
      feedbackId: feedbackId.toString(),
      completedAt: completedAt.toISOString(),
      model,
    };
  };
  const analysisForTask = async (id: string) => {
    const query = {
      excludedTaskIds: createdClassroomTaskIds
        .filter((item) => item.toString() !== id)
        .map((item) => item.toString())
        .join(','),
    };
    const base =
      '/api/classrooms/' + classroomId.toString() + '/ai-learning-analytics';
    const overview = (await teacherAgent.get(base).query(query).expect(200))
      .body as AnalyticsOverview;
    const students = (
      await teacherAgent
        .get(base + '/students')
        .query(query)
        .expect(200)
    ).body as AnalyticsStudentList;
    const detail = (
      await teacherAgent
        .get(base + '/students/' + activeStudentId.toString())
        .query(query)
        .expect(200)
    ).body as AnalyticsStudentDetail;
    return { overview, students, detail };
  };
  const rawTaskFacts = async (id: string) => {
    const objectId = new Types.ObjectId(id);
    const submissions = await submissionModel.collection
      .find({ classroomTaskId: objectId }, { maxTimeMS: 10000 })
      .sort({ _id: 1 })
      .toArray();
    return {
      submissions,
      jobs: await aiFeedbackJobModel.collection
        .find({ classroomTaskId: objectId }, { maxTimeMS: 10000 })
        .sort({ _id: 1 })
        .toArray(),
      feedback: await feedbackModel.collection
        .find(
          { submissionId: { $in: submissions.map((item) => item._id) } },
          { maxTimeMS: 10000 },
        )
        .sort({ _id: 1 })
        .toArray(),
      classroomTask: await classroomTaskModel.collection.findOne({
        _id: objectId,
      }),
    };
  };

  beforeAll(async () => {
    independentConnection = await openAuthTestConnection();
    const appModuleImport =
      jest.requireActual<typeof import('../src/app.module')>(
        '../src/app.module',
      );
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [appModuleImport.AppModule],
    }).compile();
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
    userModel.db.set('maxTimeMS', 10000);
    for (const connection of [
      userModel.db,
      transactionConnection,
      independentConnection,
    ]) {
      await assertAuthTestConnection(connection);
      expect(connection.getClient().options.readPreference.mode).toBe(
        'primary',
      );
    }
    await runClassroomReadSnapshot(transactionConnection, (transaction) =>
      transaction
        .model(feedbackModel)
        .exists({ _id: new Types.ObjectId() })
        .session(transaction.session)
        .setOptions(transaction.readOptions())
        .exec(),
    );
    const config = app.get(ConfigService);
    expect(config.get('AI_FEEDBACK_PROVIDER')).toBe('stub');
    expect(config.get('AI_FEEDBACK_WORKER_ENABLED')).not.toBe(true);
    expect(config.get('MAIL_PROVIDER')).toBe('log');
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
    databaseVerified = true;
    console.info(
      'Analytics DB gate: default, named transaction and independent use standard_test / eduforge_test, local writable rs0; read-only snapshot committed; worker disabled',
    );
    await app.init();
    teacherAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });
    otherTeacherAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });
    activeStudentAgent = request
      .agent(app.getHttpServer())
      .timeout({ response: 10000, deadline: 15000 });

    const [teacherHash, otherTeacherHash, studentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);
    const userFixtures = [
      {
        _id: new Types.ObjectId(),
        email: teacherEmail,
        passwordHash: teacherHash,
        roles: ['teacher'],
        name: 'Analytics Teacher',
      },
      {
        _id: new Types.ObjectId(),
        email: otherTeacherEmail,
        passwordHash: otherTeacherHash,
        roles: ['teacher'],
        name: 'Other Teacher',
      },
      {
        _id: new Types.ObjectId(),
        email: activeStudentEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Active Student',
        studentNo: 'S-001',
      },
      {
        _id: new Types.ObjectId(),
        email: zeroStudentEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Zero Submission Student',
        studentNo: 'S-002',
      },
      {
        _id: new Types.ObjectId(),
        email: submittedWithoutAiEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Submitted Without AI Student',
        studentNo: 'S-005',
      },
      {
        _id: new Types.ObjectId(),
        email: requestedWithoutDeliveryEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Requested Without Delivery Student',
        studentNo: 'S-006',
      },
      {
        _id: new Types.ObjectId(),
        email: deliveredWithoutResubmissionEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Delivered Without Resubmission Student',
        studentNo: 'S-007',
      },
      {
        _id: new Types.ObjectId(),
        email: resubmittedWithoutComparableEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Resubmitted Without Comparable Student',
        studentNo: 'S-008',
      },
      {
        _id: new Types.ObjectId(),
        email: removedStudentEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Removed Student',
        studentNo: 'S-003',
      },
      {
        _id: new Types.ObjectId(),
        email: foreignStudentEmail,
        passwordHash: studentHash,
        roles: ['student'],
        name: 'Foreign Student',
        studentNo: 'S-004',
      },
    ] satisfies (Pick<
      User,
      'email' | 'passwordHash' | 'roles' | 'name' | 'studentNo'
    > & { _id: Types.ObjectId })[];
    const userIds = userFixtures.map(({ _id }) => _id);
    [
      teacherId,
      otherTeacherId,
      activeStudentId,
      zeroSubmissionStudentId,
      submittedWithoutAiStudentId,
      requestedWithoutDeliveryStudentId,
      deliveredWithoutResubmissionStudentId,
      resubmittedWithoutComparableStudentId,
      removedStudentId,
      foreignStudentId,
    ] = userIds;
    createdUserIds.push(...userIds);
    for (const user of userFixtures) {
      await userModel.create(user);
    }

    await runFixtureSteps(
      {
        teacher: () => login(teacherAgent, teacherEmail, teacherPassword),
        otherTeacher: () =>
          login(otherTeacherAgent, otherTeacherEmail, teacherPassword),
        student: () =>
          login(activeStudentAgent, activeStudentEmail, studentPassword),
      },
      'parallel',
    );

    const course = await courseModel.create({
      code: `AIA-${Date.now()}`,
      name: 'AI Analytics Course',
      term: '2026-Spring',
      status: CourseStatus.Active,
      createdBy: teacherId,
    });
    courseId = course._id;
    createdCourseIds.push(courseId);

    classroomId = new Types.ObjectId();
    otherClassroomId = new Types.ObjectId();
    createdClassroomIds.push(classroomId, otherClassroomId);
    await classroomModel.create(
      [
        // Explicit IDs stay owned if a later row fails.
        {
          courseId,
          _id: classroomId,
          name: 'AI Analytics Classroom',
          teacherId,
          joinCode: `AIA${Date.now().toString().slice(-5)}`,
          status: ClassroomStatus.Active,
        },
        {
          courseId,
          _id: otherClassroomId,
          name: 'Other AI Analytics Classroom',
          teacherId: otherTeacherId,
          joinCode: `AIB${Date.now().toString().slice(-5)}`,
          status: ClassroomStatus.Active,
        },
      ],
      { ordered: true },
    );

    await enrollmentModel.create(
      [
        {
          classroomId,
          userId: activeStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Active,
        },
        {
          classroomId,
          userId: zeroSubmissionStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Active,
        },
        {
          classroomId,
          userId: submittedWithoutAiStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Active,
        },
        {
          classroomId,
          userId: requestedWithoutDeliveryStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Active,
        },
        {
          classroomId,
          userId: deliveredWithoutResubmissionStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Active,
        },
        {
          classroomId,
          userId: resubmittedWithoutComparableStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Active,
        },
        {
          classroomId,
          userId: removedStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Removed,
          removedAt: new Date(),
        },
        {
          classroomId: otherClassroomId,
          userId: foreignStudentId,
          role: EnrollmentRole.Student,
          status: EnrollmentStatus.Active,
        },
      ],
      { ordered: true },
    );

    const taskDefinitions = [
      'Improved Task',
      'Stable Task',
      'Regressed Task',
      'Zero Submission Task',
      'Failed Request Task',
      'Early Only Task',
      'Unchanged With Issues Task',
    ];
    const taskRows = taskDefinitions.map((title) => ({
      _id: new Types.ObjectId(),
      title,
      description: `${title} for controlled analytics`,
      knowledgeModule: 'ai-learning-analytics',
      visibility: 'PRIVATE' as const,
      status: TaskStatus.Published,
      createdBy: teacherId,
      publishedAt: new Date(),
    }));
    createdTaskIds.push(...taskRows.map(({ _id }) => _id));
    const tasks = await taskModel.create(taskRows, { ordered: true });

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const classroomTaskRows = [
      {
        classroomId,
        taskId: tasks[0]._id,
        publishedAt: new Date(now - 2 * dayMs),
        createdBy: teacherId,
      },
      {
        classroomId,
        taskId: tasks[1]._id,
        publishedAt: new Date(now - 20 * dayMs),
        createdBy: teacherId,
      },
      {
        classroomId,
        taskId: tasks[2]._id,
        publishedAt: new Date(now - 40 * dayMs),
        createdBy: teacherId,
      },
      {
        classroomId,
        taskId: tasks[3]._id,
        publishedAt: new Date(now - 1.5 * dayMs),
        createdBy: teacherId,
      },
      {
        classroomId,
        taskId: tasks[4]._id,
        publishedAt: new Date(now - dayMs),
        createdBy: teacherId,
      },
      {
        classroomId,
        taskId: tasks[5]._id,
        publishedAt: new Date(now - 0.5 * dayMs),
        createdBy: teacherId,
      },
      {
        classroomId,
        taskId: tasks[6]._id,
        publishedAt: new Date(now - 3 * dayMs),
        createdBy: teacherId,
      },
      {
        classroomId: otherClassroomId,
        taskId: tasks[0]._id,
        publishedAt: new Date(now - 2 * dayMs),
        createdBy: otherTeacherId,
      },
    ].map((row, index) => ({
      ...row,
      _id: new Types.ObjectId(),
      taskSnapshot: snapshotTask(tasks[index % tasks.length]),
    }));
    createdClassroomTaskIds.push(...classroomTaskRows.map(({ _id }) => _id));
    await classroomTaskModel.create(classroomTaskRows, { ordered: true });
    [
      improvedClassroomTaskId,
      stableClassroomTaskId,
      regressedClassroomTaskId,
      zeroSubmissionClassroomTaskId,
      failedClassroomTaskId,
      earlyOnlyClassroomTaskId,
      unchangedWithIssuesClassroomTaskId,
      otherClassroomTaskId,
    ] = classroomTaskRows.map(({ _id }) => _id);

    const improvedAnchorTime = new Date(now - 46 * 60 * 60 * 1000);
    const improvedCompletedAt = new Date(now - 45 * 60 * 60 * 1000);
    const improvedEarlyTime = new Date(now - 45.5 * 60 * 60 * 1000);
    const improvedPostTime = new Date(now - 44 * 60 * 60 * 1000);
    const improvedAnchor = await createSubmission({
      classroomTaskId: improvedClassroomTaskId,
      taskId: tasks[0]._id,
      studentId: activeStudentId,
      attemptNo: 1,
      submittedAt: improvedAnchorTime,
      codeText: 'function improve() { return 0; }',
    });
    await createSubmission({
      classroomTaskId: improvedClassroomTaskId,
      taskId: tasks[0]._id,
      studentId: activeStudentId,
      attemptNo: 2,
      submittedAt: improvedEarlyTime,
      codeText: 'function improve() { return 1; }',
    });
    const improvedPost = await createSubmission({
      classroomTaskId: improvedClassroomTaskId,
      taskId: tasks[0]._id,
      studentId: activeStudentId,
      attemptNo: 3,
      submittedAt: improvedPostTime,
      codeText: 'function improve() { return 2; }',
    });
    await runFixtureSteps(
      {
        anchorJob: () =>
          insertJob({
            submissionId: improvedAnchor._id,
            taskId: tasks[0]._id,
            classroomTaskId: improvedClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: improvedCompletedAt,
          }),
        postJob: () =>
          insertJob({
            submissionId: improvedPost._id,
            taskId: tasks[0]._id,
            classroomTaskId: improvedClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: new Date(improvedPostTime.getTime() + 60 * 60 * 1000),
          }),
        anchorError: () =>
          insertFeedback({
            submissionId: improvedAnchor._id,
            severity: FeedbackSeverity.Error,
          }),
        anchorWarning: () =>
          insertFeedback({
            submissionId: improvedAnchor._id,
            severity: FeedbackSeverity.Warn,
          }),
        postWarning: () =>
          insertFeedback({
            submissionId: improvedPost._id,
            severity: FeedbackSeverity.Warn,
          }),
      },
      'parallel',
    );

    const stableAnchorTime = new Date(now - 19 * dayMs);
    const stablePostTime = new Date(now - 18 * dayMs);
    const stableAnchor = await createSubmission({
      classroomTaskId: stableClassroomTaskId,
      taskId: tasks[1]._id,
      studentId: activeStudentId,
      attemptNo: 1,
      submittedAt: stableAnchorTime,
      codeText: '  const stable = 1;\r\n  console.log(stable);  ',
    });
    const stablePost = await createSubmission({
      classroomTaskId: stableClassroomTaskId,
      taskId: tasks[1]._id,
      studentId: activeStudentId,
      attemptNo: 2,
      submittedAt: stablePostTime,
      codeText: '\nconst stable = 1;\n  console.log(stable);\n',
    });
    await runFixtureSteps(
      {
        anchorJob: () =>
          insertJob({
            submissionId: stableAnchor._id,
            taskId: tasks[1]._id,
            classroomTaskId: stableClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: new Date(stableAnchorTime.getTime() + 60 * 60 * 1000),
          }),
        postJob: () =>
          insertJob({
            submissionId: stablePost._id,
            taskId: tasks[1]._id,
            classroomTaskId: stableClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: new Date(stablePostTime.getTime() + 60 * 60 * 1000),
          }),
        teacherPostFeedback: () =>
          insertFeedback({
            submissionId: stablePost._id,
            severity: FeedbackSeverity.Error,
            source: FeedbackSource.Teacher,
          }),
      },
      'parallel',
    );

    await insertFeedback({
      submissionId: stableAnchor._id,
      severity: FeedbackSeverity.Info,
    });
    await insertFeedback({
      submissionId: stablePost._id,
      severity: FeedbackSeverity.Info,
    });

    const regressedAnchorTime = new Date(now - 39 * dayMs);
    const regressedPostTime = new Date(now - 38 * dayMs);
    const regressedAnchor = await createSubmission({
      classroomTaskId: regressedClassroomTaskId,
      taskId: tasks[2]._id,
      studentId: activeStudentId,
      attemptNo: 1,
      submittedAt: regressedAnchorTime,
      codeText: 'const regress = 0;',
    });
    const regressedPost = await createSubmission({
      classroomTaskId: regressedClassroomTaskId,
      taskId: tasks[2]._id,
      studentId: activeStudentId,
      attemptNo: 2,
      submittedAt: regressedPostTime,
      codeText: 'const regress = broken;',
    });
    await runFixtureSteps(
      {
        anchorJob: () =>
          insertJob({
            submissionId: regressedAnchor._id,
            taskId: tasks[2]._id,
            classroomTaskId: regressedClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: new Date(regressedAnchorTime.getTime() + 60 * 60 * 1000),
          }),
        postJob: () =>
          insertJob({
            submissionId: regressedPost._id,
            taskId: tasks[2]._id,
            classroomTaskId: regressedClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: new Date(regressedPostTime.getTime() + 60 * 60 * 1000),
          }),
        postError: () =>
          insertFeedback({
            submissionId: regressedPost._id,
            severity: FeedbackSeverity.Error,
          }),
      },
      'parallel',
    );

    await insertFeedback({
      submissionId: regressedAnchor._id,
      severity: FeedbackSeverity.Info,
    });

    const failedSubmission = await createSubmission({
      classroomTaskId: failedClassroomTaskId,
      taskId: tasks[4]._id,
      studentId: activeStudentId,
      attemptNo: 1,
      submittedAt: new Date(now - 20 * 60 * 60 * 1000),
      codeText: 'const failed = true;',
    });
    await insertJob({
      submissionId: failedSubmission._id,
      taskId: tasks[4]._id,
      classroomTaskId: failedClassroomTaskId,
      studentId: activeStudentId,
      status: AiFeedbackJobStatus.Failed,
      updatedAt: new Date(now - 19 * 60 * 60 * 1000),
    });

    const earlyAnchorTime = new Date(now - 10 * 60 * 60 * 1000);
    const earlyNextTime = new Date(now - 9 * 60 * 60 * 1000);
    const earlyCompletedAt = new Date(now - 8 * 60 * 60 * 1000);
    const earlyAnchor = await createSubmission({
      classroomTaskId: earlyOnlyClassroomTaskId,
      taskId: tasks[5]._id,
      studentId: activeStudentId,
      attemptNo: 1,
      submittedAt: earlyAnchorTime,
      codeText: 'const early = 0;',
    });
    await createSubmission({
      classroomTaskId: earlyOnlyClassroomTaskId,
      taskId: tasks[5]._id,
      studentId: activeStudentId,
      attemptNo: 2,
      submittedAt: earlyNextTime,
      codeText: 'const early = 1;',
    });
    await insertJob({
      submissionId: earlyAnchor._id,
      taskId: tasks[5]._id,
      classroomTaskId: earlyOnlyClassroomTaskId,
      studentId: activeStudentId,
      status: AiFeedbackJobStatus.Succeeded,
      updatedAt: earlyCompletedAt,
    });

    await insertFeedback({
      submissionId: earlyAnchor._id,
      severity: FeedbackSeverity.Info,
    });

    const unchangedAnchorTime = new Date(now - 70 * 60 * 60 * 1000);
    const unchangedPostTime = new Date(now - 68 * 60 * 60 * 1000);
    const unchangedAnchor = await createSubmission({
      classroomTaskId: unchangedWithIssuesClassroomTaskId,
      taskId: tasks[6]._id,
      studentId: activeStudentId,
      attemptNo: 1,
      submittedAt: unchangedAnchorTime,
      codeText: 'const unchanged = 1;',
    });
    const unchangedPost = await createSubmission({
      classroomTaskId: unchangedWithIssuesClassroomTaskId,
      taskId: tasks[6]._id,
      studentId: activeStudentId,
      attemptNo: 2,
      submittedAt: unchangedPostTime,
      codeText: 'const unchanged = 2;',
    });
    await runFixtureSteps(
      {
        anchorJob: () =>
          insertJob({
            submissionId: unchangedAnchor._id,
            taskId: tasks[6]._id,
            classroomTaskId: unchangedWithIssuesClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: new Date(unchangedAnchorTime.getTime() + 60 * 60 * 1000),
          }),
        postJob: () =>
          insertJob({
            submissionId: unchangedPost._id,
            taskId: tasks[6]._id,
            classroomTaskId: unchangedWithIssuesClassroomTaskId,
            studentId: activeStudentId,
            status: AiFeedbackJobStatus.Succeeded,
            updatedAt: new Date(unchangedPostTime.getTime() + 60 * 60 * 1000),
          }),
        anchorWarning: () =>
          insertFeedback({
            submissionId: unchangedAnchor._id,
            severity: FeedbackSeverity.Warn,
          }),
        postWarning: () =>
          insertFeedback({
            submissionId: unchangedPost._id,
            severity: FeedbackSeverity.Warn,
          }),
      },
      'parallel',
    );

    await createSubmission({
      classroomTaskId: zeroSubmissionClassroomTaskId,
      taskId: tasks[3]._id,
      studentId: submittedWithoutAiStudentId,
      attemptNo: 1,
      submittedAt: new Date(now - 30 * 60 * 60 * 1000),
      codeText: 'const submittedOnly = true;',
    });

    const requestedOnly = await createSubmission({
      classroomTaskId: failedClassroomTaskId,
      taskId: tasks[4]._id,
      studentId: requestedWithoutDeliveryStudentId,
      attemptNo: 1,
      submittedAt: new Date(now - 18 * 60 * 60 * 1000),
      codeText: 'const requestedOnly = true;',
    });
    await insertJob({
      submissionId: requestedOnly._id,
      taskId: tasks[4]._id,
      classroomTaskId: failedClassroomTaskId,
      studentId: requestedWithoutDeliveryStudentId,
      status: AiFeedbackJobStatus.Failed,
      updatedAt: new Date(now - 17 * 60 * 60 * 1000),
    });

    const deliveredOnly = await createSubmission({
      classroomTaskId: earlyOnlyClassroomTaskId,
      taskId: tasks[5]._id,
      studentId: deliveredWithoutResubmissionStudentId,
      attemptNo: 1,
      submittedAt: new Date(now - 7 * 60 * 60 * 1000),
      codeText: 'const deliveredOnly = true;',
    });
    await insertJob({
      submissionId: deliveredOnly._id,
      taskId: tasks[5]._id,
      classroomTaskId: earlyOnlyClassroomTaskId,
      studentId: deliveredWithoutResubmissionStudentId,
      status: AiFeedbackJobStatus.Succeeded,
      updatedAt: new Date(now - 6 * 60 * 60 * 1000),
    });

    await insertFeedback({
      submissionId: deliveredOnly._id,
      severity: FeedbackSeverity.Info,
    });

    const resubmittedAnchorTime = new Date(now - 43 * 60 * 60 * 1000);
    const resubmittedAnchor = await createSubmission({
      classroomTaskId: improvedClassroomTaskId,
      taskId: tasks[0]._id,
      studentId: resubmittedWithoutComparableStudentId,
      attemptNo: 1,
      submittedAt: resubmittedAnchorTime,
      codeText: 'const resubmitted = 1;',
    });
    await createSubmission({
      classroomTaskId: improvedClassroomTaskId,
      taskId: tasks[0]._id,
      studentId: resubmittedWithoutComparableStudentId,
      attemptNo: 2,
      submittedAt: new Date(now - 41 * 60 * 60 * 1000),
      codeText: 'const resubmitted = 2;',
    });
    await insertJob({
      submissionId: resubmittedAnchor._id,
      taskId: tasks[0]._id,
      classroomTaskId: improvedClassroomTaskId,
      studentId: resubmittedWithoutComparableStudentId,
      status: AiFeedbackJobStatus.Succeeded,
      updatedAt: new Date(now - 42 * 60 * 60 * 1000),
    });

    await insertFeedback({
      submissionId: resubmittedAnchor._id,
      severity: FeedbackSeverity.Info,
    });

    const removedSubmission = await createSubmission({
      classroomTaskId: improvedClassroomTaskId,
      taskId: tasks[0]._id,
      studentId: removedStudentId,
      attemptNo: 1,
      submittedAt: improvedAnchorTime,
      codeText: 'const removed = true;',
    });
    await insertJob({
      submissionId: removedSubmission._id,
      taskId: tasks[0]._id,
      classroomTaskId: improvedClassroomTaskId,
      studentId: removedStudentId,
      status: AiFeedbackJobStatus.Succeeded,
      updatedAt: improvedCompletedAt,
    });

    const foreignSubmission = await createSubmission({
      classroomTaskId: otherClassroomTaskId,
      taskId: tasks[0]._id,
      studentId: foreignStudentId,
      attemptNo: 1,
      submittedAt: improvedAnchorTime,
      codeText: 'const foreign = true;',
    });
    await insertJob({
      submissionId: foreignSubmission._id,
      taskId: tasks[0]._id,
      classroomTaskId: otherClassroomTaskId,
      studentId: foreignStudentId,
      status: AiFeedbackJobStatus.Succeeded,
      updatedAt: improvedCompletedAt,
    });
  });

  afterAll(async () => {
    await runFixtureSteps(
      {
        app: async () => {
          if (app) await app.close();
          if (userModel) expect(userModel.db.readyState).toBe(0);
          if (transactionConnection)
            expect(transactionConnection.readyState).toBe(0);
        },
        fixtures: async () => {
          const db = independentConnection?.db;
          if (!databaseVerified || !db) return;
          const ownedRows = [
            [
              feedbackModel.collection.name,
              { submissionId: { $in: createdSubmissionIds } },
            ],
            [
              aiFeedbackJobModel.collection.name,
              { submissionId: { $in: createdSubmissionIds } },
            ],
            [
              submissionModel.collection.name,
              { _id: { $in: createdSubmissionIds } },
            ],
            [
              enrollmentModel.collection.name,
              { classroomId: { $in: createdClassroomIds } },
            ],
            [
              classroomTaskModel.collection.name,
              { _id: { $in: createdClassroomTaskIds } },
            ],
            [taskModel.collection.name, { _id: { $in: createdTaskIds } }],
            [
              classroomModel.collection.name,
              { _id: { $in: createdClassroomIds } },
            ],
            [courseModel.collection.name, { _id: { $in: createdCourseIds } }],
            [sessionModel.collection.name, { userId: { $in: createdUserIds } }],
            [
              resetTokenModel.collection.name,
              { userId: { $in: createdUserIds } },
            ],
            [userModel.collection.name, { _id: { $in: createdUserIds } }],
          ] as const;

          const classrooms = {
            $or: [
              { _id: { $in: createdClassroomIds } },
              { courseId: { $in: createdCourseIds } },
              { teacherId: { $in: createdUserIds } },
            ],
          };
          const classroomTasks = {
            $or: [
              { _id: { $in: createdClassroomTaskIds } },
              { classroomId: { $in: createdClassroomIds } },
              { createdBy: { $in: createdUserIds } },
            ],
          };
          const tasks = {
            $or: [
              { _id: { $in: createdTaskIds } },
              { createdBy: { $in: createdUserIds } },
            ],
          };
          const submissions = {
            $or: [
              { _id: { $in: createdSubmissionIds } },
              { classroomTaskId: { $in: createdClassroomTaskIds } },
              { studentId: { $in: createdUserIds } },
            ],
          };
          const jobs = {
            $or: [
              { submissionId: { $in: createdSubmissionIds } },
              { classroomTaskId: { $in: createdClassroomTaskIds } },
              { studentId: { $in: createdUserIds } },
            ],
          };
          const independentScope = new Map<string, mongo.Document>([
            [classroomModel.collection.name, classrooms],
            [classroomTaskModel.collection.name, classroomTasks],
            [taskModel.collection.name, tasks],
            [submissionModel.collection.name, submissions],
            [aiFeedbackJobModel.collection.name, jobs],
          ]);
          await runFixtureSteps(
            Object.fromEntries(
              ownedRows.map(([collection, filter]) => [
                collection,
                async () => {
                  await db
                    .collection(collection)
                    .deleteMany(filter, { timeoutMS: 5000 });
                  expect(
                    await db
                      .collection(collection)
                      .countDocuments(
                        independentScope.get(collection) ?? filter,
                        { readPreference: 'primary', timeoutMS: 5000 },
                      ),
                  ).toBe(0);
                },
              ]),
            ),
            'serial',
          );
          console.info(
            'Analytics scoped fixture cleanup: 11 collections residual=0 after app close',
          );
        },
        independentConnection: async () => {
          if (independentConnection) {
            await independentConnection.close();
            expect(independentConnection.readyState).toBe(0);
          }
        },
        restoreEnvironment: () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('enforces authentication, TEACHER role and owner-only non-disclosure', async () => {
    await request(app.getHttpServer())
      .get(`/api/classrooms/${classroomId.toString()}/ai-learning-analytics`)
      .expect(401);

    await activeStudentAgent
      .get(`/api/classrooms/${classroomId.toString()}/ai-learning-analytics`)
      .expect(403);

    await otherTeacherAgent
      .get(`/api/classrooms/${classroomId.toString()}/ai-learning-analytics`)
      .expect(404);

    await teacherAgent
      .get(
        `/api/classrooms/${otherClassroomId.toString()}/ai-learning-analytics`,
      )
      .expect(404);

    await teacherAgent
      .get('/api/classrooms/not-an-object-id/ai-learning-analytics')
      .expect(400);
  });

  it('returns stable overview, separates requested/delivered and isolates ACTIVE enrollment plus classroomTaskId', async () => {
    const response = await teacherAgent
      .get(`/api/classrooms/${classroomId.toString()}/ai-learning-analytics`)
      .expect(200);
    const body = response.body as AnalyticsOverview;

    expect(body.context).toMatchObject({
      classroomId: classroomId.toString(),
      courseId: courseId.toString(),
      window: 'all',
      effectiveTaskCount: 7,
      excludedTaskIds: [],
    });
    expect(body.methodology).toEqual({
      scope: 'AI_FEEDBACK_INTERVENTION_V1',
      version: 'AI_FEEDBACK_INTERVENTION_V1_2',
      sampleUnit: 'STUDENT_CLASSROOM_TASK',
      qualityProxy: 'ERROR_PLUS_HALF_WARN',
      disclaimer:
        '本分析仅反映 EduForge AI 反馈介入后的作品更新与反馈条目负荷变化，不代表 AI 对学习成绩或能力提升的因果贡献。',
    });
    expect(body.summary).toEqual({
      activeStudentsCount: 6,
      submittedStudentTaskCount: 10,
      aiRequestedStudentTaskCount: 9,
      aiDeliveredStudentTaskCount: 7,
      postFeedbackResubmittedStudentTaskCount: 5,
      postFeedbackRevisedStudentTaskCount: 5,
      evidenceSummary: {
        sourceUncertainComparableCount: 4,
        modelChangedComparableCount: 0,
        simulatedExcludedSampleCount: 0,
      },
      postFeedbackCodeChangedStudentTaskCount: 5,
      qualityComparableStudentTaskCount: 4,
      improvedStudentTaskCount: 1,
      remainedCleanStudentTaskCount: 1,
      unchangedWithIssuesStudentTaskCount: 1,
      stableStudentTaskCount: 2,
      regressedStudentTaskCount: 1,
      aiStudentCoverageRate: 4 / 6,
      aiTaskCoverageRate: 0.9,
      aiDeliveryRate: 7 / 9,
      postFeedbackResubmissionRate: 5 / 7,
      postFeedbackRevisionRate: 5 / 7,
      postFeedbackCodeChangeRate: 1,
      qualityComparableRate: 4 / 7,
      improvedRate: 0.25,
      remainedCleanRate: 0.25,
      unchangedWithIssuesRate: 0.25,
      regressedRate: 0.25,
      averageIssueLoadBefore: 0.5,
      averageIssueLoadAfter: 0.5,
      averageIssueLoadDelta: 0,
    });
    expect(body.summary.stableStudentTaskCount).toBe(
      body.summary.remainedCleanStudentTaskCount +
        body.summary.unchangedWithIssuesStudentTaskCount,
    );
    expect(body.taskTrends).toHaveLength(7);
    expect(
      body.taskTrends.some(
        (task) => task.classroomTaskId === otherClassroomTaskId.toString(),
      ),
    ).toBe(false);
    expect(
      body.taskTrends.map((task) => new Date(task.publishedAt).getTime()),
    ).toEqual(
      [...body.taskTrends]
        .map((task) => new Date(task.publishedAt).getTime())
        .sort((left, right) => left - right),
    );

    const improved = body.taskTrends.find(
      (task) => task.classroomTaskId === improvedClassroomTaskId.toString(),
    );
    const stable = body.taskTrends.find(
      (task) => task.classroomTaskId === stableClassroomTaskId.toString(),
    );
    const regressed = body.taskTrends.find(
      (task) => task.classroomTaskId === regressedClassroomTaskId.toString(),
    );
    const failed = body.taskTrends.find(
      (task) => task.classroomTaskId === failedClassroomTaskId.toString(),
    );
    const zero = body.taskTrends.find(
      (task) =>
        task.classroomTaskId === zeroSubmissionClassroomTaskId.toString(),
    );
    const earlyOnly = body.taskTrends.find(
      (task) => task.classroomTaskId === earlyOnlyClassroomTaskId.toString(),
    );
    const unchangedWithIssues = body.taskTrends.find(
      (task) =>
        task.classroomTaskId === unchangedWithIssuesClassroomTaskId.toString(),
    );
    expect(improved).toMatchObject({
      submittedStudentCount: 2,
      aiRequestedStudentCount: 2,
      aiDeliveredStudentCount: 2,
      postFeedbackResubmittedStudentCount: 2,
      postFeedbackCodeChangedStudentCount: 2,
      qualityComparableStudentCount: 1,
      improvedStudentCount: 1,
    });
    expect(stable).toMatchObject({
      postFeedbackResubmittedStudentCount: 1,
      postFeedbackCodeChangedStudentCount: 1,
      qualityComparableStudentCount: 1,
      remainedCleanStudentCount: 1,
      unchangedWithIssuesStudentCount: 0,
      stableStudentCount: 1,
      remainedCleanRate: 1,
      unchangedWithIssuesRate: 0,
      regressedRate: 0,
    });
    expect(regressed).toMatchObject({
      qualityComparableStudentCount: 1,
      regressedStudentCount: 1,
    });
    expect(failed).toMatchObject({
      submittedStudentCount: 2,
      aiRequestedStudentCount: 2,
      aiDeliveredStudentCount: 0,
    });
    expect(zero).toMatchObject({
      submittedStudentCount: 1,
      aiRequestedStudentCount: 0,
    });
    expect(earlyOnly).toMatchObject({
      submittedStudentCount: 2,
      aiRequestedStudentCount: 2,
      aiDeliveredStudentCount: 2,
      postFeedbackResubmittedStudentCount: 0,
      qualityComparableStudentCount: 0,
    });
    expect(unchangedWithIssues).toMatchObject({
      qualityComparableStudentCount: 1,
      remainedCleanStudentCount: 0,
      unchangedWithIssuesStudentCount: 1,
      stableStudentCount: 1,
      remainedCleanRate: 0,
      unchangedWithIssuesRate: 1,
      regressedRate: 0,
    });
    for (const taskTrend of body.taskTrends) {
      expect(taskTrend.stableStudentCount).toBe(
        taskTrend.remainedCleanStudentCount +
          taskTrend.unchangedWithIssuesStudentCount,
      );
    }
  });

  it('supports task-window selection and excluded classroomTaskIds without cross-class effects', async () => {
    const [sevenDays, thirtyDays, all, excluded, foreignExcluded] =
      await Promise.all([
        teacherAgent
          .get(
            `/api/classrooms/${classroomId.toString()}/ai-learning-analytics`,
          )
          .query({ window: '7d' })
          .expect(200),
        teacherAgent
          .get(
            `/api/classrooms/${classroomId.toString()}/ai-learning-analytics`,
          )
          .query({ window: '30d' })
          .expect(200),
        teacherAgent
          .get(
            `/api/classrooms/${classroomId.toString()}/ai-learning-analytics`,
          )
          .query({ window: 'all' })
          .expect(200),
        teacherAgent
          .get(
            `/api/classrooms/${classroomId.toString()}/ai-learning-analytics`,
          )
          .query({
            excludedTaskIds: `${improvedClassroomTaskId.toString()},${zeroSubmissionClassroomTaskId.toString()}`,
          })
          .expect(200),
        teacherAgent
          .get(
            `/api/classrooms/${classroomId.toString()}/ai-learning-analytics`,
          )
          .query({ excludedTaskIds: otherClassroomTaskId.toString() })
          .expect(200),
      ]);

    expect(
      (sevenDays.body as AnalyticsOverview).context.effectiveTaskCount,
    ).toBe(5);
    expect(
      (thirtyDays.body as AnalyticsOverview).context.effectiveTaskCount,
    ).toBe(6);
    expect((all.body as AnalyticsOverview).context.effectiveTaskCount).toBe(7);
    expect((excluded.body as AnalyticsOverview).context).toMatchObject({
      effectiveTaskCount: 5,
      excludedTaskIds: [
        improvedClassroomTaskId.toString(),
        zeroSubmissionClassroomTaskId.toString(),
      ],
    });
    expect(
      (excluded.body as AnalyticsOverview).summary.improvedStudentTaskCount,
    ).toBe(0);
    expect(
      (foreignExcluded.body as AnalyticsOverview).context.effectiveTaskCount,
    ).toBe(7);
  });

  it('validates window and excludedTaskIds through the global DTO pipe', async () => {
    await teacherAgent
      .get(`/api/classrooms/${classroomId.toString()}/ai-learning-analytics`)
      .query({ window: 'term' })
      .expect(400);

    await teacherAgent
      .get(`/api/classrooms/${classroomId.toString()}/ai-learning-analytics`)
      .query({ excludedTaskIds: 'not-an-object-id' })
      .expect(400);
  });

  it('paginates all ACTIVE students, preserves zero metrics and excludes REMOVED enrollment', async () => {
    const firstPage = await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({ page: 1, limit: 1 })
      .expect(200);
    const secondPage = await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({ page: 2, limit: 1 })
      .expect(200);
    const first = firstPage.body as AnalyticsStudentList;
    const second = secondPage.body as AnalyticsStudentList;

    expect(first).toMatchObject({
      context: {
        classroomId: classroomId.toString(),
        effectiveTaskCount: 7,
      },
      page: 1,
      limit: 1,
      total: 6,
      activeStudentsTotal: 6,
      filters: {
        q: null,
        overallOutcome: null,
        engagementStatus: null,
      },
    });
    expect(second).toMatchObject({
      page: 2,
      limit: 1,
      total: 6,
      activeStudentsTotal: 6,
    });
    expect(first.items[0]).toMatchObject({
      studentId: activeStudentId.toString(),
      studentNo: 'S-001',
      submittedTasksCount: 6,
      aiRequestedTasksCount: 6,
      aiDeliveredTasksCount: 5,
      postFeedbackResubmittedTasksCount: 4,
      postFeedbackCodeChangedTasksCount: 4,
      qualityComparableTasksCount: 4,
      improvedTasksCount: 1,
      remainedCleanTasksCount: 1,
      unchangedWithIssuesTasksCount: 1,
      stableTasksCount: 2,
      regressedTasksCount: 1,
      overallOutcome: 'NO_NET_CHANGE',
      engagementStatus: 'QUALITY_COMPARABLE',
      growthTrend: 'STABLE',
    });
    expect(second.items[0]).toMatchObject({
      studentId: zeroSubmissionStudentId.toString(),
      studentNo: 'S-002',
      submittedTasksCount: 0,
      aiRequestedTasksCount: 0,
      qualityComparableTasksCount: 0,
      postFeedbackRevisionRate: null,
      averageIssueLoadBefore: null,
      averageIssueLoadAfter: null,
      averageIssueLoadDelta: null,
      overallOutcome: 'INSUFFICIENT_DATA',
      engagementStatus: 'NO_SUBMISSION',
      growthTrend: 'INSUFFICIENT_DATA',
    });
    expect(
      [...first.items, ...second.items].some(
        (item) => item.studentId === removedStudentId.toString(),
      ),
    ).toBe(false);
  });

  it('searches ACTIVE students by name or studentNo without leaking REMOVED or foreign students', async () => {
    const [byName, byStudentNo, missing, removed, foreign] = await Promise.all([
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({ q: 'active stu' })
        .expect(200),
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({ q: 's-006' })
        .expect(200),
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({ q: 'does-not-exist' })
        .expect(200),
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({ q: 'Removed Student' })
        .expect(200),
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({ q: 'Foreign Student' })
        .expect(200),
    ]);

    expect((byName.body as AnalyticsStudentList).items[0]).toMatchObject({
      studentId: activeStudentId.toString(),
      studentName: 'Active Student',
    });
    expect((byStudentNo.body as AnalyticsStudentList).items[0]).toMatchObject({
      studentId: requestedWithoutDeliveryStudentId.toString(),
      studentNo: 'S-006',
    });
    for (const response of [missing, removed, foreign]) {
      expect(response.body).toMatchObject({
        total: 0,
        activeStudentsTotal: 6,
        items: [],
      });
    }
  });

  it('filters all six engagement stages and the V1.2 overall outcome', async () => {
    const expectedEngagementStudents: Record<string, Types.ObjectId> = {
      NO_SUBMISSION: zeroSubmissionStudentId,
      SUBMITTED_WITHOUT_AI_REQUEST: submittedWithoutAiStudentId,
      AI_REQUESTED_WITHOUT_DELIVERY: requestedWithoutDeliveryStudentId,
      AI_DELIVERED_WITHOUT_REVISION: deliveredWithoutResubmissionStudentId,
      REVISED_WITHOUT_COMPARABLE: resubmittedWithoutComparableStudentId,
      QUALITY_COMPARABLE: activeStudentId,
    };

    for (const [engagementStatus, expectedStudentId] of Object.entries(
      expectedEngagementStudents,
    )) {
      const response = await teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({ engagementStatus })
        .expect(200);
      const body = response.body as AnalyticsStudentList;
      expect(body.total).toBe(1);
      expect(body.items[0]).toMatchObject({
        studentId: expectedStudentId.toString(),
        engagementStatus,
      });
    }

    const overallResponse = await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({ overallOutcome: 'NO_NET_CHANGE' })
      .expect(200);
    expect(overallResponse.body).toMatchObject({
      total: 1,
      activeStudentsTotal: 6,
      items: [
        {
          studentId: activeStudentId.toString(),
          overallOutcome: 'NO_NET_CHANGE',
          growthTrend: 'STABLE',
        },
      ],
    });
  });

  it('applies q plus metric filters with AND semantics and paginates after filtering', async () => {
    const andResponse = await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({
        q: '  active student  ',
        overallOutcome: 'NO_NET_CHANGE',
        engagementStatus: 'QUALITY_COMPARABLE',
      })
      .expect(200);
    expect(andResponse.body).toMatchObject({
      total: 1,
      activeStudentsTotal: 6,
      filters: {
        q: 'active student',
        overallOutcome: 'NO_NET_CHANGE',
        engagementStatus: 'QUALITY_COMPARABLE',
      },
      items: [{ studentId: activeStudentId.toString() }],
    });

    const pageResponse = await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({
        overallOutcome: 'INSUFFICIENT_DATA',
        page: 2,
        limit: 2,
      })
      .expect(200);
    const pageBody = pageResponse.body as AnalyticsStudentList;
    expect(pageBody).toMatchObject({
      page: 2,
      limit: 2,
      total: 5,
      activeStudentsTotal: 6,
    });
    expect(pageBody.items.map((item) => item.studentId)).toEqual([
      requestedWithoutDeliveryStudentId.toString(),
      deliveredWithoutResubmissionStudentId.toString(),
    ]);
  });

  it('recomputes metric filters after window and excludedTaskIds define the effective task scope', async () => {
    const [windowed, excludedOutcome, excludedEngagement] = await Promise.all([
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({ window: '7d', overallOutcome: 'IMPROVED_OVERALL' })
        .expect(200),
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({
          excludedTaskIds: regressedClassroomTaskId.toString(),
          overallOutcome: 'IMPROVED_OVERALL',
        })
        .expect(200),
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
        )
        .query({
          q: 'Active Student',
          excludedTaskIds: [
            improvedClassroomTaskId.toString(),
            stableClassroomTaskId.toString(),
            regressedClassroomTaskId.toString(),
            unchangedWithIssuesClassroomTaskId.toString(),
          ].join(','),
          engagementStatus: 'AI_DELIVERED_WITHOUT_REVISION',
        })
        .expect(200),
    ]);

    expect((windowed.body as AnalyticsStudentList).items[0]).toMatchObject({
      studentId: activeStudentId.toString(),
      overallOutcome: 'IMPROVED_OVERALL',
    });
    expect(
      (excludedOutcome.body as AnalyticsStudentList).items[0],
    ).toMatchObject({
      studentId: activeStudentId.toString(),
      overallOutcome: 'IMPROVED_OVERALL',
    });
    expect(excludedEngagement.body).toMatchObject({
      total: 1,
      items: [
        {
          studentId: activeStudentId.toString(),
          engagementStatus: 'AI_DELIVERED_WITHOUT_REVISION',
        },
      ],
    });
  });

  it('rejects invalid V1.2 filters and overlong q through the global DTO pipe', async () => {
    await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({ overallOutcome: 'IMPROVING' })
      .expect(400);
    await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({ engagementStatus: 'ENGAGED' })
      .expect(400);
    await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students`,
      )
      .query({ q: 'x'.repeat(101) })
      .expect(400);
  });

  it('returns every effective task in ACTIVE student detail with stable nullable non-comparable fields', async () => {
    const response = await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/${activeStudentId.toString()}`,
      )
      .expect(200);
    const body = response.body as AnalyticsStudentDetail;

    expect(body.student).toEqual({
      studentId: activeStudentId.toString(),
      studentName: 'Active Student',
      studentNo: 'S-001',
    });
    expect(body.summary).toMatchObject({
      remainedCleanTasksCount: 1,
      unchangedWithIssuesTasksCount: 1,
      stableTasksCount: 2,
      overallOutcome: 'NO_NET_CHANGE',
      engagementStatus: 'QUALITY_COMPARABLE',
      growthTrend: 'STABLE',
    });
    expect(body.taskPoints).toHaveLength(7);
    const improved = body.taskPoints.find(
      (point) => point.classroomTaskId === improvedClassroomTaskId.toString(),
    );
    const stable = body.taskPoints.find(
      (point) => point.classroomTaskId === stableClassroomTaskId.toString(),
    );
    const regressed = body.taskPoints.find(
      (point) => point.classroomTaskId === regressedClassroomTaskId.toString(),
    );
    const failed = body.taskPoints.find(
      (point) => point.classroomTaskId === failedClassroomTaskId.toString(),
    );
    const earlyOnly = body.taskPoints.find(
      (point) => point.classroomTaskId === earlyOnlyClassroomTaskId.toString(),
    );
    const zero = body.taskPoints.find(
      (point) =>
        point.classroomTaskId === zeroSubmissionClassroomTaskId.toString(),
    );
    const unchangedWithIssues = body.taskPoints.find(
      (point) =>
        point.classroomTaskId === unchangedWithIssuesClassroomTaskId.toString(),
    );
    expect(improved).toMatchObject({
      attemptsCount: 3,
      postFeedbackResubmitted: true,
      postFeedbackCodeChanged: true,
      qualityComparable: true,
      issueLoadBefore: 1.5,
      issueLoadAfter: 0.5,
      issueLoadDelta: 1,
      detailedOutcome: 'IMPROVED',
      outcome: 'IMPROVED',
    });
    expect(improved?.baselineReview).toMatchObject({
      provider: null,
      model: null,
    });
    expect(improved?.comparisonWarnings).toEqual(
      expect.arrayContaining(['SOURCE_UNKNOWN', 'MODEL_UNKNOWN']),
    );
    expect(stable).toMatchObject({
      postFeedbackCodeChanged: true,
      qualityComparable: true,
      issueLoadBefore: 0,
      issueLoadAfter: 0,
      issueLoadDelta: 0,
      detailedOutcome: 'REMAINED_CLEAN',
      outcome: 'STABLE',
    });
    expect(regressed).toMatchObject({
      issueLoadBefore: 0,
      issueLoadAfter: 1,
      issueLoadDelta: -1,
      detailedOutcome: 'REGRESSED',
      outcome: 'REGRESSED',
    });
    expect(failed).toMatchObject({
      aiRequested: true,
      aiDelivered: false,
      qualityComparable: false,
      issueLoadBefore: null,
      issueLoadAfter: null,
      issueLoadDelta: null,
      detailedOutcome: 'NOT_COMPARABLE',
      outcome: 'NOT_COMPARABLE',
    });
    expect(earlyOnly).toMatchObject({
      attemptsCount: 2,
      aiDelivered: true,
      postFeedbackResubmitted: false,
      postFeedbackCodeChanged: false,
      qualityComparable: false,
      detailedOutcome: 'NOT_COMPARABLE',
      outcome: 'NOT_COMPARABLE',
    });
    expect(zero).toMatchObject({
      attemptsCount: 0,
      aiRequested: false,
      aiDelivered: false,
      detailedOutcome: 'NOT_COMPARABLE',
      outcome: 'NOT_COMPARABLE',
    });
    expect(unchangedWithIssues).toMatchObject({
      issueLoadBefore: 0.5,
      issueLoadAfter: 0.5,
      issueLoadDelta: 0,
      detailedOutcome: 'UNCHANGED_WITH_ISSUES',
      outcome: 'STABLE',
    });
  });

  it('returns safe 404 for REMOVED, foreign and invalid student detail IDs', async () => {
    await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/${removedStudentId.toString()}`,
      )
      .expect(404);
    await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/${foreignStudentId.toString()}`,
      )
      .expect(404);
    await teacherAgent
      .get(
        `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/not-an-object-id`,
      )
      .expect(404);
  });

  it('checks detail membership before a corrupt publication date in the same classroom', async () => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent analytics read connection');
    const tasks = db.collection(classroomTaskModel.collection.name);
    const scope = { _id: improvedClassroomTaskId, classroomId };
    const primary = { readPreference: 'primary', timeoutMS: 5000 } as const;
    const task = await tasks.findOne<{ publishedAt: Date }>(scope, primary);
    if (!(task?.publishedAt instanceof Date)) {
      throw new Error('Missing owned analytics publication date');
    }
    const malformedDate = '2001-02-03T04:05:06.789Z';
    const readDetail = (
      agent: ReturnType<typeof request.agent>,
      student: Types.ObjectId | string,
    ) =>
      agent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/${student.toString()}`,
        )
        .query({ window: 'all' })
        .timeout({ response: 9000, deadline: 12000 });

    try {
      const injection = await tasks.updateOne(
        scope,
        { $set: { publishedAt: malformedDate } },
        { timeoutMS: 5000 },
      );
      expect(injection.modifiedCount).toBe(1);
      expect(await tasks.findOne(scope, primary)).toHaveProperty(
        'publishedAt',
        malformedDate,
      );
      const active = await readDetail(teacherAgent, activeStudentId);
      const removed = await readDetail(teacherAgent, removedStudentId);
      const foreign = await readDetail(teacherAgent, foreignStudentId);
      const invalid = await readDetail(teacherAgent, 'not-an-object-id');
      const nonOwner = await readDetail(otherTeacherAgent, activeStudentId);
      expect({
        active: active.status,
        removed: removed.status,
        foreign: foreign.status,
        invalid: invalid.status,
        nonOwner: nonOwner.status,
      }).toEqual({
        active: 500,
        removed: 404,
        foreign: 404,
        invalid: 404,
        nonOwner: 404,
      });
      expect(active.body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
      for (const response of [active, removed, foreign, invalid, nonOwner]) {
        expect(response.text).not.toContain('publishedAt');
        expect(response.text).not.toContain(malformedDate);
      }
    } finally {
      const restoration = await tasks.updateOne(
        scope,
        { $set: { publishedAt: task.publishedAt } },
        { timeoutMS: 5000 },
      );
      expect(restoration.matchedCount).toBe(1);
    }

    const restored = await readDetail(teacherAgent, activeStudentId).expect(
      200,
    );
    expect(restored.body).toMatchObject({
      student: { studentId: activeStudentId.toString() },
    });
    expect((restored.body as AnalyticsStudentDetail).taskPoints).toContainEqual(
      expect.objectContaining({
        classroomTaskId: improvedClassroomTaskId.toString(),
        publishedAt: task.publishedAt.toISOString(),
      }),
    );
  });

  it('retains CLOSED and excludes recalled, missing and invalid task states consistently', async () => {
    const baseline = (
      await teacherAgent
        .get(
          '/api/classrooms/' +
            classroomId.toString() +
            '/ai-learning-analytics',
        )
        .expect(200)
    ).body as AnalyticsOverview;
    const recalled = await publishOwnedTask('Empty recalled analytics task');
    const closed = await publishOwnedTask('Closed analytics task');
    const missing = await publishOwnedTask('Missing state analytics task');
    const unknown = await publishOwnedTask('Unknown state analytics task');
    await teacherAgent
      .patch(
        '/api/classrooms/' +
          classroomId.toString() +
          '/tasks/' +
          recalled.id +
          '/status',
      )
      .send({ status: 'RECALLED' })
      .expect(200);
    await teacherAgent
      .patch(
        '/api/classrooms/' +
          classroomId.toString() +
          '/tasks/' +
          closed.id +
          '/status',
      )
      .send({ status: 'CLOSED' })
      .expect(200);
    // Seed malformed status directly without passing through the lifecycle API.
    await classroomTaskModel.collection.updateOne(
      { _id: new Types.ObjectId(missing.id) },
      { $unset: { status: '' } },
    );
    await classroomTaskModel.collection.updateOne(
      { _id: new Types.ObjectId(unknown.id) },
      { $set: { status: 'UNKNOWN' } },
    );
    const base =
      '/api/classrooms/' + classroomId.toString() + '/ai-learning-analytics';
    const overview = (await teacherAgent.get(base).expect(200))
      .body as AnalyticsOverview;
    const students = (await teacherAgent.get(base + '/students').expect(200))
      .body as AnalyticsStudentList;
    const detail = (
      await teacherAgent
        .get(base + '/students/' + activeStudentId.toString())
        .expect(200)
    ).body as AnalyticsStudentDetail;
    const effectiveTaskCount = baseline.context.effectiveTaskCount + 1;
    expect(overview.context.effectiveTaskCount).toBe(effectiveTaskCount);
    expect(students.context.effectiveTaskCount).toBe(effectiveTaskCount);
    expect(overview.summary).toEqual(baseline.summary);
    const effectiveTaskSets: Array<Array<{ classroomTaskId: string }>> = [
      overview.taskTrends,
      detail.taskPoints,
    ];
    for (const points of effectiveTaskSets) {
      const ids = points.map((item) => item.classroomTaskId);
      expect(ids).toContain(closed.id);
      for (const excluded of [recalled, missing, unknown]) {
        expect(ids).not.toContain(excluded.id);
      }
    }
    expect(detail.taskPoints).toHaveLength(effectiveTaskCount);
    expect(
      await submissionModel.countDocuments({
        classroomTaskId: new Types.ObjectId(recalled.id),
      }),
    ).toBe(0);
  });

  it('reads real PATCH revision and manual review admission for an older attempt updated after intervention, without GET writes', async () => {
    const instance = await publishOwnedTask('Formal edited older attempt');
    const submit = async (codeText: string) => {
      const body = (
        await activeStudentAgent
          .post(
            '/api/classrooms/' +
              classroomId.toString() +
              '/tasks/' +
              instance.id +
              '/submissions',
          )
          .send({ content: { codeText, language: 'typescript' } })
          .expect(201)
      ).body as Submitted;
      createdSubmissionIds.push(new Types.ObjectId(body.id));
      return body;
    };
    const older = await submit('const before = 0;');
    const baseline = await submit('const baseline = 1;');
    const requestAi = async (id: string, revision: number) =>
      activeStudentAgent
        .post('/api/learning-tasks/submissions/' + id + '/ai-feedback/request')
        .send({ expectedRevision: revision })
        .expect(200);
    await requestAi(baseline.id, baseline.contentRevision);
    const completedAt = new Date();
    // Synthetic statistics input only; no Provider execution is claimed.
    const complete = async (id: string, at: Date, model: string) => {
      await aiFeedbackJobModel.collection.updateOne(
        { submissionId: new Types.ObjectId(id), studentId: activeStudentId },
        {
          $set: {
            status: AiFeedbackJobStatus.Succeeded,
            provider: 'bailian',
            budgetVersion: 1,
            attempts: 1,
            updatedAt: at,
            requests: [
              {
                claimNo: 1,
                provider: 'bailian',
                model,
                reservedAt: at,
                inputBytes: 10,
                maxOutputTokens: 10,
                usage: null,
              },
            ],
          },
        },
      );
    };
    await complete(baseline.id, completedAt, 'synthetic-model-a');
    await insertFeedback({
      submissionId: new Types.ObjectId(baseline.id),
      severity: FeedbackSeverity.Error,
    });
    const edited = (
      await activeStudentAgent
        .patch('/api/learning-tasks/submissions/' + older.id)
        .send({
          expectedRevision: older.contentRevision,
          content: {
            codeText: 'const revised = 2;',
            language: 'typescript',
            submissionNote: 'After feedback',
          },
        })
        .expect(200)
    ).body as Submitted;
    expect(edited.id).toBe(older.id);
    expect(edited.attemptNo).toBe(1);
    expect(edited.contentRevision).toBe(1);
    expect(edited.lastEditedAt).toEqual(expect.any(String));
    expect(new Date(edited.lastEditedAt!).getTime()).toBeGreaterThan(
      completedAt.getTime(),
    );
    await requestAi(older.id, edited.contentRevision);
    await activeStudentAgent
      .patch('/api/learning-tasks/submissions/' + older.id)
      .send({
        expectedRevision: edited.contentRevision,
        content: {
          codeText: 'cannot replace admitted version',
          language: 'typescript',
        },
      })
      .expect(409);
    await complete(older.id, new Date(), 'synthetic-model-a');
    await insertFeedback({
      submissionId: new Types.ObjectId(older.id),
      severity: FeedbackSeverity.Info,
    });
    const before = await rawTaskFacts(instance.id);
    const { overview, students, detail } = await analysisForTask(instance.id);
    expect(await rawTaskFacts(instance.id)).toEqual(before);
    const point = detail.taskPoints[0];
    expect(point).toMatchObject({
      classroomTaskId: instance.id,
      attemptsCount: 2,
      postFeedbackResubmitted: false,
      postFeedbackRevised: true,
      postFeedbackCodeChanged: true,
      qualityComparable: true,
      issueLoadBefore: 1,
      issueLoadAfter: 0,
      issueLoadDelta: 1,
      detailedOutcome: 'IMPROVED',
      hasNewerUncomparedRevision: false,
    });
    expect(point.baselineReview).toMatchObject({
      submissionId: baseline.id,
      attemptNo: 2,
      contentRevision: 0,
      submittedAt: baseline.submittedAt,
      contentVersionAt: baseline.submittedAt,
      feedbackCompletedAt: completedAt.toISOString(),
      provider: 'bailian',
      model: 'synthetic-model-a',
    });
    expect(point.comparisonReview).toMatchObject({
      submissionId: older.id,
      attemptNo: 1,
      contentRevision: 1,
      submittedAt: older.submittedAt,
      lastEditedAt: edited.lastEditedAt,
      contentVersionAt: edited.lastEditedAt,
      provider: 'bailian',
      model: 'synthetic-model-a',
    });
    expect(point.latestRevision?.submissionId).toBe(older.id);
    expect(overview.summary).toMatchObject({
      submittedStudentTaskCount: 1,
      aiDeliveredStudentTaskCount: 1,
      postFeedbackResubmittedStudentTaskCount: 0,
      postFeedbackRevisedStudentTaskCount: 1,
      postFeedbackCodeChangedStudentTaskCount: 1,
      qualityComparableStudentTaskCount: 1,
      postFeedbackResubmissionRate: 0,
      postFeedbackRevisionRate: 1,
      postFeedbackCodeChangeRate: 1,
    });
    expect(overview.taskTrends[0]).toMatchObject({
      postFeedbackRevisedStudentCount: 1,
      qualityComparableStudentCount: 1,
    });
    expect(
      students.items.find(
        (item) => item.studentId === activeStudentId.toString(),
      ),
    ).toMatchObject({
      postFeedbackResubmittedTasksCount: 0,
      postFeedbackRevisedTasksCount: 1,
      qualityComparableTasksCount: 1,
      evidenceSummary: {
        sourceUncertainComparableCount: 0,
        modelChangedComparableCount: 0,
        simulatedExcludedSampleCount: 0,
      },
    });
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent analytics read connection');
    const submissions = db.collection(submissionModel.collection.name);
    const scope = {
      _id: new Types.ObjectId(baseline.id),
      classroomTaskId: new Types.ObjectId(instance.id),
      studentId: activeStudentId,
    };
    const options = { timeoutMS: 5000 };
    const original = await submissions.findOne(scope, options);
    if (!original) throw new Error('Missing owned baseline submission');
    try {
      await submissions.updateOne(
        scope,
        { $set: { 'content.codeText': '' } },
        options,
      );
      const query = {
        excludedTaskIds: createdClassroomTaskIds
          .filter((id) => id.toString() !== instance.id)
          .map((id) => id.toString())
          .join(','),
      };
      const response = await teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/${activeStudentId.toString()}`,
        )
        .query(query)
        .timeout({ response: 9000, deadline: 12000 })
        .expect(500);
      expect(response.body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(response.body).not.toHaveProperty('code');
    } finally {
      await submissions.replaceOne(scope, original, options);
    }
    console.info(
      JSON.stringify({
        stage: 'analytics-legal-content-revision-times',
        baselineReview: point.baselineReview,
        comparisonReview: point.comparisonReview,
        postFeedbackResubmitted: point.postFeedbackResubmitted,
        qualityComparable: point.qualityComparable,
      }),
    );
  });

  it('rejects duplicate claim evidence instead of double-counting usage or hiding the bad model ledger', async () => {
    const fixture = await createReadRaceFixture('Unique model reservation');
    const submission = await fixture.joinAndSubmit();
    const completed = await completeFirstReview(fixture, submission);
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent analytics connection');
    const jobs = db.collection<AiFeedbackJob & { _id: Types.ObjectId }>(
      aiFeedbackJobModel.collection.name,
    );
    const scope = {
      _id: new Types.ObjectId(completed.jobId),
      submissionId: new Types.ObjectId(submission.id),
    };
    const original = await jobs.findOne(scope);
    const existingRequest = original?.requests?.[0];
    if (!original || !existingRequest)
      throw new Error('Missing formally admitted review fixture');
    const usage = {
      promptTokens: 8,
      completionTokens: 2,
      totalTokens: 10,
      inputTextTokens: 8,
      cachedInputTokens: 0,
      outputTextTokens: 2,
      reasoningTokens: 0,
    };
    const reserve = (claimNo: number) => ({
      ...existingRequest,
      claimNo,
      usage,
    });
    const detailPath = `/api/learning-tasks/submissions/${submission.id}`;
    const analysisPath = `${fixture.base}/students/${activeStudentId.toString()}`;
    const getAnalysisPoint = async () => {
      const response = await teacherAgent.get(analysisPath).expect(200);
      const detail = response.body as AnalyticsStudentDetail;
      return detail.taskPoints[0];
    };
    try {
      await jobs.updateOne(scope, {
        $set: { attempts: 2, requests: [reserve(2), reserve(2)] },
      });
      const poisoned = await jobs.findOne(scope);
      expect(
        poisoned?.requests?.map(({ claimNo, usage }) => [
          claimNo,
          usage?.totalTokens,
        ]),
      ).toEqual([
        [2, 10],
        [2, 10],
      ]);
      for (const [agent, path] of [
        [activeStudentAgent, detailPath],
        [teacherAgent, analysisPath],
      ] as const) {
        const rejected = await agent.get(path).expect(500);
        expect(rejected.body).toMatchObject({ statusCode: 500 });
        expect((rejected.body as { message: unknown }).message).toMatch(
          /^Internal Server Error$/i,
        );
      }
      expect(await jobs.findOne(scope)).toEqual(poisoned);

      await jobs.updateOne(scope, {
        $set: { requests: [reserve(1), reserve(2)] },
      });
      const valid = await activeStudentAgent.get(detailPath).expect(200);
      expect(valid.body).toMatchObject({
        aiReview: {
          usage: { totalTokens: 20, reservedRequests: 2, reportedRequests: 2 },
        },
      });
      expect((await getAnalysisPoint()).baselineReview?.model).toBe(
        completed.model,
      );

      await jobs.updateOne(scope, { $set: { attempts: 3 } });
      const noFinalClaim = await getAnalysisPoint();
      expect(noFinalClaim.baselineReview).toMatchObject({
        submissionId: submission.id,
        model: null,
      });
      expect(noFinalClaim.comparisonWarnings).toContain('MODEL_UNKNOWN');

      await jobs.updateOne(scope, {
        $set: { budgetVersion: null, requests: null, attempts: 0 },
      });
      const historical = await getAnalysisPoint();
      expect(historical.baselineReview).toMatchObject({
        submissionId: submission.id,
        model: null,
      });
      expect(historical.comparisonWarnings).toContain('MODEL_UNKNOWN');
      const historicalDetail = await activeStudentAgent
        .get(detailPath)
        .expect(200);
      expect(historicalDetail.body).toMatchObject({
        aiReview: {
          inputCoverage: 'UNKNOWN',
          usage: { reservedRequests: null, totalTokens: null },
        },
      });
    } finally {
      await jobs.replaceOne(scope, original);
    }
  });

  it.each([
    { field: 'attemptNo', mutation: { $set: { attemptNo: [1] } } },
    { field: 'contentRevision', mutation: { $unset: { contentRevision: '' } } },
    { field: 'submittedAt', mutation: { $unset: { submittedAt: '' } } },
    {
      field: 'submittedAt',
      mutation: {
        $set: { submittedAt: [new Date('2026-01-01T01:00:00.000Z')] },
      },
    },
  ])(
    'rejects analysis when $field is malformed on an authorized submission',
    async ({ field, mutation }) => {
      const instance = await publishOwnedTask(
        'Invalid analysis field ' + field,
      );
      const submission = await createSubmission({
        classroomTaskId: new Types.ObjectId(instance.id),
        taskId: new Types.ObjectId(instance.taskId),
        studentId: activeStudentId,
        attemptNo: 1,
        submittedAt: new Date('2026-01-01T01:00:00.000Z'),
        codeText: 'Invalid revision fixture',
      });
      const db = independentConnection.db;
      if (!db) throw new Error('Missing independent analytics read connection');
      const collection = db.collection(submissionModel.collection.name);
      const scope = { _id: submission._id, studentId: activeStudentId };
      const original = await collection.findOne(scope, { timeoutMS: 5000 });
      if (!original) throw new Error('Missing owned analytics submission');
      const corrupted = await collection.updateOne(scope, mutation, {
        timeoutMS: 5000,
      });
      expect(corrupted).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
      const before = await collection.findOne(scope, { timeoutMS: 5000 });
      expect(before).toMatchObject({ _id: submission._id });
      const query = {
        excludedTaskIds: createdClassroomTaskIds
          .filter((id) => id.toString() !== instance.id)
          .map((id) => id.toString())
          .join(','),
      };
      const base =
        '/api/classrooms/' + classroomId.toString() + '/ai-learning-analytics';
      try {
        for (const path of [
          base,
          base + '/students/' + activeStudentId.toString(),
        ]) {
          const response = await teacherAgent
            .get(path)
            .query(query)
            .expect(500);
          expect(response.body).toMatchObject({
            statusCode: 500,
            message: 'Internal server error',
          });
          expect(Object.keys(response.body as object).sort()).toEqual([
            'message',
            'path',
            'statusCode',
            'timestamp',
          ]);
        }
        expect(await collection.findOne(scope, { timeoutMS: 5000 })).toEqual(
          before,
        );
      } finally {
        await collection.replaceOne(scope, original, { timeoutMS: 5000 });
      }
    },
  );

  it('checks BSON Symbol only on the source actually compared by analytics', async () => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent analytics read connection');
    const submissions = db.collection<Submission>(
      submissionModel.collection.name,
    );
    const sample = {
      classroomTaskId: improvedClassroomTaskId,
      studentId: activeStudentId,
    };
    const options = () => ({
      maxTimeMS: 5000,
      signal: AbortSignal.timeout(10000),
    });
    const earlier = await submissions.findOne(
      { ...sample, attemptNo: 2 },
      options(),
    );
    const compared = await submissions.findOne(
      { ...sample, attemptNo: 3 },
      options(),
    );
    if (!earlier || !compared)
      throw new Error('Missing owned analytics samples');
    const earlyScope = { ...sample, _id: earlier._id };
    const comparedScope = { ...sample, _id: compared._id };
    const raw = db.collection(submissionModel.collection.name);
    const storedTypes = async (scope: typeof comparedScope) =>
      raw
        .aggregate<{ codeText: string; language: string }>(
          [
            { $match: scope },
            {
              $project: {
                _id: 0,
                codeText: { $type: '$content.codeText' },
                language: { $type: '$content.language' },
              },
            },
          ],
          options(),
        )
        .next();
    const responseForComparison = () =>
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/${activeStudentId.toString()}`,
        )
        .query({
          excludedTaskIds: createdClassroomTaskIds
            .filter((id) => !id.equals(improvedClassroomTaskId))
            .map((id) => id.toString())
            .join(','),
        })
        .timeout({ response: 9000, deadline: 12000 });
    const codeText = compared.content.codeText;
    const language = compared.content.language;
    try {
      expect(await storedTypes(comparedScope)).toEqual({
        codeText: 'string',
        language: 'string',
      });
      const control = await responseForComparison().expect(200);
      expect(control.body).toMatchObject({
        taskPoints: [{ attemptsCount: 3, postFeedbackCodeChanged: true }],
      });

      expect(
        await raw.updateOne(
          earlyScope,
          {
            $set: {
              'content.codeText': new mongo.BSONSymbol(
                earlier.content.codeText,
              ),
            },
          },
          options(),
        ),
      ).toMatchObject({ modifiedCount: 1 });
      expect(
        await raw.updateOne(
          comparedScope,
          { $set: { 'content.language': new mongo.BSONSymbol(language) } },
          options(),
        ),
      ).toMatchObject({ modifiedCount: 1 });
      expect(await storedTypes(earlyScope)).toEqual({
        codeText: 'symbol',
        language: 'string',
      });
      expect(await storedTypes(comparedScope)).toEqual({
        codeText: 'string',
        language: 'symbol',
      });
      const unconsumed = await responseForComparison().expect(200);
      expect(unconsumed.body).toMatchObject({
        taskPoints: [{ attemptsCount: 3, postFeedbackCodeChanged: true }],
      });

      expect(
        await raw.updateOne(
          comparedScope,
          {
            $set: {
              'content.language': language,
              'content.codeText': new mongo.BSONSymbol(codeText),
            },
          },
          options(),
        ),
      ).toMatchObject({ modifiedCount: 1 });
      expect(await storedTypes(comparedScope)).toEqual({
        codeText: 'symbol',
        language: 'string',
      });
      const rejected = await responseForComparison();
      expect(await storedTypes(comparedScope)).toEqual({
        codeText: 'symbol',
        language: 'string',
      });
      expect(rejected.status).toBe(500);
      expect(rejected.body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(Object.keys(rejected.body as object).sort()).toEqual([
        'message',
        'path',
        'statusCode',
        'timestamp',
      ]);
    } finally {
      await runFixtureSteps(
        {
          restoreEarlier: async () => {
            await raw.updateOne(
              earlyScope,
              { $set: { 'content.codeText': earlier.content.codeText } },
              options(),
            );
          },
          restoreCompared: async () => {
            await raw.updateOne(
              comparedScope,
              {
                $set: {
                  'content.codeText': codeText,
                  'content.language': language,
                },
              },
              options(),
            );
          },
        },
        'serial',
      );
    }
  });

  it('keeps the latest reviewed content endpoint through out-of-order completion and exposes newer unusable versions', async () => {
    const instance = await publishOwnedTask(
      'Three rounds with out-of-order reviews',
    );
    const taskId = new Types.ObjectId(instance.taskId),
      classroomTaskId = new Types.ObjectId(instance.id);
    const at = (hours: number) => new Date(Date.UTC(2026, 0, 1, hours));
    await classroomTaskModel.collection.updateOne(
      { _id: classroomTaskId },
      { $set: { publishedAt: at(0) } },
    );
    const make = (attemptNo: number, hour: number, codeText: string) =>
      createSubmission({
        classroomTaskId,
        taskId,
        studentId: activeStudentId,
        attemptNo,
        submittedAt: at(hour),
        codeText,
      });
    const baseline = await make(1, 1, 'baseline');
    const lower = await make(2, 4, 'baseline');
    const higher = await make(3, 6, 'changed');
    for (const [submission, completion, severity, model] of [
      [baseline, 2, FeedbackSeverity.Warn, 'model-a'],
      [lower, 12, FeedbackSeverity.Info, 'model-a'],
      [higher, 8, FeedbackSeverity.Error, 'model-b'],
    ] as const) {
      await insertJob({
        submissionId: submission._id,
        taskId,
        classroomTaskId,
        studentId: activeStudentId,
        status: AiFeedbackJobStatus.Succeeded,
        updatedAt: at(completion),
      });
      await aiFeedbackJobModel.collection.updateOne(
        { submissionId: submission._id },
        {
          $set: {
            provider: 'bailian',
            budgetVersion: 1,
            attempts: 1,
            requests: [
              {
                claimNo: 1,
                provider: 'bailian',
                model,
                reservedAt: at(completion),
                inputBytes: 10,
                maxOutputTokens: 10,
                usage: null,
              },
            ],
          },
        },
      );
      await insertFeedback({ submissionId: submission._id, severity });
    }
    const newest = await make(4, 14, 'newer unreviewed work');
    const expectedPair = {
      baselineReview: {
        submissionId: baseline._id.toString(),
        contentVersionAt: at(1).toISOString(),
        feedbackCompletedAt: at(2).toISOString(),
      },
      comparisonReview: {
        submissionId: higher._id.toString(),
        contentVersionAt: at(6).toISOString(),
        feedbackCompletedAt: at(8).toISOString(),
      },
      qualityComparable: true,
      issueLoadBefore: 0.5,
      issueLoadAfter: 1,
      issueLoadDelta: -0.5,
      detailedOutcome: 'REGRESSED',
      postFeedbackRevised: true,
      postFeedbackResubmitted: true,
      postFeedbackCodeChanged: true,
      hasNewerUncomparedRevision: true,
    };
    for (const state of [
      'UNREQUESTED',
      AiFeedbackJobStatus.Pending,
      AiFeedbackJobStatus.Failed,
      'EMPTY',
      'STUB',
    ] as const) {
      if (state === AiFeedbackJobStatus.Pending)
        await insertJob({
          submissionId: newest._id,
          taskId,
          classroomTaskId,
          studentId: activeStudentId,
          status: AiFeedbackJobStatus.Pending,
          updatedAt: at(15),
        });
      if (state !== 'UNREQUESTED' && state !== AiFeedbackJobStatus.Pending)
        await aiFeedbackJobModel.collection.updateOne(
          { submissionId: newest._id },
          {
            $set: {
              status:
                state === AiFeedbackJobStatus.Failed
                  ? AiFeedbackJobStatus.Failed
                  : AiFeedbackJobStatus.Succeeded,
              updatedAt: at(15),
              ...(state === 'STUB' ? { provider: 'stub' } : {}),
            },
          },
        );
      if (state === 'STUB')
        await insertFeedback({
          submissionId: newest._id,
          severity: FeedbackSeverity.Info,
        });
      const before = await rawTaskFacts(instance.id);
      const { overview, detail } = await analysisForTask(instance.id);
      expect(await rawTaskFacts(instance.id)).toEqual(before);
      const point = detail.taskPoints[0];
      expect(point).toMatchObject(expectedPair);
      expect(point.latestRevision?.submissionId).toBe(newest._id.toString());
      expect(point.comparisonWarnings).toContain('MODEL_CHANGED');
      if (state === 'EMPTY')
        expect(point.comparisonWarnings).toContain('EMPTY_FEEDBACK');
      if (state === 'STUB')
        expect(point.comparisonWarnings).toContain('SIMULATED_REVIEW_EXCLUDED');
      expect(overview.summary.evidenceSummary).toEqual({
        sourceUncertainComparableCount: 0,
        modelChangedComparableCount: 1,
        simulatedExcludedSampleCount: state === 'STUB' ? 1 : 0,
      });
    }
    // A revision with missing edit time cannot be sorted by its initial submit time.
    await submissionModel.collection.updateOne(
      { _id: newest._id },
      { $set: { contentRevision: 1 }, $unset: { lastEditedAt: '' } },
    );
    const uncertain = (await analysisForTask(instance.id)).detail.taskPoints[0];
    expect(uncertain.comparisonReview?.submissionId).toBe(
      higher._id.toString(),
    );
    expect(uncertain.latestRevision).toBeNull();
    expect(uncertain.hasNewerUncomparedRevision).toBeNull();
    expect(uncertain.comparisonWarnings).toContain('TIME_UNKNOWN');
    console.info(
      'Analytics multi-round result: WARN baseline at 02:00 -> ERROR third content at 06:00; INFO second review completing at 12:00 does not replace it',
    );
  });

  it('47 keeps submission revision, Job and feedback on the same detail read', async () => {
    const fixture = await createReadRaceFixture(
      'Owned analytics revision race',
    );
    const original = await fixture.joinAndSubmit();
    const url = `${fixture.base}/students/${activeStudentId.toString()}`;
    const requestDetail = async () => {
      const detail = (await teacherAgent.get(url).expect(200))
        .body as AnalyticsStudentDetail;
      const points = detail.taskPoints;
      expect(points).toHaveLength(1);
      expect(points[0].classroomTaskId).toBe(
        fixture.classroomTaskId.toString(),
      );
      return points[0];
    };
    const barrier = holdAfterFind(
      [
        submissionModel,
        getClassroomTaskTransactionModel(
          transactionConnection,
          submissionModel,
        ),
      ],
      'release the already-read analytics submission',
    );
    const pending = requestDetail();
    let during: Awaited<typeof pending>;
    let edited: Submitted;
    let committed: Awaited<ReturnType<typeof completeFirstReview>>;
    try {
      const before = await waitForRead(
        Promise.race([
          barrier.observed,
          pending.then(() => {
            throw new Error('Analytics returned before the submission barrier');
          }),
        ]),
        'read A/v0 on the analytics path',
      );
      barrier.restore();
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({
        _id: new Types.ObjectId(original.id),
        attemptNo: 1,
        contentRevision: 0,
        content: { codeText: 'const version = "A";' },
      });
      edited = (
        await activeStudentAgent
          .patch(`/api/learning-tasks/submissions/${original.id}`)
          .send({
            expectedRevision: 0,
            content: {
              codeText: 'const version = "B";',
              language: 'typescript',
            },
          })
          .expect(200)
      ).body as Submitted;
      expect(edited).toMatchObject({
        id: original.id,
        attemptNo: 1,
        contentRevision: 1,
        submittedAt: original.submittedAt,
      });
      expect(typeof edited.lastEditedAt).toBe('string');
      committed = await completeFirstReview(fixture, edited);
      expect(committed.stored?.content.codeText).toBe('const version = "B";');
      barrier.release();
      during = await pending;
    } finally {
      barrier.release();
      await Promise.allSettled([pending]);
      barrier.restore();
    }
    const next = await requestDetail();
    const facts = (point: typeof next) => ({
      aiDelivered: point.aiDelivered,
      baselineReview: point.baselineReview,
      comparisonReview: point.comparisonReview,
      latestRevision: point.latestRevision,
    });
    console.info('47 analytics revision interleave:', {
      classroomId: fixture.classroomId.toString(),
      classroomTaskId: fixture.classroomTaskId.toString(),
      studentId: activeStudentId.toString(),
      original,
      edited,
      jobId: committed.jobId,
      feedbackId: committed.feedbackId,
      completedAt: committed.completedAt,
      during: facts(during),
      next: facts(next),
    });
    expect(facts(next)).toEqual({
      aiDelivered: true,
      baselineReview: {
        submissionId: original.id,
        attemptNo: 1,
        contentRevision: 1,
        submittedAt: original.submittedAt,
        lastEditedAt: edited.lastEditedAt,
        contentVersionAt: edited.lastEditedAt,
        feedbackCompletedAt: committed.completedAt,
        provider: 'bailian',
        model: committed.model,
      },
      comparisonReview: null,
      latestRevision: next.baselineReview,
    });
    expect(facts(during)).toEqual({
      aiDelivered: false,
      baselineReview: null,
      comparisonReview: null,
      latestRevision: {
        submissionId: original.id,
        attemptNo: 1,
        contentRevision: 0,
        submittedAt: original.submittedAt,
        lastEditedAt: null,
        contentVersionAt: original.submittedAt,
        feedbackCompletedAt: null,
        provider: null,
        model: null,
      },
    });
  });

  it('48 reuses one report snapshot and separates overview scope from student filters', async () => {
    const fixture = await createReadRaceFixture('Owned analytics report race');
    const url = `${fixture.base}/report`;
    const getReport = async (query: Record<string, string | number> = {}) =>
      (await teacherAgent.get(url).query(query).expect(200))
        .body as AnalyticsReport;
    const studentId = activeStudentId.toString();
    const bothDelivered = (report: AnalyticsReport) => ({
      overview: report.overview.summary.aiDeliveredStudentTaskCount,
      student: report.students.items.find(
        (item) => item.studentId === studentId,
      )?.aiDeliveredTasksCount,
    });

    await request(app.getHttpServer()).get(url).expect(401);
    await activeStudentAgent.get(url).expect(403);
    await otherTeacherAgent.get(url).expect(404);
    await teacherAgent
      .get(url)
      .query({ engagementStatus: 'unknown' })
      .expect(400);
    const empty = await getReport();
    expect(empty.overview.context.effectiveTaskCount).toBe(1);
    expect(empty.overview.summary.activeStudentsCount).toBe(0);
    expect(empty.students).toMatchObject({
      activeStudentsTotal: 0,
      total: 0,
      items: [],
    });

    const submission = await fixture.joinAndSubmit();
    const barrier = holdAfterFind(
      [
        getClassroomTaskTransactionModel(
          transactionConnection,
          submissionModel,
        ),
      ],
      'release the already-read report submission',
    );
    const pending = getReport();
    let during: AnalyticsReport;
    let committed: Awaited<ReturnType<typeof completeFirstReview>>;
    try {
      const rows = await waitForRead(
        Promise.race([
          barrier.observed,
          pending.then(() => {
            throw new Error('Report returned before the submission barrier');
          }),
        ]),
        'read the report submission before first review',
      );
      barrier.restore();
      expect(rows).toHaveLength(1);
      expect(rows[0]._id.toString()).toBe(submission.id);
      committed = await completeFirstReview(fixture, submission);
      barrier.release();
      during = await pending;
    } finally {
      barrier.release();
      await Promise.allSettled([pending]);
      barrier.restore();
    }
    const next = await getReport();
    console.info('48 analytics report interleave:', {
      classroomId: fixture.classroomId.toString(),
      classroomTaskId: fixture.classroomTaskId.toString(),
      studentId,
      submissionId: submission.id,
      jobId: committed.jobId,
      feedbackId: committed.feedbackId,
      during: bothDelivered(during),
      next: bothDelivered(next),
    });
    expect(bothDelivered(during)).toEqual({ overview: 0, student: 0 });
    expect(bothDelivered(next)).toEqual({ overview: 1, student: 1 });
    expect(next.overview.context.generatedAt).toBe(
      next.students.context.generatedAt,
    );
    expect(next.overview.summary.activeStudentsCount).toBe(1);
    expect(next.students).toMatchObject({
      activeStudentsTotal: 1,
      total: 1,
      limit: 20,
      items: [{ studentId, aiDeliveredTasksCount: 1 }],
    });

    const matching = await getReport({
      q: 'S-001',
      overallOutcome: 'INSUFFICIENT_DATA',
      engagementStatus: 'AI_DELIVERED_WITHOUT_REVISION',
      window: '7d',
      limit: 100,
    });
    expect(matching.overview.context).toMatchObject({
      window: '7d',
      effectiveTaskCount: 1,
    });
    expect(matching.students.context).toEqual(matching.overview.context);
    expect(matching.students).toMatchObject({
      total: 1,
      limit: 100,
      items: [
        {
          studentId,
          engagementStatus: 'AI_DELIVERED_WITHOUT_REVISION',
          overallOutcome: 'INSUFFICIENT_DATA',
        },
      ],
    });
    const emptyPages: Array<[Record<string, string | number>, number]> = [
      [{ q: 'no-matching-student' }, 0],
      [{ engagementStatus: 'NO_SUBMISSION' }, 0],
      [{ overallOutcome: 'IMPROVED_OVERALL' }, 0],
      [{ page: 2, limit: 1 }, 1],
    ];
    for (const [filters, total] of emptyPages) {
      const report = await getReport(filters);
      expect(report.overview.summary).toMatchObject({
        activeStudentsCount: 1,
        aiDeliveredStudentTaskCount: 1,
      });
      expect(report.students).toMatchObject({
        activeStudentsTotal: 1,
        total,
        items: [],
      });
    }
    const excluded = await getReport({
      excludedTaskIds: fixture.classroomTaskId.toString(),
    });
    expect(excluded.overview.context.effectiveTaskCount).toBe(0);
    expect(excluded.students.context).toEqual(excluded.overview.context);
    expect(bothDelivered(excluded)).toEqual({ overview: 0, student: 0 });
    expect(excluded.students).toMatchObject({
      activeStudentsTotal: 1,
      total: 1,
      items: [{ studentId, engagementStatus: 'NO_SUBMISSION' }],
    });
  });

  it('12 keeps an in-flight Job reading with its pre-commit feedback', async () => {
    const instance = await publishOwnedTask('Owned analytics completion race');
    const classroomTaskId = new Types.ObjectId(instance.id);
    const taskId = new Types.ObjectId(instance.taskId);
    const submission = await createSubmission({
      classroomTaskId,
      taskId,
      studentId: activeStudentId,
      attemptNo: 1,
      submittedAt: new Date(),
      codeText: 'Coherent first review',
    });
    const lockOwner = 'analytics-completion-race';
    const job = await aiFeedbackJobModel.create({
      submissionId: submission._id,
      classroomTaskId,
      taskId,
      studentId: activeStudentId,
      status: AiFeedbackJobStatus.Running,
      provider: 'bailian',
      attempts: 1,
      maxAttempts: 3,
      lockOwner,
      lockedAt: new Date(),
      budgetVersion: 1,
      requests: [],
    });
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent analytics read connection');
    const feedbackFilter = {
      submissionId: submission._id,
      source: FeedbackSource.AI,
    };
    const primary = { readPreference: 'primary', timeoutMS: 5000 } as const;
    const readIndependent = async () => {
      const storedJob = await db
        .collection<AiFeedbackJob>(aiFeedbackJobModel.collection.name)
        .findOne({ _id: job._id }, primary);
      return {
        job: storedJob?.status,
        feedback: await db
          .collection(feedbackModel.collection.name)
          .countDocuments(feedbackFilter, primary),
      };
    };
    const before = await readIndependent();
    expect(before).toEqual({ job: 'RUNNING', feedback: 0 });

    const requestDetail = () =>
      teacherAgent
        .get(
          `/api/classrooms/${classroomId.toString()}/ai-learning-analytics/students/${activeStudentId.toString()}`,
        )
        .query({
          excludedTaskIds: createdClassroomTaskIds
            .filter((id) => !id.equals(classroomTaskId))
            .map((id) => id.toString())
            .join(','),
        })
        .expect(200)
        .then(({ body }) => body as AnalyticsStudentDetail);
    const readResult = (detail: AnalyticsStudentDetail) => {
      const point = detail.taskPoints.find(
        ({ classroomTaskId }) => classroomTaskId === instance.id,
      );
      if (!point)
        throw new Error('Response omitted the owned analytics sample');
      return {
        requested: point.aiRequested,
        delivered: point.aiDelivered,
        deliveredTasks: detail.summary.aiDeliveredTasksCount,
        emptyFeedback: point.comparisonWarnings.includes('EMPTY_FEEDBACK'),
      };
    };

    const jobBarrier = holdAfterFind(
      [
        getClassroomTaskTransactionModel(
          transactionConnection,
          aiFeedbackJobModel,
        ),
      ],
      'release the already-read running Job',
    );
    const feedbackBarrier = holdAfterFind(
      [getClassroomTaskTransactionModel(transactionConnection, feedbackModel)],
      'deliver the already-read feedback',
    );
    feedbackBarrier.release();

    const pending = requestDetail();
    const respondedEarly = pending.then(() => {
      throw new Error('Analytics responded before the read barrier');
    });
    const waitForRequestRead = <T>(read: Promise<T>, label: string) =>
      waitForRead(Promise.race([read, respondedEarly]), label);
    let during: AnalyticsStudentDetail;
    try {
      const jobs = await waitForRequestRead(
        jobBarrier.observed,
        'read running Job before completion',
      );
      expect(jobs).toMatchObject([{ _id: job._id, status: 'RUNNING' }]);
      await runClassroomTaskTransaction(
        independentConnection,
        async (transaction) => {
          const { session } = transaction;
          const complete = await transaction
            .model(aiFeedbackJobModel)
            .updateOne(
              {
                _id: job._id,
                status: AiFeedbackJobStatus.Running,
                attempts: 1,
                lockOwner,
              },
              {
                $set: { status: AiFeedbackJobStatus.Succeeded },
                $unset: { lockedAt: 1, lockOwner: 1 },
              },
              { session, maxTimeMS: transaction.remainingMs() },
            )
            .exec();
          expect(complete.modifiedCount).toBe(1);
          const inserted = await transaction.model(feedbackModel).insertMany(
            [
              {
                ...feedbackFilter,
                type: FeedbackType.Bug,
                severity: FeedbackSeverity.Error,
                message: 'First AI feedback committed with the Job',
              },
            ],
            { session, ordered: true },
          );
          expect(inserted).toHaveLength(1);
        },
      );
      jobBarrier.release();
      during = await pending;
    } finally {
      jobBarrier.release();
      await Promise.allSettled([pending]);
      jobBarrier.restore();
      feedbackBarrier.restore();
    }
    const after = await readIndependent();
    const duringResult = {
      jobRead: (await waitForRead(jobBarrier.observed, 'Job read result'))[0]
        .status,
      feedbackRead: (
        await waitForRead(feedbackBarrier.observed, 'feedback read result')
      ).length,
      ...readResult(during),
    };
    const next = readResult(await requestDetail());
    console.info('12 analytics completion interleave:', {
      before,
      during: duringResult,
      after,
      next,
    });
    expect(after).toEqual({ job: 'SUCCEEDED', feedback: 1 });
    expect(next).toEqual({
      requested: true,
      delivered: true,
      deliveredTasks: 1,
      emptyFeedback: false,
    });
    expect(duringResult).toEqual({
      jobRead: 'RUNNING',
      feedbackRead: 0,
      requested: true,
      delivered: false,
      deliveredTasks: 0,
      emptyFeedback: false,
    });
  });
});

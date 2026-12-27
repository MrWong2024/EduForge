import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runConcurrentOperations } from './helpers/run-concurrent-operations';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { type Connection, Model, mongo, Query, STATES, Types } from 'mongoose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import type { WithTimestamps } from '../src/common/types/with-timestamps.type';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
} from '../src/lib/classroom-task-transaction';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { Course } from '../src/modules/courses/schemas/course.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackJobService } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service';
import { LearningTasksModule } from '../src/modules/learning-tasks/learning-tasks.module';
import type { FeedbackResponseDto } from '../src/modules/learning-tasks/dto/feedback-response.dto';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { User } from '../src/modules/users/schemas/user.schema';

jest.setTimeout(90000);
type Agent = ReturnType<typeof request.agent>;
type Resource = { id: string; joinCode?: string };
type Detail = Resource & {
  version: number;
  classroomTaskVersion: number;
  taskId: string;
  classroomTaskId: string;
  attemptNo: number;
  submittedAt: string;
  isLate: boolean;
  lateBySeconds: number;
  language: string;
  contentRevision: number;
  lastEditedAt: string | null;
  lastEditIsLate: boolean | null;
  reviewStartedAt: string | null;
  editing: { canEdit: boolean; reason: string | null; message: string | null };
  content: { language: string; codeText: string; submissionNote: string };
};
type Published = Resource & { taskId: string; version: number };
type Receipt = Omit<Detail, 'language' | 'classroomTaskVersion'>;
type ReviewStart = Pick<Detail, 'id' | 'contentRevision'>;
type EditStart = Pick<Detail, 'id' | 'version'> &
  ({ instance: Published } | { classroomTaskVersion: number });
type FeedbackReceipt = Omit<
  Extract<FeedbackResponseDto, { source: FeedbackSource.Teacher }>,
  'createdAt' | 'updatedAt'
> & {
  createdAt: string;
  updatedAt: string;
};
type StoredFeedback = Feedback & {
  __v: number;
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};
const original = {
  language: '  eclectic/code+😀  ',
  codeText: '  const A = "😀";\n\tA;\n',
  submissionNote: '  初次说明\n\t保留空白\n',
};
const changed = {
  language: 'unknown',
  codeText: '  const B: string = "😀";\n\tB;\n',
  submissionNote: '  修改说明\n\t保留原文\n',
};
const reviewPayload = {
  source: FeedbackSource.Teacher,
  severity: FeedbackSeverity.Warn,
  message: 'Use clearer naming.',
  suggestion: 'Consider names.',
  tags: ['naming'],
  scoreHint: 75,
};

function requestCheckpoint() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function requestPause(label: string) {
  const reached = requestCheckpoint();
  const released = requestCheckpoint();
  return {
    wait: (request?: Promise<request.Response>) =>
      waitForRequestCheckpoint(reached.promise, request, label),
    release: released.resolve,
    async hold() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      reached.resolve();
      try {
        await Promise.race([
          released.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(label + ' release timed out')),
              8000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function holdNextRead(
  modelName: string,
  matches: (query: Query<unknown, unknown>) => boolean,
  pause: ReturnType<typeof requestPause>,
) {
  const execute = Object.getOwnPropertyDescriptor(Query.prototype, 'exec')
    ?.value as (this: Query<unknown, unknown>) => Promise<unknown>;
  let held = false;
  return jest.spyOn(Query.prototype, 'exec').mockImplementation(async function (
    this: Query<unknown, unknown>,
  ) {
    const result: unknown = await Reflect.apply(execute, this, []);
    if (!held && this.model.modelName === modelName && matches(this)) {
      held = true;
      await pause.hold();
    }
    return result;
  });
}

function holdSuccessfulSubmissionCommit(
  session: unknown,
  hold: () => Promise<void>,
) {
  if (!(session instanceof mongo.ClientSession))
    throw new Error('Expected transactional submission update');
  const commit = session.commitTransaction.bind(
    session,
  ) as typeof session.commitTransaction;
  return jest
    .spyOn(session, 'commitTransaction')
    .mockImplementationOnce(async () => {
      await commit();
      await hold();
    });
}

function matchesId(reported: unknown, expected: string) {
  return reported instanceof Types.ObjectId
    ? reported.toHexString() === expected
    : reported === expected;
}

function freezeSubmissionClock(now: number): void {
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
}

async function waitForRequestCheckpoint(
  reached: Promise<void>,
  request: Promise<request.Response> | undefined,
  label: string,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      reached,
      request?.then(({ status }) => {
        throw new Error(
          `${label} request completed before its pause: ${status}`,
        );
      }) ?? reached,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} pause timed out`)),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('B1-2 submission content edits and review admission (HTTP)', () => {
  let app: INestApplication<App>;
  let connection: Connection | undefined;
  let readbackConnection: Connection | undefined;
  let transactionFeedback: Model<Feedback>;
  let transactionSubmissions: Model<Submission>;
  let config: ConfigService;
  let jobService: AiFeedbackJobService;
  let users: Model<User>, sessions: Model<Session>, courses: Model<Course>;
  let classrooms: Model<Classroom>,
    enrollments: Model<Enrollment>,
    instances: Model<ClassroomTask>;
  let tasks: Model<Task>,
    submissions: Model<Submission>,
    feedback: Model<Feedback>,
    jobs: Model<AiFeedbackJob>;
  let teacher: Agent, student: Agent, otherStudent: Agent, otherTeacher: Agent;
  let classroom: Resource & { version: number };
  const userIds: Types.ObjectId[] = [],
    classroomIds: string[] = [];
  const taskIds: string[] = [],
    instanceIds: string[] = [];
  const namespace = 'b1-2-edit-' + Date.now() + '-' + process.pid;
  const forceCompanionFailure =
    process.env.SUBMISSION_EDIT_E2E_FORCE_COMPANION_FAILURE === '1';
  const companionFailures: Array<{ scenario: string; events: string[] }> = [];
  const submissionUrl = (id: string) => '/api/learning-tasks/submissions/' + id;
  const instanceUrl = (id: string) =>
    '/api/classrooms/' + classroom.id + '/tasks/' + id;

  const publish = async () => {
    const task = (
      await teacher
        .post('/api/learning-tasks/tasks')
        .send({
          title: namespace + '-' + taskIds.length,
          description: 'Synthetic submission editing task',
          knowledgeModule: 'text',
          courseLabel: 'Java 程序设计',
          status: 'PUBLISHED',
          visibility: 'PRIVATE',
        })
        .expect(201)
    ).body as Resource & { version: number };
    taskIds.push(task.id);
    const published = (
      await teacher
        .post('/api/classrooms/' + classroom.id + '/tasks')
        .send({
          taskId: task.id,
          expectedTaskVersion: task.version,
        })
        .expect(201)
    ).body as Published;
    instanceIds.push(published.id);
    return published;
  };
  const submit = async (instance: Published, content = original) => {
    const response = await student
      .post(instanceUrl(instance.id) + '/submissions')
      .send({
        expectedClassroomTaskVersion: instance.version,
        content,
        meta: { aiUsageDeclaration: 'Synthetic test only' },
      })
      .expect(201);
    expect(response.body).toMatchObject({
      classroomTaskId: instance.id,
      version: 0,
      contentRevision: 0,
      reviewStartedAt: null,
      lastEditedAt: null,
      lastEditIsLate: null,
      aiFeedbackStatus: 'NOT_REQUESTED',
      status: 'SUBMITTED',
    });
    expect(response.body).not.toHaveProperty('classroomTaskVersion');
    expect(response.text).not.toMatch(
      /"(__v|coordinationSeq|taskSnapshot|aiContextRefs)":/,
    );
    return { ...(response.body as Receipt), instance };
  };
  const detail = async (agent: Agent, id: string) =>
    (await agent.get(submissionUrl(id)).expect(200)).body as Detail;
  const editVersions = (start: EditStart) => ({
    expectedVersion: start.version,
    expectedClassroomTaskVersion:
      'instance' in start ? start.instance.version : start.classroomTaskVersion,
  });
  const edit = (start: EditStart, content = changed, agent = student) =>
    agent
      .patch(submissionUrl(start.id))
      .send({ ...editVersions(start), content });
  const giveFeedback = (
    { id, contentRevision }: ReviewStart,
    payload: Omit<typeof reviewPayload, 'suggestion' | 'scoreHint'> & {
      suggestion?: string | null;
      scoreHint?: number | null;
    } = reviewPayload,
  ) =>
    teacher
      .post(submissionUrl(id) + '/feedback')
      .send({ expectedRevision: contentRevision, ...payload });
  const askAi = ({ id, contentRevision }: ReviewStart, agent = teacher) =>
    agent
      .post(submissionUrl(id) + '/ai-feedback/request')
      .send({ expectedRevision: contentRevision });

  function expectVersionConflict(response: request.Response) {
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      statusCode: 409,
      timestamp: expect.any(String) as unknown,
      path: expect.any(String) as unknown,
      code: 'RECORD_VERSION_CONFLICT',
      message: '记录版本不一致，请核对最新内容后再操作。',
    });
  }

  function expectStaleReview(response: request.Response) {
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      statusCode: 409,
      code: 'SUBMISSION_REVISION_CONFLICT',
      message: '作品内容已变化，请查看最新提交并核对草稿后明确继续。',
    });
  }

  async function runSubmissionRace(
    id: string,
    scenario: string,
    first: () => request.Test,
    second: () => request.Test,
  ) {
    const send = (operation: () => request.Test) =>
      operation().timeout({ response: 10000, deadline: 15000 });
    if (!forceCompanionFailure) {
      return runConcurrentOperations([() => send(first), () => send(second)]);
    }

    const events: string[] = [];
    companionFailures.push({ scenario, events });
    const pause = requestPause('72 ' + scenario);
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = transactionSubmissions.collection;
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    let held = false;
    let commitSpy:
      ReturnType<typeof holdSuccessfulSubmissionCommit> | undefined;
    const spy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args) => {
        const [filter, update, options] = args;
        const result = await actual(...args);
        if (
          !held &&
          result &&
          matchesId(filter._id, id) &&
          !Array.isArray(update) &&
          update.$inc?.contentRevision === 1
        ) {
          held = true;
          commitSpy = holdSuccessfulSubmissionCommit(options?.session, () => {
            events.push('database commit observed and receipt paused');
            return pause.hold();
          });
        }
        return result;
      });
    // Only the fault injection needs a committed edit with its receipt in flight.
    // Dispatching the review sooner could pin the work and prevent that commit.
    let saving: Promise<request.Response> | undefined;
    const controlled =
      (label: 'A' | 'B', operation: () => request.Test) => async () => {
        if (label === 'B') await pause.wait(saving);
        events.push(label + ' dispatched');
        try {
          if (label === 'A') {
            saving = send(operation).then((response) => response);
            return await saving;
          }
          await send(operation).expect(409);
          throw new Error('SUBMISSION_EDIT_E2E_CONTROLLED_COMPANION_FAILURE');
        } finally {
          events.push(label + ' ended');
        }
      };
    try {
      return await runConcurrentOperations(
        [controlled('A', first), controlled('B', second)],
        () => {
          events.push('barrier released');
          pause.release();
        },
      );
    } finally {
      spy.mockRestore();
      commitSpy?.mockRestore();
      events.push('substitute restored');
    }
  }
  const raw = (id: string) =>
    submissions.collection.findOne({ _id: new Types.ObjectId(id) });
  const independentDatabase = () => {
    if (!readbackConnection?.db)
      throw new Error('Missing independent readback');
    return readbackConnection.db;
  };
  const readOptions = () =>
    ({
      readPreference: 'primary',
      signal: AbortSignal.timeout(5000),
    }) as const;
  const storedSubmissions = () =>
    independentDatabase().collection<
      Submission & WithTimestamps & { __v: number }
    >(submissions.collection.name);
  const readStoredSubmission = (id: string) =>
    storedSubmissions().findOne({ _id: new Types.ObjectId(id) }, readOptions());
  const readStoredParent = (id: string) =>
    independentDatabase()
      .collection<ClassroomTask & { __v: number }>(instances.collection.name)
      .findOne({ _id: new Types.ObjectId(id) }, readOptions());
  const writeFirstFactsFixture = (
    id: string,
    update: mongo.UpdateFilter<mongo.Document>,
  ) =>
    independentDatabase()
      .collection(submissions.collection.name)
      .updateOne(
        { _id: new Types.ObjectId(id), studentId: userIds[1] },
        update,
        { timeoutMS: 5000 },
      );
  const removeStoredRevision = async (id: string) => {
    const result = await storedSubmissions().updateOne(
      {
        _id: new Types.ObjectId(id),
        studentId: userIds[1],
        contentRevision: 0,
        reviewStartedAt: { $exists: false },
      },
      { $unset: { contentRevision: '' } },
      { timeoutMS: 5000 },
    );
    expect(result).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
  };
  const noReviewRecords = async (id: string) => {
    const database = independentDatabase();
    const filter = { submissionId: new Types.ObjectId(id) };
    for (const name of [feedback.collection.name, jobs.collection.name])
      expect(
        await database.collection(name).countDocuments(filter, readOptions()),
      ).toBe(0);
  };
  const expectInvalidSubmissionState = (response: request.Response) => {
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      statusCode: 409,
      message: '提交的版本或评阅状态无效，当前操作已停止，请联系教师核对。',
    });
    expect(response.body).not.toHaveProperty('code');
  };
  const expectPersistedDataError = (response: request.Response) => {
    expect(response.status).toBe(500);
    expect(Object.keys(response.body as object).sort()).toEqual([
      'message',
      'path',
      'statusCode',
      'timestamp',
    ]);
    expect(response.body).toMatchObject({
      statusCode: 500,
      message: 'Internal server error',
    });
  };
  let ownerEnrollmentVersion: number;
  const joinStudent = (agent: Agent) =>
    agent.post('/api/classrooms/join').send({ joinCode: classroom.joinCode });

  function ownerVersion(
    response: request.Response,
    status: 'ACTIVE' | 'REMOVED',
  ) {
    expect(response.body).toMatchObject({
      id: classroom.id,
      enrollment: { userId: userIds[1].toHexString(), status },
    });
    return (response.body as { enrollment: { version: number } }).enrollment
      .version;
  }

  const removeOwnerStudent = async () => {
    const removed = await teacher
      .post(
        `/api/classrooms/${classroom.id}/students/${userIds[1].toHexString()}/remove`,
      )
      .send({ expectedVersion: ownerEnrollmentVersion })
      .expect(201);
    ownerEnrollmentVersion = ownerVersion(removed, 'REMOVED');
  };

  const requestOwnerRejoin = async () => {
    const prompt = await joinStudent(student).expect(409);
    expect(prompt.body).toMatchObject({
      code: 'ENROLLMENT_REJOIN_REQUIRED',
      classroomId: classroom.id,
      enrollmentVersion: ownerEnrollmentVersion,
    });
    return prompt.body as { classroomId: string; enrollmentVersion: number };
  };

  const confirmOwnerRejoin = async (prompt: {
    classroomId: string;
    enrollmentVersion: number;
  }) => {
    const rejoined = await student
      .post('/api/classrooms/join')
      .send({
        joinCode: classroom.joinCode,
        classroomId: prompt.classroomId,
        expectedVersion: prompt.enrollmentVersion,
      })
      .expect(201);
    ownerEnrollmentVersion = ownerVersion(rejoined, 'ACTIVE');
  };

  beforeAll(async () => {
    connection = await openAuthTestConnection();
    readbackConnection = await openAuthTestConnection();
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .compile();
    app = module.createNestApplication();
    await assertReportSnapshotE2eConnections(app, readbackConnection);
    configureApp(app);
    await app.init();
    users = app.get(getModelToken(User.name));
    sessions = app.get(getModelToken(Session.name));
    courses = app.get(getModelToken(Course.name));
    classrooms = app.get(getModelToken(Classroom.name));
    enrollments = app.get(getModelToken(Enrollment.name));
    instances = app.get(getModelToken(ClassroomTask.name));
    tasks = app.get(getModelToken(Task.name));
    submissions = app.get(getModelToken(Submission.name));
    feedback = app.get(getModelToken(Feedback.name));
    const transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    transactionFeedback = getClassroomTaskTransactionModel(
      transactionConnection,
      feedback,
    );
    transactionSubmissions = getClassroomTaskTransactionModel(
      transactionConnection,
      submissions,
    );
    jobs = app.get(getModelToken(AiFeedbackJob.name));
    config = app.get(ConfigService);
    // ClassroomsModule also has its own Job service. Inject faults into the
    // exact instance used by the public learning-tasks review endpoints.
    jobService = app
      .select(LearningTasksModule)
      .get(AiFeedbackJobService, { strict: true });
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.EDUFORGE_DATABASE_PURPOSE).toBe('standard_test');
    users.db.set('maxTimeMS', 10000);
    const database = users.db.db;
    if (!database || users.db !== connection)
      throw new Error('Missing guarded fixture connection');
    for (const model of [
      users,
      sessions,
      courses,
      classrooms,
      enrollments,
      instances,
      tasks,
      submissions,
      feedback,
      jobs,
    ]) {
      const name = model.collection.name;
      const collectionExists = await database
        .listCollections({ name }, { signal: AbortSignal.timeout(5000) })
        .hasNext();
      if (!collectionExists)
        throw new Error('SUBMISSION_EDIT_REQUIRED_COLLECTION_MISSING: ' + name);
    }
    expect(config.get('AI_FEEDBACK_PROVIDER')).toBe('stub');
    expect(config.get('MAIL_PROVIDER')).toBe('log');
    expect(config.get('AI_FEEDBACK_WORKER_ENABLED')).not.toBe(true);
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
    const agents: Agent[] = [];
    for (const role of [
      'teacher',
      'student',
      'student',
      'teacher',
    ] satisfies User['roles']) {
      const email = namespace + '-' + agents.length + '@example.invalid';
      const _id = new Types.ObjectId();
      userIds.push(_id);
      await users.create({
        _id,
        email,
        passwordHash: await bcrypt.hash('12345678', 10),
        roles: [role],
      });

      const agent = request
        .agent(app.getHttpServer())
        .timeout({ response: 10000, deadline: 15000 });
      await agent
        .post('/api/auth/login')
        .send({ email, password: '12345678' })
        .expect(201);
      agents.push(agent);
    }
    [teacher, student, otherStudent, otherTeacher] = agents;
    const course = (
      await teacher
        .post('/api/courses')
        .send({
          code: namespace,
          name: 'Synthetic editing course',
          term: '2026',
        })
        .expect(201)
    ).body as Resource;
    classroom = (
      await teacher
        .post('/api/classrooms')
        .send({ courseId: course.id, name: 'Synthetic editing classroom' })
        .expect(201)
    ).body as Resource & { version: number };
    classroomIds.push(classroom.id);
    expect(classroom.version).toBe(0);
    const joined = await joinStudent(student).expect(201);
    ownerEnrollmentVersion = ownerVersion(joined, 'ACTIVE');
    await joinStudent(otherStudent).expect(201);
    console.info(
      'B1-2 database gate: standard_test / default+transaction+independent readback eduforge_test / loopback rs0 PRIMARY verified; namespace=' +
        namespace,
    );
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    for (const { scenario, events } of companionFailures) {
      events.push('cleanup started');
      const dispatched = events.filter((event) =>
        event.endsWith('dispatched'),
      ).length;
      const ended = events.filter((event) => event.endsWith('ended')).length;
      console.info('72 submission companion failure cleanup', {
        scenario,
        events,
        inFlightAtCleanup: dispatched - ended,
      });
    }
    await runFixtureSteps(
      {
        cleanup: async () => {
          if (!users || !userIds.length) return;
          const writer = users.db.db;
          if (!writer) throw new Error('Missing guarded cleanup writer');
          const reader = independentDatabase();
          const ownedUsers = { $in: userIds };
          const ownSubmissions = { studentId: ownedUsers };
          const owned = await reader
            .collection(submissions.collection.name)
            .find(ownSubmissions, {
              projection: { _id: 1 },
              readPreference: 'primary',
              signal: AbortSignal.timeout(5000),
            })
            .toArray();
          const related = {
            submissionId: { $in: owned.map(({ _id }) => _id) },
          };
          const idScope = (ids: string[]) => ({
            $in: ids.map((id) => new Types.ObjectId(id)),
          });
          const ownedClassrooms = idScope(classroomIds);
          await cleanupFixtureRows(
            writer,
            reader,
            {
              feedbacks: [feedback.collection.name, related],
              jobs: [jobs.collection.name, related],
              submissions: [submissions.collection.name, ownSubmissions],
              instances: [
                instances.collection.name,
                {
                  $or: [
                    { _id: idScope(instanceIds) },
                    { createdBy: userIds[0] },
                  ],
                },
              ],
              tasks: [tasks.collection.name, { createdBy: userIds[0] }],
              enrollments: [
                enrollments.collection.name,
                { classroomId: ownedClassrooms },
              ],
              // The fixture teacher owns both parents even if a POST receipt was lost.
              classrooms: [
                classrooms.collection.name,
                { teacherId: userIds[0] },
              ],
              courses: [
                courses.collection.name,
                { createdBy: userIds[0], code: namespace },
              ],
              sessions: [sessions.collection.name, { userId: ownedUsers }],
              resetTokens: ['passwordresettokens', { userId: ownedUsers }],
              users: [users.collection.name, { _id: ownedUsers }],
            },
            'B1-2 independent cleanup readback: ' + namespace,
          );
        },
        closeApp: () => app?.close(),
        closeDefault: async () => {
          if (connection?.readyState === STATES.connected)
            await connection.close();
          if (users) expect(users.db.readyState).toBe(STATES.disconnected);
          console.info('B1-2 app/default DB closed');
        },
        closeReadback: () => readbackConnection?.close(),
        restoreEnvironment: () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('replaces original text on the same attempt without changing first-submission facts or creating review records', async () => {
    const published = await publish();
    const created = await submit(published);
    const parent = await readStoredParent(published.id);
    expect(parent?.coordinationSeq).toBe(1);
    const before = await readStoredSubmission(created.id);
    expect(before?.contentRevision).toBe(0);
    expect(before).not.toHaveProperty('lastEditedAt');
    expect(before).not.toHaveProperty('lastEditIsLate');
    expect(before).not.toHaveProperty('reviewStartedAt');
    expect(created.content).toEqual(original);
    expect(before?.content).toEqual(original);
    expect(await detail(student, created.id)).toMatchObject({
      attemptNo: 1,
      language: original.language,
      content: original,
      lastEditIsLate: null,
      editing: { canEdit: true, reason: null, message: null },
    });
    expect(await detail(teacher, created.id)).toMatchObject({
      language: original.language,
      content: original,
    });
    expect(await raw(created.id)).toEqual(before);
    const saved = (await edit(created).expect(200)).body as Detail;
    expect(saved).toMatchObject({
      version: 1,
      classroomTaskVersion: published.version,
    });
    expect(saved.id).toBe(created.id);
    expect(saved.attemptNo).toBe(1);
    expect(saved.contentRevision).toBe(1);
    expect(saved.content).toEqual(changed);
    expect(saved.language).toBe(changed.language);
    expect(saved.lastEditedAt).toEqual(expect.any(String));
    expect(saved.lastEditIsLate).toBe(false);
    expect(saved.reviewStartedAt).toBeNull();
    const after = await readStoredSubmission(created.id);
    expect(after).toMatchObject({
      _id: before?._id,
      attemptNo: 1,
      __v: 1,
      contentRevision: 1,
      content: changed,
    });
    expect(after?.submittedAt).toEqual(before?.submittedAt);
    expect(after?.createdAt).toEqual(before?.createdAt);
    expect(after?.isLate).toBe(before?.isLate);
    expect(after?.lateBySeconds).toBe(before?.lateBySeconds);
    expect(after?.meta).toEqual(before?.meta);
    expect(
      await submissions.countDocuments({
        classroomTaskId: new Types.ObjectId(published.id),
        studentId: userIds[1],
      }),
    ).toBe(1);
    await noReviewRecords(created.id);
    console.info(
      JSON.stringify({
        stage: 'submission-revision-initial-edit',
        postedRevision: before?.contentRevision,
        savedRevision: after?.contentRevision,
        attemptNo: after?.attemptNo,
        firstSubmissionFactsPreserved: true,
      }),
    );
    expect((await detail(teacher, created.id)).content).toEqual(changed);
    const omittedNote = (
      await student
        .patch(submissionUrl(created.id))
        .send({
          ...editVersions(saved),
          content: { codeText: original.codeText, language: original.language },
        })
        .expect(200)
    ).body as Detail;
    expect(omittedNote).toMatchObject({
      version: 2,
      contentRevision: 2,
      classroomTaskVersion: published.version,
    });
    expect(omittedNote.content.submissionNote).toBe('');
    const edited = await readStoredSubmission(created.id);
    expect(edited).toMatchObject({ __v: 2, contentRevision: 2 });
    const firstReview = await giveFeedback(omittedNote).expect(201);
    const pinned = await readStoredSubmission(created.id);
    expect(pinned?.reviewStartedAt).toBeInstanceOf(Date);
    expect(pinned).toEqual({
      ...edited,
      __v: 3,
      updatedAt: pinned?.updatedAt,
      reviewStartedAt: pinned?.reviewStartedAt,
    });
    const fixed = await detail(teacher, created.id);
    expect(fixed).toMatchObject({
      content: omittedNote.content,
      version: 3,
      contentRevision: 2,
      reviewStartedAt: pinned?.reviewStartedAt?.toISOString(),
    });
    const duplicate = await giveFeedback(fixed).expect(201);
    expect(duplicate.body).toEqual(firstReview.body);
    await giveFeedback(fixed, {
      ...reviewPayload,
      message: 'Another review',
    }).expect(201);
    await patchReview(firstReview.body as FeedbackReceipt, {
      suggestion: 'Revised',
    }).expect(200);
    await askAi(fixed, student).expect(200);
    for (const agent of [student, teacher]) {
      const combined = await agent
        .get(submissionUrl(created.id) + '/with-feedback')
        .expect(200);
      expect(combined.body).toMatchObject({
        detail: { version: 3, contentRevision: 2 },
      });
      expect((combined.body as { feedback: unknown[] }).feedback).toHaveLength(
        2,
      );
      expect((await detail(agent, created.id)).version).toBe(3);
    }
    expect(await readStoredSubmission(created.id)).toEqual(pinned);
    expect(await readStoredParent(published.id)).toStrictEqual(parent);
  });

  it('compares exact content and never writes on an unchanged save or an old ABA request', async () => {
    const created = await submit(await publish());
    const parent = await readStoredParent(created.instance.id);
    const initial = await readStoredSubmission(created.id);
    if (!initial) throw new Error('Missing net-change fixture');
    let start = await detail(student, created.id);
    const checkUnchanged = async (same: Detail) => {
      const prior = await readStoredSubmission(created.id);
      const writes = [transactionSubmissions, submissions].map((model) =>
        jest.spyOn(model.collection, 'findOneAndUpdate'),
      );
      try {
        const response = await edit(same, same.content).expect(200);
        expect(response.body).toEqual(same);
        for (const write of writes) expect(write).not.toHaveBeenCalled();
      } finally {
        for (const write of writes) write.mockRestore();
      }
      expect(await readStoredSubmission(created.id)).toEqual(prior);
    };
    await checkUnchanged(start);
    const code = { ...original, codeText: ' A\t\r\n  复核😀 \n' };
    const language = { ...code, language: '  Eclectic/CODE+😀  ' };
    const note = { ...language, submissionNote: '' };
    for (const content of [code, language, note, original]) {
      const previous = start;
      const saved = await edit(previous, content).expect(200);
      start = saved.body as Detail;
      expect(start).toMatchObject({
        content,
        version: previous.version + 1,
        contentRevision: previous.contentRevision + 1,
        classroomTaskVersion: created.instance.version,
        lastEditIsLate: false,
      });
      expect(start.lastEditedAt).toEqual(expect.any(String));
      const after = await readStoredSubmission(created.id);
      expect(after).toEqual({
        ...initial,
        content,
        __v: start.version,
        contentRevision: start.contentRevision,
        lastEditedAt: new Date(start.lastEditedAt!),
        lastEditIsLate: false,
        updatedAt: after?.updatedAt,
      });
      if (content === note) {
        const identical = await student
          .patch(submissionUrl(start.id))
          .send({
            ...editVersions(start),
            content: { language: note.language, codeText: note.codeText },
          })
          .expect(200);
        expect(identical.body).toEqual(start);
        expect(await readStoredSubmission(start.id)).toEqual(after);
      }
    }
    await checkUnchanged(start);
    const restored = await readStoredSubmission(created.id);
    expectVersionConflict(await edit(created, original));
    expectVersionConflict(await edit(created, changed));
    expect(await readStoredSubmission(created.id)).toEqual(restored);
    expect(await readStoredParent(created.instance.id)).toEqual(parent);
    await noReviewRecords(created.id);
  });

  it('keeps a missing optional note absent on an equivalent empty-note edit', async () => {
    const created = await submit(await publish(), {
      ...original,
      submissionNote: '',
    });
    expect(
      await writeFirstFactsFixture(created.id, {
        $unset: { 'content.submissionNote': '' },
      }),
    ).toMatchObject({ modifiedCount: 1 });
    const before = await readStoredSubmission(created.id);
    const start = await detail(student, created.id);
    expect(start.content.submissionNote).toBe('');
    const same = await edit(start, start.content).expect(200);
    expect(same.body).toEqual(start);
    expect(await readStoredSubmission(created.id)).toEqual(before);
    await noReviewRecords(created.id);
  });

  it('projects independent template, classroom, submission and content versions on each authorized response', async () => {
    const published = await publish();
    const updated = await teacher
      .patch(instanceUrl(published.id))
      .send({ allowLate: false, expectedVersion: published.version })
      .expect(200);
    const instance = updated.body as Published;
    const source = await teacher
      .get('/api/learning-tasks/tasks/' + published.taskId)
      .expect(200);
    expect(source.body).toMatchObject({ version: 0 });
    expect(instance.version).toBe(1);
    const created = await submit(instance);
    const baseline = await edit(created).expect(200);
    const edited = await edit(baseline.body as Detail, original).expect(200);
    expect(edited.body).toMatchObject({ version: 2, contentRevision: 2 });
    expect(
      await writeFirstFactsFixture(created.id, { $set: { __v: 7 } }),
    ).toMatchObject({ modifiedCount: 1 });
    const before = await readStoredSubmission(created.id);
    const path = submissionUrl(created.id);
    const list =
      '/api/learning-tasks/tasks/' + published.taskId + '/submissions';
    for (const agent of [teacher, student]) {
      const one = await agent.get(path).expect(200);
      const combined = await agent.get(path + '/with-feedback').expect(200);
      const page = await agent
        .get(agent === student ? list + '/mine' : list)
        .expect(200);
      const items =
        agent === student
          ? (page.body as Receipt[])
          : (page.body as { items: Receipt[] }).items;
      expect(items).toMatchObject([
        { id: created.id, version: 7, contentRevision: 2 },
      ]);
      expect(one.body).toMatchObject({
        id: created.id,
        version: 7,
        classroomTaskVersion: 1,
        contentRevision: 2,
      });
      expect(combined.body).toEqual({
        detail: one.body as Detail,
        feedback: [],
      });
      for (const response of [one, combined, page]) {
        expect(response.text).not.toMatch(
          /"(__v|coordinationSeq|taskSnapshot|aiContextRefs)":/,
        );
      }
    }
    const start = await detail(student, created.id);
    expect(await readStoredSubmission(created.id)).toEqual(before);
    const saved = await edit(start).expect(200);
    expect(saved.body).toMatchObject({
      content: changed,
      version: 8,
      contentRevision: 3,
      classroomTaskVersion: 1,
    });
    expect(saved.text).not.toMatch(
      /"(__v|coordinationSeq|taskSnapshot|aiContextRefs)":/,
    );
    expect(await readStoredSubmission(created.id)).toMatchObject({
      __v: 8,
      contentRevision: 3,
    });
    await giveFeedback(saved.body as Detail).expect(201);
    expect(await readStoredSubmission(created.id)).toMatchObject({
      __v: 9,
      contentRevision: 3,
    });
    expect(await detail(student, created.id)).toMatchObject({
      version: 9,
      contentRevision: 3,
      classroomTaskVersion: 1,
    });
  });

  it('keeps submissions editable until an explicit review request', async () => {
    const created = await submit(await publish());
    await edit(created).expect(200);
    await noReviewRecords(created.id);
  });

  it('rejects non-owner and teacher writes and invalid DTOs without changing any content', async () => {
    const created = await submit(await publish());
    const before = await raw(created.id);
    await edit(created, changed, teacher).expect(403);
    await edit(created, changed, otherStudent).expect(403);
    const versions = editVersions(created);
    const path = submissionUrl(created.id);
    const valid = { ...versions, content: changed };
    await request(app.getHttpServer()).patch(path).send(valid).expect(401);
    const switched = await student
      .patch(path)
      .set('X-Expected-User-Id', userIds[2].toHexString())
      .send(valid)
      .expect(409);
    expect(switched.body).toMatchObject({ code: 'PAGE_ACCOUNT_MISMATCH' });
    await student
      .patch(path)
      .query(versions)
      .send({ content: changed })
      .expect(400);
    for (const key of ['expectedVersion', 'expectedClassroomTaskVersion']) {
      for (const value of [
        undefined,
        null,
        '0',
        [],
        {},
        false,
        true,
        -1,
        0.5,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        const bad = await student
          .patch(path)
          .send({ ...valid, [key]: value })
          .expect(400);
        expect(bad.body).toHaveProperty(
          'message',
          expect.stringContaining(key),
        );
      }
      expectVersionConflict(
        await student
          .patch(path)
          .send({ ...valid, [key]: Number.MAX_SAFE_INTEGER }),
      );
    }
    const legacy = {
      expectedRevision: created.contentRevision,
      content: changed,
    };
    const invalid = [
      { content: changed },
      legacy,
      { ...versions, ...legacy },
      { ...versions },
      { ...versions, content: null },
      { ...versions, content: {} },
      { ...versions, content: { ...changed, submissionNote: null } },
      {
        ...versions,
        content: { ...changed, submissionNote: '😀'.repeat(20001) },
      },
      { ...versions, content: { ...changed, language: 1 } },
      { ...versions, content: { ...changed, codeText: null } },
      { ...versions, content: { ...changed, codeText: '' } },
      { ...versions, content: { ...changed, language: '' } },
      ...[
        '__v',
        'version',
        'classroomTaskVersion',
        'coordinationSeq',
        'expectedTaskVersion',
        'updatedAt',
        'studentId',
        'taskId',
        'classroomTaskId',
        'attemptNo',
        'submittedAt',
        'contentRevision',
        'revision',
        'reviewStartedAt',
        'lastEditedAt',
        'lastEditIsLate',
        'status',
        'isLate',
        'lateBySeconds',
        'createdAt',
        'meta',
      ].map((key) => ({
        ...versions,
        content: changed,
        [key]: key === 'meta' ? {} : 1,
      })),
      {
        ...versions,
        content: { ...changed, studentId: userIds[1].toString() },
      },
    ];
    for (const payload of invalid) {
      await student.patch(submissionUrl(created.id)).send(payload).expect(400);
      expect(await raw(created.id)).toEqual(before);
      await noReviewRecords(created.id);
    }
    const unicode = { ...changed, submissionNote: '😀'.repeat(20000) };
    expect(
      ((await edit(created, unicode).expect(200)).body as Detail).content,
    ).toEqual(unicode);
  });

  it('rejects empty code or language before creating a first attempt', async () => {
    const published = await publish();
    const readOwnedCounts = async () => {
      const owned = await submissions
        .find({ studentId: { $in: userIds } })
        .select('_id')
        .lean()
        .exec();
      return {
        submissions: owned.length,
        jobs: await jobs.countDocuments({ studentId: { $in: userIds } }),
        feedback: await feedback.countDocuments({
          submissionId: { $in: owned.map((item) => item._id) },
        }),
      };
    };
    const before = await readOwnedCounts();
    for (const content of [
      { ...original, codeText: '' },
      { ...original, language: '' },
    ]) {
      await student
        .post(instanceUrl(published.id) + '/submissions')
        .send({ content, expectedClassroomTaskVersion: published.version })
        .expect(400);
      expect(await readOwnedCounts()).toEqual(before);
    }
    const content = { ...original, submissionNote: '' };
    const created = await submit(published, content);
    expect(created.attemptNo).toBe(1);
    expect(created.contentRevision).toBe(0);
    expect(created.content).toEqual(content);
    expect((await raw(created.id))?.content).toEqual(content);
    await noReviewRecords(created.id);
  });

  it('validates review DTOs and business tags before fixing the content', async () => {
    const created = await submit(await publish());
    const before = await raw(created.id);
    for (const value of [
      undefined,
      null,
      '0',
      -1,
      0.5,
      true,
      [],
      {},
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const expected = value === undefined ? {} : { expectedRevision: value };
      await teacher
        .post(submissionUrl(created.id) + '/feedback')
        .send({ ...reviewPayload, ...expected })
        .expect(400);
      await teacher
        .post(submissionUrl(created.id) + '/ai-feedback/request')
        .send(expected)
        .expect(400);
    }
    for (const field of ['expectedVersion', 'expectedClassroomTaskVersion']) {
      const extra = {
        expectedRevision: created.contentRevision,
        [field]: created.version,
      };
      await teacher
        .post(submissionUrl(created.id) + '/feedback')
        .send({ ...reviewPayload, ...extra })
        .expect(400);
      await student
        .post(submissionUrl(created.id) + '/ai-feedback/request')
        .send(extra)
        .expect(400);
    }
    await teacher
      .post(submissionUrl(created.id) + '/feedback')
      .send({
        ...reviewPayload,
        expectedRevision: created.contentRevision,
        tags: ['invalid-tag'],
      })
      .expect(400);
    await otherStudent
      .post(submissionUrl(created.id) + '/ai-feedback/request')
      .send({ expectedRevision: created.contentRevision })
      .expect(403);
    expect(await raw(created.id)).toEqual(before);
    await noReviewRecords(created.id);
  });

  function patchReview(start: FeedbackReceipt, changes: object) {
    return teacher
      .patch(submissionUrl(start.submissionId) + '/feedback/' + start.id)
      .send({ expectedVersion: start.version, ...changes });
  }

  const readFeedback = (submissionId: string) =>
    independentDatabase()
      .collection<StoredFeedback>(feedback.collection.name)
      .find({ submissionId: new Types.ObjectId(submissionId) }, readOptions())
      .sort({ _id: 1 })
      .toArray();

  it('rejects retired feedback fields before admission and before any partial update', async () => {
    const created = await submit(await publish());
    const url = submissionUrl(created.id) + '/feedback';
    const before = await readStoredSubmission(created.id);
    expect(before).not.toHaveProperty('reviewStartedAt');
    const retiredFieldError = 'property type should not exist';
    for (const type of ['STYLE', null]) {
      const rejected = await teacher
        .post(url)
        .send({
          ...reviewPayload,
          expectedRevision: created.contentRevision,
          type,
        })
        .expect(400);
      expect(rejected.body).toHaveProperty('message', retiredFieldError);
    }
    for (const key of ['version', '__v', 'expected']) {
      const rejected = await teacher
        .post(url)
        .send({
          ...reviewPayload,
          expectedRevision: created.contentRevision,
          [key]: created.version,
        })
        .expect(400);
      expect(rejected.body).toHaveProperty(
        'message',
        'property ' + key + ' should not exist',
      );
    }
    expect(await readStoredSubmission(created.id)).toStrictEqual(before);
    await noReviewRecords(created.id);

    const first = await giveFeedback(created).expect(201);
    const [stored] = await readFeedback(created.id);
    expect(first.body).toMatchObject({
      ...reviewPayload,
      id: stored._id.toHexString(),
      version: 0,
    });
    expect(first.body).not.toHaveProperty('type');
    expect(stored).not.toHaveProperty('type');
    const start = first.body as FeedbackReceipt;
    for (const input of [
      { type: 'BUG' },
      { type: null },
      { type: 'STYLE', message: 'Rejected change', scoreHint: 0 },
      { type: null, severity: 'INFO' },
    ]) {
      const rejected = await patchReview(start, input).expect(400);
      expect(rejected.body).toHaveProperty('message', retiredFieldError);
    }
    const empty = await patchReview(start, {}).expect(400);
    expect(empty.body).toHaveProperty(
      'message',
      'At least one feedback field is required',
    );
    expect(await readFeedback(created.id)).toStrictEqual([stored]);
  });

  it('keeps distinct teacher messages verbatim within one severity', async () => {
    const created = await submit(await publish());
    const messages = [
      'Ready!',
      'ready!',
      'ready',
      ' ready',
      'a b',
      'a  b',
      'a\nb',
      'a\r\nb',
    ];
    for (const message of messages) {
      const receipt = await giveFeedback(created, {
        ...reviewPayload,
        message,
      }).expect(201);
      expect(receipt.body).toHaveProperty('message', message);
    }
    const saved = await readFeedback(created.id);
    expect(saved.map((row) => row.message).sort()).toEqual(messages.sort());
  });

  it.each([true, false])(
    'resolves concurrent teacher POST requests on the same key (same payload %s)',
    async (same) => {
      const created = await submit(await publish());
      const second = same
        ? reviewPayload
        : { ...reviewPayload, suggestion: 'Alternative', scoreHint: 0 };
      const [a, b] = await runConcurrentOperations([
        () => giveFeedback(created),
        () => giveFeedback(created, second),
      ]);
      const records = await readFeedback(created.id);
      expect(records).toHaveLength(1);
      const [stored] = records;
      const winner = a.status === 201 ? a : b;
      const other = winner === a ? b : a;
      const payload = winner === a ? reviewPayload : second;
      expect(winner.status).toBe(201);
      expect(stored).toMatchObject({
        ...payload,
        createdBy: userIds[0],
        __v: 0,
      });
      expect(stored).not.toHaveProperty('type');
      expect(winner.body).toEqual({
        ...payload,
        version: 0,
        id: stored._id.toHexString(),
        submissionId: created.id,
        createdBy: userIds[0].toHexString(),
        createdAt: stored.createdAt.toISOString(),
        updatedAt: stored.updatedAt.toISOString(),
      });
      if (same) {
        expect(other.status).toBe(201);
        expect(other.body).toEqual(winner.body);
      } else {
        expect(other.status).toBe(409);
        expect(other.body).toMatchObject({
          message: '已有反馈与本次内容不同，请核对反馈列表后再继续。',
        });
        expect(other.body).not.toHaveProperty('code');
      }
      const pinned = await readStoredSubmission(created.id);
      expect(pinned?.reviewStartedAt).toBeInstanceOf(Date);
      expect(pinned?.contentRevision).toBe(created.contentRevision);
      const list = await teacher
        .get(submissionUrl(created.id) + '/feedback')
        .expect(200);
      expect(list.body).toEqual([winner.body]);
    },
  );

  it('allows only one of two teacher edits to move to the same key', async () => {
    const created = await submit(await publish());
    const starts: FeedbackReceipt[] = [];
    for (const message of ['First', 'Second']) {
      const start = await giveFeedback(created, {
        ...reviewPayload,
        message,
      }).expect(201);
      starts.push(start.body as FeedbackReceipt);
    }
    const before = await readFeedback(created.id);
    expect(before).toHaveLength(2);
    const update = (row: StoredFeedback) => {
      const start = starts.find(({ id }) => row._id.equals(id));
      if (!start) throw new Error('Missing teacher feedback receipt');
      return patchReview(start, {
        message: 'Shared',
        suggestion: start.message,
      });
    };
    const responses = await runConcurrentOperations([
      () => update(before[0]),
      () => update(before[1]),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const after = await readFeedback(created.id);
    expect(after).toHaveLength(2);
    for (const [i, result] of responses.entries()) {
      const originalRow = before[i];
      if (result.status === 409) {
        expect(result.body).toMatchObject({
          message:
            '该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。',
        });
        expect(result.body).not.toHaveProperty('code');
        expect(after[i]).toStrictEqual(originalRow);
      } else {
        const changes = {
          message: 'Shared',
          suggestion: originalRow.message,
        };
        expect(result.body).toMatchObject({
          ...changes,
          id: originalRow._id.toHexString(),
          version: 1,
          updatedAt: after[i].updatedAt.toISOString(),
        });
        expect(after[i]).toStrictEqual({
          ...originalRow,
          ...changes,
          __v: 1,
          updatedAt: after[i].updatedAt,
        });
      }
    }
  });

  describe('teacher feedback tags', () => {
    const checkTags = async (
      submissionId: string,
      response: request.Response,
      tags: string[],
    ) => {
      const records = await readFeedback(submissionId);
      expect(records).toHaveLength(1);
      const [stored] = records;
      expect(stored).not.toHaveProperty('type');
      expect(response.body).not.toHaveProperty('type');
      expect(stored).toMatchObject({
        source: FeedbackSource.Teacher,
        createdBy: userIds[0],
        submissionId: new Types.ObjectId(submissionId),
        tags,
      });
      const id = stored._id.toHexString();
      expect(response.body).toMatchObject({
        id,
        version: stored.__v,
        submissionId,
        source: FeedbackSource.Teacher,
        createdBy: userIds[0].toHexString(),
        severity: stored.severity,
        message: stored.message,
        suggestion: stored.suggestion,
        scoreHint: stored.scoreHint,
        createdAt: stored.createdAt.toISOString(),
        tags,
        updatedAt: stored.updatedAt.toISOString(),
      });
      const list = await student
        .get(submissionUrl(submissionId) + '/feedback')
        .expect(200);
      expect(list.body).toEqual([response.body]);
      return id;
    };

    it.each([
      { initial: {}, retry: { tags: [] } },
      { initial: { tags: [] }, retry: {} },
      { initial: { tags: null }, retry: {} },
      { initial: { tags: ['', '  '] }, retry: { tags: [] } },
    ])(
      'stores $initial as empty and reconciles $retry on the same key',
      async ({ initial, retry }) => {
        const created = await submit(await publish());
        const url = submissionUrl(created.id) + '/feedback';
        const { source, severity, message, scoreHint, suggestion } =
          reviewPayload;
        const payload = {
          source,
          severity,
          message,
          scoreHint,
          suggestion,
          expectedRevision: created.contentRevision,
        };
        const first = await teacher
          .post(url)
          .send({ ...payload, ...initial })
          .expect(201);
        await checkTags(created.id, first, []);
        const before = await readFeedback(created.id);
        const repeated = await teacher
          .post(url)
          .send({ ...payload, ...retry })
          .expect(201);
        expect(repeated.body).toEqual(first.body);
        expect(await readFeedback(created.id)).toEqual(before);
        const conflict = await teacher
          .post(url)
          .send({ ...payload, tags: ['naming'] })
          .expect(409);
        expect(conflict.body).toMatchObject({
          message: '已有反馈与本次内容不同，请核对反馈列表后再继续。',
        });
        expect(conflict.body).not.toHaveProperty('code');
        expect(await readFeedback(created.id)).toEqual(before);
      },
    );

    it.each([
      {},
      { tags: [] },
      { tags: ['naming'] },
      { tags: ['naming', 'style'] },
      { tags: [' Naming ', 'naming'] },
    ])(
      'stores INFO without tags and reconciles different valid labels (%#)',
      async (initial) => {
        const created = await submit(await publish());
        const url = submissionUrl(created.id) + '/feedback';
        const { source, message, suggestion, scoreHint } = reviewPayload;
        const payload = {
          source,
          message,
          suggestion,
          scoreHint,
          severity: FeedbackSeverity.Info,
          expectedRevision: created.contentRevision,
        };
        const first = await teacher
          .post(url)
          .send({ ...payload, ...initial })
          .expect(201);
        expect(first.body).toMatchObject({
          ...reviewPayload,
          severity: FeedbackSeverity.Info,
          tags: [],
        });
        await checkTags(created.id, first, []);
        const before = await readFeedback(created.id);
        const repeated = await teacher
          .post(url)
          .send({ ...payload, tags: ['correctness'] })
          .expect(201);
        expect(repeated.body).toEqual(first.body);
        await teacher
          .post(url)
          .send({ ...payload, scoreHint: 0 })
          .expect(409);
        expect(await readFeedback(created.id)).toEqual(before);
      },
    );

    it('retains problem tags across WARN and ERROR but clears them on every explicit INFO edit', async () => {
      const created = await submit(await publish());
      const first = await giveFeedback(created, {
        ...reviewPayload,
        severity: FeedbackSeverity.Error,
        tags: [' Naming ', 'naming'],
      }).expect(201);
      expect(first.body).toMatchObject({ severity: FeedbackSeverity.Error });
      const id = await checkTags(created.id, first, ['naming']);
      let start = first.body as FeedbackReceipt;
      expect(start.version).toBe(0);
      const retry = await giveFeedback(created, {
        ...reviewPayload,
        severity: FeedbackSeverity.Error,
      }).expect(201);
      expect(retry.body).toEqual(first.body);
      await giveFeedback(created, {
        ...reviewPayload,
        severity: FeedbackSeverity.Error,
        tags: [],
      }).expect(409);
      const { Info: info, Warn: warn, Error: error } = FeedbackSeverity;
      const patch = async (
        input: object,
        severity: FeedbackSeverity,
        tags: string[],
        advances = true,
      ) => {
        const edited = await patchReview(start, input).expect(200);
        expect(edited.body).toHaveProperty(
          'version',
          start.version + Number(advances),
        );
        if (!advances) expect(edited.body).toEqual(start);
        start = edited.body as FeedbackReceipt;
        expect(edited.body).toMatchObject({
          ...reviewPayload,
          id,
          severity,
          tags,
        });
        await checkTags(created.id, edited, tags);
      };
      await patch({ severity: warn }, warn, ['naming']);
      await patch({ severity: error }, error, ['naming']);
      await patch({ severity: info, tags: ['style'] }, info, []);
      await patch({ severity: info, tags: ['naming'] }, info, [], false);
      await patch({ tags: [] }, info, [], false);
      await patch({ tags: [' '] }, info, [], false);
      await patch({ severity: warn }, warn, []);
      await patch({ tags: ['style'] }, warn, ['style']);
      await patch({ severity: info }, info, []);
      await patch({ severity: error, tags: [' Naming '] }, error, ['naming']);
      for (const { tags, expected } of [
        { tags: [], expected: [] },
        { tags: [' STYLE ', 'naming', 'style'], expected: ['style', 'naming'] },
        { tags: [' ', '\t'], expected: [] },
      ]) {
        await patch({ tags }, error, expected);
      }
    });

    it('rejects problem labels on current INFO without partially applying other fields', async () => {
      const created = await submit(await publish());
      const first = await giveFeedback(created, {
        ...reviewPayload,
        severity: FeedbackSeverity.Info,
      }).expect(201);
      await checkTags(created.id, first, []);
      const before = await readFeedback(created.id);
      const start = first.body as FeedbackReceipt;
      const changes = {
        tags: ['style'],
        message: 'New message',
        suggestion: 'New suggestion',
        scoreHint: 0,
      };
      for (const input of [{ tags: changes.tags }, changes]) {
        const rejected = await patchReview(start, input).expect(400);
        expect(rejected.body).toHaveProperty(
          'message',
          '当前反馈为 INFO，不能添加问题标签。',
        );
        expect(rejected.body).not.toHaveProperty('code');
        expect(await readFeedback(created.id)).toStrictEqual(before);
      }
      await patchReview(start, { tags: ['other'] }).expect(400);
      expect(await readFeedback(created.id)).toEqual(before);
      await checkTags(created.id, first, []);
    });

    it('keeps both records intact when clearing tags and switching to INFO would collide', async () => {
      const created = await submit(await publish());
      const url = submissionUrl(created.id) + '/feedback';
      const first = await giveFeedback(created).expect(201);
      const id = await checkTags(created.id, first, ['naming']);
      const second = await giveFeedback(created, {
        ...reviewPayload,
        severity: FeedbackSeverity.Info,
      }).expect(201);
      expect(second.body).toMatchObject({
        severity: FeedbackSeverity.Info,
        tags: [],
      });
      const before = await readFeedback(created.id);
      expect(before).toHaveLength(2);
      const conflict = await teacher
        .patch(url + '/' + id)
        .send({
          expectedVersion: (first.body as FeedbackReceipt).version,
          severity: FeedbackSeverity.Info,
          suggestion: 'Unsaved',
        })
        .expect(409);
      expect(conflict.body).toMatchObject({
        message:
          '该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。',
      });
      expect(conflict.body).not.toHaveProperty('code');
      expect(await readFeedback(created.id)).toEqual(before);
      const list = await student.get(url).expect(200);
      expect(list.body).toHaveLength(2);
      expect(list.body).toEqual(
        expect.arrayContaining([first.body, second.body]),
      );
    });

    it.each([
      { post: FeedbackSeverity.Warn, patch: FeedbackSeverity.Error },
      { post: FeedbackSeverity.Info, patch: FeedbackSeverity.Info },
    ])(
      'rejects invalid labels and structures before $post review and without partial $patch edits',
      async ({ post, patch }) => {
        const unreviewed = await submit(await publish());
        const before = await readStoredSubmission(unreviewed.id);
        expect(before).toMatchObject({
          contentRevision: unreviewed.contentRevision,
        });
        expect(before).not.toHaveProperty('reviewStartedAt');
        const edited = await submit(await publish());
        const first = await giveFeedback(edited).expect(201);
        const id = await checkTags(edited.id, first, ['naming']);
        const target = submissionUrl(edited.id) + '/feedback/' + id;
        const originalFeedback = await readFeedback(edited.id);
        const invalid = 'Invalid tag(s), please select from predefined tags';
        for (const { tags, reason } of [
          { tags: ['other'], reason: invalid },
          { tags: [' OtHeR '], reason: invalid },
          { tags: ['unknown'], reason: invalid },
          { tags: ['naming', 'other'], reason: invalid },
          { tags: 'naming', reason: /tags must be an array/ },
          {
            tags: ['naming', 1],
            reason: /each value in tags must be a string/,
          },
          { tags: null, reason: /tags must be an array/ },
        ]) {
          const checkError = (response: request.Response) =>
            expect(response.body).toHaveProperty(
              'message',
              typeof reason === 'string'
                ? reason
                : expect.stringMatching(reason),
            );
          if (tags !== null) {
            const rejected = await teacher
              .post(submissionUrl(unreviewed.id) + '/feedback')
              .send({
                ...reviewPayload,
                expectedRevision: unreviewed.contentRevision,
                severity: post,
                tags,
              })
              .expect(400);
            checkError(rejected);
            expect(await readStoredSubmission(unreviewed.id)).toEqual(before);
            await noReviewRecords(unreviewed.id);
          }
          const rejected = await teacher
            .patch(target)
            .send({
              expectedVersion: (first.body as FeedbackReceipt).version,
              message: 'Changed message',
              suggestion: 'Changed suggestion',
              severity: patch,
              scoreHint: 0,
              tags,
            })
            .expect(400);
          checkError(rejected);
          expect(await readFeedback(edited.id)).toEqual(originalFeedback);
        }
      },
    );
  });

  it('uses current deadlines and preserves first submission lateness when a later edit is allowed', async () => {
    const published = await publish();
    const created = await submit(published);
    const before = await raw(created.id);
    const overdueAt = new Date(Date.now() - 60000).toISOString();
    const restricted = await teacher
      .patch(instanceUrl(published.id))
      .send({
        expectedVersion: published.version,
        dueAt: overdueAt,
        allowLate: false,
      })
      .expect(200);
    await edit(created).expect(403);
    expect((await detail(student, created.id)).editing.reason).toBe(
      'DEADLINE_PASSED',
    );
    expect(await raw(created.id)).toEqual(before);
    await teacher
      .patch(instanceUrl(published.id))
      .send({
        expectedVersion: (restricted.body as Published).version,
        dueAt: overdueAt,
        allowLate: true,
      })
      .expect(200);
    expectVersionConflict(await edit(created));
    expect(await raw(created.id)).toEqual(before);
    const eligible = await detail(student, created.id);
    const saved = (await edit(eligible).expect(200)).body as Detail;
    expect(saved.lastEditIsLate).toBe(true);
    expect(Date.parse(saved.lastEditedAt!)).toBeGreaterThan(
      Date.parse(created.submittedAt),
    );
    expect(saved.isLate).toBe(false);
    expect(saved.lateBySeconds).toBe(0);
    expect((await raw(created.id))?.submittedAt).toEqual(before?.submittedAt);
  });

  it.each([
    { offsetMs: 0, allowLate: false, status: 200, lastEditIsLate: false },
    { offsetMs: 1, allowLate: true, status: 200, lastEditIsLate: true },
    { offsetMs: 1, allowLate: false, status: 403, lastEditIsLate: null },
  ])(
    'returns $status for PATCH at deadline + $offsetMs ms with allowLate=$allowLate',
    async ({ offsetMs, allowLate, status, lastEditIsLate }) => {
      const instance = await publish();
      const dueAt = new Date(Date.now() + 60_000);
      const configured = await teacher
        .patch(instanceUrl(instance.id))
        .send({ expectedVersion: instance.version, dueAt, allowLate })
        .expect(200);
      const created = await submit(configured.body as Published);
      const before = await readStoredSubmission(created.id);
      if (!before) throw new Error('Missing deadline fixture');
      const admittedAt = new Date(dueAt.getTime() + offsetMs);
      freezeSubmissionClock(admittedAt.getTime());
      try {
        const response = await edit(created).expect(status);
        const stored = await readStoredSubmission(created.id);
        if (status === 403) {
          expect(await detail(student, created.id)).toMatchObject({
            editing: { canEdit: false, reason: 'DEADLINE_PASSED' },
          });
          expect(stored).toEqual(before);
        } else {
          const facts = {
            content: changed,
            contentRevision: 1,
            lastEditIsLate,
            isLate: false,
            lateBySeconds: 0,
          };
          expect(response.body).toMatchObject({
            ...facts,
            version: 1,
            classroomTaskVersion: created.instance.version,
            lastEditedAt: admittedAt.toISOString(),
            submittedAt: created.submittedAt,
          });
          expect(stored).toMatchObject({
            ...facts,
            __v: 1,
            lastEditedAt: admittedAt,
            submittedAt: before.submittedAt,
          });
        }
        await noReviewRecords(created.id);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each(['POST', 'PATCH'] as const)(
    'stops dispatching %s receipt reads at the transaction deadline',
    async (method) => {
      const target = await publish();
      const existing = method === 'PATCH' ? await submit(target) : undefined;
      const classroomTaskId = new Types.ObjectId(target.id);
      const beforeInstance = await readStoredParent(target.id);
      expect(beforeInstance).not.toBeNull();
      if (existing) expect(beforeInstance?.coordinationSeq).toBe(1);
      else expect(beforeInstance).not.toHaveProperty('coordinationSeq');
      const beforeSubmission =
        existing && (await readStoredSubmission(existing.id));
      const scope = { classroomTaskId, studentId: userIds[1] };
      const findReads = { before: [] as string[], after: [] as string[] };
      const readSignals: AbortSignal[] = [];
      const readBudgets: number[] = [];
      let deadlineTimer: (() => void) | undefined;
      let expireWriteDeadline: (() => void) | undefined;
      let expired = false;
      let signalsAborted = 0;
      let inFlight = 0;
      let writes = 0;
      let commitSpy: jest.SpyInstance | undefined;

      // Fire this request's real deadline callback at the selected database
      // event. Native I/O, request timeouts and the driver's timers stay live.
      const schedule = globalThis.setTimeout;
      const timerSpy = jest
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(
          (callback: () => void, delay, ...args: unknown[]) => {
            if (
              delay === 10000 &&
              new Error().stack?.includes('withMongoOperationDeadline')
            ) {
              deadlineTimer = callback;
            }
            return schedule(callback, delay, ...args);
          },
        );
      const markTentativeWrite = (session: unknown) => {
        if (!deadlineTimer || !(session instanceof mongo.ClientSession)) {
          throw new Error('Missing scoped submission write deadline');
        }
        expireWriteDeadline = deadlineTimer;
        commitSpy ??= jest.spyOn(session, 'commitTransaction');
      };
      const writeCollection: Pick<mongo.Collection, 'insertOne'> & {
        findOneAndUpdate(
          filter: mongo.Filter<mongo.Document>,
          update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
          options?: mongo.FindOneAndUpdateOptions,
        ): Promise<mongo.Document | null>;
      } = transactionSubmissions.collection;
      const insert = writeCollection.insertOne.bind(
        writeCollection,
      ) as typeof writeCollection.insertOne;
      const updateOne = writeCollection.findOneAndUpdate.bind(
        writeCollection,
      ) as typeof writeCollection.findOneAndUpdate;
      const insertSpy = jest
        .spyOn(writeCollection, 'insertOne')
        .mockImplementation(async (document, options) => {
          const scoped =
            method === 'POST' && matchesId(document.classroomTaskId, target.id);
          if (scoped) writes += 1;
          const result = await insert(document, options);
          if (scoped) markTentativeWrite(options?.session);
          return result;
        });
      const updateSpy = jest
        .spyOn(writeCollection, 'findOneAndUpdate')
        .mockImplementation(async (filter, update, options) => {
          const scoped =
            method === 'PATCH' &&
            !!existing &&
            matchesId(filter._id, existing.id) &&
            !Array.isArray(update) &&
            update.$inc?.contentRevision === 1;
          if (scoped) writes += 1;
          const result = await updateOne(filter, update, options);
          if (scoped && result) markTentativeWrite(options?.session);
          return result;
        });

      const expire = () => {
        const abort = expireWriteDeadline;
        if (expired || !abort) return;
        expired = true;
        abort();
      };
      const clients = [
        submissions.db.getClient(),
        transactionSubmissions.db.getClient(),
      ];
      const watchCommand = ({
        commandName,
        command,
      }: mongo.CommandStartedEvent) => {
        const collection: unknown = command.find;
        if (
          commandName !== 'find' ||
          !expireWriteDeadline ||
          typeof collection !== 'string'
        )
          return;
        (expired ? findReads.after : findReads.before).push(collection);
        if (method === 'POST' && collection === feedback.collection.name)
          expire();
      };
      const execute = Object.getOwnPropertyDescriptor(Query.prototype, 'exec')
        ?.value as (this: Query<unknown, unknown>) => Promise<unknown>;
      const readSpy = jest
        .spyOn(Query.prototype, 'exec')
        .mockImplementation(async function (this: Query<unknown, unknown>) {
          if (!expireWriteDeadline)
            return Reflect.apply<Query<unknown, unknown>, [], Promise<unknown>>(
              execute,
              this,
              [],
            );
          const { signal, maxTimeMS } = this.getOptions() as {
            signal?: unknown;
            maxTimeMS?: unknown;
          };
          const onAbort = () => {
            signalsAborted += 1;
          };
          if (signal instanceof AbortSignal) {
            readSignals.push(signal);
            signal.addEventListener('abort', onAbort);
          }
          if (typeof maxTimeMS === 'number') readBudgets.push(maxTimeMS);
          inFlight += 1;
          try {
            const result: unknown = await Reflect.apply(execute, this, []);
            if (
              method === 'PATCH' &&
              this.model.modelName === ClassroomTask.name
            )
              expire();
            return result;
          } finally {
            if (signal instanceof AbortSignal)
              signal.removeEventListener('abort', onAbort);
            inFlight -= 1;
          }
        });
      for (const client of clients) client.on('commandStarted', watchCommand);
      const pending = (
        existing
          ? edit(existing)
          : student.post(instanceUrl(target.id) + '/submissions').send({
              content: original,
              expectedClassroomTaskVersion: target.version,
            })
      )
        .timeout({ response: 15000, deadline: 20000 })
        .then((response) => response);
      try {
        const response = await pending;
        const afterInstance = await readStoredParent(target.id);
        const afterSubmissions = await storedSubmissions()
          .find(scope, readOptions())
          .toArray();
        console.info('Submission receipt transaction deadline', {
          method,
          http: response.status,
          readsBefore: findReads.before,
          readsAfter: findReads.after,
          signalsAborted,
          writes,
          commits: commitSpy?.mock.calls.length,
          inFlight,
          submissionCount: afterSubmissions.length,
          parentVersionBefore: beforeInstance?.__v,
          parentVersionAfter: afterInstance?.__v,
          parentCoordinationBefore: beforeInstance?.coordinationSeq,
          parentCoordinationAfter: afterInstance?.coordinationSeq,
        });
        expectPersistedDataError(response);
        expect(expired).toBe(true);
        expect(writes).toBe(1);
        expect(commitSpy).toHaveBeenCalledTimes(0);
        expect(inFlight).toBe(0);
        expect(afterInstance).toEqual(beforeInstance);
        expect(afterSubmissions).toEqual(existing ? [beforeSubmission] : []);
        expect(findReads.after).toEqual([]);
        expect(findReads.before).toContain(
          method === 'POST'
            ? feedback.collection.name
            : instances.collection.name,
        );
        expect(readSignals).toHaveLength(findReads.before.length);
        expect(readBudgets).toHaveLength(findReads.before.length);
        expect(new Set(readSignals).size).toBe(1);
        expect(readSignals[0]?.aborted).toBe(true);
        expect(
          readBudgets.every((budget) => budget > 0 && budget <= 10000),
        ).toBe(true);
        if (method === 'POST') expect(signalsAborted).toBe(1);
      } finally {
        await Promise.allSettled([pending]);
        for (const client of clients)
          client.off('commandStarted', watchCommand);
        readSpy.mockRestore();
        updateSpy.mockRestore();
        insertSpy.mockRestore();
        commitSpy?.mockRestore();
        timerSpy.mockRestore();
      }
    },
  );

  it('reports current editing eligibility when a first submission was accepted before the cutoff', async () => {
    const target = await publish();
    const admittedAt = Date.now();
    const dueAt = admittedAt + 5_000;
    const eligibilityAt = dueAt + 1_000;
    const configured = await teacher
      .patch(instanceUrl(target.id))
      .send({
        expectedVersion: target.version,
        dueAt: new Date(dueAt),
        allowLate: false,
      })
      .expect(200);

    const scope = {
      classroomTaskId: new Types.ObjectId(target.id),
      studentId: userIds[1],
    };
    const collection: Pick<mongo.Collection, 'insertOne'> =
      transactionSubmissions.collection;
    const insert = collection.insertOne.bind(
      collection,
    ) as typeof collection.insertOne;
    const pause = requestPause('First submission inserted before receipt');
    let inserts = 0;
    const spy = jest
      .spyOn(collection, 'insertOne')
      .mockImplementation(async (document, options) => {
        const result = await insert(document, options);
        if (matchesId(document.classroomTaskId, target.id) && ++inserts === 1) {
          expect(document.submittedAt).toEqual(new Date(admittedAt));
          await pause.hold();
        }
        return result;
      });
    freezeSubmissionClock(admittedAt);
    const pending = student
      .post(instanceUrl(target.id) + '/submissions')
      .send({
        content: original,
        expectedClassroomTaskVersion: (configured.body as Published).version,
      })
      .then((response) => response);
    try {
      await pause.wait(pending);
      expect(
        await storedSubmissions().countDocuments(scope, readOptions()),
      ).toBe(0);
      jest.setSystemTime(eligibilityAt);
      pause.release();
      const response = await pending;
      expect(response.status).toBe(201);
      const receipt = response.body as Receipt;
      const current = await detail(student, receipt.id);
      const stored = await storedSubmissions()
        .find(scope, readOptions())
        .toArray();
      const editing = { canEdit: false, reason: 'DEADLINE_PASSED' };
      const firstFacts = {
        submittedAt: new Date(admittedAt),
        content: original,
        attemptNo: 1,
        contentRevision: 0,
        isLate: false,
        lateBySeconds: 0,
      };
      console.info('First submission eligibility after cutoff', {
        admittedAt: new Date(admittedAt).toISOString(),
        dueAt: new Date(dueAt).toISOString(),
        eligibilityAt: new Date(eligibilityAt).toISOString(),
        httpStatus: response.status,
        receiptEditing: receipt.editing,
        getEditing: current.editing,
        inserts,
        storedCount: stored.length,
        storedRevision: stored[0]?.contentRevision,
        storedSubmittedAt: stored[0]?.submittedAt,
        storedIsLate: stored[0]?.isLate,
        storedLateBySeconds: stored[0]?.lateBySeconds,
      });
      expect(inserts).toBe(1);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        ...firstFacts,
        _id: new Types.ObjectId(receipt.id),
      });
      expect(stored[0]).not.toHaveProperty('lastEditedAt');
      expect(stored[0]).not.toHaveProperty('lastEditIsLate');
      expect(current.editing).toMatchObject(editing);
      expect(receipt).toMatchObject({
        ...firstFacts,
        submittedAt: firstFacts.submittedAt.toISOString(),
        editing: current.editing,
      });
    } finally {
      pause.release();
      await Promise.allSettled([pending]);
      spy.mockRestore();
      jest.useRealTimers();
    }
  });

  it.each(['cutoff', 'teacher setting', 'invalid setting'] as const)(
    'uses current PATCH receipt eligibility after a %s change',
    async (change) => {
      const target = await publish();
      const created = await submit(target);
      const before = await readStoredSubmission(created.id);
      if (!before) throw new Error('Submission fixture missing');
      const admittedAt = Date.now() + 1_000;
      const isLate = change !== 'cutoff';
      const dueAt = admittedAt + (isLate ? -1_000 : 5_000);
      const eligibilityAt = isLate ? admittedAt : dueAt + 1_000;
      const path = instanceUrl(target.id);
      const scope = {
        classroomTaskId: new Types.ObjectId(target.id),
        studentId: userIds[1],
      };
      const configured = await teacher
        .patch(path)
        .send({
          expectedVersion: target.version,
          dueAt: new Date(dueAt),
          allowLate: isLate,
        })
        .expect(200);

      const pause = requestPause(
        'Content saved before reading receipt settings',
      );
      let writeAttempts = 0;
      const watchWrite = (collection: {
        findOneAndUpdate(
          filter: mongo.Filter<mongo.Document>,
          update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
          options?: mongo.FindOneAndUpdateOptions,
        ): Promise<mongo.Document | null>;
      }) => {
        const write = collection.findOneAndUpdate.bind(
          collection,
        ) as typeof collection.findOneAndUpdate;
        return jest
          .spyOn(collection, 'findOneAndUpdate')
          .mockImplementation(async (...args) => {
            const [filter, update] = args;
            if (
              !matchesId(filter._id, created.id) ||
              Array.isArray(update) ||
              update.$inc?.contentRevision !== 1
            )
              return write(...args);
            writeAttempts += 1;
            const result = await write(...args);
            if (writeAttempts === 1) {
              expect(result).toMatchObject({
                content: changed,
                contentRevision: 1,
                lastEditedAt: new Date(admittedAt),
                lastEditIsLate: isLate,
              });
              await pause.hold();
            }
            return result;
          });
      };
      const spies = [
        watchWrite(submissions.collection),
        watchWrite(transactionSubmissions.collection),
      ];
      freezeSubmissionClock(admittedAt);
      const admitted = { ...created, instance: configured.body as Published };
      const pending = edit(admitted).then((response) => response);
      try {
        await pause.wait(pending);
        const beforeCommit =
          change === 'invalid setting'
            ? await readStoredSubmission(created.id)
            : undefined;
        jest.setSystemTime(eligibilityAt);
        if (change === 'teacher setting') {
          await teacher
            .patch(path)
            .send({
              expectedVersion: (configured.body as Published).version,
              allowLate: false,
            })
            .expect(200);
        }
        if (change === 'invalid setting') {
          const database = independentDatabase();
          const instanceId = new Types.ObjectId(target.id);
          const filter = {
            _id: instanceId,
            classroomId: new Types.ObjectId(classroom.id),
            'settings.allowLate': true,
          };
          expect(
            await database
              .collection(instances.collection.name)
              .updateOne(
                filter,
                { $set: { 'settings.allowLate': 'invalid receipt fixture' } },
                { timeoutMS: 5_000 },
              ),
          ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
        }
        pause.release();
        const response = await pending;
        const stored = await readStoredSubmission(created.id);
        const storedCount = await storedSubmissions().countDocuments(
          scope,
          readOptions(),
        );
        expect(writeAttempts).toBe(1);
        expect(storedCount).toBe(1);
        if (change === 'invalid setting') {
          console.info('Invalid receipt setting after PATCH admission', {
            admittedAt: new Date(admittedAt).toISOString(),
            eligibilityAt: new Date(eligibilityAt).toISOString(),
            httpStatus: response.status,
            writeAttempts,
            storedCount,
            revisionBeforeCommit: beforeCommit?.contentRevision,
            storedRevision: stored?.contentRevision,
          });
          expectPersistedDataError(response);
          expect(beforeCommit).toEqual(before);
          expect(stored).toEqual(before);
          return;
        }

        expect(response.status).toBe(200);
        const receipt = response.body as Detail;
        const current = await detail(student, created.id);
        const editing = { canEdit: false, reason: 'DEADLINE_PASSED' };
        console.info('Current PATCH receipt eligibility', {
          change,
          admittedAt: new Date(admittedAt).toISOString(),
          dueAt: new Date(dueAt).toISOString(),
          eligibilityAt: new Date(eligibilityAt).toISOString(),
          httpStatus: response.status,
          receiptEditing: receipt.editing,
          getEditing: current.editing,
          writeAttempts,
          storedCount,
          storedRevision: stored?.contentRevision,
          storedLastEditedAt: stored?.lastEditedAt,
          storedLastEditIsLate: stored?.lastEditIsLate,
        });
        expect(stored).toMatchObject({
          content: changed,
          contentRevision: 1,
          lastEditedAt: new Date(admittedAt),
          lastEditIsLate: isLate,
          submittedAt: before.submittedAt,
          isLate: before.isLate,
          lateBySeconds: before.lateBySeconds,
        });
        expect(current.editing).toMatchObject(editing);
        expect(receipt).toMatchObject({
          id: created.id,
          version: created.version + 1,
          classroomTaskVersion:
            (configured.body as Published).version +
            (change === 'teacher setting' ? 1 : 0),
          attemptNo: 1,
          content: changed,
          contentRevision: 1,
          lastEditedAt: new Date(admittedAt).toISOString(),
          lastEditIsLate: isLate,
          editing: current.editing,
        });
      } finally {
        pause.release();
        await Promise.allSettled([pending]);
        for (const spy of spies) spy.mockRestore();
        jest.useRealTimers();
      }
    },
  );

  it.each([false, true])(
    '60 rejects a stale instance when the deadline is extended across admission (allowLate: %s)',
    async (allowLate) => {
      const target = await publish();
      const created = await submit(target);
      const beforeCutoff = Date.now();
      const oldDueAt = new Date(beforeCutoff + 20_000);
      const newDueAt = new Date(beforeCutoff + 60_000);
      const afterOldCutoff = beforeCutoff + 30_000;
      const path = instanceUrl(target.id);
      const configured = await teacher
        .patch(path)
        .send({ expectedVersion: target.version, dueAt: oldDueAt, allowLate })
        .expect(200);

      const stored = independentDatabase().collection<Submission>(
        submissions.collection.name,
      );
      const read = () =>
        stored.findOne({ _id: new Types.ObjectId(created.id) }, readOptions());
      const before = await read();
      if (!before) throw new Error('60 submission fixture missing');
      const pause = requestPause('60 prior deadline read');
      const spy = holdNextRead(
        ClassroomTask.name,
        (query) =>
          Boolean(query.getOptions().session) &&
          matchesId(query.getFilter()._id, target.id),
        pause,
      );
      freezeSubmissionClock(beforeCutoff);
      const admitted = { ...created, instance: configured.body as Published };
      const pending = edit(admitted).then((response) => response);
      let response: request.Response;
      try {
        await pause.wait(pending);
        await teacher
          .patch(path)
          .send({
            expectedVersion: (configured.body as Published).version,
            dueAt: newDueAt,
            allowLate,
          })
          .expect(200);
        jest.setSystemTime(afterOldCutoff);
        pause.release();
        expectVersionConflict(await pending);
        expect(await read()).toEqual(before);
        const reopened = await detail(student, created.id);
        expect(reopened).toMatchObject({
          classroomTaskVersion: admitted.instance.version + 1,
          version: created.version,
          editing: { canEdit: true },
        });
        response = await edit(reopened);
      } finally {
        pause.release();
        await Promise.allSettled([pending]);
        spy.mockRestore();
        jest.useRealTimers();
      }

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        content: changed,
        contentRevision: 1,
        lastEditIsLate: false,
        lastEditedAt: new Date(afterOldCutoff).toISOString(),
      });
      expect(await read()).toMatchObject({
        content: changed,
        contentRevision: 1,
        lastEditIsLate: false,
        lastEditedAt: new Date(afterOldCutoff),
        submittedAt: before.submittedAt,
        isLate: before.isLate,
        lateBySeconds: before.lateBySeconds,
      });
    },
  );

  it.each([false, true])(
    '67 submission admission combines active membership with the same deadline view (eligible before removal: %s)',
    async (eligible) => {
      const target = await publish();
      const path = instanceUrl(target.id);
      const dueAt = new Date(Date.now() + (eligible ? 60_000 : -60_000));
      const configured = await teacher
        .patch(path)
        .send({ expectedVersion: target.version, dueAt, allowLate: false })
        .expect(200);
      const stored = independentDatabase().collection<Submission>(
        submissions.collection.name,
      );
      const read = () =>
        stored
          .find(
            {
              classroomTaskId: new Types.ObjectId(target.id),
              studentId: userIds[1],
            },
            readOptions(),
          )
          .toArray();
      expect(await read()).toEqual([]);
      const pause = requestPause('67 membership for classroom submit');
      const spy = holdNextRead(
        Enrollment.name,
        (query) =>
          matchesId(query.getFilter().userId, userIds[1].toHexString()) &&
          matchesId(query.getFilter().classroomId, classroom.id) &&
          Boolean(query.getOptions().session) === eligible,
        pause,
      );
      const pending = student
        .post(path + '/submissions')
        .send({
          content: original,
          expectedClassroomTaskVersion: (configured.body as Published).version,
        })
        .then((result) => result);
      let response: request.Response;
      try {
        await pause.wait(pending);
        await removeOwnerStudent();
        if (!eligible) {
          await teacher
            .patch(path)
            .send({
              expectedVersion: (configured.body as Published).version,
              dueAt: new Date(Date.now() + 60_000),
              allowLate: false,
            })
            .expect(200);
        }
        pause.release();
        response = await pending;
      } finally {
        pause.release();
        await Promise.allSettled([pending]);
        spy.mockRestore();
      }
      const prompt = await requestOwnerRejoin();
      await confirmOwnerRejoin(prompt);
      const after = await read();
      if (eligible) {
        expect(response.status).toBe(201);
        expect(response.body).toMatchObject({
          attemptNo: 1,
          isLate: false,
          content: original,
        });
        expect(after).toMatchObject([
          { attemptNo: 1, isLate: false, content: original },
        ]);
      } else {
        expect(response.status).toBe(403);
        expect(after).toEqual([]);
        const refreshed = await student.get(path).expect(200);
        expect(await submit(refreshed.body as Published)).toMatchObject({
          attemptNo: 1,
          isLate: false,
        });
      }
      console.info('67 classroom admission', {
        eligible,
        http: response.status,
        persistedAttempts: after.map((submission) => submission.attemptNo),
      });
    },
  );

  it.each([false, true])(
    '67 student AI admission uses one eligible classroom view (eligible before the switch: %s)',
    async (eligible) => {
      const target = await publish();
      const created = await submit(target);
      const submissionFilter = { _id: new Types.ObjectId(created.id) };
      const jobFilter = { submissionId: submissionFilter._id };
      const database = independentDatabase();
      const stored = database.collection<Submission>(
        submissions.collection.name,
      );
      const storedJobs = database.collection<AiFeedbackJob>(
        jobs.collection.name,
      );
      const before = await stored.findOne(submissionFilter, readOptions());
      if (!eligible) await removeOwnerStudent();
      const pause = requestPause('67 classroom task for student AI');
      const spy = holdNextRead(
        ClassroomTask.name,
        (query) => matchesId(query.getFilter()._id, target.id),
        pause,
      );
      const pending = askAi(created, student).then((result) => result);
      let response: request.Response;
      try {
        await pause.wait(pending);
        if (eligible) {
          await removeOwnerStudent();
        } else {
          await teacher
            .patch(instanceUrl(target.id) + '/status')
            .send({ status: 'CLOSED', expectedVersion: target.version })
            .expect(200);
          const prompt = await requestOwnerRejoin();
          await confirmOwnerRejoin(prompt);
        }
        pause.release();
        response = await pending;
      } finally {
        pause.release();
        await Promise.allSettled([pending]);
        spy.mockRestore();
      }
      if (eligible) {
        const prompt = await requestOwnerRejoin();
        await confirmOwnerRejoin(prompt);
      }
      const after = await stored.findOne(submissionFilter, readOptions());
      const foundJobs = await storedJobs
        .find(jobFilter, readOptions())
        .toArray();
      if (eligible) {
        expect(response.status).toBe(200);
        expect(after).toMatchObject({ contentRevision: 0, content: original });
        expect(after?.reviewStartedAt).toBeInstanceOf(Date);
        expect(foundJobs).toMatchObject([
          { ...jobFilter, studentId: userIds[1], status: 'PENDING' },
        ]);
        const retry = await askAi(created, student).expect(200);
        expect(retry.body).toEqual(response.body);
        expect(await storedJobs.countDocuments(jobFilter, readOptions())).toBe(
          1,
        );
      } else {
        expect(response.status).toBe(403);
        expect(after).toEqual(before);
        expect(foundJobs).toEqual([]);
      }
      console.info('67 student AI admission', {
        eligible,
        http: response.status,
        revision: after?.contentRevision,
        reviewStartedAt: after?.reviewStartedAt,
        jobs: foundJobs.length,
      });
    },
  );

  it.each([false, true])(
    'requires simultaneous save eligibility even if the membership changes during admission (initially active: %s)',
    async (initiallyActive) => {
      const published = await publish();
      const created = await submit(published);
      const instanceId = new Types.ObjectId(published.id);
      const submissionId = new Types.ObjectId(created.id);
      const readback = readbackConnection?.db;
      if (!readback) throw new Error('Missing guarded submission readback');
      const stored = readback.collection<Submission>(
        submissions.collection.name,
      );
      const read = () =>
        stored.findOne(
          { _id: submissionId },
          { readPreference: 'primary', signal: AbortSignal.timeout(5000) },
        );
      const before = await read();
      expect(before).toMatchObject({ content: original, contentRevision: 0 });
      if (!initiallyActive) await removeOwnerStudent();

      const reached = requestCheckpoint();
      const released = requestCheckpoint();
      let paused = false;
      const watchTaskRead = (model: Model<ClassroomTask>) => {
        const collection: {
          findOne(
            filter: mongo.Filter<mongo.Document>,
            options?: mongo.FindOptions,
          ): Promise<mongo.Document | null>;
        } = model.collection;
        const findOne = collection.findOne.bind(
          collection,
        ) as typeof collection.findOne;
        return jest
          .spyOn(collection, 'findOne')
          .mockImplementation(async (filter, options) => {
            const result = await findOne(filter, options);
            if (
              !paused &&
              filter._id instanceof Types.ObjectId &&
              instanceId.equals(filter._id)
            ) {
              paused = true;
              reached.resolve();
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  released.promise,
                  new Promise<never>((_, reject) => {
                    timer = setTimeout(
                      () =>
                        reject(new Error('Save admission release timed out')),
                      8000,
                    );
                  }),
                ]);
              } finally {
                clearTimeout(timer);
              }
            }
            return result;
          });
      };
      const transactionConnection = app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      );
      const spies = [
        watchTaskRead(instances),
        watchTaskRead(
          getClassroomTaskTransactionModel(transactionConnection, instances),
        ),
      ];
      const pending = edit(created, changed).then((result) => result);
      let response: request.Response;
      try {
        await waitForRequestCheckpoint(
          reached.promise,
          pending,
          'Save admission',
        );
        await teacher
          .patch(instanceUrl(published.id) + '/status')
          .send({ status: 'CLOSED', expectedVersion: published.version })
          .expect(200);
        if (!initiallyActive) {
          const prompt = await requestOwnerRejoin();
          await confirmOwnerRejoin(prompt);
        }
        released.resolve();
        response = await pending;
      } finally {
        released.resolve();
        await Promise.allSettled([pending]);
        for (const spy of spies) spy.mockRestore();
      }

      const after = await read();
      if (initiallyActive) {
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          content: changed,
          version: created.version + 1,
          classroomTaskVersion: published.version + 1,
          editing: { canEdit: false, reason: 'CLASSROOM_TASK_CLOSED' },
          contentRevision: 1,
          lastEditIsLate: false,
        });
        expect(after).toMatchObject({
          __v: created.version + 1,
          content: changed,
          contentRevision: 1,
          lastEditIsLate: false,
          submittedAt: before?.submittedAt,
        });
        expect(after?.lastEditedAt).toBeInstanceOf(Date);
        expect(after?.lastEditedAt?.toISOString()).toBe(
          (response.body as Detail).lastEditedAt,
        );
      } else {
        expect(response.status).toBe(403);
        expect(after).toEqual(before);
      }
      console.info('60 admission and independent readback', {
        initiallyActive,
        status: response.status,
        before: { content: before?.content, revision: before?.contentRevision },
        after: {
          content: after?.content,
          revision: after?.contentRevision,
          lastEditedAt: after?.lastEditedAt,
          lastEditIsLate: after?.lastEditIsLate,
        },
      });
    },
  );

  it('rejects removed memberships, closed tasks, archived classrooms and missing publication context without side effects', async () => {
    const published = await publish();
    const created = await submit(published);
    const before = await raw(created.id);
    await removeOwnerStudent();
    await edit(created).expect(403);
    expect(await raw(created.id)).toEqual(before);
    expect((await detail(student, created.id)).id).toBe(created.id);
    const prompt = await requestOwnerRejoin();
    await confirmOwnerRejoin(prompt);
    await teacher
      .patch(instanceUrl(published.id) + '/status')
      .send({ status: 'CLOSED', expectedVersion: published.version })
      .expect(200);
    await edit(created).expect(403);
    expect(await raw(created.id)).toEqual(before);
    const second = await submit(await publish());
    const secondBefore = await raw(second.id);
    const archived = await teacher
      .patch('/api/classrooms/' + classroom.id)
      .send({ expectedVersion: classroom.version, status: 'ARCHIVED' })
      .expect(200);
    const archivedVersion = (archived.body as { version: number }).version;
    expect(archivedVersion).toBe(classroom.version + 1);
    await edit(second).expect(403);
    expect(await raw(second.id)).toEqual(secondBefore);
    expect((await detail(student, second.id)).id).toBe(second.id);
    const restored = await teacher
      .patch('/api/classrooms/' + classroom.id)
      .send({ expectedVersion: archivedVersion, status: 'ACTIVE' })
      .expect(200);
    expect(restored.body).toMatchObject({
      id: classroom.id,
      version: archivedVersion + 1,
    });
    // Corrupt the snapshot or links after a valid publication and submission.
    for (const scenario of [
      {
        mutation: { $unset: { taskSnapshot: '' } },
        status: 500,
        message: 'Internal server error',
      },
      {
        mutation: { $set: { taskId: new Types.ObjectId() } },
        status: 409,
        message: 'Submission does not match classroom task',
      },
      {
        mutation: { $set: { classroomId: new Types.ObjectId() } },
        status: 404,
        message: 'Classroom not found',
      },
    ]) {
      const instance = await publish();
      const saved = await submit(instance);
      const snapshot = await raw(saved.id);
      await instances.collection.updateOne(
        { _id: new Types.ObjectId(instance.id) },
        scenario.mutation,
      );
      const denied = await edit(saved).expect(scenario.status);
      if (scenario.message)
        expect((denied.body as { message: string }).message).toBe(
          scenario.message,
        );
      expect(await raw(saved.id)).toEqual(snapshot);
      await noReviewRecords(saved.id);
    }
    for (const scenario of [
      {
        mutation: { $unset: { classroomTaskId: '' } },
        status: 409,
        message: 'Submission has no valid classroom task',
      },
      {
        mutation: { $set: { classroomTaskId: new Types.ObjectId() } },
        status: 404,
        message: 'Classroom task not found',
      },
    ]) {
      const invalid = await submit(await publish());
      await submissions.collection.updateOne(
        { _id: new Types.ObjectId(invalid.id) },
        scenario.mutation,
      );
      const invalidBefore = await raw(invalid.id);
      const denied = await edit(invalid).expect(scenario.status);
      expect((denied.body as { message: string }).message).toBe(
        scenario.message,
      );
      expect(await raw(invalid.id)).toEqual(invalidBefore);
      await noReviewRecords(invalid.id);
    }
  });

  it('permits editing an earlier attempt and leaves new-attempt cooldown and counts intact', async () => {
    const published = await publish();
    const first = await submit(published);
    const second = await submit(published);
    expect(second.attemptNo).toBe(2);
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 300000);
    try {
      await student
        .post(instanceUrl(published.id) + '/submissions')
        .send({
          content: original,
          expectedClassroomTaskVersion: published.version,
        })
        .expect(429);
      await edit(first).expect(200);
      await student
        .post(instanceUrl(published.id) + '/submissions')
        .send({
          content: original,
          expectedClassroomTaskVersion: published.version,
        })
        .expect(429);
      expect(
        await submissions.countDocuments({
          classroomTaskId: new Types.ObjectId(published.id),
          studentId: userIds[1],
        }),
      ).toBe(2);
      expect((await detail(student, first.id)).attemptNo).toBe(1);
      expect((await detail(student, second.id)).content).toEqual(original);
    } finally {
      config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
    }
  });

  // The first request has finished admission. Its actual database command
  // is held until the competing request has committed on the same record.
  async function delaySubmissionWrite(
    model: Model<Submission>,
    id: string,
    delayed: () => request.Test,
    winner: () => request.Test,
  ) {
    const checkpoint = requestPause('Submission conditional write');
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = model.collection;
    const write = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const spy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (filter, update, options) => {
        expect(matchesId(filter._id, id)).toBe(true);
        await checkpoint.hold();
        return write(filter, update, options);
      });
    const pending = delayed().then((response) => response);
    try {
      await checkpoint.wait(pending);
      const first = await winner();
      const committed = await readStoredSubmission(id);
      checkpoint.release();
      const second = await pending;
      expect(await readStoredSubmission(id)).toEqual(committed);
      return { first, second, committed };
    } finally {
      checkpoint.release();
      await Promise.allSettled([pending]);
      spy.mockRestore();
    }
  }

  const newCode = { ...original, codeText: changed.codeText };
  const newNote = { ...original, submissionNote: changed.submissionNote };
  it.each([
    ['different code', newCode, { ...newCode, codeText: 'another value' }],
    ['same target', newCode, newCode],
    ['code and note', newCode, newNote],
    ['language and code', { ...original, language: changed.language }, newCode],
    ['multiple fields and one field', changed, newNote],
  ] as const)(
    'rejects the delayed same-version write for %s',
    async (_, firstContent, secondContent) => {
      const created = await submit(await publish());
      const before = await readStoredSubmission(created.id);
      const parent = await readStoredParent(created.instance.id);
      const { first, second, committed } = await delaySubmissionWrite(
        transactionSubmissions,
        created.id,
        () => edit(created, secondContent),
        () => edit(created, firstContent),
      );
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        content: firstContent,
        version: 1,
        contentRevision: 1,
        classroomTaskVersion: created.instance.version,
      });
      expectVersionConflict(second);
      expect(committed).toMatchObject({
        __v: 1,
        contentRevision: 1,
        content: firstContent,
        attemptNo: created.attemptNo,
        submittedAt: before?.submittedAt,
        lastEditedAt: new Date((first.body as Detail).lastEditedAt!),
      });
      expect(committed).not.toHaveProperty('reviewStartedAt');
      expect(await detail(student, created.id)).toEqual(first.body);
      expect(await readStoredParent(created.instance.id)).toEqual(parent);
      await noReviewRecords(created.id);
    },
  );

  const reviewKinds = ['teacher feedback', 'teacher AI', 'student AI'] as const;
  it.each(reviewKinds)(
    'protects both possible orders of student edit and %s admission',
    async (kind) => {
      for (const saveFirst of [true, false]) {
        const created = await submit(await publish());
        const parent = await readStoredParent(created.instance.id);
        const before = await readStoredSubmission(created.id);
        const teacherFeedback = kind === 'teacher feedback';
        const review = () =>
          teacherFeedback
            ? giveFeedback(created)
            : askAi(created, kind === 'student AI' ? student : teacher);
        const save = () => edit(created);
        const { first, second, committed } = await delaySubmissionWrite(
          saveFirst && !teacherFeedback ? submissions : transactionSubmissions,
          created.id,
          saveFirst ? review : save,
          saveFirst ? save : review,
        );
        expect(first.status).toBe(!saveFirst && teacherFeedback ? 201 : 200);
        expect(committed).toMatchObject({
          __v: 1,
          contentRevision: saveFirst ? 1 : 0,
          content: saveFirst ? changed : original,
          attemptNo: created.attemptNo,
          submittedAt: before?.submittedAt,
          isLate: before?.isLate,
          lateBySeconds: before?.lateBySeconds,
          createdAt: before?.createdAt,
          meta: before?.meta,
        });
        expect(parent).toMatchObject({
          __v: created.instance.version,
          coordinationSeq: 1,
        });
        expect(await readStoredParent(created.instance.id)).toEqual(parent);
        if (saveFirst) {
          expectStaleReview(second);
          expect(committed).not.toHaveProperty('reviewStartedAt');
          await noReviewRecords(created.id);
        } else {
          expect(second.status).toBe(409);
          expect(second.body).toMatchObject({
            message:
              '本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。',
          });
          expect(second.body).not.toHaveProperty('code');
          expect(committed?.reviewStartedAt).toBeInstanceOf(Date);
          expect(committed).not.toHaveProperty('lastEditedAt');
          expect(committed).not.toHaveProperty('lastEditIsLate');
          const filter = { submissionId: new Types.ObjectId(created.id) };
          expect(
            await independentDatabase()
              .collection(feedback.collection.name)
              .countDocuments(filter, readOptions()),
          ).toBe(teacherFeedback ? 1 : 0);
          expect(
            await independentDatabase()
              .collection(jobs.collection.name)
              .countDocuments(filter, readOptions()),
          ).toBe(teacherFeedback ? 0 : 1);
        }
      }
    },
  );

  it.each(['feedback', 'AI'])(
    'pins once when a second AI request wins before %s fixes the same revision',
    async (kind) => {
      const created = await submit(await publish());
      const { first, second, committed } = await delaySubmissionWrite(
        kind === 'feedback' ? transactionSubmissions : submissions,
        created.id,
        () => (kind === 'feedback' ? giveFeedback(created) : askAi(created)),
        () => askAi(created, student),
      );
      expect(first.status).toBe(200);
      expect(second.status).toBe(kind === 'feedback' ? 201 : 200);
      expect(committed).toMatchObject({
        content: original,
        __v: 1,
        contentRevision: 0,
      });
      expect(committed?.reviewStartedAt).toBeInstanceOf(Date);
      const filter = { submissionId: new Types.ObjectId(created.id) };
      expect(
        await independentDatabase()
          .collection(feedback.collection.name)
          .countDocuments(filter, readOptions()),
      ).toBe(kind === 'feedback' ? 1 : 0);
      const actualJobs = await independentDatabase()
        .collection(jobs.collection.name)
        .find(filter, readOptions())
        .toArray();
      expect(actualJobs).toHaveLength(1);
      const jobId = actualJobs[0]._id.toHexString();
      expect(first.body).toMatchObject({ jobId });
      if (kind === 'AI') expect(second.body).toMatchObject({ jobId });
    },
  );

  it('keeps simultaneous edits and student AI requests mutually exclusive', async () => {
    const created = await submit(await publish());
    const [save, review] = await runConcurrentOperations([
      () => edit(created),
      () => askAi(created, student),
    ]);
    const stored = await readStoredSubmission(created.id);
    expect(stored).toMatchObject({ __v: 1, attemptNo: 1 });
    if (save.status === 200) {
      expectStaleReview(review);
      expect(stored).toMatchObject({ content: changed, contentRevision: 1 });
      expect(stored).not.toHaveProperty('reviewStartedAt');
      await noReviewRecords(created.id);
    } else {
      expect(save.status).toBe(409);
      expect(save.body).not.toHaveProperty('code');
      expect(review.status).toBe(200);
      expect(stored).toMatchObject({ content: original, contentRevision: 0 });
      expect(stored?.reviewStartedAt).toBeInstanceOf(Date);
      expect(
        await independentDatabase()
          .collection(jobs.collection.name)
          .countDocuments(
            { submissionId: new Types.ObjectId(created.id) },
            readOptions(),
          ),
      ).toBe(1);
    }
  });

  it('allows only one student save for a shared revision and preserves the winning payload', async () => {
    const created = await submit(await publish());
    const alternative = {
      ...changed,
      codeText: 'const winner = 2;',
      submissionNote: 'second contender',
    };
    const responses = await runSubmissionRace(
      created.id,
      'two saves',
      () => edit(created),
      () => edit(created, alternative),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = responses[0].status === 200 ? changed : alternative;
    const final = await detail(student, created.id);
    expect(final.contentRevision).toBe(1);
    expect(final.content).toEqual(winner);
    expect(final.version).toBe(created.version + 1);
    expectVersionConflict(responses.find((r) => r.status === 409)!);
    await noReviewRecords(created.id);
  });

  it('70 standalone detail keeps the code, revision, review and Job in one view', async () => {
    const created = await submit(await publish());
    const id = new Types.ObjectId(created.id);
    const database = independentDatabase();
    const stored = database.collection<Submission>(submissions.collection.name);
    const storedJobs = database.collection<AiFeedbackJob>(jobs.collection.name);
    const read = requestPause('70 standalone submission read');
    const createJob = requestPause('70 review fixed before job');
    const readSpy = holdNextRead(
      Submission.name,
      (query) => matchesId(query.getFilter()._id, created.id),
      read,
    );
    const ensure = jobService.ensureJobForSubmission.bind(
      jobService,
    ) as AiFeedbackJobService['ensureJobForSubmission'];
    const jobSpy = jest
      .spyOn(jobService, 'ensureJobForSubmission')
      .mockImplementationOnce(async (submission) => {
        expect(submission._id).toEqual(id);
        await createJob.hold();
        return ensure(submission);
      });
    const pendingGet = student
      .get(submissionUrl(created.id))
      .then((result) => result);
    let pendingAI: Promise<request.Response> | undefined;
    try {
      await read.wait(pendingGet);
      const saved = await edit(created).expect(200);
      pendingAI = askAi(saved.body as Detail, student).then((result) => result);
      await createJob.wait(pendingAI);
      const fixed = await stored.findOne({ _id: id }, readOptions());
      expect(fixed).toMatchObject({
        content: changed,
        contentRevision: 1,
        __v: 2,
      });
      if (!fixed?.reviewStartedAt) throw new Error('Expected review pin');
      const reviewStartedAt = fixed.reviewStartedAt.toISOString();
      expect(
        await storedJobs.countDocuments({ submissionId: id }, readOptions()),
      ).toBe(0);
      const beforeJob = await detail(student, created.id);
      expect(beforeJob).toMatchObject({
        content: changed,
        contentRevision: 1,
        version: 2,
        classroomTaskVersion: created.instance.version,
        reviewStartedAt,
        aiFeedbackStatus: 'NOT_REQUESTED',
        editing: { canEdit: false, reason: 'REVIEW_STARTED' },
      });
      createJob.release();
      const accepted = await pendingAI;
      expect(accepted.status).toBe(200);
      const { jobId } = accepted.body as { jobId: string };
      const job = await storedJobs.findOne(
        { _id: new Types.ObjectId(jobId), submissionId: id },
        readOptions(),
      );
      expect(job).toMatchObject({
        submissionId: id,
        status: AiFeedbackJobStatus.Pending,
      });
      read.release();
      const during = await pendingGet;
      expect(during.status).toBe(200);
      expect(during.body).toMatchObject({
        id: created.id,
        content: original,
        contentRevision: 0,
        version: 0,
        classroomTaskVersion: created.instance.version,
        reviewStartedAt: null,
        aiFeedbackStatus: 'NOT_REQUESTED',
        editing: { canEdit: true, reason: null },
      });
      const after = await detail(student, created.id);
      expect(after).toMatchObject({
        id: created.id,
        content: changed,
        contentRevision: 1,
        version: 2,
        classroomTaskVersion: created.instance.version,
        reviewStartedAt,
        aiFeedbackStatus: 'PENDING',
        editing: { canEdit: false, reason: 'REVIEW_STARTED' },
      });
      expect(await stored.findOne({ _id: id }, readOptions())).toEqual(fixed);
      await otherStudent.get(submissionUrl(created.id)).expect(403);
      console.info('70 standalone detail', {
        id: created.id,
        during: { revision: 0, job: 'NOT_REQUESTED', pinned: false },
        beforeJob: { revision: beforeJob.contentRevision, reviewStartedAt },
        after: {
          revision: after.contentRevision,
          reviewStartedAt,
          jobId,
          job: job?.status,
        },
      });
    } finally {
      createJob.release();
      read.release();
      await Promise.allSettled([pendingGet, pendingAI]);
      jobSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it('returns each student PATCH from its own write when a later revision finishes first', async () => {
    const published = await publish();
    const created = await submit(published);
    const submissionId = new Types.ObjectId(created.id);
    const payloadA = {
      language: 'typescript',
      codeText: '  const first = "A";\n\tfirst;\n',
      submissionNote: '  保存 A\n\t保留原文\n',
    };
    const payloadB = {
      language: 'python',
      codeText: '  second = "B"\n\tprint(second)\n',
      submissionNote: '  保存 B\n\t保留原文\n',
    };
    const readback = readbackConnection?.db;
    if (!readback) throw new Error('Missing guarded submission readback');
    const stored = readback.collection<Submission>(submissions.collection.name);
    const read = () =>
      stored.findOne(
        { _id: submissionId },
        { readPreference: 'primary', signal: AbortSignal.timeout(5000) },
      );
    const pause = requestPause('Student write A committed before receipt');
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = transactionSubmissions.collection;
    const write = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    let commitSpy:
      ReturnType<typeof holdSuccessfulSubmissionCommit> | undefined;
    const spy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (filter, update, options) => {
        const result = await write(filter, update, options);
        const fields = Array.isArray(update)
          ? undefined
          : (update.$set as Pick<Submission, 'content'> | undefined);
        if (
          result &&
          filter._id instanceof Types.ObjectId &&
          submissionId.equals(filter._id) &&
          fields?.content?.codeText === payloadA.codeText
        ) {
          commitSpy = holdSuccessfulSubmissionCommit(options?.session, () =>
            pause.hold(),
          );
        }
        return result;
      });
    const pending = edit(created, payloadA).then((result) => result);
    let responseA: request.Response;
    let responseB: request.Response;
    let firstWritten: mongo.WithId<Submission> | null;
    try {
      await pause.wait(pending);
      firstWritten = await read();
      expect(firstWritten).toMatchObject({
        content: payloadA,
        __v: 1,
        contentRevision: 1,
        lastEditIsLate: false,
      });
      const afterA = await detail(student, created.id);
      expect(afterA).toMatchObject({ id: created.id, contentRevision: 1 });
      await teacher
        .patch(instanceUrl(published.id))
        .send({
          expectedVersion: published.version,
          dueAt: '2000-01-01T00:00:00.000Z',
          allowLate: true,
        })
        .expect(200);
      const current = await detail(student, created.id);
      expect(current.version).toBe(afterA.version);
      expect(current.classroomTaskVersion).toBe(published.version + 1);
      responseB = await edit(current, payloadB);
      expect(responseB.status).toBe(200);
      pause.release();
      responseA = await pending;
    } finally {
      pause.release();
      try {
        await Promise.allSettled([pending]);
      } finally {
        commitSpy?.mockRestore();
        spy.mockRestore();
      }
    }
    const final = await detail(student, created.id);
    const terminal = await read();
    expect(terminal).toMatchObject({
      _id: submissionId,
      attemptNo: created.attemptNo,
      content: payloadB,
      __v: 2,
      contentRevision: 2,
      lastEditIsLate: true,
    });
    expect(
      await stored.countDocuments(
        { classroomTaskId: new Types.ObjectId(published.id) },
        { readPreference: 'primary', signal: AbortSignal.timeout(5000) },
      ),
    ).toBe(1);
    const savedA = {
      id: created.id,
      attemptNo: created.attemptNo,
      language: payloadA.language,
      content: payloadA,
      contentRevision: 1,
      version: 1,
      classroomTaskVersion: published.version,
      lastEditedAt: firstWritten?.lastEditedAt?.toISOString(),
      lastEditIsLate: false,
    };
    const savedB = {
      id: created.id,
      attemptNo: created.attemptNo,
      language: payloadB.language,
      content: payloadB,
      contentRevision: 2,
      version: 2,
      classroomTaskVersion: published.version + 1,
      lastEditedAt: terminal?.lastEditedAt?.toISOString(),
      lastEditIsLate: true,
    };
    expect(savedA.lastEditedAt).toEqual(expect.any(String));
    expect(savedB.lastEditedAt).toEqual(expect.any(String));
    expect(responseA.status).toBe(200);
    const receiptA = responseA.body as Detail;
    const receiptB = responseB.body as Detail;
    const savedFields = ({
      id,
      attemptNo,
      language,
      content,
      contentRevision,
      lastEditedAt,
      lastEditIsLate,
    }: Detail) => ({
      id,
      attemptNo,
      language,
      content,
      contentRevision,
      lastEditedAt,
      lastEditIsLate,
    });
    console.info('23 student PATCH receipts', {
      namespace,
      a: { status: responseA.status, ...savedFields(receiptA) },
      b: { status: responseB.status, ...savedFields(receiptB) },
      finalGet: savedFields(final),
      mongo: savedB,
    });
    expect(receiptB).toMatchObject(savedB);
    expect(final).toMatchObject(savedB);
    expect(receiptA).toMatchObject(savedA);
  });

  it('rejects old feedback and AI revisions after a student save without pinning or creating associated records', async () => {
    const created = await submit(await publish());
    await detail(teacher, created.id);
    await edit(created).expect(200);
    expectStaleReview(await giveFeedback(created));
    expectStaleReview(await askAi(created));
    expectStaleReview(await askAi(created, student));
    expect((await detail(student, created.id)).reviewStartedAt).toBeNull();
    expect((await detail(student, created.id)).content).toEqual(changed);
    await noReviewRecords(created.id);
  });

  it.each(['feedback', 'ai'])(
    'resolves a real concurrent edit versus %s request by the same submission condition',
    async (kind) => {
      const created = await submit(await publish());
      const [save, review] = await runSubmissionRace(
        created.id,
        'save and ' + kind,
        () => edit(created),
        () => (kind === 'feedback' ? giveFeedback(created) : askAi(created)),
      );
      const final = await detail(student, created.id);
      expect(final.version).toBe(created.version + 1);
      const filter = { submissionId: new Types.ObjectId(created.id) };
      if (save.status === 200) {
        expectStaleReview(review);
        expect(final.contentRevision).toBe(1);
        expect(final.content).toEqual(changed);
        expect(final.reviewStartedAt).toBeNull();
        await noReviewRecords(created.id);
      } else {
        expect(save.status).toBe(409);
        expect(review.status).toBe(kind === 'feedback' ? 201 : 200);
        expect(final.contentRevision).toBe(0);
        expect(final.content).toEqual(original);
        expect(final.reviewStartedAt).toEqual(expect.any(String));
        expect(final.editing.reason).toBe('REVIEW_STARTED');
        expect(await feedback.countDocuments(filter)).toBe(
          kind === 'feedback' ? 1 : 0,
        );
        expect(await jobs.countDocuments(filter)).toBe(kind === 'ai' ? 1 : 0);
      }
    },
  );

  it('keeps admitted content fixed while allowing additional feedback and same-revision AI with existing-job idempotency', async () => {
    const target = await publish();
    const created = await submit(target);
    const parent = await readStoredParent(target.id);
    expect(parent?.coordinationSeq).toBe(1);
    await giveFeedback(created).expect(201);
    const pinned = await readStoredSubmission(created.id);
    expect(pinned).toMatchObject({ __v: 1, contentRevision: 0 });
    const firstPin = (await detail(student, created.id)).reviewStartedAt;
    const denied = await edit(created).expect(409);
    expect(denied.body).toMatchObject({
      statusCode: 409,
      message:
        '本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。',
    });
    expect(denied.body).not.toHaveProperty('code');
    await giveFeedback(created, {
      ...reviewPayload,
      message: 'Additional feedback.',
    }).expect(201);
    const firstJob = (await askAi(created).expect(200)).body as {
      jobId: string;
    };
    const filter = { submissionId: new Types.ObjectId(created.id) };
    for (const status of [
      AiFeedbackJobStatus.Failed,
      AiFeedbackJobStatus.Dead,
      AiFeedbackJobStatus.Succeeded,
    ]) {
      const succeeded = status === AiFeedbackJobStatus.Succeeded;
      await jobs.updateOne(filter, {
        $set: {
          status,
          attempts: 2,
          lastError: succeeded ? null : 'AI_FEEDBACK: TIMEOUT',
          failureCode: succeeded ? null : 'UPSTREAM_UNAVAILABLE',
        },
      });
      const existing = await jobs.findOne(filter).lean().exec();
      const repeated = (await askAi(created).expect(200)).body as {
        jobId: string;
        status: string;
      };
      expect(repeated).toMatchObject({ jobId: firstJob.jobId, status });
      expect(await jobs.findOne(filter).lean().exec()).toEqual(existing);
      expectStaleReview(
        await askAi({
          ...created,
          contentRevision: created.contentRevision + 1,
        }),
      );
      await askAi(created, otherStudent).expect(403);
    }
    expect(await jobs.countDocuments(filter)).toBe(1);
    expect((await detail(student, created.id)).reviewStartedAt).toBe(firstPin);
    expect(await readStoredSubmission(created.id)).toEqual(pinned);
    expect(await readStoredParent(target.id)).toStrictEqual(parent);
  });

  async function overlapFeedbackEdits(
    initial: FeedbackReceipt,
    payloadA: object,
    payloadB: object,
    missedWrite = true,
  ) {
    const target =
      submissionUrl(initial.submissionId) + '/feedback/' + initial.id;
    const id = new Types.ObjectId(initial.id);
    const timeout = { response: 15000, deadline: 20000 };

    // Pause both real reads before either request can reach its write.
    const reached = Array.from({ length: 2 }, requestCheckpoint);
    const released = Array.from({ length: 2 }, requestCheckpoint);
    const readSnapshots: Array<
      Pick<StoredFeedback, 'message' | 'severity' | '__v'>
    > = [];
    const operations: string[] = [];
    const collection: {
      findOne(
        filter: mongo.Filter<StoredFeedback>,
        options?: mongo.FindOptions,
      ): Promise<StoredFeedback | null>;
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = feedback.collection;
    const findOne = collection.findOne.bind(
      collection,
    ) as typeof collection.findOne;
    const spy = jest
      .spyOn(collection, 'findOne')
      .mockImplementation(async (filter, options) => {
        const record = await findOne(filter, options);
        const preference = options?.readPreference;
        operations.push(
          typeof preference === 'string'
            ? preference
            : (preference?.mode ?? 'unset'),
        );
        const index = readSnapshots.length;
        if (record && id.equals(record._id) && index < reached.length) {
          readSnapshots.push({
            __v: record.__v,
            message: record.message,
            severity: record.severity,
          });
          reached[index].resolve();
          await released[index].promise;
        }
        return record;
      });
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const write = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (filter, update, options) => {
        const result = await actual(filter, update, options);
        operations.push(result ? 'match' : 'miss');
        return result;
      });
    const pending: Promise<request.Response>[] = [];
    try {
      const requestA = teacher
        .patch(target)
        .timeout(timeout)
        .send({ expectedVersion: initial.version, ...payloadA })
        .then((response) => response);
      pending.push(requestA);
      await waitForRequestCheckpoint(
        reached[0].promise,
        requestA,
        'Feedback read A',
      );
      const requestB = teacher
        .patch(target)
        .timeout(timeout)
        .send({ expectedVersion: initial.version, ...payloadB })
        .then((response) => response);
      pending.push(requestB);
      await waitForRequestCheckpoint(
        reached[1].promise,
        requestB,
        'Feedback read B',
      );
      expect(readSnapshots).toEqual([
        {
          __v: initial.version,
          message: initial.message,
          severity: initial.severity,
        },
        {
          __v: initial.version,
          message: initial.message,
          severity: initial.severity,
        },
      ]);

      released[0].resolve();
      const a = await requestA;
      released[1].resolve();
      const b = await requestB;
      expect(operations).toEqual([
        'primary',
        'primary',
        'match',
        ...(missedWrite ? ['miss'] : []),
        'primary',
      ]);
      for (const [filter] of write.mock.calls) {
        expect(filter).toMatchObject({
          _id: id,
          submissionId: new Types.ObjectId(initial.submissionId),
          source: FeedbackSource.Teacher,
          createdBy: { $eq: userIds[0], $not: { $type: 'array' } },
          $expr: { $eq: ['$__v', initial.version] },
        });
      }
      return [a, b] as const;
    } finally {
      for (const pause of released) pause.resolve();
      try {
        await Promise.allSettled(pending);
      } finally {
        write.mockRestore();
        spy.mockRestore();
      }
    }
  }

  const newMessage = { message: '  率先保存😀\r\n\t完整原文\r\n  ' };
  const newSuggestion = { suggestion: '  已保存建议\r\n\t保留原样\r\n  ' };
  const labels = { tags: ['style'] };
  const toInfo = { severity: FeedbackSeverity.Info };
  const toError = { severity: FeedbackSeverity.Error };
  const textAndTags = { ...newMessage, ...labels };
  const fullDraft = {
    ...newMessage,
    ...newSuggestion,
    scoreHint: 0,
    ...toInfo,
  };
  it.each([
    ['different messages', newMessage, { message: 'Different' }],
    ['identical messages', newMessage, newMessage],
    ['different suggestions', newSuggestion, { suggestion: 'Other' }],
    ['message then suggestion', newMessage, newSuggestion],
    ['message then tags', newMessage, labels],
    ['suggestion then score', newSuggestion, { scoreHint: 0 }],
    ['different tags', labels, { tags: ['correctness'] }],
    ['identical tags', labels, labels],
    ['different severities', toError, toInfo],
    ['one field then many', newSuggestion, fullDraft],
    ['tags then INFO', labels, toInfo],
    ['INFO then tags', toInfo, labels],
    ['message and tags then severity', textAndTags, toError],
    ['severity then message and tags', toError, textAndTags],
    ['INFO then message and tags', toInfo, textAndTags],
  ] as const)(
    'only accepts the first same-version edit for %s',
    async (scenario, first, second) => {
      const created = await submit(await publish());
      const initial = (await giveFeedback(created).expect(201))
        .body as FeedbackReceipt;
      const url = submissionUrl(created.id) + '/feedback';
      const before = await readStoredSubmission(created.id);
      const [stored] = await readFeedback(created.id);
      expect(initial).toEqual({
        ...reviewPayload,
        version: 0,
        id: stored._id.toHexString(),
        submissionId: created.id,
        createdBy: userIds[0].toHexString(),
        createdAt: stored.createdAt.toISOString(),
        updatedAt: stored.updatedAt.toISOString(),
      });
      expect(stored).toMatchObject({
        __v: 0,
        createdBy: userIds[0],
        ...reviewPayload,
      });
      const [a, b] = await overlapFeedbackEdits(initial, first, second);
      expect(a.status).toBe(200);
      expectVersionConflict(b);
      const winner = a.body as FeedbackReceipt;
      const changes = first === toInfo ? { ...first, tags: [] } : first;
      expect(winner).toEqual({
        ...initial,
        ...changes,
        version: 1,
        updatedAt: expect.any(String) as unknown,
      });
      expect(new Date(winner.updatedAt).toISOString()).toBe(winner.updatedAt);
      expect((await teacher.get(url).expect(200)).body).toEqual([winner]);
      expect(await readFeedback(created.id)).toStrictEqual([
        {
          ...stored,
          ...changes,
          __v: 1,
          updatedAt: new Date(winner.updatedAt),
        },
      ]);
      expect(before).toMatchObject({ __v: 1, contentRevision: 0 });
      expect(await readStoredSubmission(created.id)).toEqual(before);
      if (scenario === 'one field then many') {
        const [latest] = (await teacher.get(url).expect(200))
          .body as FeedbackReceipt[];
        const saved = await patchReview(latest, fullDraft).expect(200);
        expect(saved.body).toMatchObject({
          ...fullDraft,
          version: 2,
          tags: [],
        });
        expect(await readFeedback(created.id)).toMatchObject([
          { ...fullDraft, __v: 2, tags: [] },
        ]);
      }
    },
  );

  it('checks no-op versions after authorization, including two valid no-ops and a stale draft', async () => {
    const created = await submit(await publish());
    const initial = (await giveFeedback(created).expect(201))
      .body as FeedbackReceipt;
    const same = { message: initial.message };
    const [original] = await readFeedback(created.id);
    const write = jest.spyOn(feedback.collection, 'findOneAndUpdate');
    try {
      const results = await runConcurrentOperations([
        () => patchReview(initial, same),
        () => patchReview(initial, { tags: [' NAMING ', 'naming'] }),
      ]);
      for (const response of results) {
        expect(response.status).toBe(200);
        expect(response.body).toEqual(initial);
      }
      expect(write).not.toHaveBeenCalled();
      expect(await readFeedback(created.id)).toStrictEqual([original]);
    } finally {
      write.mockRestore();
    }
    const [saved, stale] = await overlapFeedbackEdits(
      initial,
      newMessage,
      same,
      false,
    );
    expect(saved.status).toBe(200);
    expectVersionConflict(stale);
    expect(await readFeedback(created.id)).toMatchObject([
      { __v: 1, ...newMessage },
    ]);
    expectVersionConflict(await patchReview(initial, newMessage));
    const url = submissionUrl(created.id) + '/feedback';
    const [current] = (await teacher.get(url).expect(200))
      .body as FeedbackReceipt[];
    expect(current).toEqual(saved.body);
    const restored = await patchReview(current, same).expect(200);
    expect(restored.body).toMatchObject({ ...reviewPayload, version: 2 });
    const snapshot = await readFeedback(created.id);
    expect(snapshot).toMatchObject([{ ...reviewPayload, __v: 2 }]);
    expectVersionConflict(await patchReview(initial, same));
    expectVersionConflict(await patchReview(initial, newSuggestion));
    expect(await readFeedback(created.id)).toStrictEqual(snapshot);
  });

  it('keeps a delayed v1 PATCH receipt when another authorized editor read v1 and already saved v2', async () => {
    const created = await submit(await publish());
    const url = submissionUrl(created.id) + '/feedback';
    const initial = (
      await giveFeedback(created, {
        ...reviewPayload,
        message: '旧正文',
        severity: FeedbackSeverity.Info,
      }).expect(201)
    ).body as FeedbackReceipt;
    const [stored] = await readFeedback(created.id);
    expect(initial).toEqual({
      ...reviewPayload,
      id: stored._id.toHexString(),
      submissionId: created.id,
      createdBy: userIds[0].toHexString(),
      version: 0,
      message: '旧正文',
      severity: FeedbackSeverity.Info,
      tags: [],
      createdAt: stored.createdAt.toISOString(),
      updatedAt: stored.updatedAt.toISOString(),
    });
    const pause = requestPause('First feedback PATCH after the real write');
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = feedback.collection;
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const write = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        const result = await actual(...args);
        await pause.hold();
        return result;
      });
    const first = patchReview(initial, newMessage).then((response) => response);
    try {
      await pause.wait(first);
      const [v1] = (await teacher.get(url).expect(200))
        .body as FeedbackReceipt[];
      const [firstStored] = await readFeedback(created.id);
      expect(v1).toEqual({
        ...initial,
        ...newMessage,
        version: 1,
        updatedAt: firstStored.updatedAt.toISOString(),
      });
      expect(firstStored).toStrictEqual({
        ...stored,
        ...newMessage,
        __v: 1,
        updatedAt: new Date(v1.updatedAt),
      });
      const second = await patchReview(v1, {
        severity: FeedbackSeverity.Warn,
      }).expect(200);
      const [final] = await readFeedback(created.id);
      expect(second.body).toEqual({
        ...v1,
        severity: FeedbackSeverity.Warn,
        version: 2,
        updatedAt: final.updatedAt.toISOString(),
      });
      pause.release();
      const delayed = await first;
      expect(delayed.status).toBe(200);
      expect(delayed.body).toEqual(v1);
      expect(final).toStrictEqual({
        ...firstStored,
        severity: FeedbackSeverity.Warn,
        __v: 2,
        updatedAt: final.updatedAt,
      });
      expect((await teacher.get(url).expect(200)).body).toEqual([second.body]);
      expect(await readFeedback(created.id)).toStrictEqual([final]);
    } finally {
      pause.release();
      await Promise.allSettled([first]);
      write.mockRestore();
    }
  });

  it('keeps feedback content and version together in a snapshot opened before a PATCH', async () => {
    const created = await submit(await publish());
    const initial = (await giveFeedback(created).expect(201))
      .body as FeedbackReceipt;
    const url = submissionUrl(created.id) + '/with-feedback';
    const pause = requestPause('Feedback snapshot after submission read');
    const spy = holdNextRead(
      Submission.name,
      (query) =>
        Boolean(query.getOptions().session) &&
        matchesId(query.getFilter()._id, created.id),
      pause,
    );
    const pending = student.get(url).then((response) => response);
    try {
      await pause.wait(pending);
      const changed = await patchReview(initial, newMessage).expect(200);
      expect(changed.body).toMatchObject({ ...newMessage, version: 1 });
      pause.release();
      const earlier = await pending;
      expect(earlier.status).toBe(200);
      expect(earlier.body).toHaveProperty('feedback', [initial]);
      expect((await student.get(url).expect(200)).body).toHaveProperty(
        'feedback',
        [changed.body],
      );
      expect(await readFeedback(created.id)).toMatchObject([
        { ...newMessage, __v: 1 },
      ]);
    } finally {
      pause.release();
      await Promise.allSettled([pending]);
      spy.mockRestore();
    }
  });

  it('does not replay a real feedback write after losing its result', async () => {
    const created = await submit(await publish());
    const initial = (await giveFeedback(created).expect(201))
      .body as FeedbackReceipt;
    const collection = feedback.collection;
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const spy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        await actual(...args);
        throw new Error(
          'Synthetic feedback PATCH reply lost after persistence',
        );
      });
    try {
      expectPersistedDataError(await patchReview(initial, newMessage));
      const saved = await readFeedback(created.id);
      expect(saved).toMatchObject([{ ...newMessage, __v: 1 }]);
      expectVersionConflict(await patchReview(initial, newMessage));
      expect(spy).toHaveBeenCalledTimes(1);
      const list = await teacher
        .get(submissionUrl(created.id) + '/feedback')
        .expect(200);
      expect(list.body).toEqual([
        {
          ...initial,
          ...newMessage,
          version: 1,
          updatedAt: saved[0].updatedAt.toISOString(),
        },
      ]);
      expect(await readFeedback(created.id)).toStrictEqual(saved);
    } finally {
      spy.mockRestore();
    }
  });

  it('requires a numeric teacher feedback body version and rejects retired and read-only keys', async () => {
    const created = await submit(await publish());
    const start = (await giveFeedback(created).expect(201))
      .body as FeedbackReceipt;
    const url = submissionUrl(created.id) + '/feedback/' + start.id;
    const before = await readFeedback(created.id);
    const invalid = async (input: object, reason: string) => {
      const response = await teacher.patch(url).send(input).expect(400);
      expect(response.body).toHaveProperty(
        'message',
        expect.stringContaining(reason),
      );
    };
    for (const expectedVersion of [
      undefined,
      null,
      '0',
      -1,
      0.5,
      true,
      false,
      [0],
      {},
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await invalid({ expectedVersion, ...newMessage }, 'expectedVersion');
    }
    const queryOnly = await teacher
      .patch(url)
      .query({ expectedVersion: start.version })
      .send(newMessage)
      .expect(400);
    expect(queryOnly.body).toHaveProperty(
      'message',
      expect.stringContaining('expectedVersion'),
    );
    for (const expected of [
      { message: start.message },
      { suggestion: start.suggestion },
      { suggestion: null },
      null,
      [],
    ]) {
      await teacher
        .patch(url)
        .send({ ...newMessage, expected })
        .expect(400);
      await invalid(
        { ...newMessage, expected, expectedVersion: start.version },
        'property expected should not exist',
      );
    }
    for (const key of [
      'version',
      '__v',
      'source',
      'expectedRevision',
      'expectedClassroomTaskVersion',
      'submissionId',
      'createdBy',
      'createdAt',
      'updatedAt',
      'coordinationSeq',
      'extra',
    ]) {
      await invalid(
        { ...newMessage, expectedVersion: start.version, [key]: 1 },
        'property ' + key + ' should not exist',
      );
    }
    for (const input of [
      { message: null },
      { message: '' },
      { suggestion: null },
      { severity: null },
      { scoreHint: null },
      { scoreHint: -1 },
      { scoreHint: 101 },
      { scoreHint: '0' },
    ]) {
      await patchReview(start, input).expect(400);
    }
    expectVersionConflict(
      await teacher
        .patch(url)
        .query({ sensitive: 'not-in-error-path' })
        .send({ expectedVersion: Number.MAX_SAFE_INTEGER, ...newMessage })
        .expect(409)
        .expect(({ body }) => {
          expect(body).toHaveProperty('path', url);
        }),
    );
    expect(await readFeedback(created.id)).toStrictEqual(before);
  });

  it.each(['missing', 'null', 'empty'] as const)(
    'preserves a %s suggestion until explicitly updated, distinguishing missing fields from empty text and zero score',
    async (kind) => {
      const created = await submit(await publish());
      const url = submissionUrl(created.id) + '/feedback';
      const payload = {
        ...reviewPayload,
        suggestion: kind === 'empty' ? '' : undefined,
        scoreHint: undefined,
      };
      const first = (await giveFeedback(created, payload).expect(201))
        .body as FeedbackReceipt;
      const scope = {
        _id: new Types.ObjectId(first.id),
        submissionId: new Types.ObjectId(created.id),
      };
      const collection = independentDatabase().collection(
        feedback.collection.name,
      );
      if (kind === 'null') {
        expect(
          await collection.updateOne(
            scope,
            { $set: { suggestion: null } },
            { timeoutMS: 5000 },
          ),
        ).toMatchObject({ modifiedCount: 1 });
      }
      const [initial] = (await teacher.get(url).expect(200))
        .body as FeedbackReceipt[];
      expect(initial).not.toHaveProperty('scoreHint');
      if (kind === 'missing') expect(initial).not.toHaveProperty('suggestion');
      else expect(initial.suggestion).toBe(kind === 'empty' ? '' : null);
      const before = await readFeedback(created.id);
      for (const alternate of [
        { ...payload, suggestion: kind === 'empty' ? undefined : '' },
        { ...payload, scoreHint: 0 },
      ]) {
        const conflict = await giveFeedback(created, alternate).expect(409);
        expect(conflict.body).toHaveProperty(
          'message',
          '已有反馈与本次内容不同，请核对反馈列表后再继续。',
        );
        expect(conflict.body).not.toHaveProperty('code');
      }
      expect(await readFeedback(created.id)).toStrictEqual(before);
      const score = (await patchReview(initial, { scoreHint: 0 }).expect(200))
        .body as FeedbackReceipt;
      expect(score).toEqual({
        ...initial,
        scoreHint: 0,
        version: 1,
        updatedAt: expect.any(String) as unknown,
      });
      const clear = (await patchReview(score, { suggestion: '' }).expect(200))
        .body as FeedbackReceipt;
      expect(clear).toMatchObject({
        suggestion: '',
        scoreHint: 0,
        version: kind === 'empty' ? 1 : 2,
      });
      if (kind === 'empty') expect(clear).toEqual(score);
      const saved = (await patchReview(clear, newSuggestion).expect(200))
        .body as FeedbackReceipt;
      expect(saved).toMatchObject({
        ...newSuggestion,
        version: clear.version + 1,
      });
      const retried = await giveFeedback(created, {
        ...payload,
        ...newSuggestion,
        scoreHint: 0,
      }).expect(201);
      expect(retried.body).toEqual(saved);
      expect((await student.get(url).expect(200)).body).toEqual([saved]);
      expect(await readFeedback(created.id)).toStrictEqual([
        {
          ...before[0],
          ...newSuggestion,
          __v: saved.version,
          scoreHint: 0,
          updatedAt: new Date(saved.updatedAt),
        },
      ]);
    },
  );

  it.each([FeedbackSeverity.Warn, FeedbackSeverity.Error])(
    'treats equivalent %s tag sets, including omitted tags, as no-ops',
    async (severity) => {
      const created = await submit(await publish());
      const payload = { ...reviewPayload, severity, tags: ['style', 'naming'] };
      const start = (await giveFeedback(created, payload).expect(201))
        .body as FeedbackReceipt;
      const before = await readFeedback(created.id);
      for (const tags of [
        ['naming', 'style'],
        [' Naming ', 'style', 'naming'],
      ]) {
        expect((await patchReview(start, { tags }).expect(200)).body).toEqual(
          start,
        );
        expect(
          (await giveFeedback(created, { ...payload, tags }).expect(201)).body,
        ).toEqual(start);
      }
      expect(await readFeedback(created.id)).toStrictEqual(before);
      const scope = {
        _id: new Types.ObjectId(start.id),
        submissionId: new Types.ObjectId(created.id),
      };
      const collection = independentDatabase().collection(
        feedback.collection.name,
      );
      expect(
        await collection.updateOne(
          scope,
          { $unset: { tags: '' } },
          { timeoutMS: 5000 },
        ),
      ).toMatchObject({ modifiedCount: 1 });
      const [missing] = (
        await teacher.get(submissionUrl(created.id) + '/feedback').expect(200)
      ).body as FeedbackReceipt[];
      const absent = await readFeedback(created.id);
      expect(absent[0]).not.toHaveProperty('tags');
      expect(
        (await patchReview(missing, { tags: [] }).expect(200)).body,
      ).toEqual(missing);
      expect(await readFeedback(created.id)).toStrictEqual(absent);
    },
  );

  it('isolates independent feedback versions from the reviewed submission, classroom, AI row and Job', async () => {
    const instance = await publish();
    const configured = await teacher
      .patch(instanceUrl(instance.id))
      .send({ expectedVersion: instance.version, allowLate: false })
      .expect(200);
    const created = await submit(configured.body as Published);
    const first = (await edit(created).expect(200)).body as Detail;
    const current = (await edit(first, original).expect(200)).body as Detail;
    const url = submissionUrl(current.id);
    const secondPayload = { ...reviewPayload, message: 'Other review' };
    const a = (await giveFeedback(current).expect(201)).body as FeedbackReceipt;
    const b = (await giveFeedback(current, secondPayload).expect(201))
      .body as FeedbackReceipt;
    await askAi(current, student).expect(200);
    const submissionId = new Types.ObjectId(current.id);
    const ai = await feedback.create({
      submissionId,
      source: FeedbackSource.AI,
      severity: FeedbackSeverity.Info,
      message: 'AI',
    });
    const stored = independentDatabase().collection(feedback.collection.name);
    for (const [id, version] of [
      [a.id, 7],
      [b.id, 9],
    ] as const) {
      expect(
        await stored.updateOne(
          { _id: new Types.ObjectId(id), submissionId },
          { $set: { __v: version } },
          { timeoutMS: 5000 },
        ),
      ).toMatchObject({ modifiedCount: 1 });
    }
    // AI responses must not depend on the teacher's version contract.
    const aiFilter = { _id: ai._id, submissionId };
    await stored.updateOne(
      aiFilter,
      { $unset: { __v: '' } },
      { timeoutMS: 5000 },
    );
    const related = async () => ({
      parent: await readStoredParent(instance.id),
      submission: await readStoredSubmission(current.id),
      ai: await independentDatabase()
        .collection<StoredFeedback>(feedback.collection.name)
        .findOne(aiFilter, readOptions()),
      jobs: await independentDatabase()
        .collection(jobs.collection.name)
        .find({ submissionId }, readOptions())
        .toArray(),
    });
    const before = await related();
    expect(before.jobs).toHaveLength(1);
    expect(before.ai).not.toHaveProperty('__v');
    expect(before.parent).toMatchObject({ __v: 1, coordinationSeq: 1 });
    expect(before.submission).toMatchObject({ __v: 3, contentRevision: 2 });
    const check = async (left: FeedbackReceipt, right: FeedbackReceipt) => {
      const rows = await readFeedback(current.id);
      expect(rows).toHaveLength(3);
      const expected = [
        left,
        right,
        {
          id: ai._id.toHexString(),
          source: FeedbackSource.AI,
          message: 'AI',
          submissionId: current.id,
          severity: FeedbackSeverity.Info,
          tags: [],
          createdAt: before.ai?.createdAt.toISOString(),
          updatedAt: before.ai?.updatedAt.toISOString(),
        },
      ];
      for (const agent of [teacher, student]) {
        const list = await agent.get(url + '/feedback').expect(200);
        const combined = await agent.get(url + '/with-feedback').expect(200);
        expect(list.body).toEqual(expected);
        expect(combined.body).toMatchObject({
          detail: { version: 3, contentRevision: 2, classroomTaskVersion: 1 },
          feedback: expected,
        });
        for (const result of [list, combined]) {
          expect(result.text).not.toMatch(
            /"(__v|expectedVersion|expectedRevision|coordinationSeq|expected|type)":/,
          );
        }
      }
      for (const item of [left, right]) {
        const row = rows.find(({ _id }) => _id.equals(item.id));
        expect(row).toMatchObject({
          __v: item.version,
          message: item.message,
          suggestion: item.suggestion,
          scoreHint: item.scoreHint,
          createdBy: userIds[0],
          updatedAt: new Date(item.updatedAt),
        });
        for (const key of [
          'expectedVersion',
          'version',
          'expectedRevision',
          'expected',
        ])
          expect(row).not.toHaveProperty(key);
      }
    };
    await check({ ...a, version: 7 }, { ...b, version: 9 });
    const [left, right] = (
      (await teacher.get(url + '/feedback').expect(200)).body as Array<
        FeedbackReceipt | { source: FeedbackSource.AI }
      >
    ).filter((item) => item.source === FeedbackSource.Teacher);
    const [firstSaved, secondSaved] = await runConcurrentOperations([
      () => patchReview(left, newSuggestion),
      () => patchReview(right, { scoreHint: 0 }),
    ]);
    expect([firstSaved.status, secondSaved.status]).toEqual([200, 200]);
    expect(firstSaved.body).toMatchObject({
      id: left.id,
      ...newSuggestion,
      version: 8,
    });
    expect(secondSaved.body).toMatchObject({
      id: right.id,
      scoreHint: 0,
      version: 10,
    });
    await check(
      firstSaved.body as FeedbackReceipt,
      secondSaved.body as FeedbackReceipt,
    );
    expect(await related()).toStrictEqual(before);
  });

  it('fails closed for missing or malformed teacher versions and permits only reads or no-ops at the maximum', async () => {
    const created = await submit(await publish());
    const initial = (await giveFeedback(created).expect(201))
      .body as FeedbackReceipt;
    const url = submissionUrl(created.id);
    const pinned = await readStoredSubmission(created.id);
    const collection = independentDatabase().collection(
      feedback.collection.name,
    );
    const scope = {
      _id: new Types.ObjectId(initial.id),
      submissionId: new Types.ObjectId(created.id),
    };
    const maximum = Number.MAX_SAFE_INTEGER;
    for (const value of [
      undefined,
      null,
      '0',
      -1,
      0.5,
      false,
      [0],
      {},
      maximum + 1,
    ]) {
      expect(
        await collection.updateOne(
          scope,
          value === undefined
            ? { $unset: { __v: '' } }
            : { $set: { __v: value } },
          { timeoutMS: 5000 },
        ),
      ).toMatchObject({ modifiedCount: 1 });
      const before = await readFeedback(created.id);
      for (const operation of [
        () => teacher.get(url + '/feedback'),
        () => student.get(url + '/with-feedback'),
        () => patchReview(initial, newMessage),
        () => giveFeedback(created),
      ])
        expectPersistedDataError(await operation());
      expect(await readFeedback(created.id)).toStrictEqual(before);
    }
    expect(
      await collection.updateOne(
        scope,
        { $set: { __v: maximum } },
        { timeoutMS: 5000 },
      ),
    ).toMatchObject({ modifiedCount: 1 });
    const before = await readFeedback(created.id);
    const [start] = (await teacher.get(url + '/feedback').expect(200))
      .body as FeedbackReceipt[];
    expect(start).toEqual({ ...initial, version: maximum });
    expect(
      (await student.get(url + '/with-feedback').expect(200)).body,
    ).toHaveProperty('feedback', [start]);
    expect((await giveFeedback(created).expect(201)).body).toEqual(start);
    expect(
      (await patchReview(start, { message: start.message }).expect(200)).body,
    ).toEqual(start);
    expectVersionConflict(await patchReview(initial, newMessage));
    expectPersistedDataError(await patchReview(start, fullDraft));
    expect(await readFeedback(created.id)).toStrictEqual(before);
    expect(await readStoredSubmission(created.id)).toStrictEqual(pinned);
  });

  it('requires the stored teacher feedback author and preserves explicit clears and same-value saves', async () => {
    const created = await submit(await publish());
    const url = submissionUrl(created.id) + '/feedback';
    const initial = (await giveFeedback(created).expect(201))
      .body as FeedbackReceipt;
    const id = new Types.ObjectId(initial.id);
    const scope = { _id: id, submissionId: new Types.ObjectId(created.id) };
    const target = `${url}/${initial.id}`;
    expect(initial.createdBy).toBe(userIds[0].toHexString());
    expect(await feedback.collection.findOne(scope)).toMatchObject({
      __v: 0,
      createdBy: userIds[0],
      createdAt: new Date(initial.createdAt),
    });
    const [originalRow] = await readFeedback(created.id);
    const valid = { expectedVersion: initial.version, suggestion: 'denied' };
    for (const expectedVersion of [initial.version, initial.version + 1]) {
      const input = { ...valid, expectedVersion };
      await student.patch(target).send(input).expect(403);
      await otherTeacher.patch(target).send(input).expect(403);
      const mismatch = await teacher
        .patch(target)
        .set('X-Expected-User-Id', userIds[3].toHexString())
        .send(input)
        .expect(409);
      expect(mismatch.body).toHaveProperty('code', 'PAGE_ACCOUNT_MISMATCH');
    }
    await patchReview(initial, {}).expect(400);
    await patchReview(initial, { severity: 'invalid' }).expect(400);
    expect(await readFeedback(created.id)).toStrictEqual([originalRow]);
    expect((await teacher.get(url).expect(200)).body).toEqual([initial]);

    const changedAuthor = await feedback.collection.updateOne(
      { ...scope, createdBy: userIds[0] },
      { $set: { createdBy: userIds[3] } },
    );
    expect(changedAuthor.modifiedCount).toBe(1);
    const mismatchedAuthor = await feedback.collection.findOne(scope);
    await teacher.patch(target).send(valid).expect(403);
    await teacher
      .patch(target)
      .send({ ...valid, expectedVersion: initial.version + 1 })
      .expect(403);
    const conflict = await giveFeedback(created).expect(409);
    expect(conflict.body).toMatchObject({
      message: '已有反馈与本次内容不同，请核对反馈列表后再继续。',
    });
    expect(conflict.body).not.toHaveProperty('code');
    expect(await readFeedback(created.id)).toEqual([mismatchedAuthor]);
    expect((await teacher.get(url).expect(200)).body).toEqual([
      { ...initial, createdBy: userIds[3].toHexString() },
    ]);

    const removedAuthor = await feedback.collection.updateOne(
      { ...scope, createdBy: userIds[3] },
      { $unset: { createdBy: '' } },
    );
    expect(removedAuthor.modifiedCount).toBe(1);
    const persistedFeedback = independentDatabase().collection<StoredFeedback>(
      feedback.collection.name,
    );
    const missingAuthor = await persistedFeedback.findOne(scope, readOptions());
    expect(missingAuthor).toMatchObject({ _id: id });
    expect(missingAuthor).not.toHaveProperty('createdBy');
    const invalidResponses = [
      await teacher.patch(target).send(valid),
      await giveFeedback(created),
    ];
    for (const response of invalidResponses) expectPersistedDataError(response);
    expect(await persistedFeedback.findOne(scope, readOptions())).toEqual(
      missingAuthor,
    );
    expect(
      await persistedFeedback.countDocuments(
        { submissionId: scope.submissionId },
        readOptions(),
      ),
    ).toBe(1);
    const restoredAuthor = await feedback.collection.updateOne(
      { ...scope, createdBy: { $exists: false } },
      { $set: { createdBy: userIds[0] } },
    );
    expect(restoredAuthor.modifiedCount).toBe(1);

    const response = await patchReview(initial, {
      suggestion: '',
      tags: [],
      scoreHint: 0,
    }).expect(200);
    const edited = response.body as FeedbackReceipt;
    const { updatedAt: editedAt, ...editedBody } = edited;
    const { updatedAt: originalAt, ...initialBody } = initial;
    expect(editedBody).toEqual({
      ...initialBody,
      version: initial.version + 1,
      suggestion: '',
      tags: [],
      scoreHint: 0,
    });
    expect(new Date(editedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(originalAt).getTime(),
    );
    const sameValue = (
      await patchReview(edited, { message: edited.message }).expect(200)
    ).body as FeedbackReceipt;
    const { updatedAt, ...sameBody } = sameValue;
    expect(sameBody).toEqual(editedBody);
    expect(updatedAt).toBe(editedAt);
    expect(
      await feedback.findById(id).lean<StoredFeedback>().exec(),
    ).toMatchObject({
      _id: id,
      createdBy: userIds[0],
      createdAt: new Date(initial.createdAt),
      suggestion: '',
      tags: [],
      scoreHint: 0,
      updatedAt: new Date(updatedAt),
    });

    const ai = await feedback.create({
      submissionId: scope.submissionId,
      source: FeedbackSource.AI,
      severity: FeedbackSeverity.Info,
      message: 'AI feedback is read-only',
    });
    const aiScope = { ...scope, _id: ai._id };
    const storedAi = await feedback.collection.findOne(aiScope);
    expect(storedAi).not.toHaveProperty('createdBy');
    const readable = (await student.get(url).expect(200))
      .body as FeedbackResponseDto[];
    const aiResponse = readable.find(({ id }) => id === ai._id.toHexString());
    expect(aiResponse).toMatchObject({ source: FeedbackSource.AI });
    expect(aiResponse).not.toHaveProperty('createdBy');
    expect(aiResponse).not.toHaveProperty('version');
    await teacher
      .patch(`${url}/${ai._id.toHexString()}`)
      .send(valid)
      .expect(403);
    expect(await feedback.collection.findOne(aiScope)).toEqual(storedAi);

    const nativeFeedback = independentDatabase().collection(
      feedback.collection.name,
    );
    const readAi = async () => {
      const response = await student.get(url).expect(200);
      return (response.body as FeedbackResponseDto[]).find(
        ({ id }) => id === ai._id.toHexString(),
      );
    };
    expect(
      await nativeFeedback.updateOne(
        aiScope,
        { $set: { createdBy: userIds[0] } },
        { timeoutMS: 5000 },
      ),
    ).toMatchObject({ modifiedCount: 1 });
    expect(await readAi()).toMatchObject({
      createdBy: userIds[0].toHexString(),
    });
    expect(
      await nativeFeedback.updateOne(
        aiScope,
        { $set: { createdBy: userIds[0].toHexString() } },
        { timeoutMS: 5000 },
      ),
    ).toMatchObject({ modifiedCount: 1 });
    const legacyAi = await readAi();
    expect(legacyAi).toMatchObject({ source: FeedbackSource.AI });
    expect(legacyAi).not.toHaveProperty('createdBy');
  });

  it('returns genuine epoch feedback dates and rejects bad timestamps before a write commits', async () => {
    const created = await submit(await publish());
    const initial = (await giveFeedback(created).expect(201))
      .body as FeedbackReceipt;
    const filter = {
      _id: new Types.ObjectId(initial.id),
      submissionId: new Types.ObjectId(created.id),
    };
    const collection = independentDatabase().collection(
      feedback.collection.name,
    );
    const epoch = new Date(0);
    const url = submissionUrl(created.id) + '/feedback';
    const changed = await collection.updateOne(
      filter,
      { $set: { createdAt: epoch, updatedAt: epoch } },
      { timeoutMS: 5000 },
    );
    expect(changed.modifiedCount).toBe(1);
    const readTypes = () =>
      collection
        .aggregate(
          [
            { $match: filter },
            {
              $project: {
                _id: 0,
                createdType: { $type: '$createdAt' },
                updatedType: { $type: '$updatedAt' },
              },
            },
          ],
          readOptions(),
        )
        .toArray();
    expect(await readTypes()).toEqual([
      { createdType: 'date', updatedType: 'date' },
    ]);
    const list = (await student.get(url).expect(200)).body as FeedbackReceipt[];
    expect(list).toEqual([
      {
        ...initial,
        createdAt: epoch.toISOString(),
        updatedAt: epoch.toISOString(),
      },
    ]);

    const corrupted = await collection.updateOne(
      filter,
      { $set: { createdAt: epoch.toISOString() } },
      { timeoutMS: 5000 },
    );
    expect(corrupted.modifiedCount).toBe(1);
    expect(await readTypes()).toEqual([
      { createdType: 'string', updatedType: 'date' },
    ]);
    const prior = await collection.findOne(filter, readOptions());
    const submissionBefore = await readStoredSubmission(created.id);
    expectPersistedDataError(
      await teacher.patch(`${url}/${initial.id}`).send({
        expectedVersion: initial.version,
        suggestion: 'Rejected change',
      }),
    );
    expectPersistedDataError(await giveFeedback(created));
    await otherStudent.get(url).expect(403);
    expect(await collection.findOne(filter, readOptions())).toEqual(prior);
    expect(await readStoredSubmission(created.id)).toEqual(submissionBefore);
    expect(
      await collection.countDocuments(
        { submissionId: filter.submissionId },
        readOptions(),
      ),
    ).toBe(1);
  });

  it('paginates teacher submissions including legal epoch timestamps and empty pages', async () => {
    const assembly = await publish();
    const created = await submit(assembly);
    const second = await submit(assembly);
    const fixture = independentDatabase().collection(
      submissions.collection.name,
    );
    const epoch = new Date(0);
    const firstFilter = { _id: new Types.ObjectId(created.id) };
    expect(
      (
        await fixture.updateOne(
          firstFilter,
          { $set: { createdAt: epoch, updatedAt: epoch } },
          { timeoutMS: 5000 },
        )
      ).modifiedCount,
    ).toBe(1);
    const ownHistory = `/api/learning-tasks/tasks/${assembly.taskId}/submissions/mine`;
    const teacherHistory = `/api/learning-tasks/tasks/${assembly.taskId}/submissions`;
    const responses = (await student.get(ownHistory).expect(200))
      .body as Array<{ id: string; createdAt: string; updatedAt: string }>;
    expect(responses).toContainEqual(
      expect.objectContaining({
        id: created.id,
        createdAt: epoch.toISOString(),
        updatedAt: epoch.toISOString(),
      }),
    );
    for (const [page, ids] of [
      [1, [second.id]],
      [2, [created.id]],
      [3, []],
    ] as const) {
      const result = (
        await teacher.get(teacherHistory).query({ page, limit: 1 }).expect(200)
      ).body as { items: Array<{ id: string }>; total: number };
      expect(result.total).toBe(2);
      expect(result.items.map(({ id }) => id)).toEqual(ids);
    }
  });

  it('rejects duplicate teacher feedback edits without changing either record', async () => {
    const uniqueKey = {
      submissionId: 1,
      source: 1,
      severity: 1,
      message: 1,
    };
    const indexes = await independentDatabase()
      .collection(feedback.collection.name)
      .indexes({ ...readOptions(), full: true });
    const uniqueIndexes = indexes.filter((index) => index.unique);
    expect(uniqueIndexes.map(({ key }) => Object.entries(key))).toContainEqual(
      Object.entries(uniqueKey),
    );
    expect(indexes.some((index) => Object.hasOwn(index.key, 'type'))).toBe(
      false,
    );

    const created = await submit(await publish());
    const url = submissionUrl(created.id) + '/feedback';
    const payloadA = { ...reviewPayload, message: 'B19 feedback A.' };
    const payloadB = {
      ...reviewPayload,
      message: 'B19 feedback B.',
      suggestion: 'B19 suggestion B.',
      tags: ['readability'],
    };
    const a = (await giveFeedback(created, payloadA).expect(201))
      .body as Resource;
    const b = (await giveFeedback(created, payloadB).expect(201))
      .body as FeedbackReceipt;
    expect(a.id).not.toBe(b.id);

    const readPersisted = async () => {
      const records = await readFeedback(created.id);
      expect(records).toHaveLength(2);
      const recordA = records.find((record) => record._id.toString() === a.id);
      const recordB = records.find((record) => record._id.toString() === b.id);
      if (!recordA || !recordB) throw new Error('Expected feedback A and B');
      return { recordA, recordB };
    };
    const before = await readPersisted();
    expect(before.recordA).toMatchObject(payloadA);
    expect(before.recordB).toMatchObject(payloadB);
    expect(before.recordA.updatedAt).toBeInstanceOf(Date);
    expect(before.recordB.updatedAt).toBeInstanceOf(Date);

    const target = `${url}/${b.id}`;
    const duplicate = await teacher
      .patch(target)
      .send({
        expectedVersion: b.version,
        message: payloadA.message,
        suggestion: 'B19 unsaved draft suggestion.',
        tags: ['correctness'],
      })
      .expect(409);
    const duplicateMessage =
      '该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。';
    expect(duplicate.body).toMatchObject({
      statusCode: 409,
      message: duplicateMessage,
    });
    expect(duplicate.body).not.toHaveProperty('code');
    const afterDuplicate = await readPersisted();
    expect(afterDuplicate).toStrictEqual(before);

    const unrelated = new mongo.MongoServerError({
      code: 11000,
      errmsg: 'Synthetic unrelated feedback duplicate key',
      keyPattern: { _id: 1 },
    });
    const failNextWrite = jest
      .spyOn(feedback.collection, 'findOneAndUpdate')
      .mockRejectedValueOnce(unrelated);
    try {
      await teacher
        .patch(target)
        .send({
          expectedVersion: b.version,
          suggestion: 'Should not be persisted.',
        })
        .expect(500);
    } finally {
      failNextWrite.mockRestore();
    }
    expect(await readPersisted()).toStrictEqual(before);

    const correctedMessage = 'B19 feedback C.';
    const corrected = await teacher
      .patch(target)
      .send({ expectedVersion: b.version, message: correctedMessage })
      .expect(200);
    expect(corrected.body).toMatchObject({
      id: b.id,
      version: 1,
      message: correctedMessage,
    });
    const afterCorrected = await readPersisted();
    expect(afterCorrected.recordA).toStrictEqual(before.recordA);
    expect(afterCorrected.recordB).toMatchObject({
      __v: 1,
      ...payloadB,
      message: correctedMessage,
    });

    const suggestion = 'B19 corrected suggestion.';
    const suggestionOnly = await teacher
      .patch(target)
      .send({
        expectedVersion: (corrected.body as FeedbackReceipt).version,
        suggestion,
      })
      .expect(200);
    expect(suggestionOnly.body).toMatchObject({
      id: b.id,
      version: 2,
      message: correctedMessage,
      suggestion,
    });
    const afterSuggestion = await readPersisted();
    expect(afterSuggestion.recordA).toStrictEqual(before.recordA);
    expect(afterSuggestion.recordB).toMatchObject({
      __v: 2,
      ...payloadB,
      message: correctedMessage,
      suggestion,
    });
    console.info('B19 teacher feedback PATCH verified', {
      submissionId: created.id,
      feedbackA: a.id,
      feedbackB: b.id,
      duplicate: {
        status: duplicate.status,
        message: duplicateMessage,
        beforeAndAfter: {
          aUpdatedAt: afterDuplicate.recordA.updatedAt,
          bUpdatedAt: afterDuplicate.recordB.updatedAt,
        },
      },
      corrected: {
        status: corrected.status,
        id: b.id,
        message: afterCorrected.recordB.message,
      },
      suggestionOnly: {
        status: suggestionOnly.status,
        id: b.id,
        suggestion: afterSuggestion.recordB.suggestion,
      },
    });
  });

  it('fails closed for historical feedback or any historical job state even without reviewStartedAt', async () => {
    // Bypass the review endpoints to exercise existing records without a review pin.
    for (const status of Object.values(AiFeedbackJobStatus)) {
      const created = await submit(await publish());
      const terminal =
        status === AiFeedbackJobStatus.Succeeded ||
        status === AiFeedbackJobStatus.Dead;
      const failed =
        status === AiFeedbackJobStatus.Failed ||
        status === AiFeedbackJobStatus.Dead;
      await jobs.create({
        submissionId: new Types.ObjectId(created.id),
        taskId: new Types.ObjectId(created.taskId),
        classroomTaskId: new Types.ObjectId(created.classroomTaskId),
        studentId: userIds[1],
        status,
        budgetVersion: terminal ? null : 1,
        requests: terminal ? null : [],
        attempts: status === AiFeedbackJobStatus.Pending ? 0 : 1,
        maxAttempts: 3,
        ...(failed
          ? {
              lastError: 'AI_FEEDBACK: TIMEOUT',
              failureCode: 'UPSTREAM_UNAVAILABLE',
            }
          : terminal
            ? { lastError: null, failureCode: null }
            : {}),
      });
      const before = await raw(created.id);
      expect((await detail(student, created.id)).editing.reason).toBe(
        'REVIEW_STARTED',
      );
      await edit(created).expect(409);
      expect(await raw(created.id)).toEqual(before);
    }
    for (const source of Object.values(FeedbackSource)) {
      const created = await submit(await publish());
      await feedback.create({
        submissionId: new Types.ObjectId(created.id),
        source,
        severity: FeedbackSeverity.Info,
        message: 'Historical review',
        ...(source === FeedbackSource.Teacher ? { createdBy: userIds[0] } : {}),
      });
      const before = await raw(created.id);
      expect((await detail(student, created.id)).editing.reason).toBe(
        'REVIEW_STARTED',
      );
      await edit(created).expect(409);
      expect(await raw(created.id)).toEqual(before);
    }
  });

  it('leaves both first and later submissions without jobs or review locks until manual admission', async () => {
    const published = await publish();
    const parent = await readStoredParent(published.id);
    expect(parent).not.toBeNull();
    expect(parent).not.toHaveProperty('coordinationSeq');
    for (const attemptNo of [1, 2]) {
      const created = await submit(published);
      expect(created.attemptNo).toBe(attemptNo);
      expect((await raw(created.id))?.reviewStartedAt).toBeUndefined();
      expect((await detail(student, created.id)).editing.canEdit).toBe(true);
      await noReviewRecords(created.id);
      await edit(created).expect(200);
      expect((await raw(created.id))?.contentRevision).toBe(1);
      expect((await raw(created.id))?.attemptNo).toBe(attemptNo);
      await noReviewRecords(created.id);
      expect(await readStoredParent(published.id)).toStrictEqual({
        ...parent,
        coordinationSeq: attemptNo,
      });
    }
  });

  it('retains admission after feedback failure and lets an explicit same-revision retry reconcile an uncertain result', async () => {
    const created = await submit(await publish());
    const { source, severity, message, tags } = reviewPayload;
    const payload = { source, severity, message, tags };
    const spy = jest
      .spyOn(transactionFeedback, 'create')
      .mockRejectedValueOnce(
        new Error('Synthetic associated feedback write failure'),
      );
    try {
      await giveFeedback(created, payload).expect(500);
    } finally {
      spy.mockRestore();
    }
    const fixed = await detail(student, created.id);
    const afterFailure = await readStoredSubmission(created.id);
    expect(afterFailure).toMatchObject({ __v: 1, contentRevision: 0 });
    expect(fixed.editing.reason).toBe('REVIEW_STARTED');
    expect(fixed.reviewStartedAt).toEqual(expect.any(String));
    await noReviewRecords(created.id);
    await edit(created).expect(409);
    const accepted = (await giveFeedback(created, payload).expect(201))
      .body as Resource;
    const feedbackList = await teacher
      .get(submissionUrl(created.id) + '/feedback')
      .expect(200);
    expect(feedbackList.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: accepted.id,
          message: reviewPayload.message,
        }),
      ]),
    );
    const retried = await giveFeedback(created, {
      ...payload,
      suggestion: null,
      scoreHint: null,
    }).expect(201);
    expect(retried.body).toEqual(accepted);
    await giveFeedback(created, {
      ...payload,
      suggestion: '',
    }).expect(409);
    await giveFeedback(created, {
      ...payload,
      scoreHint: 0,
    }).expect(409);
    await giveFeedback(created, {
      ...payload,
      tags: ['readability'],
    }).expect(409);
    expect(
      await feedback.countDocuments({
        submissionId: new Types.ObjectId(created.id),
      }),
    ).toBe(1);
    expect((await detail(student, created.id)).reviewStartedAt).toBe(
      fixed.reviewStartedAt,
    );
    const saved = await independentDatabase()
      .collection<StoredFeedback>(feedback.collection.name)
      .findOne(
        { _id: new Types.ObjectId(accepted.id) },
        { readPreference: 'primary', signal: AbortSignal.timeout(5000) },
      );
    expect(saved).toMatchObject({ _id: new Types.ObjectId(accepted.id) });
    expect(saved).not.toHaveProperty('suggestion');
    expect(saved).not.toHaveProperty('scoreHint');
    expect(saved).not.toHaveProperty('expectedRevision');
    expect(await readStoredSubmission(created.id)).toEqual(afterFailure);
  });

  it('retains admission after AI Job failure and permits a deliberate same-revision request to complete it', async () => {
    const created = await submit(await publish());
    const spy = jest
      .spyOn(jobService, 'ensureJobForSubmission')
      .mockRejectedValueOnce(
        new Error('Synthetic associated Job write failure'),
      );
    try {
      await askAi(created).expect(500);
    } finally {
      spy.mockRestore();
    }
    const fixed = await detail(student, created.id);
    const afterFailure = await readStoredSubmission(created.id);
    expect(afterFailure).toMatchObject({ __v: 1, contentRevision: 0 });
    expect(fixed.editing.reason).toBe('REVIEW_STARTED');
    await noReviewRecords(created.id);
    await edit(created).expect(409);
    await askAi(created).expect(200);
    expect(
      await jobs.countDocuments({
        submissionId: new Types.ObjectId(created.id),
      }),
    ).toBe(1);
    expect((await detail(student, created.id)).reviewStartedAt).toBe(
      fixed.reviewStartedAt,
    );
    expect(await readStoredSubmission(created.id)).toEqual(afterFailure);
  });

  it('reconciles a write that persisted before an uncertain feedback or AI response without creating duplicates', async () => {
    const created = await submit(await publish());
    const collection = transactionFeedback.collection;
    const insertOne = collection.insertOne.bind(
      collection,
    ) as typeof collection.insertOne;
    let restoreCommit: (() => void) | undefined;
    const feedbackSpy = jest
      .spyOn(collection, 'insertOne')
      .mockImplementationOnce(async (document, options) => {
        const session: unknown = options?.session;
        if (!(session instanceof mongo.ClientSession))
          throw new Error('Expected transactional feedback insert');
        const commit = session.commitTransaction.bind(
          session,
        ) as typeof session.commitTransaction;
        const commitSpy = jest
          .spyOn(session, 'commitTransaction')
          .mockImplementationOnce(async () => {
            await commit();
            throw new mongo.MongoServerError({
              code: 50,
              message:
                'Synthetic feedback commit response lost after persistence',
            });
          });
        restoreCommit = () => commitSpy.mockRestore();
        return insertOne(document, options);
      });
    try {
      await giveFeedback(created).expect(500);
    } finally {
      feedbackSpy.mockRestore();
      restoreCommit?.();
    }
    const pinned = await readStoredSubmission(created.id);
    expect(pinned).toMatchObject({ __v: 1, contentRevision: 0 });
    const observed = (
      await teacher.get(submissionUrl(created.id) + '/feedback').expect(200)
    ).body as Resource[];
    expect(observed).toHaveLength(1);
    const committed = await readFeedback(created.id);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      ...reviewPayload,
      _id: new Types.ObjectId(observed[0].id),
      createdBy: userIds[0],
    });
    expect(observed[0]).toMatchObject(reviewPayload);
    const retry = (await giveFeedback(created).expect(201)).body as Resource;
    expect(retry.id).toBe(observed[0].id);
    expect(await readFeedback(created.id)).toStrictEqual(committed);
    expect(await readStoredSubmission(created.id)).toEqual(pinned);
    expect((await detail(student, created.id)).editing.reason).toBe(
      'REVIEW_STARTED',
    );

    const aiSubmission = await submit(await publish());
    const actualEnsure = jobService.ensureJobForSubmission.bind(
      jobService,
    ) as AiFeedbackJobService['ensureJobForSubmission'];
    const jobSpy = jest
      .spyOn(jobService, 'ensureJobForSubmission')
      .mockImplementationOnce(async (submission) => {
        await actualEnsure(submission);
        throw new Error('Synthetic AI response lost after persistence');
      });
    try {
      await askAi(aiSubmission).expect(500);
    } finally {
      jobSpy.mockRestore();
    }
    const pinnedAi = await readStoredSubmission(aiSubmission.id);
    expect(pinnedAi).toMatchObject({ __v: 1, contentRevision: 0 });
    const existing = await jobs
      .findOne({ submissionId: new Types.ObjectId(aiSubmission.id) })
      .lean()
      .exec();
    expect(existing).not.toBeNull();
    const aiRetry = (await askAi(aiSubmission).expect(200)).body as {
      jobId: string;
    };
    expect(aiRetry.jobId).toBe(existing!._id.toString());
    expect(await readStoredSubmission(aiSubmission.id)).toEqual(pinnedAi);
    expect(
      await jobs.countDocuments({
        submissionId: new Types.ObjectId(aiSubmission.id),
      }),
    ).toBe(1);
  });

  it('asks the teacher to reconcile an exact duplicate POST when a concurrent PATCH changes its key', async () => {
    const created = await submit(await publish());
    const url = submissionUrl(created.id) + '/feedback';
    const submissionId = new Types.ObjectId(created.id);
    const payload = {
      ...reviewPayload,
      message: '原教师反馈 A',
      suggestion: '',
      tags: ['naming', 'readability'],
      scoreHint: 0,
    };
    const updatedMessage = '已修改教师反馈 B';
    const initial = (await giveFeedback(created, payload).expect(201))
      .body as FeedbackReceipt;
    expect(initial).toMatchObject({ suggestion: '', scoreHint: 0 });
    const reordered = await giveFeedback(created, {
      ...payload,
      tags: ['readability', 'naming'],
    }).expect(201);
    expect(reordered.body).toEqual(initial);
    const otherPayload = await giveFeedback(created, {
      ...payload,
      suggestion: '同一复合键，不同建议',
    }).expect(409);
    const publicConflictMessage =
      '已有反馈与本次内容不同，请核对反馈列表后再继续。';
    expect(otherPayload.body).toMatchObject({ message: publicConflictMessage });

    const readback = readbackConnection?.db;
    if (!readback) throw new Error('Missing guarded feedback readback');
    const collection = transactionFeedback.collection;
    const insertOne = collection.insertOne.bind(
      collection,
    ) as typeof collection.insertOne;
    const findOne = collection.findOne.bind(
      collection,
    ) as typeof collection.findOne;
    const reached = requestCheckpoint();
    const released = requestCheckpoint();
    const uniqueKey = {
      submissionId: 1,
      source: 1,
      severity: 1,
      message: 1,
    };
    let duplicate: { code?: number; keyPattern?: unknown } | undefined;
    const insertSpy = jest
      .spyOn(collection, 'insertOne')
      .mockImplementation(async (document, options) => {
        try {
          return await insertOne(document, options);
        } catch (error) {
          if (
            error instanceof mongo.MongoServerError &&
            document.message === payload.message
          ) {
            const { code, keyPattern } = error as {
              code?: number;
              keyPattern?: unknown;
            };
            duplicate = { code, keyPattern };
          }
          throw error;
        }
      });
    const lookupSpy = jest
      .spyOn(collection, 'findOne')
      .mockImplementation(async (filter, options) => {
        if (
          filter.submissionId instanceof Types.ObjectId &&
          submissionId.equals(filter.submissionId) &&
          filter.message === payload.message
        ) {
          reached.resolve();
          await released.promise;
        }
        return findOne(filter, options);
      });

    const post = giveFeedback(created, payload).then((response) => response);
    let response: request.Response;
    try {
      await waitForRequestCheckpoint(
        reached.promise,
        post,
        'Feedback duplicate lookup',
      );
      expect(duplicate).toEqual({ code: 11000, keyPattern: uniqueKey });
      const patch = await teacher
        .patch(`${url}/${initial.id}`)
        .send({ expectedVersion: initial.version, message: updatedMessage })
        .expect(200);
      expect(patch.body).toMatchObject({
        version: 1,
        id: initial.id,
        message: updatedMessage,
      });
      released.resolve();
      response = await post;
    } finally {
      released.resolve();
      try {
        await Promise.allSettled([post]);
      } finally {
        insertSpy.mockRestore();
        lookupSpy.mockRestore();
      }
    }

    const list = (await teacher.get(url).expect(200)).body as FeedbackReceipt[];
    const documents = await readback
      .collection<StoredFeedback>(collection.name)
      .find(
        { submissionId },
        { readPreference: 'primary', signal: AbortSignal.timeout(5000) },
      )
      .toArray();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: initial.id,
      version: 1,
      message: updatedMessage,
    });
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({
      __v: 1,
      _id: new Types.ObjectId(initial.id),
      message: updatedMessage,
    });
    console.info('06 feedback POST/PATCH race', {
      namespace,
      feedbackId: initial.id,
      actualDuplicateCode: duplicate?.code,
      actualDuplicateKeyPattern: duplicate?.keyPattern,
      postStatus: response.status,
      listed: { count: list.length, message: list[0].message },
      independentMongo: {
        count: documents.length,
        message: documents[0].message,
      },
    });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ message: publicConflictMessage });
    expect(response.body).not.toHaveProperty('code');
  });

  it('does not reinterpret an unrelated duplicate-key failure as a successful feedback retry', async () => {
    const created = await submit(await publish());
    await giveFeedback(created).expect(201);
    const before = await feedback
      .findOne({ submissionId: new Types.ObjectId(created.id) })
      .lean()
      .exec();
    const unrelated = Object.assign(
      new Error('Synthetic unrelated duplicate key'),
      {
        code: 11000,
        keyPattern: { _id: 1 },
        keyValue: { _id: new Types.ObjectId() },
      },
    );
    const spy = jest
      .spyOn(transactionFeedback, 'create')
      .mockRejectedValueOnce(unrelated);
    try {
      await giveFeedback(created).expect(500);
    } finally {
      spy.mockRestore();
    }
    expect(
      await feedback
        .findOne({ submissionId: new Types.ObjectId(created.id) })
        .lean()
        .exec(),
    ).toEqual(before);
    expect((await detail(student, created.id)).editing.reason).toBe(
      'REVIEW_STARTED',
    );
  });

  it('allows the owner student to reconcile a failed manual job write without reopening edits', async () => {
    const created = await submit(await publish());
    const spy = jest
      .spyOn(jobs, 'create')
      .mockRejectedValueOnce(new Error('Synthetic manual job write failure'));
    try {
      await askAi(created, student).expect(500);
    } finally {
      spy.mockRestore();
    }
    expect((await detail(student, created.id)).editing.reason).toBe(
      'REVIEW_STARTED',
    );
    await noReviewRecords(created.id);
    await edit(created).expect(409);
    await askAi(created, student).expect(200);
    expect(
      await jobs.countDocuments({
        submissionId: new Types.ObjectId(created.id),
      }),
    ).toBe(1);
  });

  it.each([
    { latenessMs: 0, isLate: false, lateBySeconds: 0 },
    { latenessMs: 750, isLate: true, lateBySeconds: 0 },
    { latenessMs: 2500, isLate: true, lateBySeconds: 2 },
  ])(
    'persists first lateness for a controlled $latenessMs ms difference and preserves it on edit',
    async ({ latenessMs, isLate, lateBySeconds }) => {
      const instance = await publish();
      const now = Date.now();
      const configured = await teacher
        .patch(instanceUrl(instance.id))
        .send({
          expectedVersion: instance.version,
          dueAt: new Date(now - latenessMs),
          allowLate: true,
        })
        .expect(200);
      const firstFacts = { submittedAt: new Date(now), isLate, lateBySeconds };
      const responseFacts = {
        ...firstFacts,
        submittedAt: firstFacts.submittedAt.toISOString(),
      };
      freezeSubmissionClock(now);
      try {
        const created = await submit(configured.body as Published);
        expect(created).toMatchObject(responseFacts);
        expect(await readStoredSubmission(created.id)).toMatchObject(
          firstFacts,
        );
        expect(await detail(student, created.id)).toMatchObject(responseFacts);
        expect(await detail(teacher, created.id)).toMatchObject(responseFacts);
        jest.setSystemTime(now + 6000);
        const edited = await edit(created).expect(200);
        expect(edited.body).toMatchObject({
          ...responseFacts,
          contentRevision: 1,
          lastEditIsLate: true,
          lastEditedAt: new Date(now + 6000).toISOString(),
        });
        expect(await readStoredSubmission(created.id)).toMatchObject({
          ...firstFacts,
          contentRevision: 1,
          lastEditIsLate: true,
          lastEditedAt: new Date(now + 6000),
        });
        await noReviewRecords(created.id);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('reads a stored epoch submittedAt even when createdAt is later', async () => {
    const created = await submit(await publish());
    const before = await readStoredSubmission(created.id);
    if (!before?.createdAt)
      throw new Error('Submission fixture missing createdAt');
    const epoch = new Date(0);
    expect(before.createdAt.getTime()).toBeGreaterThan(epoch.getTime());
    expect(
      await writeFirstFactsFixture(created.id, {
        $set: { submittedAt: epoch },
      }),
    ).toMatchObject({ modifiedCount: 1 });
    const expected = {
      submittedAt: epoch.toISOString(),
      isLate: false,
      lateBySeconds: 0,
    };
    expect(await detail(student, created.id)).toMatchObject(expected);
    expect(await detail(teacher, created.id)).toMatchObject(expected);
    expect((await edit(created).expect(200)).body).toMatchObject(expected);
    expect(await readStoredSubmission(created.id)).toMatchObject({
      createdAt: before.createdAt,
      submittedAt: epoch,
      isLate: false,
      lateBySeconds: 0,
    });
  });

  it('accepts whitespace text and rejects empty strings on direct POST and PATCH', async () => {
    const instance = await publish();
    const blank = { codeText: '\n\t ', language: ' \t', submissionNote: '' };
    const created = await submit(instance, blank);
    expect(created.content).toEqual(blank);
    for (const content of [
      { ...blank, codeText: '' },
      { ...blank, language: '' },
    ]) {
      await student
        .post(instanceUrl(instance.id) + '/submissions')
        .send({ content, expectedClassroomTaskVersion: instance.version })
        .expect(400);
      await edit(created, content).expect(400);
    }
    const saved = { ...blank, codeText: '\r\n  \t', language: '\n ' };
    expect((await edit(created, saved).expect(200)).body).toMatchObject({
      language: saved.language,
      content: saved,
      contentRevision: 1,
    });
    expect(await detail(student, created.id)).toMatchObject({ content: saved });
    expect(await detail(teacher, created.id)).toMatchObject({ content: saved });
    expect(await readStoredSubmission(created.id)).toMatchObject({
      content: saved,
      contentRevision: 1,
    });
  });

  it.each(['codeText', 'language'] as const)(
    'preserves exact stored submission %s on text-consuming reads and edit receipts',
    async (field) => {
      const instance = await publish();
      const created = await submit(instance);
      const url = submissionUrl(created.id);
      const templateList = `/api/learning-tasks/tasks/${instance.taskId}/submissions`;
      const compactList = `${instanceUrl(instance.id)}/submissions`;
      const collection = independentDatabase().collection(
        submissions.collection.name,
      );
      const httpTimeout = { response: 10000, deadline: 15000 };
      const match = {
        _id: new Types.ObjectId(created.id),
        studentId: userIds[1],
      };
      const types = () =>
        collection
          .aggregate<{ codeText: string; language: string }>(
            [
              { $match: match },
              {
                $project: {
                  _id: 0,
                  codeText: { $type: '$content.codeText' },
                  language: { $type: '$content.language' },
                },
              },
            ],
            readOptions(),
          )
          .next();
      const reads = [
        () => student.get(url),
        () => teacher.get(url),
        () => student.get(`${url}/with-feedback`),
        () => teacher.get(`${url}/with-feedback`),
        () => student.get(`${templateList}/mine`),
        () => teacher.get(templateList),
      ];
      const stringTypes = await types();
      expect(stringTypes).toEqual({ codeText: 'string', language: 'string' });
      for (const send of reads) {
        const response = await send().timeout(httpTimeout).expect(200);
        expect(response.text).toContain(JSON.stringify(original[field]));
      }

      const compact = await teacher
        .get(compactList)
        .timeout(httpTimeout)
        .expect(200);
      const { items } = compact.body as { items: unknown[] };
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ id: created.id, attemptNo: 1 });
      expect(items[0]).not.toHaveProperty('content');
      expect(compact.text).not.toContain(JSON.stringify(original[field]));
      await otherStudent.get(url).timeout(httpTimeout).expect(403);
      await otherStudent
        .get(`${url}/with-feedback`)
        .timeout(httpTimeout)
        .expect(403);
      await student
        .get(submissionUrl(new Types.ObjectId().toString()))
        .expect(404);
      const receipt = await edit(created).timeout(httpTimeout).expect(200);
      expect(receipt.body).toMatchObject({
        id: created.id,
        attemptNo: 1,
        contentRevision: 1,
        content: changed,
        language: changed.language,
      });
      expect(await types()).toEqual(stringTypes);
      expect(await readStoredSubmission(created.id)).toMatchObject({
        contentRevision: 1,
        content: changed,
      });
      for (const send of reads) {
        const response = await send().timeout(httpTimeout).expect(200);
        expect(response.text).toContain(JSON.stringify(changed[field]));
      }
    },
  );

  it.each([
    { label: 'missing submittedAt', update: { $unset: { submittedAt: '' } } },
    { label: 'null submittedAt', update: { $set: { submittedAt: null } } },
    { label: 'string isLate', update: { $set: { isLate: 'false' } } },
    { label: 'fractional seconds', update: { $set: { lateBySeconds: 0.5 } } },
  ])('rejects editing with $label without write', async ({ update }) => {
    const created = await submit(await publish());
    expect(await writeFirstFactsFixture(created.id, update)).toMatchObject({
      matchedCount: 1,
      modifiedCount: 1,
    });
    const bad = await readStoredSubmission(created.id);
    expect(bad).toMatchObject({ content: original, contentRevision: 0 });
    expectPersistedDataError(await edit(created));
    await otherStudent.get(submissionUrl(created.id)).expect(403);
    await edit(created, changed, otherStudent).expect(403);
    expect(await readStoredSubmission(created.id)).toEqual(bad);
    await noReviewRecords(created.id);
  });

  it('preserves first-submission facts when admitting teacher feedback and AI feedback', async () => {
    const created = await submit(await publish());
    const before = await readStoredSubmission(created.id);
    if (!before) throw new Error('New submission was not stored');
    await giveFeedback(created).expect(201);
    await askAi(created).expect(200);
    const stored = await readStoredSubmission(created.id);
    expect(stored).toMatchObject({
      submittedAt: before.submittedAt,
      isLate: before.isLate,
      lateBySeconds: before.lateBySeconds,
      contentRevision: 0,
      content: original,
    });
  });

  it('rejects a missing revision on editing, feedback, and AI writes without backfill', async () => {
    const created = await submit(await publish());
    await removeStoredRevision(created.id);
    const before = await readStoredSubmission(created.id);
    expect(before).toMatchObject({ content: original });
    expect(before).not.toHaveProperty('contentRevision');
    expect(before).not.toHaveProperty('reviewStartedAt');
    await otherStudent.get(submissionUrl(created.id)).expect(403);
    await edit(created, changed, otherStudent).expect(403);
    expect(await readStoredSubmission(created.id)).toEqual(before);

    const edited = await edit(created);
    const reviewed = await giveFeedback(created);
    const requested = await askAi(created);
    for (const response of [edited, reviewed, requested])
      expectPersistedDataError(response);
    expect(await readStoredSubmission(created.id)).toEqual(before);
    await noReviewRecords(created.id);
    console.info(
      JSON.stringify({
        stage: 'submission-revision-missing',
        http: {
          edit: edited.status,
          feedback: reviewed.status,
          ai: requested.status,
        },
        missingRevisionPreserved: true,
        reviewStartedAtPresent: false,
        feedbacks: 0,
        jobs: 0,
      }),
    );
  });

  it('rejects missing, malformed and unsafe submission versions on every dependent operation', async () => {
    const created = await submit(await publish());
    const path = submissionUrl(created.id);
    const list = '/api/learning-tasks/tasks/' + created.taskId + '/submissions';
    for (const value of [
      undefined,
      null,
      '0',
      [0],
      {},
      false,
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(
        await writeFirstFactsFixture(
          created.id,
          value === undefined
            ? { $unset: { __v: '' } }
            : { $set: { __v: value } },
        ),
      ).toMatchObject({ modifiedCount: 1 });
      const corrupt = await readStoredSubmission(created.id);
      await otherStudent.get(path).expect(403);
      await edit(created, changed, otherStudent).expect(403);
      for (const send of [
        () => student.get(path),
        () => teacher.get(path + '/with-feedback'),
        () => student.get(list + '/mine'),
        () => teacher.get(list),
        () => edit(created),
        () => giveFeedback(created),
        () => askAi(created),
      ]) {
        expectPersistedDataError(await send());
      }
      expect(await readStoredSubmission(created.id)).toEqual(corrupt);
      await noReviewRecords(created.id);
    }
  });

  it('accepts a no-op at the maximum business version without allowing a partial edit or pin', async () => {
    const created = await submit(await publish());
    const version = Number.MAX_SAFE_INTEGER;
    expect(
      await writeFirstFactsFixture(created.id, { $set: { __v: version } }),
    ).toMatchObject({ modifiedCount: 1 });
    const before = await readStoredSubmission(created.id);
    const current = await detail(student, created.id);
    expect(current).toMatchObject({ version, contentRevision: 0 });
    expectVersionConflict(await edit(created, original));
    expectVersionConflict(await edit(created, changed));
    const same = await edit(current, original).expect(200);
    expect(same.body).toEqual(current);
    expectPersistedDataError(await edit(current));
    expectPersistedDataError(await giveFeedback(current));
    expectPersistedDataError(await askAi(current));
    expect(await readStoredSubmission(created.id)).toEqual(before);
    await noReviewRecords(created.id);
  });

  it('continues reviewing an already pinned submission at the maximum business version', async () => {
    const created = await submit(await publish());
    const maximum = Number.MAX_SAFE_INTEGER;
    expect(
      await writeFirstFactsFixture(created.id, { $set: { __v: maximum - 1 } }),
    ).toMatchObject({ modifiedCount: 1 });
    const seen = await detail(teacher, created.id);
    const initial = await giveFeedback(seen).expect(201);
    const pinned = await readStoredSubmission(created.id);
    expect(pinned).toMatchObject({ __v: maximum, contentRevision: 0 });
    expect(pinned?.reviewStartedAt).toBeInstanceOf(Date);
    expect((await giveFeedback(seen).expect(201)).body).toEqual(initial.body);
    await giveFeedback(seen, {
      ...reviewPayload,
      message: 'Review again',
    }).expect(201);
    await askAi(seen).expect(200);
    expect(await readStoredSubmission(created.id)).toEqual(pinned);
    expect(await detail(student, created.id)).toMatchObject({
      version: maximum,
      contentRevision: 0,
      editing: { reason: 'REVIEW_STARTED' },
    });
  });

  it('returns the legal maximum revision and rejects an edit that would overflow it', async () => {
    const created = await submit(await publish());
    const revision = Number.MAX_SAFE_INTEGER;
    expect(
      await writeFirstFactsFixture(created.id, {
        $set: { contentRevision: revision },
      }),
    ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
    const before = await readStoredSubmission(created.id);
    expect(await detail(student, created.id)).toMatchObject({
      contentRevision: revision,
      editing: { canEdit: false, reason: 'INVALID_STATE' },
    });
    expectInvalidSubmissionState(await edit(created));
    expect(await readStoredSubmission(created.id)).toEqual(before);
    await noReviewRecords(created.id);
  });

  it('rejects invalid revisions, review states, and edit facts where used without repairing them', async () => {
    // Raw collection writes are restricted to these intentional corruption-only fixtures.
    const invalidFields: Record<string, unknown>[] = [
      ...[null, '0', [0], mongo.Decimal128.fromString('0'), -1, 0.5].map(
        (contentRevision) => ({ contentRevision }),
      ),
      ...[null, '2026-01-01', 0].map((reviewStartedAt) => ({
        reviewStartedAt,
      })),
      { status: 'UNKNOWN' },
      { lastEditIsLate: true },
      { lastEditedAt: '2026-01-01', lastEditIsLate: false },
      {
        lastEditedAt: new Date('2026-01-01T00:00:00Z'),
        lastEditIsLate: 'false',
      },
    ];
    for (const fields of invalidFields) {
      const created = await submit(await publish());
      const database = submissions.db.db;
      if (!database) throw new Error('Missing connected test database');
      await database
        .collection(submissions.collection.name)
        .updateOne({ _id: new Types.ObjectId(created.id) }, { $set: fields });
      const before = await raw(created.id);
      const invalidRevision = 'contentRevision' in fields;
      if (!invalidRevision) {
        const response = await detail(student, created.id);
        expect(response.editing.canEdit).toBe(false);
        if ('lastEditIsLate' in fields) {
          expect(response.lastEditIsLate).toBe(
            typeof fields.lastEditIsLate === 'boolean'
              ? fields.lastEditIsLate
              : null,
          );
        }
      }
      const responses = [await edit(created)];
      if (!('lastEditIsLate' in fields)) {
        responses.push(await giveFeedback(created), await askAi(created));
      }
      for (const response of responses) {
        if (invalidRevision) expectPersistedDataError(response);
        else expectInvalidSubmissionState(response);
      }
      expect(await raw(created.id)).toEqual(before);
      await noReviewRecords(created.id);
    }
  });
});

import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import {
  Aggregate,
  Model,
  Query,
  STATES,
  Types,
  mongo,
  type Connection,
} from 'mongoose';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
} from '../src/lib/classroom-task-transaction';
import { User } from '../src/modules/users/schemas/user.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { ClassroomTasksService } from '../src/modules/classrooms/classroom-tasks/services/classroom-tasks.service';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { AiContextReaderService } from '../src/modules/learning-tasks/ai-context/ai-context-reader.service';
import {
  Submission,
  SubmissionStatus,
} from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSource,
  FeedbackSeverity,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackJobService } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-job.service';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';
import { DefaultStubAiFeedbackProvider } from '../src/modules/learning-tasks/ai-feedback/services/default-stub-ai-feedback.provider';
import { LearningTasksModule } from '../src/modules/learning-tasks/learning-tasks.module';
import { ClassroomTaskResponseDto } from '../src/modules/classrooms/classroom-tasks/dto/classroom-task-response.dto';
import { SubmissionResponseDto } from '../src/modules/learning-tasks/dto/submission-response.dto';
import { SubmissionDetailResponseDto } from '../src/modules/learning-tasks/dto/submission-detail-response.dto';
import { FeedbackResponseDto } from '../src/modules/learning-tasks/dto/feedback-response.dto';

jest.setTimeout(90000);
type Agent = ReturnType<typeof request.agent>;
type Resource = { id: string; joinCode?: string };
type TemplateReceipt = { id: string; version: number };
type List = { total: number; items: Array<{ id: string }> };
type TemplateSummary = {
  submissionsCount: number;
  distinctStudentsCount: number;
};
type TemplateStats = TemplateSummary & { topTags: string[] };
type TemplateIssues = {
  summary: TemplateSummary;
  topTags: unknown[];
  examples: Array<{
    tag: string;
    count: number;
    samples: Array<{ message: string }>;
  }>;
};
const dbOptions = { timeoutMS: 5000, readPreference: 'primary' } as const;

function expectGenericPersistedDataError(response: request.Response) {
  expect(response.status).toBe(500);
  const body = response.body as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual([
    'message',
    'path',
    'statusCode',
    'timestamp',
  ]);
  expect(body).toMatchObject({
    statusCode: 500,
    message: 'Internal server error',
  });
  expect(typeof body.path).toBe('string');
  expect(typeof body.timestamp).toBe('string');
}

function withinReadBarrier<T>(
  promise: Promise<T>,
  phase = '33C report read barrier',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${phase} expired`)), 7000);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createReadBarrier(phase: string) {
  let reach = () => {};
  let release = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    waitUntilHeld: <T>(
      request: Promise<T>,
      describeEarlyResponse?: (value: T) => string,
    ) =>
      withinReadBarrier(
        Promise.race([
          reached,
          request.then((value) => {
            const details = describeEarlyResponse?.(value) ?? '';
            throw new Error(`Request completed before ${phase}${details}`);
          }),
        ]),
        phase,
      ),
    hold: () => {
      reach();
      return withinReadBarrier(released, phase);
    },
    release: () => release(),
  };
}

const oldContent = {
  title: 'Frozen A requirements',
  description:
    'A description\nKeep original external link https://example.invalid/a',
  knowledgeModule: 'old-module',
  courseLabel: 'Java 程序设计',
  difficulty: 'easy',
  rubric: { criterion: 'old rubric' },
};
const newContent = {
  title: 'Frozen B requirements',
  description: 'B changed description',
  knowledgeModule: 'new-module',
  courseLabel: 'Java 程序设计',
  difficulty: 'hard',
  rubric: { criterion: 'new rubric' },
};
const code =
  '===== FILE: src/Alpha.ts =====\nexport const alpha = 1;\n===== FILE: src/Beta.ts =====\nexport const beta = 2;';
const note = '  NOTE_ONLY_A1_独立标记\n\t说明保留缩进和换行。\n';

describe('A1 classroom text task backend contract (HTTP)', () => {
  let app: INestApplication<App>;
  let moduleFixture: TestingModule | undefined;
  let businessConnection: Connection | undefined;
  let independent: Connection | undefined;
  let fixtureWritesAllowed = false;
  let instances: Model<ClassroomTask>, tasks: Model<Task>;
  let submissions: Model<Submission>,
    feedback: Model<Feedback>,
    jobs: Model<AiFeedbackJob>;
  let teacherA: Agent, teacherB: Agent, studentA: Agent, studentB: Agent;
  let classA: Resource, classB: Resource;
  let studentBEnrollmentVersion: number;
  let taskId: string,
    instanceA: ClassroomTaskResponseDto,
    instanceB: ClassroomTaskResponseDto;
  let first: SubmissionResponseDto,
    second: SubmissionResponseDto,
    foreign: SubmissionResponseDto;
  const userIds = Array.from({ length: 4 }, () => new Types.ObjectId());
  const teacherIds = userIds.slice(0, 2);
  const studentIds = userIds.slice(2);
  const namespace = 'a1-text-' + Date.now();

  const database = () => {
    if (!independent?.db) throw new Error('Missing independent test database');
    return independent.db;
  };

  const createTemplate = async (
    agent: Agent,
    content = oldContent,
    visibility = 'SHARED',
  ) => {
    const res = await agent
      .post('/api/learning-tasks/tasks')
      .send({ ...content, visibility, status: 'PUBLISHED' })
      .expect(201);
    return res.body as TemplateReceipt;
  };
  const makeTask = async (...args: Parameters<typeof createTemplate>) =>
    (await createTemplate(...args)).id;
  const publish = async (
    agent: Agent,
    classroom: Resource,
    { id, version }: TemplateReceipt,
  ) => {
    const res = await agent
      .post('/api/classrooms/' + classroom.id + '/tasks')
      .send({
        taskId: id,
        expectedTaskVersion: version,
        settings: { allowLate: true },
      })
      .expect(201);
    const body = res.body as ClassroomTaskResponseDto;
    expect(body).toMatchObject({ version: 0, taskId: id, status: 'ACTIVE' });
    for (const key of ['__v', 'coordinationSeq', 'aiContextRefs']) {
      expect(body).not.toHaveProperty(key);
      expect(body.task).not.toHaveProperty(key);
    }
    expect(body.task).not.toHaveProperty('version');
    return body;
  };
  const submit = async (
    agent: Agent,
    classroom: Resource,
    instance: ClassroomTaskResponseDto,
    content: Record<string, unknown> = {
      codeText: code,
      language: 'typescript',
      submissionNote: note,
    },
  ) => {
    const res = await agent
      .post(
        '/api/classrooms/' +
          classroom.id +
          '/tasks/' +
          instance.id +
          '/submissions',
      )
      .send({
        expectedClassroomTaskVersion: instance.version,
        content,
        meta: { aiUsageDeclaration: 'Brainstorming only' },
      })
      .expect(201);
    return res.body as SubmissionResponseDto;
  };
  const ask = (agent: Agent, id: string) =>
    agent
      .post('/api/learning-tasks/submissions/' + id + '/ai-feedback/request')
      .send({ expectedRevision: 0 });
  const getDetail = async (agent: Agent, id: string) =>
    (await agent.get('/api/learning-tasks/submissions/' + id).expect(200))
      .body as SubmissionDetailResponseDto;

  const processOwned = async (batch: number) => {
    const owned = await submissions
      .find({ studentId: { $in: userIds } })
      .select('_id')
      .lean()
      .exec();
    expect(
      await jobs.countDocuments({
        status: {
          $in: [
            AiFeedbackJobStatus.Pending,
            AiFeedbackJobStatus.Failed,
            AiFeedbackJobStatus.Running,
          ],
        },
        submissionId: { $nin: owned.map((s) => s._id) },
      }),
    ).toBe(0);
    return app.get(AiFeedbackProcessor).processOnce(batch);
  };
  beforeAll(async () => {
    businessConnection = await openAuthTestConnection();
    independent = await openAuthTestConnection();
    moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(businessConnection)
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    const appConnection = app.get<Connection>(getConnectionToken());
    const transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    await assertAuthTestConnection(appConnection);
    await assertAuthTestConnection(transactionConnection);
    const users = app.get<Model<User>>(getModelToken(User.name));
    instances = app.get(getModelToken(ClassroomTask.name));
    tasks = app.get(getModelToken(Task.name));
    submissions = app.get(getModelToken(Submission.name));
    feedback = app.get(getModelToken(Feedback.name));
    jobs = app.get(getModelToken(AiFeedbackJob.name));
    await runClassroomReadSnapshot(transactionConnection, (snapshot) =>
      snapshot
        .model(submissions)
        .exists({ _id: new Types.ObjectId() })
        .session(snapshot.session)
        .setOptions(snapshot.readOptions())
        .exec(),
    );
    const config = app.get(ConfigService);
    expect(config.get('AI_FEEDBACK_PROVIDER')).toBe('stub');
    expect(config.get('AI_FEEDBACK_WORKER_ENABLED')).toBe(false);
    expect(config.get('MAIL_PROVIDER')).toBe('log');
    config.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
    appConnection.set('maxTimeMS', 10000);
    await app.init();
    expect(
      await jobs.countDocuments({
        status: {
          $in: [
            AiFeedbackJobStatus.Pending,
            AiFeedbackJobStatus.Failed,
            AiFeedbackJobStatus.Running,
          ],
        },
      }),
    ).toBe(0);
    console.info('A1 database gates passed', {
      purpose: 'standard_test',
      default: appConnection.db?.databaseName,
      transaction: transactionConnection.db?.databaseName,
      independent: database().databaseName,
      snapshot: 'committed',
      namespace,
    });
    const agents: Agent[] = [];
    fixtureWritesAllowed = true;
    for (const role of [
      'teacher',
      'teacher',
      'student',
      'student',
    ] satisfies User['roles']) {
      const email = namespace + '-' + agents.length + '@example.invalid';
      await users.create({
        _id: userIds[agents.length],
        email,
        passwordHash: await bcrypt.hash('TeacherPass123!', 10),
        roles: [role],
      });
      const agent = request
        .agent(app.getHttpServer())
        .timeout({ response: 5000, deadline: 10000 });
      await agent
        .post('/api/auth/login')
        .send({ email, password: 'TeacherPass123!' })
        .expect(201);
      agents.push(agent);
    }
    [teacherA, teacherB, studentA, studentB] = agents;
    const created: Resource[] = [];
    for (const agent of [teacherA, teacherB]) {
      const course = (
        await agent
          .post('/api/courses')
          .send({
            code: namespace + '-' + created.length,
            name: 'Synthetic A1 Course',
            term: '2026',
          })
          .expect(201)
      ).body as Resource;
      const classroom = (
        await agent
          .post('/api/classrooms')
          .send({ courseId: course.id, name: 'Synthetic A1 Classroom' })
          .expect(201)
      ).body as Resource;
      created.push(classroom);
    }
    [classA, classB] = created;
    await studentA
      .post('/api/classrooms/join')
      .send({ joinCode: classA.joinCode })
      .expect(201);
    const joined = await studentB
      .post('/api/classrooms/join')
      .send({ joinCode: classB.joinCode })
      .expect(201);
    studentBEnrollmentVersion = (
      joined.body as { enrollment: { version: number } }
    ).enrollment.version;
  });

  afterAll(async () => {
    await runFixtureSteps(
      {
        closeApp: async () => {
          try {
            if (app) await app.close();
            else await moduleFixture?.close();
          } finally {
            if (
              businessConnection &&
              businessConnection.readyState !== STATES.disconnected
            ) {
              await businessConnection.close();
            }
          }
        },
        cleanup: () => fixtureWritesAllowed && cleanupFixtures(),
        closeReadback: () => independent?.close(),
        restoreEnvironment: () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  async function cleanupFixtures() {
    const db = database();
    const findIds = async (
      collection: string,
      filter: mongo.Filter<mongo.Document>,
    ) =>
      (
        await db
          .collection(collection)
          .find(filter, { ...dbOptions, projection: { _id: 1 } })
          .toArray()
      ).map(({ _id }) => _id);
    const ownClassrooms = { teacherId: { $in: teacherIds } };
    const ownInstances = {
      classroomId: { $in: await findIds('classrooms', ownClassrooms) },
    };
    const ownSubmissions = { studentId: { $in: studentIds } };
    const submissionLinks = {
      submissionId: { $in: await findIds('submissions', ownSubmissions) },
    };
    const authorScope = { createdBy: { $in: teacherIds } };
    const accountLinks = { userId: { $in: userIds } };
    await cleanupFixtureRows(
      db,
      db,
      {
        feedbacks: ['feedbacks', submissionLinks],
        jobs: ['aifeedbackjobs', submissionLinks],
        submissions: ['submissions', ownSubmissions],
        enrollments: ['enrollments', { ...ownInstances, ...accountLinks }],
        classroomTasks: ['classroomtasks', ownInstances],
        classrooms: ['classrooms', ownClassrooms],
        tasks: ['tasks', authorScope],
        courses: ['courses', authorScope],
        sessions: ['sessions', accountLinks],
        resetTokens: ['passwordresettokens', accountLinks],
        users: ['users', { _id: { $in: userIds } }],
      },
      'A1 independent fixture cleanup',
    );
  }

  it('removes task stage across task and classroom contracts', async () => {
    const templatesUrl = '/api/learning-tasks/tasks';
    const candidatesUrl =
      '/api/classrooms/' + classB.id + '/publishable-task-templates';
    const title = namespace + '-stage-retirement';
    const rejectedTitle = title + '-rejected-create';
    await teacherA
      .post(templatesUrl)
      .send({ ...oldContent, title: rejectedTitle, stage: 1 })
      .expect(400);
    expect(
      await tasks.countDocuments({
        createdBy: userIds[0],
        title: rejectedTitle,
      }),
    ).toBe(0);

    const { id, version } = await createTemplate(teacherA, {
      ...oldContent,
      title,
    });
    const objectId = new Types.ObjectId(id);
    const taskUrl = templatesUrl + '/' + id;
    const updatedDescription = 'Stage-free teaching content';
    const updated = await teacherA
      .patch(taskUrl)
      .send({ description: updatedDescription, expectedVersion: version })
      .expect(200);
    expect(updated.body as object).not.toHaveProperty('stage');
    const stored = await tasks.collection.findOne({ _id: objectId });
    expect(stored).not.toBeNull();
    expect(stored).not.toHaveProperty('stage');
    expect(stored?.description).toBe(updatedDescription);

    await teacherA
      .patch(taskUrl)
      .send({
        title: title + '-rejected-update',
        stage: 4,
        expectedVersion: (updated.body as TemplateReceipt).version,
      })
      .expect(400);
    expect(await tasks.collection.findOne({ _id: objectId })).toEqual(stored);
    await teacherA.get(templatesUrl).query({ stage: 1 }).expect(400);
    await teacherB.get(candidatesUrl).query({ stage: 1 }).expect(400);

    const verifyTemplates = async () => {
      const detail = await teacherA.get(taskUrl).expect(200);
      expect(detail.body as object).toMatchObject({
        id,
        title,
        description: updatedDescription,
        status: 'PUBLISHED',
      });
      expect(detail.body as object).not.toHaveProperty('stage');
      for (const [agent, url, query] of [
        [teacherA, templatesUrl, { scope: 'mine', limit: 100 }],
        [teacherB, candidatesUrl, { limit: 100 }],
      ] as const) {
        const response = await agent.get(url).query(query).expect(200);
        const item = (response.body as List).items.find(
          (item) => item.id === id,
        );
        expect(item).toBeDefined();
        expect(item).not.toHaveProperty('stage');
      }
    };
    await verifyTemplates();

    const instance = await publish(
      teacherA,
      classA,
      updated.body as TemplateReceipt,
    );
    expect(instance.task).not.toHaveProperty('stage');
    const instanceId = new Types.ObjectId(instance.id);
    const rawInstance = await instances.collection.findOne({ _id: instanceId });
    expect(rawInstance?.taskSnapshot).toMatchObject({
      title,
      description: updatedDescription,
    });
    expect(rawInstance?.taskSnapshot).not.toHaveProperty('stage');
    const classroomUrl = '/api/classrooms/' + classA.id;
    const instanceUrl = classroomUrl + '/tasks/' + instance.id;
    const verifyClassroom = async () => {
      const detail = await teacherA.get(instanceUrl).expect(200);
      const detailBody = detail.body as ClassroomTaskResponseDto;
      expect(detailBody.task).toMatchObject({
        title,
        description: updatedDescription,
      });
      expect(detailBody.task).not.toHaveProperty('stage');
      const list = await teacherA.get(classroomUrl + '/tasks').expect(200);
      const item = (
        list.body as { items: ClassroomTaskResponseDto[] }
      ).items.find((item) => item.id === instance.id);
      expect(item).toBeDefined();
      expect(item?.task).not.toHaveProperty('stage');
      const mine = await studentA
        .get(instanceUrl + '/my-task-detail')
        .expect(200);
      const mineBody = mine.body as {
        task: object;
        participationStatus: {
          canSubmit: boolean;
          canRequestAiFeedback: boolean;
        };
      };
      expect(mineBody.task).toMatchObject({
        title,
        description: updatedDescription,
      });
      expect(mineBody.task).not.toHaveProperty('stage');
      expect(mineBody.participationStatus).toMatchObject({
        canSubmit: true,
        canRequestAiFeedback: true,
      });
      const dashboard = await teacherA
        .get(classroomUrl + '/dashboard')
        .expect(200);
      const dashboardTask = (
        dashboard.body as {
          tasks: Array<{ classroomTaskId: string; title: string }>;
        }
      ).tasks.find((task) => task.classroomTaskId === instance.id);
      expect(dashboardTask?.title).toBe(title);
      expect(dashboardTask).not.toHaveProperty('stage');
    };
    await verifyClassroom();

    // Native collection writes model legacy fields only on this spec's owned IDs.
    await tasks.collection.updateOne(
      { _id: objectId, createdBy: userIds[0] },
      { $set: { stage: 4 } },
    );
    await instances.collection.updateOne(
      { _id: instanceId, taskId: objectId },
      { $set: { 'taskSnapshot.stage': 2 } },
    );
    await verifyTemplates();
    await verifyClassroom();
    expect((await tasks.collection.findOne({ _id: objectId }))?.stage).toBe(4);
    expect(
      (await instances.collection.findOne({ _id: instanceId }))?.taskSnapshot,
    ).toHaveProperty('stage', 2);
    expect(await submissions.countDocuments({ taskId: objectId })).toBe(0);
    expect(await jobs.countDocuments({ taskId: objectId })).toBe(0);
  });

  it('saves, changes, preserves and clears optional template difficulty without a default', async () => {
    const templatesUrl = '/api/learning-tasks/tasks';
    const created = await teacherA
      .post(templatesUrl)
      .send({
        ...oldContent,
        title: namespace + '-difficulty',
        difficulty: 'easy',
      })
      .expect(201);
    const template = created.body as TemplateReceipt & { difficulty?: string };
    let expectedVersion = template.version;
    const objectId = new Types.ObjectId(template.id);
    const taskUrl = templatesUrl + '/' + template.id;
    expect(template.difficulty).toBe('easy');
    expect(
      (await tasks.collection.findOne({ _id: objectId }))?.difficulty,
    ).toBe('easy');

    for (const [payload, expected] of [
      [{ difficulty: 'hard' }, 'hard'],
      [{ difficulty: 'easy' }, 'easy'],
      [{ difficulty: 'medium' }, 'medium'],
      [{ title: namespace + '-difficulty-title-only' }, 'medium'],
      [{ difficulty: '' }, ''],
    ] as const) {
      const updated = await teacherA
        .patch(taskUrl)
        .send({ ...payload, expectedVersion })
        .expect(200);
      expectedVersion = (updated.body as TemplateReceipt).version;
      expect((updated.body as { difficulty?: string }).difficulty).toBe(
        expected,
      );
      const detail = await teacherA.get(taskUrl).expect(200);
      expect((detail.body as { difficulty?: string }).difficulty).toBe(
        expected,
      );
      expect(
        (await tasks.collection.findOne({ _id: objectId }))?.difficulty,
      ).toBe(expected);
    }

    const omitted = await teacherA
      .post(templatesUrl)
      .send({
        title: namespace + '-difficulty-omitted',
        description: 'Optional difficulty contract',
        knowledgeModule: 'difficulty-contract',
      })
      .expect(201);
    const omittedTemplate = omitted.body as Resource;
    expect(omitted.body as object).not.toHaveProperty('difficulty');
    expect(
      await tasks.collection.findOne({
        _id: new Types.ObjectId(omittedTemplate.id),
      }),
    ).not.toHaveProperty('difficulty');

    const beforeInvalid = await tasks.collection.findOne({ _id: objectId });
    const authorCount = await tasks.countDocuments({ createdBy: userIds[0] });
    for (const difficulty of [
      null,
      ' ',
      '综合',
      '基础',
      'Easy',
      ' easy ',
      [],
      ['easy'],
      {},
      1,
    ]) {
      await teacherA
        .post(templatesUrl)
        .send({
          ...oldContent,
          title: namespace + '-invalid-difficulty',
          difficulty,
        })
        .expect(400);
      expect(await tasks.countDocuments({ createdBy: userIds[0] })).toBe(
        authorCount,
      );
      await teacherA
        .patch(taskUrl)
        .send({
          title: namespace + '-rejected-difficulty-update',
          difficulty,
          expectedVersion,
        })
        .expect(400);
      expect(await tasks.collection.findOne({ _id: objectId })).toEqual(
        beforeInvalid,
      );
    }
  });

  it('filters template and publishable lists exactly before pagination without widening visibility', async () => {
    const knowledgeModule = namespace + '-difficulty-filter';
    const templatesUrl = '/api/learning-tasks/tasks';
    const candidatesUrl =
      '/api/classrooms/' + classA.id + '/publishable-task-templates';
    const createSample = async (
      agent: Agent,
      name: string,
      difficulty: string | undefined,
      options: {
        visibility?: string;
        status?: string;
        courseLabel?: string;
      } = {},
    ) => {
      const response = await agent
        .post(templatesUrl)
        .send({
          title: namespace + '-' + name,
          description: 'Difficulty query fixture',
          knowledgeModule,
          courseLabel: options.courseLabel ?? 'Java 程序设计',
          visibility: options.visibility ?? 'PRIVATE',
          status: options.status ?? 'PUBLISHED',
          ...(difficulty === undefined ? {} : { difficulty }),
        })
        .expect(201);
      const id = (response.body as Resource).id;
      expect((response.body as { difficulty?: string }).difficulty).toBe(
        difficulty,
      );
      expect(
        (await tasks.collection.findOne({ _id: new Types.ObjectId(id) }))
          ?.difficulty,
      ).toBe(difficulty);
      return id;
    };
    const easyA = await createSample(teacherA, 'easy-a', 'easy');
    const easyB = await createSample(teacherA, 'easy-b', 'easy');
    const medium = await createSample(teacherA, 'medium', 'medium');
    const hard = await createSample(teacherA, 'hard', 'hard');
    const empty = await createSample(teacherA, 'empty', '');
    const missing = await createSample(teacherA, 'missing', undefined);
    const shared = await createSample(teacherB, 'shared', 'medium', {
      visibility: 'SHARED',
      courseLabel: 'Python 程序设计',
    });
    await createSample(teacherB, 'foreign-private', 'medium');
    const draft = await createSample(teacherA, 'draft', 'medium', {
      status: 'DRAFT',
    });
    const published = await createSample(
      teacherA,
      'already-published',
      'medium',
    );
    const chosen = await teacherA
      .get(templatesUrl + '/' + published)
      .expect(200);
    await publish(teacherA, classA, chosen.body as TemplateReceipt);

    const templateQuery = {
      knowledgeModule,
      scope: 'all',
      status: 'PUBLISHED',
      limit: 100,
    };
    const candidateQuery = { knowledgeModule, limit: 100 };
    const assertList = async (
      url: string,
      query: Record<string, unknown>,
      expectedIds: string[],
    ) => {
      const response = await teacherA.get(url).query(query).expect(200);
      const result = response.body as List;
      expect(result.total).toBe(expectedIds.length);
      expect(result.items.map((item) => item.id).sort()).toEqual(
        [...expectedIds].sort(),
      );
    };
    for (const [difficulty, templateIds, candidateIds] of [
      ['easy', [easyA, easyB], [easyA, easyB]],
      ['medium', [medium, shared, published], [medium, shared]],
      ['hard', [hard], [hard]],
    ] as const) {
      await assertList(templatesUrl, { ...templateQuery, difficulty }, [
        ...templateIds,
      ]);
      await assertList(candidatesUrl, { ...candidateQuery, difficulty }, [
        ...candidateIds,
      ]);
    }
    await assertList(templatesUrl, templateQuery, [
      easyA,
      easyB,
      medium,
      hard,
      shared,
      published,
      empty,
      missing,
    ]);
    await assertList(candidatesUrl, candidateQuery, [
      easyA,
      easyB,
      medium,
      hard,
      shared,
      empty,
      missing,
    ]);

    for (const [url, query] of [
      [templatesUrl, templateQuery],
      [candidatesUrl, candidateQuery],
    ] as const) {
      const ids: string[] = [];
      for (const page of [1, 2]) {
        const response = await teacherA
          .get(url)
          .query({ ...query, difficulty: 'easy', page, limit: 1 })
          .expect(200);
        const result = response.body as List & { page: number; limit: number };
        expect(result).toMatchObject({ total: 2, page, limit: 1 });
        expect(result.items).toHaveLength(1);
        ids.push(result.items[0].id);
      }
      expect(ids.sort()).toEqual([easyA, easyB].sort());
      expect(new Set(ids).size).toBe(2);
      for (const difficulty of [
        '',
        ' ',
        'unknown',
        'Easy',
        ' easy ',
        ['easy', 'hard'],
      ]) {
        await teacherA
          .get(url)
          .query({ ...query, difficulty })
          .expect(400);
      }
      await teacherA
        .get(url)
        .query(query)
        .query('difficulty[]=easy')
        .expect(400);
    }

    await assertList(
      templatesUrl,
      { ...templateQuery, difficulty: 'medium', courseLabel: 'Java 程序设计' },
      [medium, published],
    );
    await assertList(
      candidatesUrl,
      { ...candidateQuery, difficulty: 'medium', courseLabel: 'Java 程序设计' },
      [medium],
    );
    await assertList(
      templatesUrl,
      { ...templateQuery, difficulty: 'medium', status: 'DRAFT' },
      [draft],
    );
    await assertList(
      templatesUrl,
      {
        ...templateQuery,
        difficulty: 'medium',
        scope: 'mine',
      },
      [medium, published],
    );
    await teacherA
      .get(templatesUrl)
      .query({
        ...templateQuery,
        scope: 'mine',
        createdBy: userIds[1].toString(),
      })
      .expect(400);
    await assertList(
      templatesUrl,
      { ...templateQuery, difficulty: 'medium', scope: 'shared' },
      [shared],
    );
    await assertList(
      candidatesUrl,
      { ...candidateQuery, difficulty: 'medium', onlyMine: true },
      [medium],
    );
    await teacherB.get(candidatesUrl).query({ difficulty: 'easy' }).expect(404);
    await studentA.get(candidatesUrl).query({ difficulty: 'easy' }).expect(403);
  });

  it('counts and pages classroom tasks by linked template status in one snapshot', async () => {
    const course = (
      await teacherA
        .post('/api/courses')
        .send({
          code: `${namespace}-status-page`,
          name: 'Classroom task page scope',
          term: '2026',
        })
        .expect(201)
    ).body as Resource;
    const classroom = (
      await teacherA
        .post('/api/classrooms')
        .send({ courseId: course.id, name: 'Classroom task page scope' })
        .expect(201)
    ).body as Resource;
    const templates: Array<TemplateReceipt & { instanceId: string }> = [];
    for (const statusCase of ['first', 'second', 'archived']) {
      const template = await createTemplate(teacherA, {
        ...oldContent,
        title: `${namespace} status page ${statusCase}`,
      });
      const instance = await publish(teacherA, classroom, template);
      templates.push({ ...template, instanceId: instance.id });
    }
    const [first, second, archived] = templates;
    const archive = ({ id, version }: TemplateReceipt) =>
      teacherA
        .post(`/api/learning-tasks/tasks/${id}/archive`)
        .send({ expectedVersion: version })
        .expect(201);
    await archive(archived);

    const path = `/api/classrooms/${classroom.id}/tasks`;
    const readPage = async (status: string, page = 1) => {
      const response = await teacherA
        .get(path)
        .query({ status, page, limit: 1 })
        .expect(200);
      const body = response.body as List;
      return { total: body.total, ids: body.items.map(({ id }) => id) };
    };
    const firstPublishedPage = await readPage('PUBLISHED');
    const secondPublishedPage = await readPage('PUBLISHED', 2);
    expect(firstPublishedPage.total).toBe(2);
    expect(secondPublishedPage.total).toBe(2);
    expect(firstPublishedPage.ids).toHaveLength(1);
    expect(secondPublishedPage.ids).toHaveLength(1);
    expect(
      [...firstPublishedPage.ids, ...secondPublishedPage.ids].sort(),
    ).toEqual([first.instanceId, second.instanceId].sort());
    expect(await readPage('PUBLISHED', 3)).toEqual({ total: 2, ids: [] });
    expect(await readPage('ARCHIVED')).toEqual({
      total: 1,
      ids: [archived.instanceId],
    });

    const barrier = createReadBarrier('classroom task items before total');
    const originalExec = Object.getOwnPropertyDescriptor(
      Aggregate.prototype,
      'exec',
    )?.value as (this: Aggregate<unknown>) => Promise<unknown>;
    let held = false;
    const spy = jest
      .spyOn(Aggregate.prototype, 'exec')
      .mockImplementation(async function (this: Aggregate<unknown>) {
        const rows: unknown = await originalExec.call(this);
        const [match] = this.pipeline();
        const scope: unknown =
          match && '$match' in match && match.$match.classroomId;
        if (
          !held &&
          this.model().modelName === ClassroomTask.name &&
          scope instanceof Types.ObjectId &&
          scope.toHexString() === classroom.id &&
          this.pipeline().some((stage) => '$skip' in stage)
        ) {
          held = true;
          await barrier.hold();
        }
        return rows;
      });
    const inFlight = readPage('PUBLISHED');
    try {
      await barrier.waitUntilHeld(inFlight);
      await archive(first);
      barrier.release();
      expect(await inFlight).toEqual(firstPublishedPage);
      expect(await readPage('PUBLISHED')).toEqual({
        total: 1,
        ids: [second.instanceId],
      });
    } finally {
      barrier.release();
      await Promise.allSettled([inFlight]);
      spy.mockRestore();
    }
  });

  it('matches missing and exact scalar classifications in template and candidate filters', async () => {
    const templatesUrl = '/api/learning-tasks/tasks';
    const candidatesUrl = `/api/classrooms/${classA.id}/publishable-task-templates`;
    const knowledgeModule = namespace + '-classification-shapes';
    async function createSample(label?: string) {
      const response = await teacherA
        .post(templatesUrl)
        .send({
          ...oldContent,
          knowledgeModule,
          courseLabel: label,
          visibility: 'PRIVATE',
          status: 'PUBLISHED',
        })
        .expect(201);
      return (response.body as Resource).id;
    }
    const missing = await createSample();
    const unclassified = await createSample('未分类');
    const java = await createSample('Java 程序设计');
    for (const [url, extra] of [
      [templatesUrl, { scope: 'mine', status: 'PUBLISHED' }],
      [candidatesUrl, { onlyMine: true }],
    ] as const) {
      for (const [courseLabel, expected] of [
        ['未分类', [missing, unclassified]],
        ['Java 程序设计', [java]],
      ] as const) {
        const query = { ...extra, knowledgeModule, courseLabel };
        const response = await teacherA.get(url).query(query).expect(200);
        const body = response.body as List;
        expect(body.total).toBe(expected.length);
        expect(body.items.map((item) => item.id).sort()).toEqual(
          [...expected].sort(),
        );
        const limited = await teacherA
          .get(url)
          .query({ ...query, page: 1, limit: 1 })
          .expect(200);
        const page = limited.body as List;
        expect(page.total).toBe(expected.length);
        expect(page.items).toHaveLength(1);
        expect(expected).toContain(page.items[0].id);
      }
    }
  });

  it('uses the course label for default candidate priority, and ignores it under an explicit template filter', async () => {
    const classroomUrl = `/api/classrooms/${classA.id}`;
    const url = `${classroomUrl}/publishable-task-templates`;
    const details = await teacherA.get(classroomUrl).expect(200);
    const { courseId } = details.body as { courseId: string };
    const courses = database().collection('courses');
    const courseScope = {
      _id: new Types.ObjectId(courseId),
      createdBy: userIds[0],
    };
    const knowledgeModule = `${namespace}-course-label-priority`;
    const java = await makeTask(teacherA, {
      ...oldContent,
      knowledgeModule,
      courseLabel: 'Java 程序设计',
    });
    const python = await makeTask(teacherA, {
      ...oldContent,
      knowledgeModule,
      courseLabel: 'Python 程序设计',
    });
    const nativeTasks = database().collection(tasks.collection.name);
    await nativeTasks.updateOne(
      { _id: new Types.ObjectId(java), createdBy: userIds[0] },
      { $set: { updatedAt: new Date(-1) } },
      dbOptions,
    );
    await nativeTasks.updateOne(
      { _id: new Types.ObjectId(python), createdBy: userIds[0] },
      { $set: { updatedAt: new Date(0) } },
      dbOptions,
    );
    const items = async (courseLabel?: string) => {
      const response = await teacherA
        .get(url)
        .query({ knowledgeModule, ...(courseLabel && { courseLabel }) })
        .expect(200);
      return (response.body as List).items.map((item) => item.id);
    };
    expect(await items()).toEqual([python, java]);
    try {
      expect(
        await courses.updateOne(
          courseScope,
          { $set: { courseLabel: 'Java 程序设计' } },
          dbOptions,
        ),
      ).toMatchObject({ modifiedCount: 1 });
      expect(await items()).toEqual([java, python]);
      expect(await items('Java 程序设计')).toEqual([java]);
    } finally {
      await courses.updateOne(
        courseScope,
        { $unset: { courseLabel: '' } },
        dbOptions,
      );
    }
  });

  it('persists template visibility and enforces the same owner and shared access in list, detail and publication', async () => {
    const knowledgeModule = namespace + '-visibility';
    const templatesUrl = '/api/learning-tasks/tasks';
    const classroomTasksUrl = '/api/classrooms/' + classA.id + '/tasks';
    const candidatesUrl =
      '/api/classrooms/' + classA.id + '/publishable-task-templates';
    const content = { ...oldContent, knowledgeModule, status: 'PUBLISHED' };
    const createdPrivate = await teacherA
      .post(templatesUrl)
      .send(content)
      .expect(201);
    const ownPrivate = (createdPrivate.body as Resource).id;
    const savedTask = (id: string) =>
      database()
        .collection<Task & { __v: number }>(tasks.collection.name)
        .findOne({ _id: new Types.ObjectId(id) }, dbOptions);
    expect(createdPrivate.body).toMatchObject({ visibility: 'PRIVATE' });
    expect(await savedTask(ownPrivate)).toMatchObject({
      createdBy: userIds[0],
      visibility: 'PRIVATE',
    });

    const { id: ownShared, version: ownVersion } = await createTemplate(
      teacherA,
      content,
      ' shared ',
    );
    const privateTemplate = await createTemplate(teacherB, content, 'PRIVATE');
    const foreignPrivate = privateTemplate.id;
    const { id: foreignShared, version: foreignVersion } = await createTemplate(
      teacherB,
      content,
      'SHARED',
    );
    const draft = await teacherB
      .post(templatesUrl)
      .send({ ...content, status: 'DRAFT', visibility: 'SHARED' })
      .expect(201);
    const foreignDraft = (draft.body as Resource).id;

    const initial = await teacherA
      .get(candidatesUrl)
      .query({ knowledgeModule })
      .expect(200);
    expect(
      (initial.body as List).items.find(({ id }) => id === ownShared),
    ).toMatchObject({
      version: ownVersion,
      title: content.title,
    });
    const editedTitle = 'Renamed shared template';
    await teacherA
      .patch(templatesUrl + '/' + ownShared)
      .send({ title: editedTitle, expectedVersion: ownVersion })
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({
          title: editedTitle,
          version: ownVersion + 1,
          visibility: 'SHARED',
        }),
      );
    expect(await savedTask(ownShared)).toMatchObject({
      title: editedTitle,
      __v: ownVersion + 1,
      visibility: 'SHARED',
    });

    const assertVisibilityList = async (
      url: string,
      query: Record<string, unknown>,
      expected: Record<string, string>,
    ) => {
      const response = await teacherA
        .get(url)
        .query({ knowledgeModule, limit: 100, ...query })
        .expect(200);
      const result = response.body as {
        total: number;
        items: Array<TemplateReceipt & { visibility: string }>;
      };
      expect(result.total).toBe(Object.keys(expected).length);
      expect(result.items).toHaveLength(result.total);
      expect(
        Object.fromEntries(
          result.items.map(({ id, visibility }) => [id, visibility]),
        ),
      ).toEqual(expected);
      return result.items;
    };
    const mine = { [ownPrivate]: 'PRIVATE', [ownShared]: 'SHARED' };
    const shared = {
      [ownShared]: 'SHARED',
      [foreignShared]: 'SHARED',
      [foreignDraft]: 'SHARED',
    };
    await assertVisibilityList(templatesUrl, { scope: 'mine' }, mine);
    await assertVisibilityList(templatesUrl, { scope: 'shared' }, shared);
    await assertVisibilityList(
      templatesUrl,
      { scope: 'all' },
      {
        ...mine,
        ...shared,
      },
    );
    const candidates = await assertVisibilityList(
      candidatesUrl,
      {},
      {
        ...mine,
        [foreignShared]: 'SHARED',
      },
    );
    for (const item of candidates) {
      const source = await savedTask(item.id);
      expect(item).toMatchObject({
        title: source?.title,
        version: source?.__v,
      });
      for (const field of [
        '__v',
        'coordinationSeq',
        'rubric',
        'aiContextRefs',
      ]) {
        expect(item).not.toHaveProperty(field);
      }
    }

    await teacherA
      .get(templatesUrl + '/' + ownPrivate)
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({ visibility: 'PRIVATE' }),
      );
    await teacherA.get(templatesUrl + '/' + foreignPrivate).expect(404);
    await teacherA
      .get(templatesUrl + '/' + foreignShared)
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({ visibility: 'SHARED' }),
      );
    const beforeForeignEdit = await savedTask(foreignShared);
    await teacherA
      .patch(templatesUrl + '/' + foreignShared)
      .send({ title: 'Not an owner', expectedVersion: foreignVersion })
      .expect(404);
    expect(await savedTask(foreignShared)).toEqual(beforeForeignEdit);

    await teacherA
      .post(classroomTasksUrl)
      .send({
        taskId: foreignPrivate,
        expectedTaskVersion: privateTemplate.version,
      })
      .expect(404)
      .expect(({ body }) =>
        expect(body).toMatchObject({ message: 'Task not found' }),
      );
    await teacherA
      .post(classroomTasksUrl)
      .send({
        taskId: foreignDraft,
        expectedTaskVersion: (draft.body as TemplateReceipt).version,
      })
      .expect(400)
      .expect(({ body }) =>
        expect(body).toMatchObject({ message: 'Task must be published' }),
      );
    const classroomId = new Types.ObjectId(classA.id);
    expect(
      await instances.collection.countDocuments(
        {
          classroomId,
          taskId: {
            $in: [foreignPrivate, foreignDraft].map(
              (id) => new Types.ObjectId(id),
            ),
          },
        },
        dbOptions,
      ),
    ).toBe(0);
    for (const candidate of candidates) {
      const taskId = candidate.id;
      const source = await savedTask(taskId);
      const parent = () =>
        database()
          .collection<{ coordinationSeq?: number }>('classrooms')
          .findOne({ _id: classroomId }, dbOptions);
      const before = await parent();
      if (!before) throw new Error('Missing publication parent');
      const instance = await publish(teacherA, classA, candidate);
      expect(await parent()).toEqual({
        ...before,
        coordinationSeq: (before.coordinationSeq ?? 0) + 1,
      });
      expect(await savedTask(taskId)).toEqual(source);
      expect(instance).toMatchObject({ classroomId: classA.id, taskId });
      expect(instance.task).not.toHaveProperty('visibility');
      expect(
        await instances.collection.findOne(
          { _id: new Types.ObjectId(instance.id) },
          dbOptions,
        ),
      ).toMatchObject({
        classroomId,
        taskId: new Types.ObjectId(taskId),
        createdBy: userIds[0],
        __v: 0,
      });
      if (candidate.id === ownShared) {
        expect(candidate.version).not.toBe(instance.version);
        const url = classroomTasksUrl + '/' + instance.id;
        const settings = await teacherA
          .patch(url)
          .send({
            allowLate: false,
            expectedVersion: instance.version,
          })
          .expect(200);
        expect(settings.body).toMatchObject({ id: instance.id, version: 1 });
        expect(await savedTask(taskId)).toEqual(source);
        const closed = await teacherA
          .patch(url + '/status')
          .send({
            status: 'CLOSED',
            expectedVersion: (settings.body as ClassroomTaskResponseDto)
              .version,
          })
          .expect(200);
        expect(closed.body).toMatchObject({ id: instance.id, version: 2 });
        expect(await savedTask(taskId)).toEqual(source);
        const deleted = await teacherA
          .delete(url)
          .query({
            expectedVersion: (closed.body as ClassroomTaskResponseDto).version,
          })
          .expect(200);
        expect(deleted.body).toEqual({ ok: true, id: instance.id, version: 2 });
        expect(await savedTask(taskId)).toEqual(source);
        expect(
          await instances.collection.findOne(
            { _id: new Types.ObjectId(instance.id) },
            dbOptions,
          ),
        ).toBeNull();
      }
    }
  });

  it.each([
    'description',
    'rubric',
    'difficulty',
    'ABA',
    'future',
    'private',
    'archive',
  ] as const)(
    'rechecks a selected candidate before freezing it: %s',
    async (change) => {
      const knowledgeModule = namespace + '-selection-' + change;
      const { id, version } = await createTemplate(teacherB, {
        ...oldContent,
        knowledgeModule,
      });
      const root = '/api/classrooms/' + classA.id;
      const candidates = await teacherA
        .get(root + '/publishable-task-templates')
        .query({ knowledgeModule })
        .expect(200);
      const [candidate] = (candidates.body as { items: TemplateReceipt[] })
        .items;
      expect(candidate).toMatchObject({ id, version });

      const taskUrl = '/api/learning-tasks/tasks/' + id;
      const scope = { _id: new Types.ObjectId(id) };
      const native = database().collection(tasks.collection.name);
      const parent = () =>
        database()
          .collection('classrooms')
          .findOne({ _id: new Types.ObjectId(classA.id) }, dbOptions);
      const before = await parent();
      expect(before).not.toBeNull();
      const expectedTaskVersion =
        change === 'future' ? candidate.version + 1 : candidate.version;
      const service = app.get(ClassroomTasksService);
      const original = service.createClassroomTask.bind(
        service,
      ) as ClassroomTasksService['createClassroomTask'];
      const barrier = createReadBarrier('before template selection');
      const selection = jest
        .spyOn(service, 'createClassroomTask')
        .mockImplementationOnce(async (...args) => {
          await barrier.hold();
          return original(...args);
        });
      const pending = teacherA
        .post(root + '/tasks')
        .timeout({ response: 12000, deadline: 15000 })
        .send({ taskId: candidate.id, expectedTaskVersion })
        .then((response) => response);
      const settled = Promise.allSettled([pending]);
      try {
        await barrier.waitUntilHeld(pending);
        if (change === 'archive') {
          await teacherB
            .post(taskUrl + '/archive')
            .send({ expectedVersion: version })
            .expect(201);
        } else if (change !== 'future') {
          const patches = {
            description: { description: newContent.description },
            rubric: { rubric: newContent.rubric },
            difficulty: { difficulty: newContent.difficulty },
            ABA: { title: newContent.title },
            private: { visibility: 'PRIVATE' },
          };
          const edit = await teacherB
            .patch(taskUrl)
            .send({ expectedVersion: version, ...patches[change] })
            .expect(200);
          expect(edit.body).toMatchObject({
            version: version + 1,
            ...patches[change],
          });
          if (change === 'ABA') {
            const restored = await teacherB
              .patch(taskUrl)
              .send({
                expectedVersion: (edit.body as TemplateReceipt).version,
                title: oldContent.title,
              })
              .expect(200);
            expect(restored.body).toMatchObject({
              title: oldContent.title,
              version: version + 2,
            });
          }
        }
        const selected = await native.findOne(scope, dbOptions);
        const validate = jest.spyOn(
          app.get(AiContextReaderService),
          'validateForSave',
        );
        try {
          barrier.release();
          const response = await pending;
          if (change === 'private' || change === 'archive') {
            expect(response.status).toBe(change === 'private' ? 404 : 400);
            expect(response.body).toMatchObject({
              message:
                change === 'private'
                  ? 'Task not found'
                  : 'Task must be published',
            });
            expect(response.body).not.toHaveProperty('code');
          } else {
            expect(response.status).toBe(409);
            expect(response.body).toMatchObject({
              code: 'RECORD_VERSION_CONFLICT',
              message: '记录版本不一致，请核对最新内容后再操作。',
            });
          }
          expect(validate).not.toHaveBeenCalled();
        } finally {
          validate.mockRestore();
        }
        expect(await native.findOne(scope, dbOptions)).toEqual(selected);
        expect(await parent()).toEqual(before);
        expect(
          await database()
            .collection(instances.collection.name)
            .countDocuments({ taskId: scope._id }, dbOptions),
        ).toBe(0);
      } finally {
        barrier.release();
        await settled;
        selection.mockRestore();
      }
    },
  );

  it('rejects malformed template versions before publication and accepts the maximum version for reading', async () => {
    const knowledgeModule = namespace + '-candidate-version';
    const { id, version } = await createTemplate(
      teacherA,
      { ...oldContent, knowledgeModule },
      'PRIVATE',
    );
    const scope = { _id: new Types.ObjectId(id), createdBy: userIds[0] };
    const native = database().collection(tasks.collection.name);
    const url = `/api/classrooms/${classA.id}/publishable-task-templates`;
    const parent = () =>
      database()
        .collection('classrooms')
        .findOne({ _id: new Types.ObjectId(classA.id) }, dbOptions);
    const beforeParent = await parent();
    expect(beforeParent).not.toBeNull();
    try {
      for (const update of [
        { $unset: { __v: '' } },
        { $set: { __v: String(version) } },
        { $set: { __v: -1 } },
        { $set: { __v: 0.5 } },
        { $set: { __v: Number.MAX_SAFE_INTEGER + 1 } },
        { $set: { __v: [version] } },
      ]) {
        expect(await native.updateOne(scope, update, dbOptions)).toMatchObject({
          modifiedCount: 1,
        });
        const before = await native.findOne(scope, dbOptions);
        expectGenericPersistedDataError(
          await teacherA.get(url).query({ knowledgeModule }).expect(500),
        );
        expectGenericPersistedDataError(
          await teacherA
            .post('/api/classrooms/' + classA.id + '/tasks')
            .send({ taskId: id, expectedTaskVersion: version })
            .expect(500),
        );
        expect(await native.findOne(scope, dbOptions)).toEqual(before);
        expect(await parent()).toEqual(beforeParent);
        expect(
          await database()
            .collection(instances.collection.name)
            .countDocuments({ taskId: scope._id }, dbOptions),
        ).toBe(0);
      }
      await native.updateOne(
        scope,
        { $set: { __v: Number.MAX_SAFE_INTEGER } },
        dbOptions,
      );
      const before = await native.findOne(scope, dbOptions);
      const candidates = await teacherA
        .get(url)
        .query({ knowledgeModule })
        .expect(200);
      const [candidate] = (candidates.body as { items: TemplateReceipt[] })
        .items;
      expect(candidate).toMatchObject({ id, version: Number.MAX_SAFE_INTEGER });
      const instance = await publish(teacherA, classA, candidate);
      expect(instance.task).toMatchObject({ knowledgeModule });
      expect(await native.findOne(scope, dbOptions)).toEqual(before);
    } finally {
      await native.updateOne(scope, { $set: { __v: version } }, dbOptions);
    }
  });

  it('keeps malformed template visibility private and refuses writes without changing the records', async () => {
    const knowledgeModule = namespace + '-malformed-visibility';
    const content = { ...oldContent, knowledgeModule };
    const { id: owned, version: expectedVersion } = await createTemplate(
      teacherA,
      content,
    );
    const { id: foreign, version: foreignVersion } = await createTemplate(
      teacherB,
      content,
    );
    const ownedFilter = {
      _id: new Types.ObjectId(owned),
      createdBy: userIds[0],
    };
    const foreignFilter = {
      _id: new Types.ObjectId(foreign),
      createdBy: userIds[1],
    };
    const native = database().collection(tasks.collection.name);
    expect(
      await native.updateOne(
        ownedFilter,
        { $unset: { visibility: '' } },
        dbOptions,
      ),
    ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
    expect(
      await native.updateOne(
        foreignFilter,
        { $set: { visibility: ['SHARED'] } },
        dbOptions,
      ),
    ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });

    const collection = '/api/learning-tasks/tasks';
    const classroom = `/api/classrooms/${classA.id}`;
    const ownedUrl = `${collection}/${owned}`;
    const beforeOwned = await native.findOne(ownedFilter, dbOptions);
    const beforeForeign = await native.findOne(foreignFilter, dbOptions);
    expect(beforeOwned).not.toHaveProperty('visibility');
    expect(beforeForeign).toMatchObject({ visibility: ['SHARED'] });
    const responses = [
      await teacherA.patch(ownedUrl).send({
        title: 'Must remain unchanged',
        visibility: 'PRIVATE',
        expectedVersion,
      }),
      await teacherA.post(`${ownedUrl}/archive`).send({ expectedVersion }),
      await teacherA.post(`${ownedUrl}/publish`).send({ expectedVersion }),
    ];
    for (const response of responses) expectGenericPersistedDataError(response);
    await teacherA.get(`${collection}/${foreign}`).expect(404);
    await teacherA
      .post(`${classroom}/tasks`)
      .send({ taskId: foreign, expectedTaskVersion: foreignVersion })
      .expect(404);
    const shared = await teacherA
      .get(collection)
      .query({ scope: 'shared', knowledgeModule })
      .expect(200);
    expect(shared.body).toMatchObject({ total: 0, items: [] });
    expect(await native.findOne(ownedFilter, dbOptions)).toEqual(beforeOwned);
    expect(await native.findOne(foreignFilter, dbOptions)).toEqual(
      beforeForeign,
    );
    expect(
      await database()
        .collection(instances.collection.name)
        .countDocuments(
          { taskId: { $in: [ownedFilter._id, foreignFilter._id] } },
          dbOptions,
        ),
    ).toBe(0);
  });

  it('reads historical snapshot difficulty independently of the valid template', async () => {
    const template = await createTemplate(teacherA);
    const { id } = template;
    const instance = await publish(teacherA, classA, template);
    expect(instance.task).toHaveProperty('difficulty', 'easy');

    const templateId = new Types.ObjectId(id);
    const templateScope = { _id: templateId, createdBy: userIds[0] };
    const instanceScope = {
      _id: new Types.ObjectId(instance.id),
      classroomId: new Types.ObjectId(classA.id),
      taskId: templateId,
    };
    const storedTemplates = database().collection(tasks.collection.name);
    const storedInstances = database().collection(instances.collection.name);
    const historicalDifficulty = 'historical difficulty';
    expect(
      await storedInstances.updateOne(
        instanceScope,
        { $set: { 'taskSnapshot.difficulty': historicalDifficulty } },
        dbOptions,
      ),
    ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
    const [templateBefore, instanceBefore] = await Promise.all([
      storedTemplates.findOne(templateScope, dbOptions),
      storedInstances.findOne(instanceScope, dbOptions),
    ]);
    expect(templateBefore).toHaveProperty('difficulty', 'easy');
    expect(instanceBefore).toMatchObject({
      taskSnapshot: { difficulty: historicalDifficulty },
    });

    const instanceUrl =
      '/api/classrooms/' + classA.id + '/tasks/' + instance.id;
    const teacherDetail = await teacherA.get(instanceUrl).expect(200);
    const studentDetail = await studentA
      .get(instanceUrl + '/my-task-detail')
      .expect(200);
    for (const detail of [teacherDetail, studentDetail]) {
      expect(detail.body).toMatchObject({
        task: { difficulty: historicalDifficulty },
      });
    }
    expect(await storedTemplates.findOne(templateScope, dbOptions)).toEqual(
      templateBefore,
    );
    expect(await storedInstances.findOne(instanceScope, dbOptions)).toEqual(
      instanceBefore,
    );
  });

  it('preserves rubric null, an empty rubric, empty difficulty and empty references at publication', async () => {
    for (const rubric of [null, {}]) {
      const response = await teacherA
        .post('/api/learning-tasks/tasks')
        .send({
          ...oldContent,
          difficulty: '',
          rubric: null,
          aiContextRefs: [],
          visibility: 'PRIVATE',
          status: 'PUBLISHED',
        })
        .expect(201);
      let template = response.body as TemplateReceipt;
      if (rubric !== null) {
        const updated = await teacherA
          .patch('/api/learning-tasks/tasks/' + template.id)
          .send({ rubric, expectedVersion: template.version })
          .expect(200);
        template = updated.body as TemplateReceipt;
      }
      const instance = await publish(teacherA, classA, template);
      const stored = await database()
        .collection(instances.collection.name)
        .findOne({ _id: new Types.ObjectId(instance.id) }, dbOptions);
      expect(stored?.taskSnapshot).toMatchObject({
        description: oldContent.description,
        difficulty: '',
        rubric,
        aiContextRefs: [],
      });
      expect(instance.task).toHaveProperty('rubric', rubric);
      expect(instance.task).not.toHaveProperty('aiContextRefs');
    }
  });

  it.each(['nested', 'root'] as const)(
    'freezes literal BSON-shaped rubric values at the %s',
    async (placement) => {
      const literal = {
        $ref: 'teaching.original',
        $id: { id: '  keep  ', exact: 1.0000000000000002 },
        $db: 'explicit-different-db',
        additional: 'quote " backslash \\ line\n  ',
        collection: 'ordinary',
        oid: 'ordinary-id',
        fields: { order: [false, 0, null, ''] },
      };
      const inArray = { ...literal, $ref: 'teaching.array', $db: 'array-db' };
      const plain = { collection: 'catalog', oid: 5, fields: ['ordinary'] };
      const rubric = {
        ...(placement === 'root' && literal),
        criterion: literal,
        sections: [inArray, { value: 'final' }],
        plain,
      };
      const created = await teacherA
        .post('/api/learning-tasks/tasks')
        .send({
          ...oldContent,
          rubric,
          visibility: 'SHARED',
          status: 'PUBLISHED',
        })
        .expect(201);
      const { id, version } = created.body as TemplateReceipt;
      const taskObjectId = new Types.ObjectId(id);
      const templateUrl = `/api/learning-tasks/tasks/${id}`;
      const listUrl = `/api/classrooms/${classA.id}/tasks`;
      const published = await teacherA
        .post(listUrl)
        .send({ taskId: id, expectedTaskVersion: version });
      const storedValue = (value: string | object) => ({
        $map: {
          input: [
            '$ref',
            '$id',
            '$db',
            'additional',
            'collection',
            'oid',
            'fields',
          ].map((key) => ({ $literal: key })),
          as: 'key',
          in: { $getField: { field: '$$key', input: value } },
        },
      });
      const native = database();
      const readRubric = (
        collection: string,
        filter: Record<string, Types.ObjectId>,
        path: string,
      ) =>
        native
          .collection(collection)
          .aggregate(
            [
              { $match: filter },
              {
                $project: {
                  _id: 0,
                  ...(placement === 'root' && { root: storedValue(path) }),
                  nested: storedValue(`${path}.criterion`),
                  arrayItem: storedValue({
                    $arrayElemAt: [`${path}.sections`, 0],
                  }),
                  plain: `${path}.plain`,
                },
              },
            ],
            { maxTimeMS: 5000 },
          )
          .toArray();
      const sourceRaw = await readRubric(
        tasks.collection.name,
        { _id: taskObjectId },
        '$rubric',
      );
      const frozenScope = {
        classroomId: new Types.ObjectId(classA.id),
        taskId: taskObjectId,
      };
      const frozenRaw = await readRubric(
        instances.collection.name,
        frozenScope,
        '$taskSnapshot.rubric',
      );
      const expected = {
        ...(placement === 'root' && { root: Object.values(literal) }),
        nested: Object.values(literal),
        arrayItem: Object.values(inArray),
        plain,
      };
      expect(sourceRaw).toEqual([expected]);
      expect({ status: published.status, frozenRaw }).toEqual({
        status: 201,
        frozenRaw: [expected],
      });
      const {
        id: instanceId,
        task,
        version: instanceVersion,
      } = published.body as ClassroomTaskResponseDto;
      expect(task.rubric).toEqual(rubric);
      expect(task).not.toHaveProperty('aiContextRefs');

      const newRubric = { changed: 'template-only' };
      await teacherA
        .patch(templateUrl)
        .send({ rubric: newRubric, expectedVersion: version })
        .expect(200);
      const template = await teacherA.get(templateUrl).expect(200);
      expect(template.body).toHaveProperty('rubric', newRubric);
      expect(
        await native
          .collection(tasks.collection.name)
          .findOne(
            { _id: taskObjectId },
            { projection: { rubric: 1 }, maxTimeMS: 5000 },
          ),
      ).toHaveProperty('rubric', newRubric);
      expect(
        await readRubric(
          instances.collection.name,
          frozenScope,
          '$taskSnapshot.rubric',
        ),
      ).toEqual([expected]);

      const instanceUrl = `${listUrl}/${instanceId}`;
      for (const agent of [teacherA, studentA]) {
        const detail = await agent.get(instanceUrl).expect(200);
        expect(detail.body).toHaveProperty('task.rubric', rubric);
        expect(detail.body).not.toHaveProperty('task.aiContextRefs');
        const list = await agent.get(listUrl).query({ limit: 100 }).expect(200);
        const { items } = list.body as { items: ClassroomTaskResponseDto[] };
        const listed = items.find(({ id }) => id === instanceId);
        expect(listed).toHaveProperty('task.rubric', rubric);
        expect(listed).not.toHaveProperty('task.aiContextRefs');
      }
      const studentDetail = await studentA
        .get(`${instanceUrl}/my-task-detail`)
        .expect(200);
      expect(studentDetail.body).toHaveProperty('task.rubric', rubric);
      expect(studentDetail.body).not.toHaveProperty('task.aiContextRefs');
      const settings = await teacherA
        .patch(instanceUrl)
        .send({ allowLate: false, expectedVersion: instanceVersion })
        .expect(200);
      expect(settings.body).toHaveProperty('task.rubric', rubric);
      const status = await teacherA
        .patch(`${instanceUrl}/status`)
        .send({
          status: 'CLOSED',
          expectedVersion: (settings.body as ClassroomTaskResponseDto).version,
        })
        .expect(200);
      expect(status.body).toHaveProperty('task.rubric', rubric);
    },
  );

  it('publishes, preserves each source/note, freezes A and B independently across read chains', async () => {
    const template = await createTemplate(teacherA);
    taskId = template.id;
    instanceA = await publish(teacherA, classA, template);
    expect(instanceA.task).toMatchObject(oldContent);
    expect(instanceA.settings).toEqual({ allowLate: true });
    expect(
      await instances.collection.findOne({
        _id: new Types.ObjectId(instanceA.id),
      }),
    ).not.toHaveProperty('settings.maxAttempts');
    expect(
      await instances.collection.findOne({
        _id: new Types.ObjectId(instanceA.id),
      }),
    ).not.toHaveProperty('settings.aiFeedbackMode');
    first = await submit(studentA, classA, instanceA);
    second = await submit(studentA, classA, instanceA, {
      codeText: 'second source',
      language: 'typescript',
      submissionNote: 'second note\n',
    });
    expect(first.content).toEqual({
      codeText: code,
      language: 'typescript',
      submissionNote: note,
    });
    expect([first.attemptNo, second.attemptNo]).toEqual([1, 2]);
    expect(first.aiFeedbackStatus).toBe('NOT_REQUESTED');
    expect(
      await jobs.countDocuments({
        submissionId: {
          $in: [first.id, second.id].map((id) => new Types.ObjectId(id)),
        },
      }),
    ).toBe(0);
    const savedInstance = (instance: ClassroomTaskResponseDto) =>
      database()
        .collection(instances.collection.name)
        .findOne(
          {
            _id: new Types.ObjectId(instance.id),
            classroomId: new Types.ObjectId(instance.classroomId),
          },
          dbOptions,
        );
    const beforeEdit = await savedInstance(instanceA);
    const edited = await teacherA
      .patch('/api/learning-tasks/tasks/' + taskId)
      .send({ ...newContent, expectedVersion: template.version })
      .expect(200);
    const storedInstance = await savedInstance(instanceA);
    expect(storedInstance).toEqual(beforeEdit);
    expect(storedInstance?.taskSnapshot).toEqual(oldContent);
    instanceB = await publish(teacherB, classB, edited.body as TemplateReceipt);
    foreign = await submit(studentB, classB, instanceB);
    expect(instanceB.task).toMatchObject(newContent);
    const beforeArchive = await savedInstance(instanceB);
    expect(beforeArchive?.taskSnapshot).toEqual(newContent);
    await teacherA
      .post('/api/learning-tasks/tasks/' + taskId + '/archive')
      .send({ expectedVersion: (edited.body as TemplateReceipt).version })
      .expect(201);
    expect(await savedInstance(instanceA)).toEqual(beforeEdit);
    expect(await savedInstance(instanceB)).toEqual(beforeArchive);
    for (const [teacher, student, classroom, instance, expected] of [
      [teacherA, studentA, classA, instanceA, oldContent],
      [teacherB, studentB, classB, instanceB, newContent],
    ] as const) {
      const detail = (
        await teacher
          .get('/api/classrooms/' + classroom.id + '/tasks/' + instance.id)
          .expect(200)
      ).body as ClassroomTaskResponseDto;
      expect(detail.task).toMatchObject(expected);
      expect(detail.task).not.toHaveProperty('aiContextRefs');
      expect(detail.task.status).toBe('ARCHIVED');
      const list = (
        await teacher
          .get('/api/classrooms/' + classroom.id + '/tasks')
          .expect(200)
      ).body as { items: ClassroomTaskResponseDto[] };
      const listed = list.items.find((item) => item.id === instance.id);
      expect(listed?.task).toMatchObject(expected);
      const mine = (
        await student
          .get(
            '/api/classrooms/' +
              classroom.id +
              '/tasks/' +
              instance.id +
              '/my-task-detail',
          )
          .expect(200)
      ).body as {
        task: unknown;
        participationStatus: { canRequestAiFeedback: boolean };
      };
      expect(mine.task).toMatchObject(expected);
      expect(mine).toHaveProperty('classroomTask.version', 0);
      expect(mine).not.toHaveProperty('version');
      for (const item of [instance, detail, listed])
        expect(item).toHaveProperty('version', 0);
      for (const item of [instance, detail, listed, mine]) {
        expect(item).not.toHaveProperty('task.version');
        for (const key of ['__v', 'coordinationSeq', 'aiContextRefs']) {
          expect(item).not.toHaveProperty(key);
          expect(item).not.toHaveProperty(`task.${key}`);
          expect(item).not.toHaveProperty(`classroomTask.${key}`);
        }
      }
      expect(mine.participationStatus.canRequestAiFeedback).toBe(true);
      const dashboard = (
        await teacher
          .get('/api/classrooms/' + classroom.id + '/dashboard')
          .expect(200)
      ).body as { tasks: Array<{ title: string }> };
      expect(dashboard.tasks.map((item) => item.title)).toContain(
        expected.title,
      );
      const studentDashboard = (
        await student.get('/api/classrooms/mine/dashboard').expect(200)
      ).body as { items: Array<{ tasks: Array<{ title: string }> }> };
      expect(
        studentDashboard.items
          .flatMap((item) => item.tasks)
          .map((item) => item.title),
      ).toContain(expected.title);
      const analytics = (
        await teacher
          .get('/api/classrooms/' + classroom.id + '/ai-learning-analytics')
          .expect(200)
      ).body as { taskTrends: Array<{ taskTitle: string }> };
      expect(analytics.taskTrends.map((item) => item.taskTitle)).toContain(
        expected.title,
      );
    }
    for (const agent of [teacherA, studentA]) {
      const a = await getDetail(agent, first.id),
        b = await getDetail(agent, second.id);
      expect(a.content).toEqual(first.content);
      expect(b.content).toEqual(second.content);
      expect(a.classroomTaskId).toBe(instanceA.id);
      expect(b.classroomTaskId).toBe(instanceA.id);
      expect(a.taskTitle).toBe(oldContent.title);
      expect(a.meta).toEqual({ aiUsageDeclaration: 'Brainstorming only' });
    }
    expect(
      (
        await submit(studentA, classA, instanceA, {
          codeText: 'after archive',
          language: 'typescript',
        })
      ).content.submissionNote,
    ).toBe('');
  });

  it('isolates shared-template submissions, counts, distinct students, reports and feedback authorization', async () => {
    await teacherA
      .get('/api/learning-tasks/submissions/' + foreign.id)
      .expect(403);
    await teacherA
      .get('/api/learning-tasks/submissions/' + foreign.id + '/feedback')
      .expect(403);
    await ask(teacherA, foreign.id).expect(403);
    await ask(studentA, foreign.id).expect(403);
    await teacherA
      .post('/api/learning-tasks/submissions/' + foreign.id + '/feedback')
      .send({
        expectedRevision: 0,
        source: 'TEACHER',
        severity: 'ERROR',
        message: 'foreign',
      })
      .expect(403);
    await teacherB
      .post('/api/learning-tasks/submissions/' + foreign.id + '/feedback')
      .send({
        expectedRevision: 0,
        source: 'TEACHER',
        severity: 'ERROR',
        message: 'foreign issue',
        tags: ['naming'],
      })
      .expect(201);
    const ownList = (
      await teacherA
        .get('/api/learning-tasks/tasks/' + taskId + '/submissions?limit=1')
        .expect(200)
    ).body as List;
    expect(ownList.total).toBe(3);
    expect(ownList.items).toHaveLength(1);
    expect(ownList.items[0].id).not.toBe(foreign.id);
    const stats = (
      await teacherA
        .get('/api/learning-tasks/tasks/' + taskId + '/stats')
        .expect(200)
    ).body as {
      submissionsCount: number;
      distinctStudentsCount: number;
      topTags: string[];
    };
    expect(stats).toMatchObject({
      submissionsCount: 3,
      distinctStudentsCount: 1,
    });
    expect(stats.topTags).not.toContain('naming');
    const report = (
      await teacherA
        .get('/api/learning-tasks/tasks/' + taskId + '/reports/common-issues')
        .expect(200)
    ).body as TemplateIssues;
    expect(report.summary).toEqual({
      submissionsCount: 3,
      distinctStudentsCount: 1,
    });
    expect(report.topTags).toEqual([]);
    expect(report).not.toHaveProperty('topTypes');
    expect(report.examples).toEqual([]);

    const reportSamples = [
      {
        message: 'Oldest sample',
        tags: ['performance', 'security'],
        severity: FeedbackSeverity.Error,
      },
      {
        message: 'Old performance sample',
        tags: ['performance'],
        severity: FeedbackSeverity.Warn,
      },
      {
        message: 'Shared sample',
        tags: ['performance', 'security'],
        severity: FeedbackSeverity.Warn,
      },
      {
        message: 'New performance sample',
        tags: ['performance'],
        severity: FeedbackSeverity.Warn,
      },
      {
        message: 'The scan now visits each item only once.',
        tags: ['performance'],
        severity: FeedbackSeverity.Info,
      },
      {
        message: 'Single style sample',
        tags: ['style'],
        severity: FeedbackSeverity.Warn,
      },
    ];
    for (const sample of reportSamples) {
      await teacherA
        .post(`/api/learning-tasks/submissions/${second.id}/feedback`)
        .send({
          ...sample,
          expectedRevision: 0,
          source: FeedbackSource.Teacher,
        })
        .timeout({ response: 5000, deadline: 10000 })
        .expect(201);
    }
    const limitedReport = (
      await teacherA
        .get(`/api/learning-tasks/tasks/${taskId}/reports/common-issues`)
        .query({ limit: 2 })
        .expect(200)
    ).body as TemplateIssues;
    expect(limitedReport).not.toHaveProperty('topTypes');
    for (const group of limitedReport.examples) {
      for (const sample of group.samples) {
        expect(sample).not.toHaveProperty('type');
      }
    }
    expect(limitedReport.topTags).toEqual([
      {
        tag: 'performance',
        count: 4,
        severityBreakdown: { ERROR: 1, WARN: 3, INFO: 0 },
      },
      {
        tag: 'security',
        count: 2,
        severityBreakdown: { ERROR: 1, WARN: 1, INFO: 0 },
      },
    ]);
    expect(
      limitedReport.examples.map(({ tag, count, samples }) => ({
        tag,
        count,
        messages: samples.map(({ message }) => message),
      })),
    ).toEqual([
      {
        tag: 'performance',
        count: 4,
        messages: [
          'New performance sample',
          'Shared sample',
          'Old performance sample',
        ],
      },
      {
        tag: 'security',
        count: 2,
        messages: ['Shared sample', 'Oldest sample'],
      },
    ]);

    const mine = (
      await studentA
        .get('/api/learning-tasks/tasks/' + taskId + '/submissions/mine')
        .expect(200)
    ).body as Array<{ id: string }>;
    expect(mine.map((item) => item.id)).not.toContain(foreign.id);
    const { id: privateId, version } = await createTemplate(
      teacherA,
      oldContent,
      'PRIVATE',
    );
    await teacherB
      .post('/api/classrooms/' + classB.id + '/tasks')
      .send({
        taskId: new Types.ObjectId(privateId),
        expectedTaskVersion: version,
      })
      .expect(404);
    expect(
      await instances.countDocuments({ taskId: new Types.ObjectId(privateId) }),
    ).toBe(0);
    expect(
      await jobs.countDocuments({
        submissionId: new Types.ObjectId(foreign.id),
      }),
    ).toBe(0);
  });

  it.each(['student mine', 'teacher page'] as const)(
    '64 %s keeps each row consistent across editing and AI review acceptance',
    async (entry) => {
      const selected = await createTemplate(teacherA);
      const template = selected.id;
      let instance = await publish(teacherA, classA, selected);
      // Distinguish template 0, classroom task 3, reviewed work 2 and content 1.
      for (const allowLate of [false, true, false]) {
        const changed = await teacherA
          .patch(`/api/classrooms/${classA.id}/tasks/${instance.id}`)
          .send({ expectedVersion: instance.version, allowLate })
          .expect(200);
        instance = changed.body as ClassroomTaskResponseDto;
      }
      expect([selected.version, instance.version]).toEqual([0, 3]);
      const initialContent = {
        codeText: 'const revision = "A";',
        language: 'typescript',
        submissionNote: 'original source',
      };
      const editedContent = {
        ...initialContent,
        codeText: 'const revision = "B";',
        submissionNote: 'edited source',
      };
      const created = await submit(studentA, classA, instance, initialContent);
      expect(created).toMatchObject({ version: 0, contentRevision: 0 });
      const submissionId = new Types.ObjectId(created.id);
      const submissionUrl = `/api/learning-tasks/submissions/${created.id}`;
      const scope = {
        taskId: new Types.ObjectId(template),
        classroomTaskId: new Types.ObjectId(instance.id),
        studentId: studentIds[0],
      };
      const rowIdentity = {
        id: created.id,
        taskId: template,
        classroomTaskId: instance.id,
        studentId: studentIds[0].toHexString(),
      };
      const isMine = entry === 'student mine';
      const listPath = `/api/learning-tasks/tasks/${template}/submissions`;
      const readRow = async () => {
        const response = await (
          isMine
            ? studentA.get(`${listPath}/mine`)
            : teacherA.get(listPath).query({ page: 1, limit: 1 })
        )
          .timeout({ response: 12000, deadline: 15000 })
          .expect(200);
        const page = response.body as {
          items: SubmissionResponseDto[];
          total: number;
          page: number;
          limit: number;
        };
        if (!isMine)
          expect(page).toMatchObject({ total: 1, page: 1, limit: 1 });
        const rows = isMine
          ? (response.body as SubmissionResponseDto[])
          : page.items;
        expect(rows).toHaveLength(1);
        for (const key of [
          '__v',
          'classroomTaskVersion',
          'coordinationSeq',
          'taskSnapshot',
          'aiContextRefs',
        ])
          expect(rows[0]).not.toHaveProperty(key);
        const {
          id,
          taskId,
          classroomTaskId,
          studentId,
          version,
          contentRevision,
          reviewStartedAt,
          aiFeedbackStatus,
          content,
        } = rows[0];
        return {
          id,
          taskId,
          classroomTaskId,
          studentId,
          version,
          contentRevision,
          reviewStartedAt,
          aiFeedbackStatus,
          content,
        };
      };
      const before = await readRow();
      expect(before).toEqual({
        ...rowIdentity,
        version: 0,
        contentRevision: 0,
        reviewStartedAt: null,
        aiFeedbackStatus: 'NOT_REQUESTED',
        content: initialContent,
      });

      const listBarrier = createReadBarrier('64 template submission row read');
      const jobBarrier = createReadBarrier(
        '64 fixed review before Job creation',
      );
      // ClassroomsModule also provides the Job service. Only the learning-tasks
      // instance handles the public AI request used here.
      const jobService = app
        .select(LearningTasksModule)
        .get(AiFeedbackJobService, { strict: true });
      const actualExec = Object.getOwnPropertyDescriptor(
        Query.prototype,
        'exec',
      )?.value as (this: Query<unknown, unknown>) => Promise<unknown>;
      let held = false;
      const listSpy = jest
        .spyOn(Query.prototype, 'exec')
        .mockImplementation(async function (this: Query<unknown, unknown>) {
          const rows: unknown = await Reflect.apply(actualExec, this, []);
          const query = this as Query<unknown, unknown> & { op: string };
          const task: unknown = this.getFilter().taskId;
          if (
            !held &&
            query.op === 'find' &&
            this.model.modelName === Submission.name &&
            task instanceof Types.ObjectId &&
            task.equals(scope.taskId)
          ) {
            held = true;
            expect(rows).toMatchObject([
              {
                _id: submissionId,
                __v: 0,
                contentRevision: 0,
                content: initialContent,
              },
            ]);
            await listBarrier.hold();
          }
          return rows;
        });
      const ensureJob = jobService.ensureJobForSubmission.bind(
        jobService,
      ) as AiFeedbackJobService['ensureJobForSubmission'];
      const jobSpy = jest
        .spyOn(jobService, 'ensureJobForSubmission')
        .mockImplementationOnce(async (submission) => {
          expect(submission._id).toEqual(submissionId);
          await jobBarrier.hold();
          return ensureJob(submission);
        });
      const inFlight = readRow();
      const requestAi = async (expectedRevision: number) =>
        studentA
          .post(`${submissionUrl}/ai-feedback/request`)
          .send({ expectedRevision })
          .timeout({ response: 12000, deadline: 15000 })
          .ok(() => true);
      let aiRequest: ReturnType<typeof requestAi> | undefined;
      try {
        await listBarrier.waitUntilHeld(inFlight);
        const patch = await studentA
          .patch(submissionUrl)
          .send({
            expectedVersion: created.version,
            expectedClassroomTaskVersion: instance.version,
            content: editedContent,
          })
          .expect(200);
        expect(patch.body).toMatchObject({
          ...rowIdentity,
          version: 1,
          classroomTaskVersion: instance.version,
          contentRevision: 1,
          reviewStartedAt: null,
          aiFeedbackStatus: 'NOT_REQUESTED',
          content: editedContent,
        });

        aiRequest = requestAi(
          (patch.body as SubmissionDetailResponseDto).contentRevision,
        );
        await jobBarrier.waitUntilHeld(aiRequest, (response) => {
          const body = response.body as { message?: unknown } | null;
          const message =
            typeof body?.message === 'string' ? ` ${body.message}` : '';
          return ` (HTTP ${response.status}${message})`;
        });
        const stored = database().collection<Submission>(
          submissions.collection.name,
        );
        const jobCollection = database().collection<AiFeedbackJob>(
          jobs.collection.name,
        );
        const pinned = await stored.findOne(
          { _id: submissionId, ...scope },
          dbOptions,
        );
        expect(pinned).toMatchObject({
          __v: 2,
          contentRevision: 1,
          content: editedContent,
        });
        if (!pinned?.reviewStartedAt)
          throw new Error('Missing review pin in independent Mongo readback');
        expect(
          await jobCollection.countDocuments({ submissionId }, dbOptions),
        ).toBe(0);
        const fixedWithoutJob = await readRow();
        expect(fixedWithoutJob).toEqual({
          ...rowIdentity,
          version: 2,
          contentRevision: 1,
          reviewStartedAt: pinned.reviewStartedAt.toISOString(),
          aiFeedbackStatus: 'NOT_REQUESTED',
          content: editedContent,
        });

        jobBarrier.release();
        const accepted = await aiRequest;
        expect(accepted.status).toBe(200);
        const { jobId } = accepted.body as { jobId: string };
        expect(accepted.body).toMatchObject({
          submissionId: created.id,
          status: 'PENDING',
          aiFeedbackStatus: 'PENDING',
        });
        listBarrier.release();
        const during = await inFlight;
        const after = await readRow();
        expect(after).toEqual({
          ...fixedWithoutJob,
          aiFeedbackStatus: 'PENDING',
        });
        expect([before, after]).toContainEqual(during);
        const [persisted, job] = await Promise.all([
          stored.findOne({ _id: submissionId, ...scope }, dbOptions),
          jobCollection.findOne(
            { _id: new Types.ObjectId(jobId), submissionId, ...scope },
            dbOptions,
          ),
        ]);
        expect(persisted).toMatchObject({
          _id: submissionId,
          ...scope,
          __v: 2,
          contentRevision: 1,
          reviewStartedAt: pinned.reviewStartedAt,
          content: editedContent,
        });
        expect(job).toMatchObject({ status: AiFeedbackJobStatus.Pending });
        const versions = {
          ...rowIdentity,
          version: 2,
          contentRevision: 1,
          classroomTaskVersion: 3,
          content: editedContent,
        };
        for (const agent of [studentA, teacherA]) {
          const detail = await getDetail(agent, created.id);
          expect(detail).toMatchObject(versions);
          const combined = await agent
            .get(`${submissionUrl}/with-feedback`)
            .expect(200);
          expect(combined.body).toMatchObject({ detail: versions });
        }
        console.info('64 template submission row interleave', {
          entry,
          patchHttpStatus: patch.status,
          aiRequestHttpStatus: accepted.status,
          before,
          fixedWithoutJob,
          during,
          after,
          job: { jobId, submissionId: job?.submissionId, status: job?.status },
        });
      } finally {
        jobBarrier.release();
        listBarrier.release();
        await Promise.allSettled(
          aiRequest ? [inFlight, aiRequest] : [inFlight],
        );
        jobSpy.mockRestore();
        listSpy.mockRestore();
      }
    },
  );

  it.each(['stats', 'reports/common-issues'] as const)(
    '33C %s reads one authorized submission set during a first submit',
    async (endpoint) => {
      const selected = await createTemplate(teacherA);
      const template = selected.id;
      const instance = await publish(teacherA, classA, selected);
      const path = `/api/learning-tasks/tasks/${template}/${endpoint}`;
      const readReport = async () => {
        const response = await teacherA.get(path).expect(200);
        const body: unknown = response.body;
        if (endpoint === 'stats') return body as TemplateStats;
        expect(body).not.toHaveProperty('topTypes');
        const { summary, topTags, examples } = body as TemplateIssues;
        return { summary, topTags, examples };
      };
      const emptyCounts = { submissionsCount: 0, distinctStudentsCount: 0 };
      const emptyReport =
        endpoint === 'stats'
          ? { ...emptyCounts, topTags: [] }
          : { summary: emptyCounts, topTags: [], examples: [] };
      expect(await readReport()).toEqual(emptyReport);

      let reach = () => {};
      let release = () => {};
      const reached = new Promise<void>((resolve) => {
        reach = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const order: string[] = [];
      const holdCounts = async (observation: string) => {
        order.push(observation);
        reach();
        await withinReadBarrier(released);
      };
      const isTemplateScope = (filter: Record<string, unknown>) =>
        filter.taskId instanceof Types.ObjectId &&
        filter.taskId.equals(template) &&
        filter.classroomTaskId !== undefined;

      const queryExec = Object.getOwnPropertyDescriptor(Query.prototype, 'exec')
        ?.value as (this: Query<unknown, unknown>) => Promise<unknown>;
      const querySpy = jest
        .spyOn(Query.prototype, 'exec')
        .mockImplementation(async function (this: Query<unknown, unknown>) {
          const query = this as Query<unknown, unknown> & { op: string };
          if (
            this.model.modelName !== Submission.name ||
            !isTemplateScope(this.getFilter())
          ) {
            return Reflect.apply(queryExec, this, []);
          }
          if (query.op === 'distinct') {
            await withinReadBarrier(released);
            const rows = (await Reflect.apply(
              queryExec,
              this,
              [],
            )) as Types.ObjectId[];
            order.push(`distinct returned ${rows.length}`);
            return rows;
          }
          const result = await Reflect.apply(queryExec, this, []);
          if (query.op === 'countDocuments') {
            expect(result).toBe(0);
            await holdCounts('count returned 0');
          }
          return result;
        });
      const aggregateExec = Object.getOwnPropertyDescriptor(
        Aggregate.prototype,
        'exec',
      )?.value as (this: Aggregate<unknown>) => Promise<unknown>;
      const aggregateSpy = jest
        .spyOn(Aggregate.prototype, 'exec')
        .mockImplementation(async function (this: Aggregate<unknown>) {
          const model = this.model().modelName;
          const pipeline = this.pipeline();
          const [first, lookup] = pipeline;
          if (model === Feedback.name && lookup && '$lookup' in lookup) {
            const match = lookup.$lookup.pipeline?.[0];
            if (match && '$match' in match && isTemplateScope(match.$match)) {
              await withinReadBarrier(released);
            }
          }

          const result = await Reflect.apply(aggregateExec, this, []);
          const isSummary =
            model === Submission.name &&
            first &&
            '$match' in first &&
            isTemplateScope(first.$match) &&
            pipeline.some(
              (stage) =>
                '$group' in stage && 'distinctStudentsCount' in stage.$group,
            );
          if (isSummary) {
            const [summary] = result as TemplateSummary[];
            expect(summary ?? emptyCounts).toEqual(emptyCounts);
            await holdCounts('summary returned 0/0');
          }
          return result;
        });
      const pending = readReport();
      void pending.catch(() => undefined);
      const tag = 'naming';
      const message = '33C first teacher feedback';
      const suggestion = 'Use consistent names.';
      let created: SubmissionResponseDto;
      let during: TemplateStats | TemplateIssues;
      try {
        await withinReadBarrier(
          Promise.race([
            reached,
            pending.then(() => {
              throw new Error(
                '33C report completed without reaching its submission read',
              );
            }),
          ]),
        );
        created = await submit(studentA, classA, instance);
        order.push('student POST returned 201');
        const storedSubmission = await database()
          .collection('submissions')
          .findOne({ _id: new Types.ObjectId(created.id) }, dbOptions);
        expect(storedSubmission).toMatchObject({
          studentId: studentIds[0],
          classroomTaskId: new Types.ObjectId(instance.id),
          taskId: new Types.ObjectId(template),
        });
        const result = await teacherA
          .post(`/api/learning-tasks/submissions/${created.id}/feedback`)
          .send({
            expectedRevision: 0,
            source: FeedbackSource.Teacher,
            severity: FeedbackSeverity.Warn,
            message,
            suggestion,
            tags: [tag],
          })
          .expect(201);
        const feedbackId = (result.body as FeedbackResponseDto).id;
        const storedFeedback = await database()
          .collection('feedbacks')
          .findOne({ _id: new Types.ObjectId(feedbackId) }, dbOptions);
        expect(storedFeedback).toMatchObject({
          submissionId: new Types.ObjectId(created.id),
          createdBy: teacherIds[0],
          source: FeedbackSource.Teacher,
          tags: [tag],
        });
        order.push(
          'teacher feedback POST returned 201 and both rows were read independently',
        );
        order.push('report released');
        release();
        during = await pending;
      } finally {
        release();
        await pending.catch(() => undefined);
        aggregateSpy.mockRestore();
        querySpy.mockRestore();
      }

      const next = await readReport();
      const expectedAfter = (submissionsCount: number) => {
        const counts = { submissionsCount, distinctStudentsCount: 1 };
        return endpoint === 'stats'
          ? { ...counts, topTags: [tag] }
          : {
              summary: counts,
              topTags: [
                {
                  tag,
                  count: 1,
                  severityBreakdown: { INFO: 0, WARN: 1, ERROR: 0 },
                },
              ],
              examples: [
                {
                  tag,
                  count: 1,
                  samples: [
                    {
                      submissionId: created.id,
                      message,
                      suggestion,
                      severity: FeedbackSeverity.Warn,
                    },
                  ],
                },
              ],
            };
      };
      const secondSubmission = await submit(studentA, classA, instance);
      const repeated = await readReport();
      console.info(
        `33C ${endpoint} formal HTTP evidence ${JSON.stringify({
          order,
          submissionId: created.id,
          secondSubmissionId: secondSubmission.id,
          studentId: studentIds[0],
          during,
          next,
          repeated,
        })}`,
      );
      expect(secondSubmission.id).not.toBe(created.id);
      expect(next).toEqual(expectedAfter(1));
      expect(repeated).toEqual(expectedAfter(2));
      expect(during).toEqual(emptyReport);
    },
  );

  it('excludes native invalid classroom links from lists and rejects their public operations without writes', async () => {
    const selected = await createTemplate(teacherA);
    const template = selected.id;
    const ownInstance = await publish(teacherA, classA, selected);
    const otherInstance = await publish(teacherB, classB, selected);
    const own = await submit(studentA, classA, ownInstance);
    const other = await submit(studentB, classB, otherInstance);
    expect(own.classroomTaskId).toBe(ownInstance.id);
    expect(other.classroomTaskId).toBe(otherInstance.id);
    const writeDb = submissions.db.db;
    if (!writeDb) throw new Error('Missing connected test database');
    const nativeSubmissions = writeDb.collection(submissions.collection.name);
    // Native writes preserve invalid BSON shapes instead of Mongoose casting them.
    // Every record belongs to this spec's student IDs and existing exact cleanup.
    const invalid = [
      undefined,
      null,
      ownInstance.id,
      [new Types.ObjectId(ownInstance.id)],
    ].map((classroomTaskId, index) => ({
      _id: new Types.ObjectId(),
      taskId: new Types.ObjectId(template),
      studentId: userIds[index === 1 ? 3 : 2],
      ...(classroomTaskId === undefined ? {} : { classroomTaskId }),
      attemptNo: 100 + index,
      submittedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      __v: 0,
      contentRevision: 0,
      content: {
        codeText: 'invalid association fixture',
        language: 'typescript',
      },
      status: SubmissionStatus.Submitted,
    }));
    // Read the teacher's edit start while the first association is still valid.
    const linkedId = new Types.ObjectId(ownInstance.id);
    await nativeSubmissions.insertMany([
      { ...invalid[0], classroomTaskId: linkedId },
      ...invalid.slice(1),
    ]);
    const [existingFeedback] = await feedback.insertMany(
      invalid.map(({ _id }) => ({
        submissionId: _id,
        createdBy: userIds[0],
        source: FeedbackSource.Teacher,
        severity: FeedbackSeverity.Warn,
        message: 'Native unbound feedback fixture',
        tags: ['naming'],
      })),
    );
    const url = '/api/learning-tasks/submissions/' + invalid[0]._id.toString();
    const initial = await teacherA.get(url + '/feedback').expect(200);
    const [start] = initial.body as FeedbackResponseDto[];
    expect(start.id).toBe(existingFeedback._id.toString());
    if (start.source !== FeedbackSource.Teacher) {
      throw new Error('Expected teacher feedback');
    }
    expect(
      await nativeSubmissions.updateOne(
        { _id: invalid[0]._id, classroomTaskId: linkedId },
        { $unset: { classroomTaskId: '' } },
      ),
    ).toMatchObject({ modifiedCount: 1 });
    const filter = { _id: { $in: invalid.map((item) => item._id) } };
    const before = await nativeSubmissions
      .find(filter)
      .sort({ _id: 1 })
      .toArray();
    const readFeedback = () =>
      database()
        .collection(feedback.collection.name)
        .findOne({ _id: existingFeedback._id }, { timeoutMS: 5000 });
    const feedbackBefore = await readFeedback();
    expect(feedbackBefore).toHaveProperty('__v', start.version);

    const list = (
      await teacherA
        .get('/api/learning-tasks/tasks/' + template + '/submissions')
        .query({ page: 1, limit: 1 })
        .expect(200)
    ).body as List;
    expect(list.total).toBe(1);
    expect(list.items.map((item) => item.id)).toEqual([own.id]);
    const nextPage = (
      await teacherA
        .get('/api/learning-tasks/tasks/' + template + '/submissions')
        .query({ page: 2, limit: 1 })
        .expect(200)
    ).body as List;
    expect(nextPage).toMatchObject({ total: 1, items: [] });
    await teacherB
      .get('/api/learning-tasks/tasks/' + template + '/submissions')
      .expect(403);
    const mine = (
      await studentA
        .get('/api/learning-tasks/tasks/' + template + '/submissions/mine')
        .expect(200)
    ).body as Array<{ id: string; classroomTaskId: string }>;
    expect(mine.map((item) => item.id)).toEqual([own.id]);
    expect(mine[0].classroomTaskId).toBe(ownInstance.id);
    const stats = (
      await teacherA
        .get('/api/learning-tasks/tasks/' + template + '/stats')
        .expect(200)
    ).body as {
      submissionsCount: number;
      distinctStudentsCount: number;
      topTags: string[];
    };
    expect(stats).toMatchObject({
      submissionsCount: 1,
      distinctStudentsCount: 1,
      topTags: [],
    });
    const report = (
      await teacherA
        .get('/api/learning-tasks/tasks/' + template + '/reports/common-issues')
        .expect(200)
    ).body as TemplateIssues;
    expect(report.summary).toEqual({
      submissionsCount: 1,
      distinctStudentsCount: 1,
    });
    expect(report.topTags).toEqual([]);
    expect(report).not.toHaveProperty('topTypes');
    expect(report.examples).toEqual([]);

    const invalidMessage = 'Submission has no valid classroom task';
    await studentB.get(url + '/feedback').expect(403);
    for (const agent of [teacherA, studentA]) {
      const detail = await agent.get(url).expect(409);
      expect((detail.body as { message: string }).message).toBe(invalidMessage);
      const listFeedback = await agent.get(url + '/feedback').expect(409);
      expect((listFeedback.body as { message: string }).message).toBe(
        invalidMessage,
      );
      const ai = await ask(agent, invalid[0]._id.toString()).expect(409);
      expect((ai.body as { message: string }).message).toBe(invalidMessage);
    }
    const deniedFeedback = await teacherA
      .post(url + '/feedback')
      .send({
        expectedRevision: 0,
        source: 'TEACHER',
        severity: 'INFO',
        message: 'Must not persist',
      })
      .expect(409);
    expect((deniedFeedback.body as { message: string }).message).toBe(
      invalidMessage,
    );
    const deniedPatch = await teacherA
      .patch(url + '/feedback/' + start.id)
      .send({
        expectedVersion: start.version,
        message: 'Must not replace historical feedback',
      })
      .expect(409);
    expect((deniedPatch.body as { message: string }).message).toBe(
      invalidMessage,
    );
    const arrayDetail = await studentA
      .get('/api/learning-tasks/submissions/' + invalid[3]._id.toString())
      .expect(409);
    expect((arrayDetail.body as { message: string }).message).toBe(
      invalidMessage,
    );
    expect(
      await nativeSubmissions.find(filter).sort({ _id: 1 }).toArray(),
    ).toEqual(before);
    expect(await readFeedback()).toEqual(feedbackBefore);
    const related = { submissionId: { $in: invalid.map((item) => item._id) } };
    expect(await feedback.countDocuments(related)).toBe(invalid.length);
    expect(await jobs.countDocuments(related)).toBe(0);
  });

  it('returns frozen teaching content with the saved settings and status after a template edit', async () => {
    const { id: templateId, version } = await createTemplate(teacherA);
    const instance = await publish(teacherA, classA, {
      id: templateId,
      version,
    });
    expect(instance.task).toMatchObject(oldContent);
    await teacherA
      .patch('/api/learning-tasks/tasks/' + templateId)
      .send({ ...newContent, expectedVersion: version })
      .expect(200);

    const url = '/api/classrooms/' + classA.id + '/tasks/' + instance.id;
    const dueAt = '2099-01-01T00:00:00.123Z';
    const settings = { allowLate: false };
    const edited = (
      await teacherA
        .patch(url)
        .send({ dueAt, ...settings, expectedVersion: instance.version })
        .expect(200)
    ).body as ClassroomTaskResponseDto;
    expect(edited).toMatchObject({
      version: 1,
      status: 'ACTIVE',
      dueAt,
      settings,
      publishedAt: instance.publishedAt,
      task: oldContent,
    });

    const closed = (
      await teacherA
        .patch(url + '/status')
        .send({ status: 'CLOSED', expectedVersion: edited.version })
        .expect(200)
    ).body as ClassroomTaskResponseDto;
    expect(closed).toMatchObject({
      version: 2,
      status: 'CLOSED',
      dueAt,
      settings,
      publishedAt: instance.publishedAt,
      task: oldContent,
    });
    const stored = await database()
      .collection(instances.collection.name)
      .findOne({ _id: new Types.ObjectId(instance.id) }, dbOptions);
    expect(stored).toMatchObject({
      __v: 2,
      status: 'CLOSED',
      dueAt: new Date(dueAt),
      settings,
      updatedAt: new Date(closed.updatedAt),
      taskSnapshot: oldContent,
    });
    expect(stored?.taskSnapshot).not.toHaveProperty('version');
    const publicState = {
      id: instance.id,
      status: 'CLOSED',
      version: 2,
      dueAt,
      settings,
      publishedAt: instance.publishedAt,
    };
    const members = [edited, closed];
    for (const agent of [teacherA, studentA]) {
      const list = await agent
        .get('/api/classrooms/' + classA.id + '/tasks')
        .query({ limit: 100 })
        .expect(200);
      const item = (
        list.body as { items: ClassroomTaskResponseDto[] }
      ).items.find((row) => row.id === instance.id);
      const detail = (await agent.get(url).expect(200))
        .body as ClassroomTaskResponseDto;
      expect(item).toMatchObject(publicState);
      expect(detail).toMatchObject(publicState);
      if (!item) throw new Error('Missing classroom task');
      members.push(item, detail);
    }
    const mine = (await studentA.get(url + '/my-task-detail').expect(200))
      .body as {
      classroomTask: object;
      task: object;
    };
    expect(mine).not.toHaveProperty('version');
    expect(mine.classroomTask).toMatchObject(publicState);
    expect(mine.task).toMatchObject(oldContent);
    for (const member of [...members, mine]) {
      expect(member.task).not.toHaveProperty('version');
      expect(member).not.toHaveProperty('taskSnapshot');
      for (const key of ['__v', 'coordinationSeq', 'aiContextRefs']) {
        expect(member).not.toHaveProperty(key);
        expect(member).not.toHaveProperty(`task.${key}`);
        expect(member).not.toHaveProperty(`classroomTask.${key}`);
      }
    }
  });

  it('rejects writes to an instance with an array containing a legal status', async () => {
    const instance = await publish(
      teacherA,
      classA,
      await createTemplate(teacherA),
    );
    const scope = {
      _id: new Types.ObjectId(instance.id),
      classroomId: new Types.ObjectId(classA.id),
    };
    const collection = database().collection(instances.collection.name);
    expect(instance.status).toBe('ACTIVE');
    expect(await collection.findOne(scope, dbOptions)).toMatchObject({
      status: 'ACTIVE',
    });

    const corrupted = await collection.updateOne(
      scope,
      { $set: { status: ['ACTIVE'] } },
      dbOptions,
    );
    expect(corrupted.modifiedCount).toBe(1);
    const before = await collection.findOne(scope, dbOptions);
    expect(before).toMatchObject({ status: ['ACTIVE'] });

    const url = '/api/classrooms/' + classA.id + '/tasks/' + instance.id;
    const deadline = { deadline: 7000 };
    try {
      const errors = [
        await teacherA
          .patch(url)
          .send({ expectedVersion: instance.version, allowLate: false })
          .timeout(deadline)
          .expect(500),
        await teacherA
          .patch(url + '/status')
          .send({ expectedVersion: instance.version, status: 'CLOSED' })
          .timeout(deadline)
          .expect(500),
        await studentA
          .post(url + '/submissions')
          .send({
            expectedClassroomTaskVersion: instance.version,
            content: { codeText: code, language: 'typescript' },
          })
          .timeout(deadline)
          .expect(500),
      ];
      for (const { body } of errors) {
        expect(body).toMatchObject({
          statusCode: 500,
          message: 'Internal server error',
        });
        expect(body).not.toHaveProperty('code');
      }
      await teacherB
        .patch(url)
        .send({ expectedVersion: instance.version, allowLate: false })
        .timeout(deadline)
        .expect(404);
      expect(await collection.findOne(scope, dbOptions)).toEqual(before);
      expect(
        await database()
          .collection(submissions.collection.name)
          .countDocuments({ classroomTaskId: scope._id }, dbOptions),
      ).toBe(0);
    } finally {
      const restored = await collection.updateOne(
        { ...scope, status: ['ACTIVE'] },
        { $set: { status: 'ACTIVE' } },
        dbOptions,
      );
      expect(restored.modifiedCount).toBe(1);
    }
  });

  it('keeps allowLate defaults and false, clears dueAt, and rejects empty PATCH or null allowLate', async () => {
    const url = '/api/classrooms/' + classA.id + '/tasks';
    const created: ClassroomTaskResponseDto[] = [];
    for (const example of [
      { settings: undefined, allowLate: true },
      { settings: {}, allowLate: true },
      { settings: { allowLate: false }, allowLate: false },
    ]) {
      const { id, version } = await createTemplate(teacherA);
      const response = await teacherA
        .post(url)
        .send({
          taskId: id,
          expectedTaskVersion: version,
          ...(example.settings === undefined
            ? {}
            : { settings: example.settings }),
        })
        .expect(201);
      const instance = response.body as ClassroomTaskResponseDto;
      created.push(instance);
      expect(instance.settings).toEqual({ allowLate: example.allowLate });
      const stored = await instances.collection.findOne({
        _id: new Types.ObjectId(instance.id),
      });
      expect(stored?.settings).toEqual({ allowLate: example.allowLate });
    }

    const instance = created[0];
    if (!instance) throw new Error('Expected a published classroom task');
    const taskUrl = url + '/' + instance.id;
    const dueAt = '2099-01-01T00:00:00.000Z';
    const updated = (
      await teacherA
        .patch(taskUrl)
        .send({ dueAt, allowLate: false, expectedVersion: instance.version })
        .expect(200)
    ).body as ClassroomTaskResponseDto;
    expect(updated.dueAt).toBe(dueAt);
    expect(updated.settings).toEqual({ allowLate: false });

    const allowLateOnly = (
      await teacherA
        .patch(taskUrl)
        .send({ allowLate: false, expectedVersion: updated.version })
        .expect(200)
    ).body as ClassroomTaskResponseDto;
    expect(allowLateOnly.dueAt).toBe(dueAt);
    expect(allowLateOnly.settings).toEqual({ allowLate: false });

    const cleared = (
      await teacherA
        .patch(taskUrl)
        .send({ dueAt: null, expectedVersion: allowLateOnly.version })
        .expect(200)
    ).body as ClassroomTaskResponseDto;
    expect(cleared).not.toHaveProperty('dueAt');
    expect(cleared.settings).toEqual({ allowLate: false });
    const objectId = new Types.ObjectId(instance.id);
    const before = await instances.collection.findOne({ _id: objectId });
    expect(before).not.toHaveProperty('dueAt');
    expect(before?.settings).toEqual({ allowLate: false });
    for (const payload of [{}, { allowLate: null }]) {
      await teacherA
        .patch(taskUrl)
        .send({ ...payload, expectedVersion: cleared.version })
        .expect(400);
      expect(await instances.collection.findOne({ _id: objectId })).toEqual(
        before,
      );
    }
  });

  it('rejects forbidden public fields and note values with no writes; accepts code-point limit and preserves empty note', async () => {
    const template = await createTemplate(teacherA);
    const { id } = template;
    const taskObjectId = new Types.ObjectId(id);
    const templateBefore = await tasks.collection.findOne({
      _id: taskObjectId,
    });
    const before = await instances.countDocuments({
      classroomId: new Types.ObjectId(classA.id),
    });
    for (const payload of [
      { taskId: id, taskSnapshot: oldContent },
      ...[2, null].map((maxAttempts) => ({
        taskId: id,
        dueAt: '2099-01-01T00:00:00.000Z',
        settings: { allowLate: false, maxAttempts },
      })),
      ...[
        'MANUAL',
        'DISABLED',
        'TEACHER_ONLY',
        'FIRST_SUBMISSION_AUTO',
        'INVALID',
        null,
      ].map((mode) => ({
        taskId: id,
        settings: { aiFeedbackMode: mode },
      })),
    ]) {
      await teacherA
        .post('/api/classrooms/' + classA.id + '/tasks')
        .send({ ...payload, expectedTaskVersion: template.version })
        .expect(400);
    }
    expect(
      await instances.countDocuments({
        classroomId: new Types.ObjectId(classA.id),
      }),
    ).toBe(before);
    expect(await tasks.collection.findOne({ _id: taskObjectId })).toEqual(
      templateBefore,
    );
    expect(await submissions.countDocuments({ taskId: taskObjectId })).toBe(0);
    expect(await jobs.countDocuments({ taskId: taskObjectId })).toBe(0);
    const instance = await publish(teacherA, classA, template);
    const instanceObjectId = new Types.ObjectId(instance.id);
    const instanceBefore = await instances.collection.findOne({
      _id: instanceObjectId,
    });
    for (const payload of [
      { taskSnapshot: newContent },
      { aiFeedbackMode: 'MANUAL' },
      { settings: { aiFeedbackMode: 'MANUAL' } },
      ...[2, null].map((maxAttempts) => ({
        maxAttempts,
        dueAt: '2099-01-01T00:00:00.000Z',
      })),
    ]) {
      await teacherA
        .patch('/api/classrooms/' + classA.id + '/tasks/' + instance.id)
        .send({
          ...payload,
          allowLate: false,
          expectedVersion: instance.version,
        })
        .expect(400);
      expect(
        await instances.collection.findOne({ _id: instanceObjectId }),
      ).toEqual(instanceBefore);
    }
    expect(await tasks.collection.findOne({ _id: taskObjectId })).toEqual(
      templateBefore,
    );
    expect(await submissions.countDocuments({ taskId: taskObjectId })).toBe(0);
    expect(await jobs.countDocuments({ taskId: taskObjectId })).toBe(0);
    const url =
      '/api/classrooms/' + classA.id + '/tasks/' + instance.id + '/submissions';
    for (const invalid of [
      null,
      123,
      {},
      '😀'.repeat(20001),
      '✈️'.repeat(10001),
    ])
      await studentA
        .post(url)
        .send({
          expectedClassroomTaskVersion: instance.version,
          content: {
            codeText: code,
            language: 'typescript',
            submissionNote: invalid,
          },
        })
        .expect(400);
    expect(
      await submissions.countDocuments({
        classroomTaskId: new Types.ObjectId(instance.id),
      }),
    ).toBe(0);
    const unicode = await submit(studentA, classA, instance, {
      codeText: code,
      language: 'typescript',
      submissionNote: '😀'.repeat(20000),
    });
    expect(unicode.content.submissionNote).toBe('😀'.repeat(20000));
    const empty = await submit(studentA, classA, instance, {
      codeText: code,
      language: 'typescript',
      submissionNote: '',
    });
    expect(empty.content.submissionNote).toBe('');
    for (const source of ['AI', 'SYSTEM', 'INVALID'])
      await teacherA
        .post('/api/learning-tasks/submissions/' + empty.id + '/feedback')
        .send({
          expectedRevision: 0,
          source,
          severity: 'WARN',
          message: 'forged',
        })
        .expect(400);
    expect(
      await feedback.countDocuments({
        submissionId: {
          $in: [unicode.id, empty.id].map((id) => new Types.ObjectId(id)),
        },
      }),
    ).toBe(0);
    expect(
      await jobs.countDocuments({
        classroomTaskId: new Types.ObjectId(instance.id),
      }),
    ).toBe(0);
    expect(
      (await instances.findById(instance.id).lean().exec())?.taskSnapshot,
    ).toEqual(oldContent);
  });

  it('writes optional submission meta as an object with an optional string declaration', async () => {
    const instance = await publish(
      teacherA,
      classA,
      await createTemplate(teacherA),
    );
    const url = `/api/classrooms/${classA.id}/tasks/${instance.id}/submissions`;
    const content = { codeText: code, language: 'typescript' };
    const native = database();
    const stored = native.collection(submissions.collection.name);
    const instanceId = new Types.ObjectId(instance.id);
    const scope = { classroomTaskId: instanceId };
    const exact = '  原文 \n\t  ';
    const valid = [
      { input: {}, declaration: undefined },
      { input: { meta: {} }, declaration: undefined },
      { input: { meta: { aiUsageDeclaration: '' } }, declaration: '' },
      { input: { meta: { aiUsageDeclaration: exact } }, declaration: exact },
    ];
    const submissionIds: Types.ObjectId[] = [];

    for (const { input, declaration } of valid) {
      const response = await studentA
        .post(url)
        .send({
          expectedClassroomTaskVersion: instance.version,
          content,
          ...input,
        })
        .expect(201);
      const receipt = response.body as SubmissionResponseDto;
      const submissionId = new Types.ObjectId(receipt.id);
      submissionIds.push(submissionId);
      const rows = await stored
        .aggregate(
          [
            { $match: { _id: submissionId } },
            {
              $project: {
                _id: 0,
                meta: 1,
                parentType: { $type: '$meta' },
                leafType: { $type: '$meta.aiUsageDeclaration' },
              },
            },
          ],
          { maxTimeMS: 5000 },
        )
        .toArray();
      expect(rows).toHaveLength(1);
      const [row] = rows;
      const studentDetail = await getDetail(studentA, receipt.id);
      const teacherDetail = await getDetail(teacherA, receipt.id);
      if (declaration === undefined) {
        expect(row.leafType).toBe('missing');
        expect(input.meta ? ['missing', 'object'] : ['missing']).toContain(
          row.parentType,
        );
        if (row.parentType === 'object') expect(row.meta).toEqual({});
        for (const view of [receipt, studentDetail, teacherDetail]) {
          if (view.meta !== undefined) expect(view.meta).toEqual({});
        }
      } else {
        const expected = { aiUsageDeclaration: declaration };
        expect(row).toEqual({
          meta: expected,
          parentType: 'object',
          leafType: 'string',
        });
        for (const view of [receipt, studentDetail, teacherDetail]) {
          expect(view.meta).toEqual(expected);
        }
      }
    }

    const options = { maxTimeMS: 5000 };
    const snapshot = () =>
      Promise.all([
        native
          .collection(instances.collection.name)
          .findOne({ _id: instanceId }, options),
        stored.find(scope, options).sort({ _id: 1 }).toArray(),
        native
          .collection(jobs.collection.name)
          .find(scope, options)
          .sort({ _id: 1 })
          .toArray(),
        native
          .collection(feedback.collection.name)
          .find({ submissionId: { $in: submissionIds } }, options)
          .sort({ _id: 1 })
          .toArray(),
      ]);
    const before = await snapshot();
    for (const meta of [
      null,
      { aiUsageDeclaration: null },
      [],
      [{ aiUsageDeclaration: 'array' }],
    ]) {
      await studentA
        .post(url)
        .send({ expectedClassroomTaskVersion: instance.version, content, meta })
        .expect(400);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('allows owner students and classroom teachers to request manually with idempotency and membership protection', async () => {
    expect((await getDetail(studentA, first.id)).aiReview).toMatchObject({
      canRequest: true,
      inputCoverage: 'NOT_SENT',
      usage: { reservedRequests: 0, reportedRequests: 0, totalTokens: 0 },
    });
    expect((await getDetail(teacherA, first.id)).aiReview.canRequest).toBe(
      true,
    );
    const accepted = await ask(studentA, first.id).expect(200);
    const again = await ask(teacherA, first.id).expect(200);
    expect((again.body as { jobId: string }).jobId).toBe(
      (accepted.body as { jobId: string }).jobId,
    );
    expect(
      await jobs.countDocuments({ submissionId: new Types.ObjectId(first.id) }),
    ).toBe(1);
    await ask(teacherB, foreign.id).expect(200);
    await ask(studentB, foreign.id).expect(200);
    expect(
      await jobs.countDocuments({
        submissionId: new Types.ObjectId(foreign.id),
      }),
    ).toBe(1);
    await teacherB
      .post(
        '/api/classrooms/' +
          classB.id +
          '/students/' +
          userIds[3].toString() +
          '/remove',
      )
      .send({ expectedVersion: studentBEnrollmentVersion })
      .expect(201);
    expect((await getDetail(studentB, foreign.id)).aiReview.canRequest).toBe(
      false,
    );
    await ask(studentB, foreign.id).expect(403);
    await ask(teacherB, foreign.id).expect(200);
  });

  it('ignores residual legacy settings without exposing or rewriting them, and processes existing eligible jobs', async () => {
    const instance = await publish(
      teacherA,
      classA,
      await createTemplate(teacherA),
    );
    const objectId = new Types.ObjectId(instance.id);
    // Compatibility fixture only: an old Mixed setting remains in another environment.
    await instances.collection.updateOne(
      { _id: objectId, createdBy: userIds[0] },
      {
        $set: {
          'settings.aiFeedbackMode': 'DISABLED',
          'settings.maxAttempts': 10,
          'settings.legacyPrivate': 'hidden',
        },
      },
    );
    const readInstance = () =>
      database()
        .collection('classroomtasks')
        .findOne({ _id: objectId }, dbOptions);
    const before = await readInstance();
    expect(before).toMatchObject({ __v: 0 });
    expect(before).not.toHaveProperty('coordinationSeq');
    const url = '/api/classrooms/' + classA.id + '/tasks';
    const detail = (await teacherA.get(url + '/' + instance.id).expect(200))
      .body as ClassroomTaskResponseDto;
    const list = (await teacherA.get(url).expect(200)).body as {
      items: ClassroomTaskResponseDto[];
    };
    const mine = (
      await studentA
        .get(url + '/' + instance.id + '/my-task-detail')
        .expect(200)
    ).body as {
      classroomTask: { settings: object };
      participationStatus: { canRequestAiFeedback: boolean };
    };
    for (const settings of [
      detail.settings,
      list.items.find((item) => item.id === instance.id)?.settings,
      mine.classroomTask.settings,
    ]) {
      expect(settings).toEqual({ allowLate: true });
    }
    expect(mine.participationStatus.canRequestAiFeedback).toBe(true);
    expect(await readInstance()).toStrictEqual(before);
    const created = await submit(studentA, classA, instance);
    expect(created.aiFeedbackStatus).toBe('NOT_REQUESTED');
    const submitted = await readInstance();
    expect(submitted).toStrictEqual({ ...before, coordinationSeq: 1 });
    const visible = await teacherA.get(url + '/' + instance.id).expect(200);
    expect(visible.body).not.toHaveProperty('coordinationSeq');
    expect((await getDetail(studentA, created.id)).aiReview.canRequest).toBe(
      true,
    );
    const accepted = await ask(studentA, created.id).expect(200);
    const repeated = await ask(teacherA, created.id).expect(200);
    expect((repeated.body as { jobId: string }).jobId).toBe(
      (accepted.body as { jobId: string }).jobId,
    );
    await processOwned(20);
    expect((await getDetail(studentA, created.id)).aiFeedbackStatus).toBe(
      'SUCCEEDED',
    );
    expect(
      await jobs.countDocuments({
        submissionId: new Types.ObjectId(created.id),
      }),
    ).toBe(1);
    expect(await readInstance()).toStrictEqual(submitted);
  });

  it('rejects corrupt snapshots without changing classroom or submission records and terminalizes claimed jobs', async () => {
    const template = await createTemplate(teacherA);
    const instance = await publish(teacherA, classA, template);
    const foreignInstance = await publish(teacherB, classB, template);
    const saved = await submit(studentA, classA, instance);
    const other = await submit(studentA, classA, instance);
    const scope = {
      _id: new Types.ObjectId(instance.id),
      classroomId: new Types.ObjectId(classA.id),
      taskId: new Types.ObjectId(template.id),
      createdBy: userIds[0],
    };
    const nativeInstances = database().collection(instances.collection.name);
    const nativeSubmissions = database().collection(
      submissions.collection.name,
    );
    const nativeFeedback = database().collection(feedback.collection.name);
    const nativeJobs = database().collection(jobs.collection.name);
    const submissionFilter = { classroomTaskId: scope._id };
    const reviewsFilter = {
      submissionId: {
        $in: [saved.id, other.id].map((id) => new Types.ObjectId(id)),
      },
    };
    const readSubmissions = () =>
      nativeSubmissions
        .find(submissionFilter, dbOptions)
        .sort({ _id: 1 })
        .toArray();
    const initial = await readSubmissions();
    expect(initial).toHaveLength(2);
    const instanceUrl =
      '/api/classrooms/' + classA.id + '/tasks/' + instance.id;
    const submissionUrl = '/api/learning-tasks/submissions/' + saved.id;
    const original = await nativeInstances.findOne(scope, dbOptions);
    if (!original?.taskSnapshot) throw new Error('Published snapshot missing');

    for (const mutation of [
      { $unset: { taskSnapshot: '' } },
      { $set: { 'taskSnapshot.title': 42 } },
    ]) {
      try {
        expect(
          (await nativeInstances.updateOne(scope, mutation, dbOptions))
            .modifiedCount,
        ).toBe(1);
        const corrupt = await nativeInstances.findOne(scope, dbOptions);
        const errors = [
          await teacherA.get(instanceUrl).expect(500),
          await studentA.get(instanceUrl + '/my-task-detail').expect(500),
          await studentA.get(submissionUrl).expect(500),
          await teacherA
            .get('/api/classrooms/' + classA.id + '/dashboard')
            .expect(500),
          await studentA.get('/api/classrooms/mine/dashboard').expect(500),
          await teacherA
            .get('/api/classrooms/' + classA.id + '/ai-learning-analytics')
            .expect(500),
          await teacherA
            .patch(instanceUrl)
            .send({ expectedVersion: instance.version, allowLate: false })
            .expect(500),
          await teacherA
            .patch(instanceUrl + '/status')
            .send({ expectedVersion: instance.version, status: 'CLOSED' })
            .expect(500),
          await studentA
            .post(instanceUrl + '/submissions')
            .send({
              expectedClassroomTaskVersion: instance.version,
              content: { codeText: code, language: 'typescript' },
            })
            .expect(500),
          await studentA
            .patch(submissionUrl)
            .send({
              expectedVersion: saved.version,
              expectedClassroomTaskVersion: instance.version,
              content: { codeText: 'edit rejected', language: 'typescript' },
            })
            .expect(500),
          await ask(studentA, saved.id).expect(500),
          await ask(teacherA, saved.id).expect(500),
        ];
        for (const response of errors)
          expectGenericPersistedDataError(response);
        await teacherB.get(instanceUrl).expect(403);
        await teacherB
          .patch(instanceUrl)
          .send({ expectedVersion: instance.version, allowLate: false })
          .expect(404);
        expect(await nativeInstances.findOne(scope, dbOptions)).toEqual(
          corrupt,
        );
        expect(await readSubmissions()).toEqual(initial);
        expect(
          await nativeFeedback.countDocuments(reviewsFilter, dbOptions),
        ).toBe(0);
        expect(await nativeJobs.countDocuments(reviewsFilter, dbOptions)).toBe(
          0,
        );
      } finally {
        await nativeInstances.updateOne(
          scope,
          { $set: { taskSnapshot: original.taskSnapshot } },
          dbOptions,
        );
      }
    }

    // Finish legitimate jobs before comparing the two claimed jobs in isolation.
    await processOwned(20);
    const provider = jest.spyOn(
      app.get(DefaultStubAiFeedbackProvider),
      'analyzeSubmission',
    );
    try {
      await nativeInstances.updateOne(
        scope,
        { $unset: { taskSnapshot: '' } },
        dbOptions,
      );
      await teacherA
        .post(submissionUrl + '/feedback')
        .send({
          expectedRevision: 0,
          source: 'TEACHER',
          severity: 'INFO',
          message: 'Teacher feedback remains available',
        })
        .expect(201);
      const reviewed = await readSubmissions();
      const existingFeedback = await nativeFeedback
        .find(reviewsFilter, dbOptions)
        .toArray();
      expect(existingFeedback).toHaveLength(1);

      const cases = [
        {
          id: saved.id,
          classroomTaskId: scope._id,
          failureCode: 'INTERNAL_ERROR',
        },
        {
          id: other.id,
          classroomTaskId: new Types.ObjectId(foreignInstance.id),
          failureCode: 'TASK_INELIGIBLE',
        },
      ];
      for (const item of cases) {
        await jobs.create({
          submissionId: new Types.ObjectId(item.id),
          classroomTaskId: item.classroomTaskId,
          taskId: scope.taskId,
          studentId: userIds[2],
          budgetVersion: 1,
          requests: [],
          status: AiFeedbackJobStatus.Pending,
          attempts: 0,
          maxAttempts: 3,
        });
      }
      expect(await processOwned(2)).toEqual({
        processed: 2,
        succeeded: 0,
        failed: 0,
        dead: 2,
      });
      expect(provider).not.toHaveBeenCalled();
      for (const { id, failureCode } of cases) {
        expect(
          await nativeJobs.findOne(
            { submissionId: new Types.ObjectId(id) },
            dbOptions,
          ),
        ).toMatchObject({
          status: 'DEAD',
          failureCode,
          lockedAt: null,
          lockOwner: null,
          notBefore: null,
          requests: [],
        });
      }
      expect(
        await nativeFeedback.find(reviewsFilter, dbOptions).toArray(),
      ).toEqual(existingFeedback);
      expect(await readSubmissions()).toEqual(reviewed);
    } finally {
      provider.mockRestore();
      await nativeInstances.updateOne(
        scope,
        { $set: { taskSnapshot: original.taskSnapshot } },
        dbOptions,
      );
    }
  });

  it.each([
    {
      caseName: 'description absent',
      field: 'description',
      legalCourseLabel: oldContent.courseLabel,
      invalidValue: undefined,
    },
    {
      caseName: 'description blank',
      field: 'description',
      legalCourseLabel: oldContent.courseLabel,
      invalidValue: ' \t\n ',
    },
    {
      caseName: 'noncanonical courseLabel',
      field: 'courseLabel',
      legalCourseLabel: oldContent.courseLabel,
      invalidValue: ` ${oldContent.courseLabel} `,
    },
    {
      caseName: 'aiContextRefs null',
      field: 'aiContextRefs',
      legalCourseLabel: undefined,
      invalidValue: null,
    },
  ])(
    'rejects $caseName when validating classroom snapshot content',
    async ({ caseName, field, legalCourseLabel, invalidValue }) => {
      const title = namespace + '-snapshot-' + caseName;
      const knowledgeModule = namespace + '-template-corruption-' + caseName;
      const create = await teacherA
        .post('/api/learning-tasks/tasks')
        .send({
          ...oldContent,
          title,
          knowledgeModule,
          courseLabel: legalCourseLabel,
          aiContextRefs: [],
          visibility: 'PRIVATE',
          status: 'PUBLISHED',
        })
        .expect(201);
      const { id: templateId, version: expectedVersion } =
        create.body as TemplateReceipt;
      const classroomScope = {
        _id: new Types.ObjectId(classA.id),
        teacherId: userIds[0],
      };
      const instanceScope = {
        classroomId: classroomScope._id,
        taskId: new Types.ObjectId(templateId),
      };
      const sourceScope = {
        _id: instanceScope.taskId,
        createdBy: userIds[0],
      };
      const nativeClassrooms = database().collection('classrooms');
      const nativeTemplates = database().collection(tasks.collection.name);
      const nativeInstances = database().collection(instances.collection.name);
      const classroomUrl = '/api/classrooms/' + classA.id;
      const createUrl = classroomUrl + '/tasks';
      const templateUrl = '/api/learning-tasks/tasks/' + templateId;
      const classroomBefore = await nativeClassrooms.findOne(
        classroomScope,
        dbOptions,
      );
      const sourceBefore = await nativeTemplates.findOne(
        sourceScope,
        dbOptions,
      );
      if (!classroomBefore || !sourceBefore)
        throw new Error('Classroom or template fixture missing');

      expect(
        await nativeTemplates.updateOne(
          sourceScope,
          invalidValue === undefined
            ? { $unset: { [field]: '' } }
            : { $set: { [field]: invalidValue } },
          dbOptions,
        ),
      ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
      const corruptSource = await nativeTemplates.findOne(
        sourceScope,
        dbOptions,
      );
      if (field !== 'description') {
        for (const response of [
          await teacherA
            .patch(templateUrl)
            .send({ title: 'Must remain unchanged', expectedVersion })
            .expect(500),
          await teacherA
            .post(templateUrl + '/publish')
            .send({ expectedVersion })
            .expect(500),
          await teacherA
            .post(templateUrl + '/archive')
            .send({ expectedVersion })
            .expect(500),
        ])
          expectGenericPersistedDataError(response);
      }
      expectGenericPersistedDataError(
        await teacherA
          .post(createUrl)
          .send({ taskId: templateId, expectedTaskVersion: expectedVersion })
          .expect(500),
      );
      if (field === 'aiContextRefs') {
        const response = await teacherA
          .get(classroomUrl + '/publishable-task-templates')
          .query({ knowledgeModule })
          .expect(200);
        const list = response.body as List;
        expect(list.total).toBe(1);
        expect(list.items).toHaveLength(1);
        expect(list.items[0]).toMatchObject({
          id: templateId,
          version: expectedVersion,
          description: oldContent.description,
        });
        expect(list.items[0]).not.toHaveProperty('aiContextRefs');
      }
      await teacherB.get(templateUrl).expect(404);
      await teacherB
        .patch(templateUrl)
        .send({ title: 'Foreign edit', expectedVersion })
        .expect(404);
      await teacherB
        .post(templateUrl + '/archive')
        .send({ expectedVersion })
        .expect(403);
      await teacherB
        .post('/api/classrooms/' + classB.id + '/tasks')
        .send({ taskId: templateId, expectedTaskVersion: expectedVersion })
        .expect(404);
      expect(
        await nativeInstances.countDocuments(instanceScope, dbOptions),
      ).toBe(0);
      expect(await nativeClassrooms.findOne(classroomScope, dbOptions)).toEqual(
        classroomBefore,
      );
      expect(await nativeTemplates.findOne(sourceScope, dbOptions)).toEqual(
        corruptSource,
      );

      await nativeTemplates.replaceOne(sourceScope, sourceBefore, dbOptions);
      const instance = await publish(teacherA, classA, {
        id: templateId,
        version: expectedVersion,
      });
      const fullInstanceScope = {
        ...instanceScope,
        _id: new Types.ObjectId(instance.id),
      };
      const instanceBefore = await nativeInstances.findOne(
        fullInstanceScope,
        dbOptions,
      );
      if (!instanceBefore)
        throw new Error('Published instance fixture missing');
      expect(instanceBefore.taskSnapshot).toMatchObject({
        title,
        description: oldContent.description,
        aiContextRefs: [],
      });
      expect(instance.task).not.toHaveProperty('aiContextRefs');
      if (legalCourseLabel === undefined) {
        expect(instanceBefore.taskSnapshot).not.toHaveProperty('courseLabel');
        expect(instance.task).not.toHaveProperty('courseLabel');
      } else {
        expect(instanceBefore.taskSnapshot).toHaveProperty(
          'courseLabel',
          legalCourseLabel,
        );
        expect(instance.task).toHaveProperty('courseLabel', legalCourseLabel);
      }

      const instanceUrl = createUrl + '/' + instance.id;
      if (field !== 'aiContextRefs') {
        expect(
          await nativeInstances.updateOne(
            fullInstanceScope,
            invalidValue === undefined
              ? { $unset: { [`taskSnapshot.${field}`]: '' } }
              : { $set: { [`taskSnapshot.${field}`]: invalidValue } },
            dbOptions,
          ),
        ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
      }
      const instanceBeforeRequests = await nativeInstances.findOne(
        fullInstanceScope,
        dbOptions,
      );
      try {
        if (field === 'description' && invalidValue === undefined) {
          expectGenericPersistedDataError(
            await teacherA.get(instanceUrl).expect(500),
          );
          expectGenericPersistedDataError(
            await studentA.get(instanceUrl + '/my-task-detail').expect(500),
          );
        }
        if (field !== 'aiContextRefs') {
          expectGenericPersistedDataError(
            await teacherA
              .patch(instanceUrl)
              .send({ expectedVersion: instance.version, allowLate: false })
              .expect(500),
          );
        }
        await teacherB.get(instanceUrl).expect(403);
        await teacherB
          .patch(instanceUrl)
          .send({ expectedVersion: instance.version, allowLate: false })
          .expect(404);
        const dashboard = await teacherA
          .get(classroomUrl + '/dashboard')
          .expect(200);
        const dashboardRows = (dashboard.body as { tasks: { title: string }[] })
          .tasks;
        expect(dashboardRows.map((task) => task.title)).toContain(title);
        expect(
          await nativeInstances.findOne(fullInstanceScope, dbOptions),
        ).toEqual(instanceBeforeRequests);
      } finally {
        if (field !== 'aiContextRefs') {
          await nativeInstances.replaceOne(
            fullInstanceScope,
            instanceBefore,
            dbOptions,
          );
        }
      }
    },
  );
});

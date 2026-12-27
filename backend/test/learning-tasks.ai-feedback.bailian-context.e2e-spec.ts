import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { AiContextReaderService } from '../src/modules/learning-tasks/ai-context/ai-context-reader.service';
import type { AiContextRef } from '../src/modules/learning-tasks/ai-context/ai-context.types';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import mongoose, { Connection, Model, mongo, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import http from 'http';
import request from 'supertest';
import { App } from 'supertest/types';
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { ClassroomTasksService } from '../src/modules/classrooms/classroom-tasks/services/classroom-tasks.service';
import type { ClassroomTaskResponseDto } from '../src/modules/classrooms/classroom-tasks/dto/classroom-task-response.dto';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';
import { Submission } from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  AI_FEEDBACK_PROVIDER_TOKEN,
  type AiFeedbackProvider,
} from '../src/modules/learning-tasks/ai-feedback/interfaces/ai-feedback-provider.interface';
import { AiFeedbackProcessor } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service';
import { AiFeedbackWorker } from '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-worker.service';
import { LearningTasksService } from '../src/modules/learning-tasks/services/learning-tasks.service';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiReviewSummary } from '../src/modules/learning-tasks/ai-feedback/lib/ai-review-summary';
import type { FeedbackResponseDto } from '../src/modules/learning-tasks/dto/feedback-response.dto';
import { isLocalSingleNodeReplicaSetPrimary } from '../src/config/local-mongo-replica-set';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
  runClassroomTaskTransaction,
} from '../src/lib/classroom-task-transaction';
import type * as AppModuleExports from '../src/app.module';
import { runConcurrentOperations } from './helpers/run-concurrent-operations';
import {
  assertLocalStandardTestAuthentication,
  assertLocalStandardTestEnvironment,
} from './helpers/local-test-database-auth';

jest.setTimeout(30000);

type CreatedTaskResponse = {
  id: string;
};

type TemplateReceipt = CreatedTaskResponse & { version: number };
type InstanceReceipt = Pick<ClassroomTaskResponseDto, 'id' | 'version'>;
type StoredJob = AiFeedbackJob & { __v: number; updatedAt: Date };

type ReferenceTaskEvidence = {
  _id: Types.ObjectId;
  __v: number;
  title: string;
  description: string;
  status: string;
  aiContextRefs?: AiContextRef[];
  publishedAt?: Date;
  updatedAt: Date;
};

type CreatedSubmissionResponse = {
  id: string;
  contentRevision: number;
};

type ProcessOnceResponse = {
  processed: number;
  succeeded: number;
  failed: number;
  dead: number;
};

async function waitForResultBarrier<T>(promise: Promise<T>, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Timed out: ' + label)),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type BailianMessage = {
  role?: string;
  content?: string;
};

type BailianRequestPayload = {
  model?: string;
  max_tokens?: number;
  enable_thinking?: boolean;
  messages?: BailianMessage[];
};

type MockResponse = {
  status?: number;
  finish?: string;
  content?: string;
  usage?: unknown;
  hold?: boolean;
  raw?: string;
};
const validUsage = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  prompt_tokens_details: { text_tokens: 100, cached_tokens: 30 },
  completion_tokens_details: { text_tokens: 20, reasoning_tokens: 12 },
};
const fixedSampleUsage = {
  prompt_tokens: 12993,
  completion_tokens: 3632,
  total_tokens: 16625,
  prompt_tokens_details: { text_tokens: 12993, cached_tokens: 0 },
  completion_tokens_details: { text_tokens: 3632, reasoning_tokens: 3230 },
};
const expectedValidRequestUsage = {
  promptTokens: 100,
  completionTokens: 20,
  totalTokens: 120,
  inputTextTokens: 100,
  cachedInputTokens: 30,
  outputTextTokens: 20,
  reasoningTokens: 12,
};
const validContent = JSON.stringify({
  items: [
    {
      severity: 'WARN',
      message: 'Mock feedback',
      tags: ['correctness'],
    },
  ],
});
const startMockBailian = () =>
  new Promise<{
    server: http.Server;
    url: string;
    getCapturedPayloads: () => BailianRequestPayload[];
    clearCapturedPayloads: () => void;
    setResponses: (responses: MockResponse[]) => void;
  }>((resolve, reject) => {
    const capturedPayloads: BailianRequestPayload[] = [];
    let responses: MockResponse[] = [];
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST') {
        res.statusCode = 404;
        res.end();
        return;
      }
      const bodyChunks: Buffer[] = [];
      req.on('data', (chunk: Buffer | string) => {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on('end', () => {
        const rawBody = Buffer.concat(bodyChunks).toString('utf8');
        if (rawBody.trim().length > 0) {
          try {
            capturedPayloads.push(JSON.parse(rawBody) as BailianRequestPayload);
          } catch {
            capturedPayloads.push({});
          }
        } else {
          capturedPayloads.push({});
        }
        const response = responses.shift() ?? {};
        if (response.hold) return;
        res.statusCode = response.status ?? 200;
        const payload = {
          choices: [
            {
              finish_reason: response.finish ?? 'stop',
              message: { content: response.content ?? validContent },
            },
          ],
          usage: Object.hasOwn(response, 'usage') ? response.usage : validUsage,
        };
        res.setHeader('content-type', 'application/json');
        res.end(response.raw ?? JSON.stringify(payload));
      });
    });
    server.requestTimeout = 5000;
    server.headersTimeout = 5000;
    const startupTimeout = setTimeout(() => {
      server.close();
      reject(new Error('Mock Bailian startup timed out'));
    }, 5000);
    server.once('error', (error) => {
      clearTimeout(startupTimeout);
      reject(error);
    });
    server.listen(0, '127.0.0.1', () => {
      clearTimeout(startupTimeout);
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Mock Bailian address unavailable'));
        return;
      }
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
        getCapturedPayloads: () => [...capturedPayloads],
        setResponses: (next) => {
          responses = [...next];
        },
        clearCapturedPayloads: () => {
          capturedPayloads.length = 0;
        },
      });
    });
  });

describe('LearningTasks AI Feedback Bailian Context (e2e)', () => {
  let app: INestApplication<App>;
  let userModel: Model<User>;
  let taskModel: Model<Task>;
  let submissionModel: Model<Submission>;
  let feedbackModel: Model<Feedback>;
  let aiFeedbackJobModel: Model<AiFeedbackJob>;
  let transactionConnection: Connection;
  let independentConnection: Connection;
  let databaseVerified = false;
  let aiFeedbackProcessor: AiFeedbackProcessor;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;
  let mockServer: http.Server;
  let getCapturedPayloads: () => BailianRequestPayload[];
  let clearCapturedPayloads: () => void;
  let setResponses: (responses: MockResponse[]) => void;

  let contextRoot = '';
  let courseId = '';
  const classroomIds: string[] = [],
    instanceIds: string[] = [],
    submissionIds: string[] = [];
  let instanceA: InstanceReceipt;
  let instanceB: InstanceReceipt;
  let taskId = '';
  let submissionId = '';
  let previousWorkerEnabled: string | undefined;
  let previousProvider: string | undefined;
  let previousApiKey: string | undefined;
  let previousBaseUrl: string | undefined;
  let previousModel: string | undefined;
  let previousDebugEnabled: string | undefined;

  const configuredModel = 'synthetic-worker-model-v1';
  const fixtureNamespace = 'ai-bailian-bailian-context-' + Date.now();
  const teacherObjectId = new Types.ObjectId();
  const teacherEmail = 'teacher.' + fixtureNamespace + '@example.invalid';
  const studentEmail = 'student.' + fixtureNamespace + '@example.invalid';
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

  const readReview = async (id: string, agent = studentAgent) => {
    const res = await agent
      .get('/api/learning-tasks/submissions/' + id)
      .expect(200);
    return res.body as {
      aiFeedbackStatus: string;
      aiReview: AiReviewSummary;
      contentRevision: number;
      content: { codeText: string; submissionNote: string };
    };
  };
  const readNativeJob = async (id: string) => {
    const database = independentConnection.db;
    if (!database) throw new Error('Independent test database unavailable');
    return database
      .collection<StoredJob>(aiFeedbackJobModel.collection.name)
      .findOne({ submissionId: new Types.ObjectId(id) });
  };
  const submitAndRequest = async (
    codeText = 'console.log("saved");',
    submissionNote = '完整说明',
    target = {
      classroomId: classroomIds[0],
      instance: instanceA,
    },
  ) => {
    const res = await studentAgent
      .post(
        `/api/classrooms/${target.classroomId}/tasks/${target.instance.id}/submissions`,
      )
      .send({
        expectedClassroomTaskVersion: target.instance.version,
        content: { codeText, language: 'javascript', submissionNote },
      })
      .expect(201);
    const id = (res.body as CreatedSubmissionResponse).id;
    submissionIds.push(id);
    await studentAgent
      .post('/api/learning-tasks/submissions/' + id + '/ai-feedback/request')
      .send({
        expectedRevision: (res.body as CreatedSubmissionResponse)
          .contentRevision,
      })
      .expect(200);
    return id;
  };
  const assertNoForeignJobs = async () => {
    const foreign = await aiFeedbackJobModel.countDocuments({
      status: {
        $in: [
          AiFeedbackJobStatus.Pending,
          AiFeedbackJobStatus.Failed,
          AiFeedbackJobStatus.Running,
        ],
      },
      submissionId: { $nin: submissionIds.map((id) => new Types.ObjectId(id)) },
    });
    expect(foreign).toBe(0);
  };
  const processOwned = async (batchSize: number) => {
    await assertNoForeignJobs();
    return aiFeedbackProcessor.processOnce(batchSize);
  };
  const refs: AiContextRef[] = [
    {
      archivePath: 'book/student.zip',
      entryPaths: ['资料/AI任务委托卡.md', 'src/C++.cpp'],
    },
    { archivePath: 'book/teacher.zip', entryPaths: ['teacher/guide.md'] },
  ];
  const replacementRefs: AiContextRef[] = [
    { archivePath: 'book/teacher.zip', entryPaths: ['teacher/alternate.md'] },
    { archivePath: 'book/student.zip', entryPaths: ['src/C++.cpp'] },
  ];
  const readReferenceTask = async (id: string) => {
    const database = independentConnection.db;
    if (!database) throw new Error('Missing connected test database');
    const task = await database
      .collection<ReferenceTaskEvidence>(taskModel.collection.collectionName)
      .findOne(
        { _id: new Types.ObjectId(id) },
        {
          readPreference: 'primary',
          maxTimeMS: 5000,
        },
      );
    if (!task) throw new Error('Missing owned reference task');
    return task;
  };
  const holdValidatedReferences = () => {
    const reader = app.get<AiContextReaderService>(AiContextReaderService);
    const validate = reader.validateForSave.bind(
      reader,
    ) as AiContextReaderService['validateForSave'];
    const service = app.get<LearningTasksService>(LearningTasksService);
    // Call-through spies retain the real server promises, including requests
    // whose clients time out before their business operations finish.
    const handlers = [
      jest.spyOn(service, 'updateTask'),
      jest.spyOn(service, 'publishTask'),
      jest.spyOn(app.get(ClassroomTasksService), 'createClassroomTask'),
    ];
    let release!: () => void;
    let reached!: () => void;
    let held = false;
    const resumed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const validated = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const withinDeadline = async (
      operation: Promise<void>,
      timeoutMs: number,
      message = 'Reference validation barrier timed out',
    ) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const spy = jest
      .spyOn(reader, 'validateForSave')
      .mockImplementation(async (references) => {
        await validate(references);
        if (!held && JSON.stringify(references) === JSON.stringify(refs)) {
          held = true;
          reached();
          await withinDeadline(resumed, 10000);
        }
      });
    return {
      validations: spy,
      waitUntilValidated: () => withinDeadline(validated, 5000),
      release,
      waitForRequests: async () => {
        const requests: Promise<unknown>[] = [];
        for (const handler of handlers) {
          for (const result of handler.mock.results) {
            if (result.type === 'return')
              requests.push(Promise.resolve(result.value));
          }
        }
        await withinDeadline(
          Promise.allSettled(requests).then(() => undefined),
          15000,
          'Reference task handler drain timed out',
        );
      },
      restore: () => {
        spy.mockRestore();
        for (const handler of handlers) handler.mockRestore();
      },
    };
  };
  const contextTask = async (aiContextRefs = refs, status = 'PUBLISHED') => {
    const response = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'ZIP task',
        description: 'ZIP_REQUIREMENTS',
        rubric: { criterion: 'ZIP_RUBRIC' },
        knowledgeModule: 'zip-context',
        status,
        aiContextRefs,
      })
      .expect(201);
    const template = response.body as TemplateReceipt;
    expect(template.version).toBe(0);
    return template;
  };
  const publishContext = async (id: string, expectedTaskVersion: number) => {
    const response = await teacherAgent
      .post('/api/classrooms/' + classroomIds[0] + '/tasks')
      .send({ taskId: id, expectedTaskVersion })
      .expect(201);
    const instance = response.body as InstanceReceipt;
    instanceIds.push(instance.id);
    expect(response.body).toMatchObject({ version: 0, taskId: id });
    return instance;
  };
  const submitContext = async (instance: InstanceReceipt) => {
    const response = await studentAgent
      .post(
        '/api/classrooms/' +
          classroomIds[0] +
          '/tasks/' +
          instance.id +
          '/submissions',
      )
      .send({
        expectedClassroomTaskVersion: instance.version,
        content: {
          codeText: 'STUDENT_ZIP_CODE',
          language: 'cpp',
          submissionNote: 'STUDENT_ZIP_NOTE',
        },
        meta: { aiUsageDeclaration: 'STUDENT_ZIP_AI' },
      })
      .expect(201);
    const id = (response.body as CreatedSubmissionResponse).id;
    submissionIds.push(id);
    return id;
  };
  const requestContext = async (id: string) => {
    const detail = await readReview(id);
    return studentAgent
      .post('/api/learning-tasks/submissions/' + id + '/ai-feedback/request')
      .send({ expectedRevision: detail.contentRevision })
      .expect(200);
  };
  const makeDue = async (id: string) => {
    // Approved controlled scheduling advancement; no status/attempt/usage rewrite.
    const result = await aiFeedbackJobModel.updateOne(
      {
        submissionId: new Types.ObjectId(id),
        status: AiFeedbackJobStatus.Failed,
      },
      { $set: { notBefore: new Date(0) } },
    );
    expect(result.modifiedCount).toBe(1);
  };

  const requestIsolatedJob = async () => {
    // A separate instance keeps the rate limit independent of other cases.
    const template = await contextTask([]);
    const instance = await publishContext(template.id, template.version);
    const id = await submitContext(instance);
    await requestContext(id);
    return id;
  };

  const readAI = async (id: string) => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent test database');
    return db
      .collection(feedbackModel.collection.name)
      .find({ submissionId: new Types.ObjectId(id), source: FeedbackSource.AI })
      .toArray();
  };

  // Observe the real claim before provider assignment, then await each real
  // persistence callback before allowing the local HTTP provider to continue.
  const traceClaim = async (
    id: string,
    invalidateBefore?: 'provider' | 'reservation' | 'usage',
  ) => {
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent test database');
    const jobs = db.collection<StoredJob>(aiFeedbackJobModel.collection.name);
    type Snapshot = mongo.WithId<StoredJob>;
    const snapshots: {
      claimed?: Snapshot;
      assigned?: Snapshot;
      reserved?: Snapshot;
      reported?: Snapshot;
      invalidated?: Snapshot;
    } = {};
    const snapshot = async () => {
      const job = await readNativeJob(id);
      if (!job) throw new Error('Missing observed Job');
      return job;
    };
    const invalidate = async (before: Snapshot) => {
      // Isolate the version predicate. No production re-entry is implied.
      const changed = await jobs.findOneAndUpdate(
        {
          _id: before._id,
          __v: before.__v,
          status: AiFeedbackJobStatus.Running,
        },
        { $inc: { __v: 1 } },
        { returnDocument: 'after' },
      );
      if (!changed) throw new Error('Controlled version change missed');
      snapshots.invalidated = changed;
    };
    const reader = app.get(AiContextReaderService);
    const provider = app.get<AiFeedbackProvider>(AI_FEEDBACK_PROVIDER_TOKEN);
    const read = jest
      .spyOn(reader, 'read')
      .mockImplementationOnce(async (refs) => {
        snapshots.claimed = await snapshot();
        if (invalidateBefore === 'provider')
          await invalidate(snapshots.claimed);
        return reader.read(refs);
      });
    const analyze = jest
      .spyOn(provider, 'analyzeSubmission')
      .mockImplementationOnce(async (context, execution) => {
        snapshots.assigned = await snapshot();
        if (invalidateBefore === 'reservation')
          await invalidate(snapshots.assigned);
        return provider.analyzeSubmission(context, {
          ...execution,
          reserveRequest: async (request) => {
            await execution.reserveRequest(request);
            snapshots.reserved = await snapshot();
          },
          reportUsage: async (usage) => {
            if (invalidateBefore === 'usage')
              await invalidate(await snapshot());
            await execution.reportUsage(usage);
            snapshots.reported = await snapshot();
          },
        });
      });
    try {
      const result = await processOwned(1);
      return { ...snapshots, result, final: await snapshot() };
    } finally {
      analyze.mockRestore();
      read.mockRestore();
    }
  };

  const holdResultInsert = (
    submission: Types.ObjectId,
    message: string,
    abort: boolean,
  ) => {
    let signalReached!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const models = [
      feedbackModel,
      getClassroomTaskTransactionModel(transactionConnection, feedbackModel),
    ];
    const spies = models.map(({ collection, db }) => {
      const database = db.db;
      if (!database) throw new Error('Missing feedback write database');
      const insertMany = collection.insertMany.bind(
        collection,
      ) as typeof collection.insertMany;
      return jest
        .spyOn(collection, 'insertMany')
        .mockImplementation(async (docs, options) => {
          if (
            !docs.some(
              (doc) =>
                submission.equals(doc.submissionId as Types.ObjectId) &&
                doc.message === message,
            )
          ) {
            return insertMany(docs, options);
          }
          const write = await insertMany(docs, options).then(
            (result) => ({ result }) as const,
            (error: unknown) => {
              // Before the fix an unordered write could insert the new row and
              // report the historical duplicate in the same response.
              if (
                options?.session ||
                !(error instanceof mongo.MongoServerError) ||
                error.code !== 11000
              ) {
                throw error;
              }
              return { error } as const;
            },
          );
          const written = await database.collection(collection.name).findOne(
            {
              submissionId: submission,
              source: FeedbackSource.AI,
              message,
            },
            {
              session: options?.session,
              maxTimeMS: 3000,
              readPreference: 'primary',
            },
          );
          if (!written) {
            throw new Error('No new feedback was written at the barrier');
          }
          expect(written.__v).toBe(0);
          const pendingCommit = await database
            .collection(aiFeedbackJobModel.collection.name)
            .findOne(
              { submissionId: submission },
              { session: options?.session, maxTimeMS: 3000 },
            );
          expect(pendingCommit).toMatchObject({ status: 'SUCCEEDED', __v: 5 });
          signalReached();
          await waitForResultBarrier(released, 'release the result write');
          if (abort)
            throw new Error('Controlled non-transient result write failure');
          if ('error' in write) throw write.error;
          return write.result;
        });
    });
    return {
      reached: waitForResultBarrier(reached, 'new feedback write'),
      release,
      restore: () => spies.forEach((spy) => spy.mockRestore()),
    };
  };

  beforeAll(async () => {
    contextRoot = await mkdtemp(resolve(tmpdir(), 'eduforge-context-http-'));
    await mkdir(resolve(contextRoot, 'book'));
    for (const file of ['student.zip', 'teacher.zip']) {
      await copyFile(
        resolve(__dirname, 'fixtures/ai-context', file),
        resolve(contextRoot, 'book', file),
      );
    }
    const mock = await startMockBailian();
    mockServer = mock.server;
    getCapturedPayloads = mock.getCapturedPayloads;
    clearCapturedPayloads = mock.clearCapturedPayloads;
    setResponses = mock.setResponses;

    try {
      previousWorkerEnabled = process.env.AI_FEEDBACK_WORKER_ENABLED;
      process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';
      previousProvider = process.env.AI_FEEDBACK_PROVIDER;
      process.env.AI_FEEDBACK_PROVIDER = 'bailian';
      previousApiKey = process.env.BAILIAN_API_KEY;
      process.env.BAILIAN_API_KEY = 'test-key';
      previousBaseUrl = process.env.BAILIAN_BASE_URL;
      process.env.BAILIAN_BASE_URL = mock.url;
      previousModel = process.env.BAILIAN_MODEL;
      process.env.BAILIAN_MODEL = configuredModel;
      previousDebugEnabled = process.env.AI_FEEDBACK_DEBUG_ENABLED;
      process.env.AI_FEEDBACK_DEBUG_ENABLED = 'true';

      // Load AppModule after env is set, otherwise provider config can be fixed too early.
      // strictBindCallApply=false drops bind's type; restore the known signature.
      const originalForRoot = ConfigModule.forRoot.bind(
        ConfigModule,
      ) as typeof ConfigModule.forRoot;
      const isolatedConfig = jest
        .spyOn(ConfigModule, 'forRoot')
        .mockImplementation((options) =>
          originalForRoot({ ...options, envFilePath: ['.env.test'] }),
        );
      let appModuleExports: typeof AppModuleExports;
      try {
        appModuleExports =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('../src/app.module') as typeof AppModuleExports;
      } finally {
        isolatedConfig.mockRestore();
      }
      const { AppModule } = appModuleExports;
      if (!process.env.MONGO_URI) {
        throw new Error(
          'MONGO_URI is required for learning-tasks ai-feedback bailian context e2e.',
        );
      }
      assertLocalStandardTestEnvironment({
        nodeEnv: process.env.NODE_ENV,
        purpose: process.env.EDUFORGE_DATABASE_PURPOSE,
        mongoUri: process.env.MONGO_URI,
      });

      const contextReader = new AiContextReaderService();
      Object.defineProperty(contextReader, 'resourceRoot', {
        value: contextRoot,
      });
      const moduleFixture: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(AiContextReaderService)
        .useValue(contextReader)
        .compile();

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
      const configService = app.get(ConfigService);
      expect(configService.get<string>('AI_FEEDBACK_PROVIDER')).toBe('bailian');
      expect(configService.get<string>('BAILIAN_BASE_URL')).toBe(mock.url);
      expect(configService.get<string>('BAILIAN_MODEL')).toBe(configuredModel);
      expect(configService.get('AI_FEEDBACK_WORKER_ENABLED')).toBe(false);
      expect(configService.get<string>('AI_FEEDBACK_DEBUG_ENABLED')).toBe(
        'true',
      );
      expect(configService.get('MAIL_PROVIDER')).toBe('log');

      teacherAgent = request
        .agent(app.getHttpServer())
        .timeout({ response: 5000, deadline: 10000 });
      studentAgent = request
        .agent(app.getHttpServer())
        .timeout({ response: 5000, deadline: 10000 });

      userModel = app.get(getModelToken(User.name));
      taskModel = app.get(getModelToken(Task.name));
      submissionModel = app.get(getModelToken(Submission.name));
      feedbackModel = app.get(getModelToken(Feedback.name));
      aiFeedbackJobModel = app.get(getModelToken(AiFeedbackJob.name));
      aiFeedbackProcessor = app.get(AiFeedbackProcessor);
      transactionConnection = app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      );
      const mongoUri = configService.getOrThrow<string>('MONGO_URI');
      const environment = {
        nodeEnv: process.env.NODE_ENV,
        purpose: process.env.EDUFORGE_DATABASE_PURPOSE,
        mongoUri,
      };
      assertLocalStandardTestEnvironment(environment);
      independentConnection = mongoose.createConnection(mongoUri, {
        autoCreate: false,
        autoIndex: false,
        readPreference: 'primary',
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000,
        socketTimeoutMS: 5000,
        waitQueueTimeoutMS: 5000,
      });
      await independentConnection.asPromise();
      for (const connection of [
        userModel.db,
        transactionConnection,
        independentConnection,
      ]) {
        const database = connection.db;
        if (!database) throw new Error('Missing connected test database');
        const options = {
          signal: AbortSignal.timeout(5000),
          readPreference: 'primary',
        } as const;
        const auth = await database.command(
          { connectionStatus: 1, showPrivileges: false },
          options,
        );
        assertLocalStandardTestAuthentication({
          ...environment,
          databaseName: database.databaseName,
          connectedHost: connection.host,
          authInfo: auth.authInfo,
        });
        const seed = connection.getClient().options.hosts[0]?.toString() ?? '';
        const hello: unknown = await database.command({ hello: 1 }, options);
        expect(isLocalSingleNodeReplicaSetPrimary(hello, seed)).toBe(true);
      }
      await runClassroomTaskTransaction(
        transactionConnection,
        async (transaction) => {
          await transaction
            .model(aiFeedbackJobModel)
            .findOne({ _id: new Types.ObjectId() })
            .session(transaction.session)
            .setOptions(transaction.readOptions())
            .lean()
            .exec();
        },
      );
      databaseVerified = true;
      userModel.db.set('maxTimeMS', 10000);
      await app.init();
      console.info(
        'Bailian context E2E gate: default, transaction and independent connections use standard_test / eduforge_test, local writable rs0 and root@admin; read-only transaction committed; envFiles=.env.test; worker=false; local mock',
      );
      expect(
        await aiFeedbackJobModel.countDocuments({
          status: {
            $in: [
              AiFeedbackJobStatus.Pending,
              AiFeedbackJobStatus.Failed,
              AiFeedbackJobStatus.Running,
            ],
          },
        }),
      ).toBe(0);
      console.info(
        'Bailian context E2E: standard_test / ' +
          userModel.db.name +
          '; namespace=' +
          fixtureNamespace +
          '; mock=' +
          mock.url,
      );

      const [teacherHash, studentHash] = await Promise.all([
        bcrypt.hash(teacherPassword, 10),
        bcrypt.hash(studentPassword, 10),
      ]);

      await userModel.create({
        _id: teacherObjectId,
        email: teacherEmail,
        passwordHash: teacherHash,
        roles: ['teacher'],
      });
      await userModel.create({
        email: studentEmail,
        passwordHash: studentHash,
        roles: ['student'],
      });

      await login(teacherAgent, teacherEmail, teacherPassword);
      await login(studentAgent, studentEmail, studentPassword);

      const createdTask = await teacherAgent
        .post('/api/learning-tasks/tasks')
        .send({
          title: 'Bailian Context Task',
          description: '实现一个函数并满足题目要求与评分标准。',
          rubric: {
            keyRequirements: ['必须处理边界条件', '必须给出可读实现'],
            scoring: { correctness: 70, readability: 30 },
          },
          knowledgeModule: 'ai-bailian',
          status: 'DRAFT',
        })
        .expect(201);
      const created = createdTask.body as TemplateReceipt;
      taskId = created.id;

      const published = await teacherAgent
        .post(`/api/learning-tasks/tasks/${taskId}/publish`)
        .send({ expectedVersion: created.version })
        .expect(201);
      let template = published.body as TemplateReceipt;
      configService.set('LEARNING_TASK_SUBMISSION_COOLDOWN_MS', 0);
      const course = await teacherAgent
        .post('/api/courses')
        .send({ code: fixtureNamespace, name: 'Context course', term: '2026' })
        .expect(201);
      courseId = (course.body as CreatedTaskResponse).id;
      const instances: InstanceReceipt[] = [];
      for (let index = 0; index < 2; index += 1) {
        const classroom = await teacherAgent
          .post('/api/classrooms')
          .send({ courseId, name: 'Context classroom ' + index })
          .expect(201);
        const body = classroom.body as { id: string; joinCode: string };
        classroomIds.push(body.id);
        await studentAgent
          .post('/api/classrooms/join')
          .send({ joinCode: body.joinCode })
          .expect(201);
        if (index === 1) {
          const revised = await teacherAgent
            .patch('/api/learning-tasks/tasks/' + taskId)
            .send({
              expectedVersion: template.version,
              title: 'B revised context',
              description: 'B revised description',
              rubric: { criterion: 'B revised rubric' },
            })
            .expect(200);
          template = revised.body as TemplateReceipt;
        }
        const instance = await teacherAgent
          .post('/api/classrooms/' + body.id + '/tasks')
          .send({ taskId, expectedTaskVersion: template.version })
          .expect(201);
        const publishedInstance = instance.body as InstanceReceipt;
        instanceIds.push(publishedInstance.id);
        instances.push(publishedInstance);
      }
      [instanceA, instanceB] = instances;
      await teacherAgent
        .post('/api/learning-tasks/tasks/' + taskId + '/archive')
        .send({ expectedVersion: template.version })
        .expect(201);
    } catch (error) {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      throw error;
    }
  });

  afterAll(async () => {
    if (previousWorkerEnabled === undefined) {
      delete process.env.AI_FEEDBACK_WORKER_ENABLED;
    } else {
      process.env.AI_FEEDBACK_WORKER_ENABLED = previousWorkerEnabled;
    }
    if (previousProvider === undefined) {
      delete process.env.AI_FEEDBACK_PROVIDER;
    } else {
      process.env.AI_FEEDBACK_PROVIDER = previousProvider;
    }
    if (previousApiKey === undefined) {
      delete process.env.BAILIAN_API_KEY;
    } else {
      process.env.BAILIAN_API_KEY = previousApiKey;
    }
    if (previousBaseUrl === undefined) {
      delete process.env.BAILIAN_BASE_URL;
    } else {
      process.env.BAILIAN_BASE_URL = previousBaseUrl;
    }
    if (previousModel === undefined) {
      delete process.env.BAILIAN_MODEL;
    } else {
      process.env.BAILIAN_MODEL = previousModel;
    }
    if (previousDebugEnabled === undefined) {
      delete process.env.AI_FEEDBACK_DEBUG_ENABLED;
    } else {
      process.env.AI_FEEDBACK_DEBUG_ENABLED = previousDebugEnabled;
    }

    const cleanup = async () => {
      if (databaseVerified) {
        const database = independentConnection.db;
        if (!database) throw new Error('Missing cleanup verification database');
        const emails = { $in: [teacherEmail, studentEmail] };
        const users = await database
          .collection(userModel.collection.name)
          .find(
            { email: emails },
            {
              projection: { _id: 1 },
              readPreference: 'primary',
              signal: AbortSignal.timeout(5000),
            },
          )
          .toArray();
        const owned = (ids: string[]) => ({
          $in: ids.filter(Boolean).map((id) => new Types.ObjectId(id)),
        });
        const ownedSubmissions = owned(submissionIds);
        const ownedClassrooms = owned(classroomIds);
        const ownedUsers = { $in: users.map((user) => user._id) };
        // Recover an instance or template even when its HTTP receipt was lost.
        const ownedTemplates = { createdBy: ownedUsers };
        const ownedInstances = {
          classroomId: ownedClassrooms,
          createdBy: ownedUsers,
        };
        // Recover submissions whose creation response never reached the agent.
        const unrecorded = await database
          .collection(submissionModel.collection.name)
          .find(
            {
              studentId: ownedUsers,
              classroomTaskId: owned(instanceIds),
              _id: { $nin: ownedSubmissions.$in },
            },
            { projection: { _id: 1 }, signal: AbortSignal.timeout(5000) },
          )
          .toArray();
        ownedSubmissions.$in.push(...unrecorded.map((row) => row._id));
        const scopes: Array<[string, Record<string, unknown>]> = [
          [Feedback.name, { submissionId: ownedSubmissions }],
          [AiFeedbackJob.name, { submissionId: ownedSubmissions }],
          [Submission.name, { _id: ownedSubmissions }],
          [ClassroomTask.name, ownedInstances],
          [Task.name, ownedTemplates],
          [Enrollment.name, { classroomId: ownedClassrooms }],
          [Classroom.name, { _id: ownedClassrooms }],
          [Course.name, { _id: owned([courseId]) }],
          [Session.name, { userId: ownedUsers }],
          [PasswordResetToken.name, { userId: ownedUsers }],
          [User.name, { email: emails }],
        ];
        const writer = userModel.db.db;
        if (!writer)
          throw new Error('Missing Bailian fixture cleanup database');
        const targets = Object.fromEntries(
          scopes.map(([name, filter]) => [
            name,
            [
              app.get<Model<unknown>>(getModelToken(name)).collection.name,
              filter,
            ] as const,
          ]),
        );
        await cleanupFixtureRows(
          writer,
          database,
          targets,
          'Bailian context ' + fixtureNamespace,
        );
      }
    };
    await runFixtureSteps(
      {
        cleanup,
        removeContextFixtures: async () => {
          if (!contextRoot) return;
          await rm(contextRoot, { recursive: true, force: true });
          await expect(stat(contextRoot)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        },
        closeApp: async () => {
          if (!app) return;
          await app.close();
          if (userModel) expect(userModel.db.readyState).toBe(0);
          if (transactionConnection)
            expect(transactionConnection.readyState).toBe(0);
          const server = app.getHttpServer();
          expect(server).toBeInstanceOf(http.Server);
          if (server instanceof http.Server)
            expect(server.listening).toBe(false);
        },
        closeIndependent: async () => {
          if (!independentConnection) return;
          await independentConnection.close();
          expect(independentConnection.readyState).toBe(0);
        },
        closeMock: async () => {
          if (!mockServer?.listening) return;
          mockServer.closeAllConnections();
          await new Promise<void>((resolve, reject) => {
            mockServer.close((error) => (error ? reject(error) : resolve()));
          });
          expect(mockServer.listening).toBe(false);
          console.info('A2 app/DB/mock closed');
        },
      },
      'serial',
    );
  });

  it.each([
    ['commits', false],
    ['rolls back', true],
  ] as const)(
    '08 %s Job success and new AI feedback atomically',
    async (_outcome, abort) => {
      clearCapturedPayloads();
      const duplicate = {
        severity: FeedbackSeverity.Warn,
        message: 'Existing boundary case message',
      };
      const novel = {
        severity: FeedbackSeverity.Error,
        message: 'Separate the parser from the renderer',
        tags: ['api-design'],
      };
      setResponses([
        {
          usage: validUsage,
          content: JSON.stringify({
            items: [
              {
                ...duplicate,
                suggestion: 'New draft suggestion',
                tags: ['correctness'],
                scoreHint: 31,
              },
              novel,
            ],
          }),
        },
      ]);
      const id = await submitAndRequest();
      const submission = new Types.ObjectId(id);
      const historical = await feedbackModel.create({
        submissionId: submission,
        source: FeedbackSource.AI,
        ...duplicate,
        suggestion: 'Keep historical suggestion',
        tags: ['edge-cases'],
        scoreHint: 72,
      });
      const teacher = await feedbackModel.create({
        submissionId: submission,
        source: FeedbackSource.Teacher,
        createdBy: teacherObjectId,
        ...novel,
      });
      const database = independentConnection.db;
      if (!database) throw new Error('Missing result verification database');
      const jobs = database.collection<StoredJob>(
        aiFeedbackJobModel.collection.name,
      );
      const feedback = database.collection<Feedback>(
        feedbackModel.collection.name,
      );
      const options = { maxTimeMS: 4000, readPreference: 'primary' } as const;
      const claim = await jobs.findOne({ submissionId: submission }, options);
      if (!claim) throw new Error('Missing owned AI Job');
      expect(claim).toMatchObject({ __v: 0, attempts: 0, requests: [] });
      const originalRows = await feedback
        .find({ submissionId: submission }, options)
        .toArray();
      const history = originalRows.find((row) =>
        row._id.equals(historical._id),
      );
      const teacherHistory = originalRows.find((row) =>
        row._id.equals(teacher._id),
      );
      expect(history).toBeDefined();
      expect(teacherHistory).toBeDefined();
      // Exercise removal of stale failure fields from a successful claim.
      await aiFeedbackJobModel.updateOne(
        { _id: claim._id },
        {
          $set: {
            lastError: 'AI_FEEDBACK: INTERNAL_ERROR',
            failureCode: 'INTERNAL_ERROR',
          },
        },
      );

      const readEvidence = async (
        phase: 'paused' | 'committed' | 'rolled-back',
      ) => {
        const [job, rows, response] = await runConcurrentOperations([
          () => jobs.findOne({ _id: claim._id }, options),
          () => feedback.find({ submissionId: submission }, options).toArray(),
          () =>
            studentAgent
              .get('/api/learning-tasks/submissions/' + id + '/feedback')
              .expect(200),
        ]);
        const publicRows = response.body as FeedbackResponseDto[];
        const newCount = rows.filter(
          (row) =>
            row.source === FeedbackSource.AI && row.message === novel.message,
        ).length;
        const reported = job?.requests?.filter(
          (item) => item.usage !== null,
        ).length;
        console.info('08 result evidence', {
          phase,
          submissionId: id,
          jobId: claim._id.toString(),
          status: job?.status,
          version: job?.__v,
          historicalAI: rows.filter((row) => row._id.equals(historical._id))
            .length,
          newAI: newCount,
          httpFeedbackStatus: response.status,
          httpHistoricalAI: publicRows.filter(
            (row) => row.id === historical._id.toString(),
          ).length,
          httpNewAI: publicRows.filter(
            (row) =>
              row.source === FeedbackSource.AI && row.message === novel.message,
          ).length,
          modelHttp: getCapturedPayloads().length,
          reserved: job?.requests?.length,
          reported,
          attempts: job?.attempts,
        });
        expect(rows.find((row) => row._id.equals(historical._id))).toEqual(
          history,
        );
        expect(rows.find((row) => row._id.equals(teacher._id))).toEqual(
          teacherHistory,
        );
        for (const row of [...rows, ...publicRows]) {
          expect(row).not.toHaveProperty('type');
        }
        for (const row of publicRows) {
          expect(row).not.toHaveProperty('__v');
          if (row.source === FeedbackSource.AI)
            expect(row).not.toHaveProperty('version');
        }
        expect(publicRows.map((row) => row.id).sort()).toEqual(
          rows.map((row) => row._id.toString()).sort(),
        );
        expect(getCapturedPayloads()).toHaveLength(1);
        expect(job?.attempts).toBe(1);
        expect(job?.requests).toHaveLength(1);
        expect(job?.requests?.[0]).toMatchObject({
          claimNo: 1,
          usage: expectedValidRequestUsage,
        });
        return { job, rows, newCount };
      };

      const barrier = holdResultInsert(submission, novel.message, abort);
      const processing = processOwned(1);
      void processing.catch(() => undefined);
      let paused: Awaited<ReturnType<typeof readEvidence>>;
      let processed: ProcessOnceResponse;
      try {
        let reached = false;
        await Promise.race([
          barrier.reached.then(() => {
            reached = true;
          }),
          processing.then(async (result) => {
            if (reached) return;
            const ended = await jobs.findOne({ _id: claim._id }, options);
            throw new Error(
              'Processing finished before the feedback write barrier: ' +
                JSON.stringify({
                  result,
                  status: ended?.status,
                  failureCode: ended?.failureCode,
                  modelHttp: getCapturedPayloads().length,
                  reserved: ended?.requests?.length,
                }),
            );
          }),
        ]);
        paused = await readEvidence('paused');
      } finally {
        barrier.release();
        try {
          processed = await processing;
          console.info('08 processOnce evidence', processed);
        } finally {
          barrier.restore();
        }
      }
      expect(paused.job?.status).toBe(AiFeedbackJobStatus.Running);
      expect(paused.job?.__v).toBe(4);
      expect(paused.job?.lockOwner).toEqual(expect.any(String));
      // This also reproduces the regression: the legacy write allows one new
      // item to escape while the still-locked Job is externally RUNNING.
      expect(paused.newCount).toBe(0);
      expect(paused.rows).toHaveLength(2);

      const completed = await readEvidence(abort ? 'rolled-back' : 'committed');
      expect(completed.newCount).toBe(abort ? 0 : 1);
      expect(completed.rows).toHaveLength(abort ? 2 : 3);
      if (!abort)
        expect(
          completed.rows.find(
            (row) =>
              row.source === FeedbackSource.AI && row.message === novel.message,
          ),
        ).toMatchObject({ __v: 0 });
      expect(completed.job).toMatchObject({
        __v: 5,
        status: abort
          ? AiFeedbackJobStatus.Dead
          : AiFeedbackJobStatus.Succeeded,
        lockOwner: null,
        lockedAt: null,
        notBefore: null,
        lastError: abort ? 'AI_FEEDBACK: INTERNAL_ERROR' : null,
        failureCode: abort ? 'INTERNAL_ERROR' : null,
      });
      expect(completed.job?.requests).toEqual(paused.job?.requests);
      expect(processed).toEqual({
        processed: 1,
        succeeded: abort ? 0 : 1,
        failed: 0,
        dead: abort ? 1 : 0,
      });
    },
  );

  it('passes task context and the configured model through the Worker, mock Bailian, and analytics', async () => {
    clearCapturedPayloads();
    setResponses([{ usage: fixedSampleUsage }]);

    const createdSubmission = await studentAgent
      .post(
        '/api/classrooms/' +
          classroomIds[0] +
          '/tasks/' +
          instanceA.id +
          '/submissions',
      )
      .send({
        expectedClassroomTaskVersion: instanceA.version,
        content: {
          codeText:
            'function solveQuadratic(a: number, b: number, c: number) { return [a, b, c]; }' +
            '// source padding'.repeat(900) +
            'SOURCE_TAIL_A2',
          language: 'typescript',
          submissionNote: 'NOTE_FULL_A2_MODEL_INPUT',
        },
        meta: {
          aiUsageDeclaration: 'I used AI for brainstorming only.',
        },
      })
      .expect(201);
    submissionId = (createdSubmission.body as CreatedSubmissionResponse).id;
    submissionIds.push(submissionId);

    await requestContext(submissionId);

    // Drive a Worker tick without enabling the interval over the shared queue.
    await assertNoForeignJobs();
    await app.get(AiFeedbackWorker)['tick'](1);

    const savedRecord = await readNativeJob(submissionId);
    if (!savedRecord) throw new Error('Missing committed AI feedback job');
    expect(savedRecord).toMatchObject({
      status: AiFeedbackJobStatus.Succeeded,
      provider: 'bailian',
      attempts: 1,
      requests: [{ claimNo: 1, provider: 'bailian', model: configuredModel }],
    });

    const capturedPayloads = getCapturedPayloads();
    expect(capturedPayloads.length).toBeGreaterThan(0);
    const matchedPayload = capturedPayloads.find((payload) =>
      (payload.messages ?? []).some(
        (message) =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.includes(`SubmissionId: ${submissionId}`),
      ),
    );
    expect(matchedPayload).toBeTruthy();
    expect(capturedPayloads).toHaveLength(1);
    expect(matchedPayload).toMatchObject({
      model: configuredModel,
      max_tokens: 2048,
      enable_thinking: true,
    });
    expect(matchedPayload).not.toHaveProperty('extra_body');
    expect(matchedPayload).not.toHaveProperty('max_completion_tokens');

    const systemPrompt =
      matchedPayload?.messages?.find((message) => message.role === 'system')
        ?.content ?? '';
    const userPrompt =
      matchedPayload?.messages?.find((message) => message.role === 'user')
        ?.content ?? '';
    expect(systemPrompt).toContain('message 与 suggestion 默认使用简体中文');
    expect(systemPrompt).toContain('不翻译代码元素');
    expect(systemPrompt).toContain('Language is a hint, not ground truth.');
    expect(systemPrompt).toContain(
      'If language hint is auto/unknown/empty, infer language mainly from code content.',
    );
    expect(systemPrompt).toContain('默认只输出 1 条主反馈');
    expect(systemPrompt).toContain('存在 ERROR 或 WARN 时，不生成独立 INFO');
    expect(systemPrompt).not.toMatch(/\btype\b/);
    expect(systemPrompt).toContain('Never output more than 2 items');
    expect(systemPrompt).toContain('禁止把同类问题按出现位置拆成多条');
    expect(systemPrompt).toContain(
      '多处同类语法问题（如多处缺少分号）必须合并为 1 条主问题反馈',
    );
    expect(systemPrompt).toContain(
      '若存在语法/编译/运行阻断问题，必须优先作为主反馈',
    );
    expect(systemPrompt).toContain('Valid shape example A (1 item)');
    expect(systemPrompt).toContain(
      'Invalid example C: five praise-only INFO items.',
    );
    expect(systemPrompt).toContain(
      'Valid boundary example C (supported affirmation without suggestion)',
    );
    expect(systemPrompt).toContain(
      'Valid protocol boundary example D (empty-array compatibility): {"items":[]}.',
    );
    expect(systemPrompt).toContain(
      'Invalid example E: an evaluable submission with a concrete conclusion',
    );
    expect(systemPrompt).toContain('rubric 的语义识别并审查所有实质评价维度');
    expect(systemPrompt).toContain(
      '来源、执行者及模拟声明只作用于其实际指向的活动、段落或材料',
    );
    expect(userPrompt).not.toContain('NOTE_EXCLUDED_FROM_A1_MODEL_INPUT');
    expect(userPrompt).not.toContain('B revised');
    expect(userPrompt).toContain('TaskTitle: Bailian Context Task');
    expect(userPrompt).toContain(
      'TaskDescription: 实现一个函数并满足题目要求与评分标准。',
    );
    expect(userPrompt).toContain('TaskRubric:');
    expect(userPrompt).toContain('必须处理边界条件');
    expect(systemPrompt).toContain(
      '必须区分“未实现功能”与“已写出逻辑但因语法/编译错误无法运行”',
    );
    expect(userPrompt).toContain(
      'Prefer one integrated item. Use two only for independently meaningful issues that would be less clear together.',
    );
    expect(userPrompt).toContain(
      'Treat language as a weak hint. Infer language primarily from code features when needed.',
    );
    expect(userPrompt).toContain('Language hint: typescript');
    expect(userPrompt).toContain(
      'Language hint may be missing or incorrect; prioritize code evidence for language-specific judgement.',
    );
    expect(systemPrompt).toContain('返回 1 条 INFO，suggestion 可以省略');
    expect(userPrompt).toContain(
      'keep all substantive dimensions traceable in message',
    );
    expect(userPrompt).toContain(
      'AIUsageDeclaration: I used AI for brainstorming only.',
    );
    expect(userPrompt).toContain('Code:');
    expect(userPrompt).toContain('solveQuadratic');
    expect(userPrompt).toContain('SOURCE_TAIL_A2');
    const detail = await readReview(submissionId);
    expect(detail.aiReview).toMatchObject({
      provider: 'bailian',
      canRequest: false,
      inputCoverage: 'FULL',
      failure: null,
      usage: {
        reservedRequests: 1,
        reportedRequests: 1,
        unreportedRequests: 0,
        promptTokens: 12993,
        completionTokens: 3632,
        totalTokens: 16625,
        inputTextTokens: 12993,
        cachedInputTokens: 0,
        uncachedInputTokens: 12993,
        outputTextTokens: 3632,
        reasoningTokens: 3230,
        answerTokens: 402,
      },
    });
    const teacherDetail = await readReview(submissionId, teacherAgent);
    expect(teacherDetail.aiReview.usage).toEqual(detail.aiReview.usage);
    console.info(
      'A2 success public aiReview=' + JSON.stringify(detail.aiReview),
    );
    expect(savedRecord.requests?.[0].inputBytes).toBe(
      Buffer.byteLength(JSON.stringify(matchedPayload?.messages), 'utf8'),
    );
    expect(savedRecord.requests?.[0].usage).toEqual({
      promptTokens: 12993,
      completionTokens: 3632,
      totalTokens: 16625,
      inputTextTokens: 12993,
      cachedInputTokens: 0,
      outputTextTokens: 3632,
      reasoningTokens: 3230,
    });
    expect(savedRecord.requests?.[0].usage).not.toHaveProperty('answerTokens');
    expect(savedRecord.requests?.[0].usage).not.toHaveProperty(
      'uncachedInputTokens',
    );
    expect(savedRecord.requests?.[0].usage).not.toHaveProperty(
      'unreportedRequests',
    );
    expect(JSON.stringify(savedRecord.requests)).not.toContain(
      'SOURCE_TAIL_A2',
    );

    const feedbackCount = await feedbackModel.countDocuments({
      submissionId: new Types.ObjectId(submissionId),
    });
    expect(feedbackCount).toBeGreaterThan(0);

    const feedbackList = await studentAgent
      .get(`/api/learning-tasks/submissions/${submissionId}/feedback`)
      .expect(200);
    const feedbackItems = feedbackList.body as unknown[];
    expect(Array.isArray(feedbackItems)).toBe(true);
    expect(feedbackItems.length).toBeGreaterThan(0);
    const analyticsPath = `/api/classrooms/${classroomIds[0]}/ai-learning-analytics`;
    await teacherAgent.get(analyticsPath).query({ window: 'all' }).expect(200);
    const analytics = await teacherAgent
      .get(`${analyticsPath}/students/${savedRecord.studentId.toString()}`)
      .query({ window: 'all' })
      .expect(200);
    const { taskPoints } = analytics.body as {
      taskPoints: { classroomTaskId: string; latestRevision: unknown }[];
    };
    expect(
      taskPoints.find((point) => point.classroomTaskId === instanceA.id),
    ).toMatchObject({
      latestRevision: { submissionId, model: configuredModel },
    });
  });
  it('uses B snapshot and saved source in the actual mock request after the template is archived', async () => {
    clearCapturedPayloads();
    const codeText = '  B_SAVED_SOURCE_ONLY\r\n\tsecond line\r\n  ';
    const language = ' \t ';
    const created = await studentAgent
      .post(
        '/api/classrooms/' +
          classroomIds[1] +
          '/tasks/' +
          instanceB.id +
          '/submissions',
      )
      .send({
        expectedClassroomTaskVersion: instanceB.version,
        content: {
          codeText,
          language,
          submissionNote: 'B_NOTE_FULL_A2',
        },
      })
      .expect(201);
    const id = (created.body as CreatedSubmissionResponse).id;
    submissionIds.push(id);
    await requestContext(id);
    expect(await processOwned(1)).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      dead: 0,
    });
    const payloads = getCapturedPayloads();
    expect(payloads).toHaveLength(1);
    const prompt =
      payloads[0].messages?.find((message) => message.role === 'user')
        ?.content ?? '';
    expect(prompt).toContain('TaskTitle: B revised context');
    expect(prompt).toContain('TaskDescription: B revised description');
    expect(prompt).toContain('B revised rubric');
    expect(prompt).toContain('AttemptNo: 1\n');
    expect(prompt).toContain('Language hint: auto\n');
    expect(prompt).toContain(`Code:\n${codeText}\n=== 学生材料结束 ===`);
    expect(prompt).not.toContain('B_NOTE_EXCLUDED_A1');
    expect(prompt).not.toContain('必须处理边界条件');
    expect((await readNativeJob(id))?.requests).toHaveLength(1);
    expect(
      await feedbackModel.countDocuments({
        submissionId: new Types.ObjectId(id),
        source: FeedbackSource.AI,
      }),
    ).toBe(1);
    const first = await studentAgent
      .get('/api/learning-tasks/submissions/' + submissionId)
      .expect(200);
    const second = await studentAgent
      .get('/api/learning-tasks/submissions/' + id)
      .expect(200);
    expect(
      (first.body as { content: { submissionNote: string } }).content
        .submissionNote,
    ).toBe('NOTE_FULL_A2_MODEL_INPUT');
    expect(second.body).toMatchObject({
      attemptNo: 1,
      language,
      content: { codeText, language, submissionNote: 'B_NOTE_FULL_A2' },
    });
  });

  it.each([
    {
      severity: FeedbackSeverity.Info,
      code: 'function first(xs) { return xs.length ? xs[0] : null; }',
      message: '空列表时显式返回 null，已处理该边界。',
      tags: ['edge-cases'],
      expectedTags: [],
    },
    {
      severity: FeedbackSeverity.Warn,
      code: 'function first(xs) { return xs[0]; }',
      message: '空列表时直接读取首项，未明确处理空输入的返回值。',
      tags: ['edge-cases'],
      expectedTags: ['edge-cases'],
    },
    {
      severity: FeedbackSeverity.Error,
      code: 'function first(xs) { return xs[0].id; }',
      message: '空列表时访问首项的 id 会抛出异常。',
      tags: ['edge-cases', 'null-safety'],
      expectedTags: ['edge-cases', 'null-safety'],
    },
    {
      severity: FeedbackSeverity.Warn,
      code: 'function solve(a, b) { return a + b; }',
      message: '尚未说明任务要求的人工复核过程。',
      tags: undefined,
      expectedTags: [],
    },
    {
      severity: FeedbackSeverity.Error,
      code: 'function solve() { throw new Error(); }',
      message: '未提供可执行的求解过程。',
      tags: [],
      expectedTags: [],
    },
  ])(
    'persists and returns one $severity item with only applicable problem tags ($#)',
    async ({ severity, code, message, tags, expectedTags }) => {
      clearCapturedPayloads();
      const item = { severity, message };
      setResponses([
        {
          content: JSON.stringify({
            items: [{ ...item, tags }],
          }),
        },
      ]);
      // Keep these reviews out of task A's per-minute claim scenarios.
      const id = await submitAndRequest(code, '标签验证', {
        classroomId: classroomIds[1],
        instance: instanceB,
      });
      expect(await processOwned(1)).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
      expect(getCapturedPayloads()).toHaveLength(1);
      expect(await readNativeJob(id)).toMatchObject({
        status: AiFeedbackJobStatus.Succeeded,
        __v: 5,
        attempts: 1,
        requests: [{ claimNo: 1, usage: expectedValidRequestUsage }],
      });

      const database = independentConnection.db;
      if (!database) throw new Error('Independent test database unavailable');
      const stored = await database
        .collection<Feedback>(feedbackModel.collection.name)
        .find(
          { submissionId: new Types.ObjectId(id) },
          { signal: AbortSignal.timeout(5000) },
        )
        .toArray();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ __v: 0 });
      const response = await studentAgent
        .get(`/api/learning-tasks/submissions/${id}/feedback`)
        .timeout({ deadline: 15000 })
        .expect(200);
      const received = response.body as FeedbackResponseDto[];
      expect(received).toMatchObject([
        { id: stored[0]._id.toHexString(), submissionId: id },
      ]);
      expect(received[0]).not.toHaveProperty('version');
      expect(received[0]).not.toHaveProperty('__v');
      for (const row of [stored[0], received[0]]) {
        expect(row).not.toHaveProperty('type');
        expect(row).toMatchObject({ ...item, source: FeedbackSource.AI });
        expect(row.tags === undefined ? [] : row.tags).toEqual(expectedTags);
      }
    },
  );

  const warning = {
    severity: 'WARN',
    message: '未说明复杂度。',
    tags: ['complexity'],
    scoreHint: 0,
  };
  const secondWarning = {
    severity: 'WARN',
    message: '未给出边界测试。',
    tags: ['testability'],
  };
  const blocking = {
    severity: 'ERROR',
    message: '空输入时抛出异常。',
    tags: ['correctness', 'edge-cases'],
  };
  it.each([
    {
      name: 'late error and first warning',
      max: 2,
      items: [warning, secondWarning, blocking],
      expected: [blocking, warning],
    },
    {
      name: 'late error with a single slot',
      max: 1,
      items: [warning, secondWarning, blocking],
      expected: [blocking],
    },
    {
      name: 'two distinct warnings despite an earlier duplicate',
      max: 2,
      items: [warning, { ...warning, scoreHint: 90 }, secondWarning],
      expected: [warning, secondWarning],
    },
    {
      name: 'empty result',
      max: 2,
      items: [],
      expected: [],
    },
  ])(
    'selects $name from the full validated response before commit',
    async ({ name, max, items, expected }) => {
      clearCapturedPayloads();
      setResponses([{ content: JSON.stringify({ items }) }]);
      const config = app.get(ConfigService);
      const key = 'AI_FEEDBACK_MAX_ITEMS';
      const previous = config.get<number>(key);
      const previousEnv = process.env[key];
      try {
        config.set(key, max);
        expect(Number(config.get(key))).toBe(max);
        const id = await submitAndRequest('const list = [];', name, {
          classroomId: classroomIds[1],
          instance: instanceB,
        });
        expect(await processOwned(1)).toEqual({
          processed: 1,
          succeeded: 1,
          failed: 0,
          dead: 0,
        });
        expect(getCapturedPayloads()).toHaveLength(1);
        expect(await readNativeJob(id)).toMatchObject({
          status: AiFeedbackJobStatus.Succeeded,
          __v: 5,
          attempts: 1,
          requests: [{ claimNo: 1, usage: expectedValidRequestUsage }],
        });

        const database = independentConnection.db;
        if (!database) throw new Error('Independent test database unavailable');
        const stored = await database
          .collection<Feedback>(feedbackModel.collection.name)
          .find(
            { submissionId: new Types.ObjectId(id) },
            { signal: AbortSignal.timeout(5000) },
          )
          .toArray();
        const response = await studentAgent
          .get('/api/learning-tasks/submissions/' + id + '/feedback')
          .timeout({ deadline: 15000 })
          .expect(200);
        const received = response.body as FeedbackResponseDto[];
        expect(stored).toHaveLength(expected.length);
        expect(received).toHaveLength(expected.length);
        for (const entry of expected) {
          const persisted = stored.find((row) => row.message === entry.message);
          if (!persisted) throw new Error('Missing selected AI feedback');
          const feedbackId = persisted._id.toHexString();
          const actual = received.find((row) => row.id === feedbackId);
          expect(actual).toMatchObject({ submissionId: id });
          for (const row of [persisted, actual]) {
            expect(row).toMatchObject({ ...entry, source: FeedbackSource.AI });
            expect(row).not.toHaveProperty('type');
          }
        }
      } finally {
        config.set(key, previous);
        if (previousEnv === undefined) delete process.env[key];
        else process.env[key] = previousEnv;
      }
    },
  );

  it('sends the exact published JSON rubric to Bailian after the template rubric changes', async () => {
    clearCapturedPayloads();
    const rubricA = {
      $ref: 'published.root',
      $id: { criterion: 'root identifier', weights: [2, null] },
      $db: 'explicit-root-database',
      nested: {
        $ref: 'published.nested',
        $id: ['identifier', { optional: false }],
        $db: 'explicit-nested-database',
      },
      items: [
        {
          $ref: 'published.array',
          $id: 'array identifier',
          $db: 'explicit-array-database',
        },
      ],
    };
    const template = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: 'Frozen JSON rubric task',
        description: 'Requirements for the frozen rubric',
        knowledgeModule: 'frozen-rubric',
        status: 'PUBLISHED',
        rubric: rubricA,
      })
      .expect(201);
    const { id, version } = template.body as TemplateReceipt;
    const instance = await publishContext(id, version);
    const rubricB = { criterion: 'Template rubric after publication' };
    const revised = await teacherAgent
      .patch('/api/learning-tasks/tasks/' + id)
      .send({ expectedVersion: version, rubric: rubricB })
      .expect(200);
    expect(revised.body).toMatchObject({ rubric: rubricB });

    const submission = await submitContext(instance);
    await requestContext(submission);
    expect(await processOwned(1)).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      dead: 0,
    });
    const payloads = getCapturedPayloads();
    expect(payloads).toHaveLength(1);
    const prompt = payloads[0].messages?.find(
      (message) => message.role === 'user',
    )?.content;
    const rubricPrefix = 'TaskRubric: ';
    const rubricLine = prompt
      ?.split('\n')
      .find((line) => line.startsWith(rubricPrefix));
    expect(rubricLine).toBeDefined();
    const sentRubric: unknown = JSON.parse(
      rubricLine?.slice(rubricPrefix.length) ?? 'null',
    );
    expect(sentRubric).toStrictEqual(rubricA);
    expect((await readNativeJob(submission))?.requests).toHaveLength(1);
  });

  it.each([
    ['missing source', { $unset: { 'content.codeText': 1 } }],
    [
      'an array-valued language',
      { $set: { 'content.language': ['javascript'] } },
    ],
    ['a fractional attempt number', { $set: { attemptNo: 0.5 } }],
  ] as const)(
    'finishes a claimed Job with %s before calling the Provider',
    async (_shape, corruption) => {
      clearCapturedPayloads();
      setResponses([]);
      const id = await submitAndRequest();
      const database = independentConnection.db;
      if (!database) throw new Error('Independent test database unavailable');
      const submissionId = new Types.ObjectId(id);
      const submissions = database.collection<Submission>(
        submissionModel.collection.name,
      );
      const feedback = database.collection(feedbackModel.collection.name);
      const update = await submissions.updateOne(
        { _id: submissionId },
        corruption,
      );
      expect(update.modifiedCount).toBe(1);
      const corrupted = await submissions.findOne({ _id: submissionId });
      if (!corrupted) throw new Error('Missing corrupted submission fixture');
      expect(await readNativeJob(id)).toMatchObject({
        status: AiFeedbackJobStatus.Pending,
        attempts: 0,
        requests: [],
        taskId: corrupted.taskId,
        classroomTaskId: corrupted.classroomTaskId,
        studentId: corrupted.studentId,
      });
      expect(await feedback.countDocuments({ submissionId })).toBe(0);

      const provider = app.get<AiFeedbackProvider>(AI_FEEDBACK_PROVIDER_TOKEN);
      const analyze = jest.spyOn(provider, 'analyzeSubmission');
      try {
        expect(await processOwned(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 1,
        });
        expect(analyze).not.toHaveBeenCalled();
      } finally {
        analyze.mockRestore();
      }

      expect(getCapturedPayloads()).toHaveLength(0);
      expect(await readNativeJob(id)).toMatchObject({
        status: AiFeedbackJobStatus.Dead,
        __v: 2,
        attempts: 1,
        failureCode: 'INTERNAL_ERROR',
        lastError: 'AI_FEEDBACK: INTERNAL_ERROR',
        requests: [],
        lockedAt: null,
        lockOwner: null,
        notBefore: null,
      });
      expect(await feedback.countDocuments({ submissionId })).toBe(0);
      expect(await submissions.findOne({ _id: submissionId })).toEqual(
        corrupted,
      );
    },
  );

  it.each(['source', 'note'])(
    'rejects complete input oversized by %s without losing saved work or calling HTTP',
    async (material) => {
      clearCapturedPayloads();
      setResponses([]);
      const long = '中'.repeat(19990) + '完整尾部';
      const code =
        material === 'source' ? long : 'console.log("small source");';
      const note = material === 'note' ? long : 'small note';
      const id = await submitAndRequest(code, note);
      expect(await processOwned(1)).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 0,
        dead: 1,
      });
      const detail = await readReview(id);
      expect(detail.aiFeedbackStatus).toBe('DEAD');
      expect(detail.content).toMatchObject({
        codeText: code,
        submissionNote: note,
      });
      expect(detail.aiReview).toMatchObject({
        provider: 'bailian',
        inputCoverage: 'NOT_SENT',
        failure: {
          code: 'INPUT_BUDGET_EXCEEDED',
          message: '作业已保存，完整内容超过 AI 输入限额，本次未生成 AI 反馈。',
        },
        usage: {
          reservedRequests: 0,
          reportedRequests: 0,
          unreportedRequests: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          inputTextTokens: 0,
          cachedInputTokens: 0,
          uncachedInputTokens: 0,
          outputTextTokens: 0,
          reasoningTokens: 0,
          answerTokens: 0,
        },
      });
      expect(getCapturedPayloads()).toHaveLength(0);
      expect(
        await feedbackModel.countDocuments({
          submissionId: new Types.ObjectId(id),
          source: FeedbackSource.AI,
        }),
      ).toBe(0);
      const repeated = await requestContext(id);
      expect(repeated.body).toMatchObject({ status: 'DEAD' });
      expect(await processOwned(1)).toMatchObject({
        processed: 0,
      });
      expect(getCapturedPayloads()).toHaveLength(0);
      const saved = await aiFeedbackJobModel
        .findOne({ submissionId: new Types.ObjectId(id) })
        .lean()
        .exec();
      expect(saved?.attempts).toBe(1);
      expect(await readNativeJob(id)).toMatchObject({
        __v: 3,
        requests: [],
        status: 'DEAD',
      });
      if (material === 'source')
        console.info(
          'A2 budget rejection public aiReview=' +
            JSON.stringify(detail.aiReview),
        );
    },
  );

  it.each([
    ['length', { finish: 'length' }, 'OUTPUT_LIMIT_REACHED', 1],
    ['bad JSON', { content: 'not-json' }, 'INVALID_RESPONSE', 1],
    ['malformed envelope', { raw: '{broken' }, 'INVALID_RESPONSE', 0],
    ['auth', { status: 401 }, 'PROVIDER_CONFIGURATION', 1],
  ] as const)(
    'preserves usage for %s without partial feedback',
    async (_name, response, code, reported) => {
      clearCapturedPayloads();
      setResponses([response]);
      const id = await submitAndRequest();
      expect(await processOwned(1)).toMatchObject({
        dead: 1,
        succeeded: 0,
      });
      const detail = await readReview(id);
      expect(detail.aiReview).toMatchObject({
        failure: { code },
        inputCoverage: 'UNKNOWN',
        usage: {
          reservedRequests: 1,
          reportedRequests: reported,
          unreportedRequests: reported ? 0 : 1,
          promptTokens: reported ? 100 : null,
          completionTokens: reported ? 20 : null,
          totalTokens: reported ? 120 : null,
          inputTextTokens: reported ? 100 : null,
          cachedInputTokens: reported ? 30 : null,
          uncachedInputTokens: reported ? 70 : null,
          outputTextTokens: reported ? 20 : null,
          reasoningTokens: reported ? 12 : null,
          answerTokens: reported ? 8 : null,
        },
      });
      const failedJob = await readNativeJob(id);
      expect(failedJob).toMatchObject({
        __v: reported ? 5 : 4,
        status: 'DEAD',
      });
      expect(failedJob?.requests).toHaveLength(1);
      expect(failedJob?.requests?.[0].usage).toEqual(
        reported ? expectedValidRequestUsage : null,
      );
      expect(getCapturedPayloads()).toHaveLength(1);
      expect(
        await feedbackModel.countDocuments({
          submissionId: new Types.ObjectId(id),
          source: FeedbackSource.AI,
        }),
      ).toBe(0);
    },
  );

  it.each([false, true])(
    'tracks claim, provider, reservation, usage and success (first response 503: %s)',
    async (retry) => {
      clearCapturedPayloads();
      setResponses(retry ? [{ status: 503, usage: undefined }, {}] : [{}]);
      const id = await requestIsolatedJob();
      const initial = await readNativeJob(id);
      if (!initial) throw new Error('Missing requested Job');
      expect(initial).toMatchObject({
        status: 'PENDING',
        __v: 0,
        attempts: 0,
        requests: [],
      });
      expect(initial.provider).toBeUndefined();
      const db = independentConnection.db;
      if (!db) throw new Error('Missing independent test database');
      const instances = app.get<Model<ClassroomTask>>(
        getModelToken(ClassroomTask.name),
      );
      const related = () =>
        Promise.all([
          db
            .collection(submissionModel.collection.name)
            .findOne({ _id: initial.submissionId }),
          db
            .collection(instances.collection.name)
            .findOne({ _id: initial.classroomTaskId }),
          db
            .collection(taskModel.collection.name)
            .findOne({ _id: initial.taskId }),
        ]);
      const before = await related();
      expect(before).toMatchObject([
        { __v: 1, contentRevision: 0 },
        { __v: 0 },
        { __v: 0 },
      ]);
      expect(before[0]?.reviewStartedAt).toBeInstanceOf(Date);
      const first = await traceClaim(id);
      expect(first.claimed).toMatchObject({
        __v: 1,
        attempts: 1,
        status: 'RUNNING',
      });
      expect(first.claimed?.updatedAt).toBeInstanceOf(Date);
      expect(first.claimed?.provider).toBeUndefined();
      expect(first.assigned).toMatchObject({
        __v: 2,
        provider: 'bailian',
        requests: [],
      });
      expect(first.reserved).toMatchObject({
        __v: 3,
        requests: [{ claimNo: 1, usage: null }],
      });
      expect(first.reserved?.updatedAt).toBeInstanceOf(Date);
      if (retry) {
        expect(first.reported).toEqual(first.reserved);
        expect(first.final).toMatchObject({
          __v: 4,
          status: 'FAILED',
          failureCode: 'UPSTREAM_UNAVAILABLE',
          attempts: 1,
          requests: [{ claimNo: 1, usage: null }],
        });
        expect(first.final.notBefore).toBeInstanceOf(Date);
        expect(first.result).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 1,
          dead: 0,
        });
        expect(getCapturedPayloads()).toHaveLength(1);
        expect(await readAI(id)).toHaveLength(0);
        expect(await related()).toEqual(before);
        await makeDue(id);
      }
      const success = retry ? await traceClaim(id) : first;
      if (retry) {
        expect(success.claimed).toMatchObject({
          __v: 5,
          attempts: 2,
          status: 'RUNNING',
          provider: 'bailian',
        });
        expect(success.claimed?.updatedAt).toBeInstanceOf(Date);
        // Full equality includes updatedAt when the provider did not change.
        expect(success.assigned).toEqual(success.claimed);
        expect(success.reserved).toMatchObject({
          __v: 6,
          requests: [
            { claimNo: 1, usage: null },
            { claimNo: 2, usage: null },
          ],
        });
      }
      const requests = retry
        ? [
            { claimNo: 1, usage: null },
            { claimNo: 2, usage: expectedValidRequestUsage },
          ]
        : [{ claimNo: 1, usage: expectedValidRequestUsage }];
      expect(success.reported).toMatchObject({ __v: retry ? 7 : 4, requests });
      expect(success.final).toMatchObject({
        __v: retry ? 8 : 5,
        attempts: retry ? 2 : 1,
        status: 'SUCCEEDED',
        requests,
      });
      expect(success.result).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
      expect(getCapturedPayloads()).toHaveLength(retry ? 2 : 1);
      expect(await readAI(id)).toMatchObject([
        { __v: 0, message: 'Mock feedback' },
      ]);
      expect(await related()).toEqual(before);
    },
  );

  it('keeps successful missing usage unknown, including across student/teacher detail reads', async () => {
    clearCapturedPayloads();
    setResponses([{ usage: undefined }]);
    const id = await submitAndRequest();
    expect(await readNativeJob(id)).toMatchObject({ __v: 0, attempts: 0 });
    const trace = await traceClaim(id);
    expect(trace.claimed).toMatchObject({ __v: 1, attempts: 1 });
    expect(trace.assigned).toMatchObject({ __v: 2, provider: 'bailian' });
    expect(trace.reserved).toMatchObject({
      __v: 3,
      requests: [{ claimNo: 1, usage: null }],
    });
    expect(trace.reserved?.updatedAt).toBeInstanceOf(Date);
    expect(trace.reported).toEqual(trace.reserved);
    expect(trace.result).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      dead: 0,
    });
    expect(trace.final).toMatchObject({ __v: 4, status: 'SUCCEEDED' });
    expect(getCapturedPayloads()).toHaveLength(1);
    expect(await readAI(id)).toMatchObject([{ __v: 0 }]);
    const student = await readReview(id),
      teacher = await readReview(id, teacherAgent);
    expect((await readNativeJob(id))?.requests).toMatchObject([
      { claimNo: 1, usage: null },
    ]);
    expect(student.aiReview).toEqual(teacher.aiReview);
    expect(student.aiReview).not.toHaveProperty('version');
    expect(student.aiReview).not.toHaveProperty('__v');
    expect(student.aiReview).toMatchObject({
      inputCoverage: 'FULL',
      usage: {
        reservedRequests: 1,
        reportedRequests: 0,
        unreportedRequests: 1,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        inputTextTokens: null,
        cachedInputTokens: null,
        uncachedInputTokens: null,
        outputTextTokens: null,
        reasoningTokens: null,
        answerTokens: null,
      },
    });
    expect(JSON.stringify(student.aiReview)).not.toMatch(
      /lastError|lockOwner|requests|inputBytes|test-key|reasoning_content/,
    );
  });

  it.each([
    {
      scenario: 'all three request records have full details',
      firstUsage: validUsage,
      expectedFirstUsage: expectedValidRequestUsage,
      expectedUsage: {
        reservedRequests: 3,
        reportedRequests: 3,
        unreportedRequests: 0,
        promptTokens: 300,
        completionTokens: 60,
        totalTokens: 360,
        inputTextTokens: 300,
        cachedInputTokens: 90,
        uncachedInputTokens: 210,
        outputTextTokens: 60,
        reasoningTokens: 36,
        answerTokens: 24,
      },
    },
    {
      scenario: 'one request has no reasoning detail',
      firstUsage: {
        ...validUsage,
        completion_tokens_details: { text_tokens: 20 },
      },
      expectedFirstUsage: {
        ...expectedValidRequestUsage,
        reasoningTokens: null,
      },
      expectedUsage: {
        reservedRequests: 3,
        reportedRequests: 3,
        unreportedRequests: 0,
        promptTokens: 300,
        completionTokens: 60,
        totalTokens: 360,
        inputTextTokens: 300,
        cachedInputTokens: 90,
        uncachedInputTokens: 210,
        outputTextTokens: 60,
        reasoningTokens: null,
        answerTokens: null,
      },
    },
    {
      scenario: 'one request has no valid main usage',
      firstUsage: undefined,
      expectedFirstUsage: null,
      expectedUsage: {
        reservedRequests: 3,
        reportedRequests: 2,
        unreportedRequests: 1,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        inputTextTokens: null,
        cachedInputTokens: null,
        uncachedInputTokens: null,
        outputTextTokens: null,
        reasoningTokens: null,
        answerTokens: null,
      },
    },
  ])(
    'counts retryable failure usage across all claims when $scenario',
    async ({ firstUsage, expectedFirstUsage, expectedUsage }) => {
      clearCapturedPayloads();
      setResponses([{ status: 429, usage: firstUsage }, { status: 503 }, {}]);
      const id = await submitAndRequest();
      expect(await processOwned(1)).toMatchObject({
        failed: 1,
      });
      expect(await readNativeJob(id)).toMatchObject({
        __v: firstUsage ? 5 : 4,
        status: 'FAILED',
        requests: [{ claimNo: 1, usage: expectedFirstUsage }],
      });
      expect(await readAI(id)).toHaveLength(0);
      const config = app.get(ConfigService);
      expect((await readReview(id)).aiReview.retryScheduled).toBe(false);
      config.set('AI_FEEDBACK_WORKER_ENABLED', true);
      expect((await readReview(id)).aiReview).toMatchObject({
        retryScheduled: true,
        failure: { code: 'RATE_LIMITED' },
      });
      config.set('AI_FEEDBACK_WORKER_ENABLED', false);
      await makeDue(id);
      expect(await processOwned(1)).toMatchObject({
        failed: 1,
      });
      expect(await readNativeJob(id)).toMatchObject({
        __v: firstUsage ? 9 : 8,
        status: 'FAILED',
        attempts: 2,
      });
      expect(await readAI(id)).toHaveLength(0);
      await makeDue(id);
      expect(await processOwned(1)).toMatchObject({
        succeeded: 1,
      });
      expect(await processOwned(1)).toMatchObject({
        processed: 0,
      });
      const job = await readNativeJob(id);
      expect(job).toMatchObject({
        __v: firstUsage ? 13 : 12,
        status: 'SUCCEEDED',
        budgetVersion: 1,
        attempts: 3,
        maxAttempts: 3,
      });
      expect(job?.requests?.map((r) => r.claimNo)).toEqual([1, 2, 3]);
      expect(await readAI(id)).toMatchObject([{ __v: 0 }]);
      expect(job?.requests?.map((r) => r.usage)).toEqual([
        expectedFirstUsage,
        expectedValidRequestUsage,
        expectedValidRequestUsage,
      ]);
      expect(getCapturedPayloads()).toHaveLength(3);
      expect((await readReview(id)).aiReview.usage).toEqual(expectedUsage);
      expect((await readReview(id, teacherAgent)).aiReview.usage).toEqual(
        expectedUsage,
      );
      console.info(
        'A2 retry evidence: requests=3; totalTokens=' +
          expectedUsage.totalTokens,
      );
    },
  );

  it('stops after three retryable failures, retaining the final reason and valid failure usage', async () => {
    clearCapturedPayloads();
    setResponses([{ status: 503 }, { status: 503 }, { status: 503 }]);
    const id = await submitAndRequest();
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) await makeDue(id);
      expect(await processOwned(1)).toMatchObject(
        i === 2 ? { dead: 1 } : { failed: 1 },
      );
      expect(await readNativeJob(id)).toMatchObject({
        __v: [5, 9, 13][i],
        attempts: i + 1,
        status: i === 2 ? 'DEAD' : 'FAILED',
        requests: [1, 2, 3].slice(0, i + 1).map((claimNo) => ({
          claimNo,
          usage: expectedValidRequestUsage,
        })),
      });
      expect(getCapturedPayloads()).toHaveLength(i + 1);
    }
    expect(await readAI(id)).toHaveLength(0);
    const detail = await readReview(id);
    expect(detail.aiReview).toMatchObject({
      failure: { code: 'UPSTREAM_UNAVAILABLE' },
      retryScheduled: false,
      nextRetryAt: null,
      usage: {
        reservedRequests: 3,
        reportedRequests: 3,
        unreportedRequests: 0,
        totalTokens: 360,
        reasoningTokens: 36,
        answerTokens: 24,
      },
    });
    expect(await processOwned(1)).toMatchObject({
      processed: 0,
    });
    expect(getCapturedPayloads()).toHaveLength(3);
    const job = await aiFeedbackJobModel
      .findOne({ submissionId: new Types.ObjectId(id) })
      .lean()
      .exec();
    expect(job).toMatchObject({
      status: 'DEAD',
      attempts: 3,
      notBefore: null,
      lockedAt: null,
      lockOwner: null,
    });
  });

  it('records timeout reservation as unknown and retries at most once per claim', async () => {
    clearCapturedPayloads();
    setResponses([{ hold: true }, {}]);
    const config = app.get(ConfigService),
      previous = config.get<number>('BAILIAN_TIMEOUT_MS');
    config.set('BAILIAN_TIMEOUT_MS', 1000);
    try {
      const id = await submitAndRequest();
      expect(await processOwned(1)).toMatchObject({
        failed: 1,
      });
      expect(await readNativeJob(id)).toMatchObject({
        __v: 4,
        status: 'FAILED',
        requests: [{ claimNo: 1, usage: null }],
      });
      expect(getCapturedPayloads()).toHaveLength(1);
      expect(await readAI(id)).toHaveLength(0);
      expect((await readReview(id)).aiReview).toMatchObject({
        failure: { code: 'UPSTREAM_UNAVAILABLE' },
        usage: {
          reservedRequests: 1,
          reportedRequests: 0,
          unreportedRequests: 1,
          totalTokens: null,
        },
      });
      await makeDue(id);
      expect(await processOwned(1)).toMatchObject({
        succeeded: 1,
      });
      expect((await readReview(id)).aiReview.usage).toMatchObject({
        reservedRequests: 2,
        reportedRequests: 1,
        unreportedRequests: 1,
        totalTokens: null,
      });
      expect(getCapturedPayloads()).toHaveLength(2);
      expect(await readNativeJob(id)).toMatchObject({
        __v: 8,
        status: 'SUCCEEDED',
        requests: [
          { claimNo: 1, usage: null },
          { claimNo: 2, usage: expectedValidRequestUsage },
        ],
      });
      expect(await readAI(id)).toMatchObject([{ __v: 0 }]);
    } finally {
      config.set('BAILIAN_TIMEOUT_MS', previous);
    }
  });

  it('keeps concurrent process-once and repeated public requests idempotent', async () => {
    clearCapturedPayloads();
    setResponses([]);
    const id = await submitAndRequest();
    const pending = await readNativeJob(id);
    expect(pending).toMatchObject({ status: 'PENDING', __v: 0 });
    const requests = await runConcurrentOperations(
      Array.from({ length: 3 }, () => () => requestContext(id)),
    );
    expect(
      new Set(requests.map((r) => (r.body as { jobId: string }).jobId)).size,
    ).toBe(1);
    expect(await readNativeJob(id)).toEqual(pending);
    const processed = await runConcurrentOperations([
      () => processOwned(1),
      () => processOwned(1),
    ]);
    expect(processed.reduce((n, r) => n + r.processed, 0)).toBe(1);
    expect(processed).toEqual(
      expect.arrayContaining([
        { processed: 1, succeeded: 1, failed: 0, dead: 0 },
        { processed: 0, succeeded: 0, failed: 0, dead: 0 },
      ]),
    );
    expect(getCapturedPayloads()).toHaveLength(1);
    expect(
      await aiFeedbackJobModel.countDocuments({
        submissionId: new Types.ObjectId(id),
      }),
    ).toBe(1);
    expect(
      (
        await aiFeedbackJobModel
          .findOne({ submissionId: new Types.ObjectId(id) })
          .lean()
          .exec()
      )?.attempts,
    ).toBe(1);
    const completed = await readNativeJob(id);
    expect(completed).toMatchObject({
      __v: 5,
      attempts: 1,
      status: 'SUCCEEDED',
      requests: [{ claimNo: 1, usage: expectedValidRequestUsage }],
    });
    const diagnostics = await teacherAgent
      .get('/api/learning-tasks/ai-feedback/jobs')
      .query({ status: 'SUCCEEDED', limit: 100 })
      .expect(200);
    const row = (diagnostics.body as { submissionId: string }[]).find(
      (item) => item.submissionId === id,
    );
    expect(row).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
    for (const field of ['__v', 'version', 'jobVersion', 'requests']) {
      expect(row).not.toHaveProperty(field);
    }
    const repeated = await requestContext(id);
    expect(repeated.body).toMatchObject({ status: 'SUCCEEDED' });
    expect(repeated.body).not.toHaveProperty('version');
    expect(repeated.body).not.toHaveProperty('__v');
    expect(await readNativeJob(id)).toEqual(completed);
    expect(await readAI(id)).toMatchObject([{ __v: 0 }]);
    expect(await processOwned(1)).toMatchObject({
      processed: 0,
    });
    expect(getCapturedPayloads()).toHaveLength(1);
    console.info(
      'A2 concurrency: one claim, one Job, one mock request; terminal repeated request unchanged',
    );
  });

  it.each([
    { earlierRequests: 0, claimNumbers: [1] },
    { earlierRequests: 2, claimNumbers: [1, 2, 3] },
  ])(
    'rejects a repeat reservation for the current claim after $earlierRequests earlier requests',
    async ({ earlierRequests, claimNumbers }) => {
      clearCapturedPayloads();
      setResponses([
        ...Array.from({ length: earlierRequests }, () => ({ status: 503 })),
        {},
      ]);
      const id = await submitAndRequest('const reservation = 1;', '重复预留', {
        classroomId: classroomIds[1],
        instance: instanceB,
      });
      for (let attempt = 0; attempt < earlierRequests; attempt += 1) {
        expect(await processOwned(1)).toMatchObject({ failed: 1 });
        await makeDue(id);
      }

      const provider = app.get<AiFeedbackProvider>(AI_FEEDBACK_PROVIDER_TOKEN);
      const repeat = jest
        .spyOn(provider, 'analyzeSubmission')
        .mockImplementationOnce(async (context, execution) => {
          const items = await provider.analyzeSubmission(context, execution);
          await expect(
            provider.analyzeSubmission(context, execution),
          ).rejects.toThrow('Request reservation not persisted');
          return items;
        });
      try {
        expect(await processOwned(1)).toEqual({
          processed: 1,
          succeeded: 1,
          failed: 0,
          dead: 0,
        });
        expect(repeat).toHaveBeenCalledTimes(3);
      } finally {
        repeat.mockRestore();
      }

      const job = await readNativeJob(id);
      expect(job).toMatchObject({
        status: AiFeedbackJobStatus.Succeeded,
        __v: earlierRequests ? 13 : 5,
        attempts: claimNumbers.length,
        requests: claimNumbers.map((claimNo) => ({
          claimNo,
          usage: expectedValidRequestUsage,
        })),
      });
      expect(getCapturedPayloads()).toHaveLength(claimNumbers.length);
      await studentAgent
        .get(`/api/learning-tasks/submissions/${id}/feedback`)
        .expect(200)
        .expect(({ body }: { body: unknown }) => {
          expect(body).toMatchObject([
            { source: FeedbackSource.AI, message: 'Mock feedback' },
          ]);
        });
    },
  );

  it('keeps historical terminal jobs untouched while processing a due v1 job', async () => {
    clearCapturedPayloads();
    setResponses([{}]);
    const database = independentConnection.db;
    if (!database) throw new Error('Independent test database unavailable');
    const jobs = database.collection(aiFeedbackJobModel.collection.name);
    const feedback = database.collection(feedbackModel.collection.name);
    const historical = [
      { status: 'SUCCEEDED', lastError: null, failureCode: null },
      {
        status: 'DEAD',
        lastError: 'AI_FEEDBACK: TIMEOUT',
        failureCode: 'UPSTREAM_UNAVAILABLE',
      },
      {
        status: 'DEAD',
        lastError: 'AI_FEEDBACK: LEGACY_JOB_UNSUPPORTED',
        failureCode: 'LEGACY_JOB_UNSUPPORTED',
      },
    ] as const;
    const fixtures: {
      filter: { submissionId: Types.ObjectId };
      before: unknown;
      feedbackCount: number;
    }[] = [];
    for (const outcome of historical) {
      const id = await submitAndRequest();
      const filter = { submissionId: new Types.ObjectId(id) };
      expect(await jobs.findOne(filter)).toMatchObject({
        budgetVersion: 1,
        requests: [],
        attempts: 0,
        maxAttempts: 3,
      });
      await jobs.updateOne(filter, {
        $set: { ...outcome, budgetVersion: null, requests: null },
      });
      const before = await jobs.findOne(filter);
      const feedbackCount = await feedback.countDocuments(filter);
      const student = await readReview(id);
      const teacher = await readReview(id, teacherAgent);
      expect(student.aiReview).toEqual(teacher.aiReview);
      expect(student.aiFeedbackStatus).toBe(outcome.status);
      expect(student.aiReview).toMatchObject({
        inputCoverage: 'UNKNOWN',
        canRequest: false,
      });
      expect(Object.values(student.aiReview.usage)).toEqual(
        Array(12).fill(null),
      );
      if (outcome.failureCode)
        expect(student.aiReview.failure?.code).toBe(outcome.failureCode);
      expect((await requestContext(id)).body).toMatchObject({
        status: outcome.status,
      });
      fixtures.push({ filter, before, feedbackCount });
    }
    const due = await submitAndRequest();
    expect((await readReview(due)).aiReview.usage.reservedRequests).toBe(0);
    expect(await processOwned(1)).toMatchObject({
      processed: 1,
      succeeded: 1,
      dead: 0,
    });
    expect(await processOwned(1)).toMatchObject({
      processed: 0,
    });
    for (const { filter, before, feedbackCount } of fixtures) {
      expect(await jobs.findOne(filter)).toEqual(before);
      expect(await feedback.countDocuments(filter)).toBe(feedbackCount);
    }
    expect((await readReview(due)).aiFeedbackStatus).toBe('SUCCEEDED');
    expect(getCapturedPayloads()).toHaveLength(1);
    console.info(
      'AI Job history: three unchanged double-null terminals, one v1 claim and one Provider request.',
    );
  });

  it('reports usage for the third valid reservation and completes the Job', async () => {
    clearCapturedPayloads();
    setResponses([{}]);
    const valid = await submitAndRequest();
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent test database');
    const jobs = db.collection(aiFeedbackJobModel.collection.name);
    const feedback = db.collection(feedbackModel.collection.name);
    const validScope = { submissionId: new Types.ObjectId(valid) };
    const reservation = (claimNo: number) => ({
      claimNo,
      provider: 'bailian',
      model: 'synthetic-ledger',
      inputBytes: 1,
      maxOutputTokens: 30,
      reservedAt: new Date(0),
      usage: expectedValidRequestUsage,
    });
    await jobs.updateOne(validScope, {
      $set: {
        status: 'FAILED',
        attempts: 2,
        maxAttempts: 3,
        requests: [1, 2].map(reservation),
        notBefore: new Date(0),
        failureCode: 'UPSTREAM_UNAVAILABLE',
        lastError: 'AI_FEEDBACK: TIMEOUT',
      },
    });
    expect(await processOwned(1)).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      dead: 0,
    });
    expect(await processOwned(1)).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
    });
    const completed = await readNativeJob(valid);
    expect(completed).toMatchObject({
      status: 'SUCCEEDED',
      __v: 5,
      attempts: 3,
      maxAttempts: 3,
    });
    expect(completed?.requests?.map((entry) => entry.claimNo)).toEqual([
      1, 2, 3,
    ]);
    expect(completed?.requests?.[2].usage).toEqual(expectedValidRequestUsage);
    expect((await readReview(valid)).aiReview.usage).toMatchObject({
      reservedRequests: 3,
      reportedRequests: 3,
      totalTokens: 360,
    });
    expect(
      await feedback.countDocuments({
        ...validScope,
        source: FeedbackSource.AI,
      }),
    ).toBeGreaterThan(0);
    expect(getCapturedPayloads()).toHaveLength(1);
  });

  it('reports the scheduled retry date without changing the Job', async () => {
    const id = await submitAndRequest();
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent test database');
    const jobs = db.collection(aiFeedbackJobModel.collection.name);
    const scope = { submissionId: new Types.ObjectId(id) };
    const original = await jobs.findOne(scope);
    if (!original) throw new Error('Missing scoped Job');
    const config = app.get(ConfigService);
    const workerBefore = config.get<boolean>('AI_FEEDBACK_WORKER_ENABLED');
    config.set('AI_FEEDBACK_WORKER_ENABLED', true);
    try {
      const notBefore = new Date(Date.now() + 60_000);
      await jobs.updateOne(scope, {
        $set: {
          status: 'FAILED',
          attempts: 2,
          maxAttempts: 3,
          notBefore,
          failureCode: 'UPSTREAM_UNAVAILABLE',
          lastError: 'AI_FEEDBACK: TIMEOUT',
        },
      });
      const scheduled = await jobs.findOne(scope);
      const valid = await readReview(id);
      expect(valid.aiReview).toMatchObject({
        retryScheduled: true,
        nextRetryAt: notBefore.toISOString(),
        failure: { code: 'UPSTREAM_UNAVAILABLE' },
      });
      expect(await jobs.findOne(scope)).toEqual(scheduled);
    } finally {
      config.set('AI_FEEDBACK_WORKER_ENABLED', workerBefore);
      await jobs.replaceOne(scope, {
        ...original,
        status: 'DEAD',
        failureCode: 'INTERNAL_ERROR',
        lastError: 'AI_FEEDBACK: INTERNAL_ERROR',
      });
    }
  });
  it('rejects damaged Job fields on detail and keeps invalid status from pinning review', async () => {
    const id = await submitAndRequest();
    const database = independentConnection.db;
    if (!database) throw new Error('Independent test database unavailable');
    const jobs = database.collection(aiFeedbackJobModel.collection.name);
    const submissions = database.collection(submissionModel.collection.name);
    const filter = { submissionId: new Types.ObjectId(id) };
    const owned = await jobs.findOne(filter);
    if (!owned) throw new Error('Expected the formally created Job');
    const rejectDetail = () =>
      studentAgent
        .get('/api/learning-tasks/submissions/' + id)
        .expect(500)
        .expect(({ body }: { body: unknown }) => {
          expect(body).toMatchObject({ message: 'Internal Server Error' });
          expect(JSON.stringify(body)).not.toMatch(
            /AiFeedbackJob|BAD_RESPONSE|BSON/,
          );
        });

    await jobs.updateOne(filter, { $unset: { budgetVersion: 1, requests: 1 } });
    await rejectDetail();
    await jobs.updateOne(filter, {
      $set: { budgetVersion: 1, requests: null },
    });
    await rejectDetail();
    await jobs.updateOne(filter, {
      $set: { budgetVersion: [1], requests: [] },
    });
    await rejectDetail();
    await jobs.replaceOne({ _id: owned._id }, owned);
    await jobs.updateOne(filter, { $set: { status: ['PENDING'] } });
    await submissions.updateOne(
      { _id: filter.submissionId },
      { $unset: { reviewStartedAt: 1 } },
    );
    const before = await submissions.findOne({ _id: filter.submissionId });
    await studentAgent
      .post('/api/learning-tasks/submissions/' + id + '/ai-feedback/request')
      .send({ expectedRevision: 0 })
      .expect(500)
      .expect(({ body }: { body: unknown }) => {
        expect(body).toMatchObject({ message: 'Internal Server Error' });
      });
    expect(await submissions.findOne({ _id: filter.submissionId })).toEqual(
      before,
    );
    expect(await jobs.countDocuments(filter)).toBe(1);
    expect(await jobs.findOne(filter)).toMatchObject({
      _id: owned._id,
      status: ['PENDING'],
    });
    await jobs.replaceOne(
      { _id: owned._id },
      {
        ...owned,
        status: 'DEAD',
        lastError: 'AI_FEEDBACK: INTERNAL_ERROR',
        failureCode: 'INTERNAL_ERROR',
      },
    );
  });

  it('switches from a locally throttled stub claim to Bailian without filling the claimNo gap', async () => {
    clearCapturedPayloads();
    setResponses([{}]);
    const id = await requestIsolatedJob();
    // Prior deployment fixture: claim, stub assignment, local limit. No HTTP.
    const prior = await aiFeedbackJobModel.updateOne(
      {
        submissionId: new Types.ObjectId(id),
        status: AiFeedbackJobStatus.Pending,
        __v: 0,
      },
      {
        $set: {
          status: 'FAILED',
          __v: 3,
          provider: 'stub',
          attempts: 1,
          notBefore: new Date(0),
          lastError: 'AI_FEEDBACK: RATE_LIMIT_LOCAL',
          failureCode: 'RATE_LIMITED',
        },
      },
    );
    expect(prior.modifiedCount).toBe(1);
    const trace = await traceClaim(id);
    expect(trace.claimed).toMatchObject({
      __v: 4,
      attempts: 2,
      provider: 'stub',
    });
    expect(trace.assigned).toMatchObject({
      __v: 5,
      provider: 'bailian',
      requests: [],
    });
    expect(trace.reserved).toMatchObject({
      __v: 6,
      requests: [{ claimNo: 2, usage: null }],
    });
    expect(trace.reported).toMatchObject({ __v: 7 });
    expect(trace.final).toMatchObject({
      __v: 8,
      status: 'SUCCEEDED',
      requests: [{ claimNo: 2, usage: expectedValidRequestUsage }],
    });
    expect(getCapturedPayloads()).toHaveLength(1);
    expect(await readAI(id)).toMatchObject([{ __v: 0 }]);
  });

  it.each([
    ['provider', false, 6, 0],
    ['reservation', false, 3, 0],
    ['usage', false, 4, 1],
    ['usage', true, 4, 1],
  ] as const)(
    'rejects an outdated version before %s (missing usage: %s)',
    async (step, missing, version, calls) => {
      clearCapturedPayloads();
      const id = await requestIsolatedJob();
      if (step === 'provider') {
        setResponses([{ status: 503, usage: undefined }]);
        expect(await processOwned(1)).toMatchObject({ failed: 1 });
        expect(getCapturedPayloads()).toHaveLength(1);
        clearCapturedPayloads();
        await makeDue(id);
      }
      setResponses([{ usage: missing ? undefined : validUsage }]);
      const trace = await traceClaim(id, step);
      expect(trace.result).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 0,
        dead: 0,
      });
      expect(trace.invalidated).toMatchObject({
        __v: version,
        attempts: step === 'provider' ? 2 : 1,
        status: 'RUNNING',
        provider: 'bailian',
        requests: step === 'reservation' ? [] : [{ claimNo: 1, usage: null }],
      });
      expect(trace.final).toEqual(trace.invalidated);
      if (step === 'provider') expect(trace.assigned).toBeUndefined();
      if (step === 'reservation') expect(trace.reserved).toBeUndefined();
      expect(trace.reported).toBeUndefined();
      expect(getCapturedPayloads()).toHaveLength(calls);
      expect(await readAI(id)).toHaveLength(0);
    },
  );

  it('rejects a changed Job version at the transaction write after usage and compaction', async () => {
    clearCapturedPayloads();
    setResponses([{}]);
    const id = await requestIsolatedJob();
    const db = independentConnection.db;
    if (!db) throw new Error('Missing independent test database');
    const collection = getClassroomTaskTransactionModel(
      transactionConnection,
      aiFeedbackJobModel,
    ).collection;
    const update = collection.updateOne.bind(
      collection,
    ) as typeof collection.updateOne;
    let matched: number | undefined;
    const write = jest
      .spyOn(collection, 'updateOne')
      .mockImplementationOnce(async (...args) => {
        const change = await db
          .collection(aiFeedbackJobModel.collection.name)
          .updateOne(
            { submissionId: new Types.ObjectId(id), status: 'RUNNING', __v: 4 },
            { $inc: { __v: 1 } },
          );
        if (change.modifiedCount !== 1)
          throw new Error('Missed controlled version change');
        const receipt = await update(...args);
        matched = receipt.matchedCount;
        return receipt;
      });
    try {
      expect(await processOwned(1)).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 0,
        dead: 0,
      });
      expect(matched).toBe(0);
      expect(await readNativeJob(id)).toMatchObject({
        status: 'RUNNING',
        __v: 5,
        attempts: 1,
        requests: [{ claimNo: 1, usage: expectedValidRequestUsage }],
      });
      expect(getCapturedPayloads()).toHaveLength(1);
      expect(await readAI(id)).toHaveLength(0);
    } finally {
      write.mockRestore();
    }
  });

  it.each(['reservation', 'usage'])(
    'closes safely after the %s write took effect but its reply was lost',
    async (step) => {
      clearCapturedPayloads();
      setResponses([{}]);
      const id = await requestIsolatedJob();
      const job = await readNativeJob(id);
      if (!job) throw new Error('Missing requested Job');
      const collection = aiFeedbackJobModel.collection;
      const update = collection.updateOne.bind(
        collection,
      ) as typeof collection.updateOne;
      let writes = 0;
      const lost = jest
        .spyOn(collection, 'updateOne')
        .mockImplementation(async (...args) => {
          const [filter, change] = args;
          const receipt = await update(...args);
          if (
            filter._id instanceof Types.ObjectId &&
            filter._id.equals(job._id) &&
            (step === 'reservation'
              ? '$push' in change
              : '$set' in change &&
                change.$set &&
                Object.hasOwn(change.$set, 'requests.$.usage'))
          ) {
            writes++;
            if (receipt.modifiedCount === 1)
              throw new mongo.MongoNetworkError('Controlled lost write reply');
          }
          return receipt;
        });
      try {
        expect(await processOwned(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 1,
        });
        expect(writes).toBe(1);
        expect(await readNativeJob(id)).toMatchObject({
          __v: step === 'reservation' ? 4 : 5,
          attempts: 1,
          status: 'DEAD',
          failureCode: 'INTERNAL_ERROR',
          lockOwner: null,
          lockedAt: null,
          notBefore: null,
          requests: [
            {
              claimNo: 1,
              usage: step === 'reservation' ? null : expectedValidRequestUsage,
            },
          ],
        });
        expect(getCapturedPayloads()).toHaveLength(
          step === 'reservation' ? 0 : 1,
        );
        expect(await readAI(id)).toHaveLength(0);
      } finally {
        lost.mockRestore();
      }
    },
  );

  it('does not reserve, fetch or write a terminal state with a claimed missing ledger', async () => {
    clearCapturedPayloads();
    setResponses([{}]);
    const id = await submitAndRequest();
    const database = independentConnection.db;
    if (!database) throw new Error('Independent test database unavailable');
    const jobs = database.collection(aiFeedbackJobModel.collection.name);
    const filter = { submissionId: new Types.ObjectId(id) };
    const owned = await jobs.findOne(filter);
    if (!owned) throw new Error('Expected the formally created Job');
    const collection = aiFeedbackJobModel.collection;
    const update = collection.updateOne.bind(
      collection,
    ) as typeof collection.updateOne;
    let reservationMatches: number | undefined;
    let poisoned: unknown;
    const spy = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async (...args) => {
        const [predicate, mutation] = args;
        if (
          !(predicate._id instanceof Types.ObjectId) ||
          !predicate._id.equals(owned._id) ||
          !('$push' in mutation)
        ) {
          return update(...args);
        }
        const damaged = await jobs.updateOne(
          { _id: owned._id, status: 'RUNNING' },
          { $unset: { requests: 1 } },
        );
        expect(damaged.modifiedCount).toBe(1);
        poisoned = await jobs.findOne(filter);
        const result = await update(...args);
        reservationMatches = result.matchedCount;
        return result;
      });
    try {
      expect(await processOwned(1)).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 0,
        dead: 0,
      });
      expect(reservationMatches).toBe(0);
      expect(getCapturedPayloads()).toHaveLength(0);
      const after = await jobs.findOne(filter);
      expect(poisoned).toMatchObject({
        __v: 2,
        attempts: 1,
        status: 'RUNNING',
      });
      expect(after).toEqual(poisoned);
      expect(
        await database
          .collection(feedbackModel.collection.name)
          .countDocuments(filter),
      ).toBe(0);
    } finally {
      spy.mockRestore();
      await jobs.replaceOne(
        { _id: owned._id },
        {
          ...owned,
          status: 'DEAD',
          lastError: 'AI_FEEDBACK: INTERNAL_ERROR',
          failureCode: 'INTERNAL_ERROR',
        },
      );
    }
  });

  it('persists nested references through HTTP, preserves omission, clears [], and rejects invalid saves atomically', async () => {
    const { id, version } = await contextTask(refs, 'DRAFT');
    const detail = () =>
      teacherAgent.get('/api/learning-tasks/tasks/' + id).expect(200);
    expect((await detail()).body).toMatchObject({ aiContextRefs: refs });
    expect(await readReferenceTask(id)).toMatchObject({
      __v: version,
      aiContextRefs: refs,
    });
    const kept = await teacherAgent
      .patch('/api/learning-tasks/tasks/' + id)
      .send({ expectedVersion: version, title: 'Kept refs' })
      .expect(200);
    expect(kept.body).toMatchObject({
      title: 'Kept refs',
      aiContextRefs: refs,
      version: 1,
    });
    expect((await detail()).body).toEqual(kept.body);
    const before = await readReferenceTask(id);
    expect(before.__v).toBe(1);
    let expectedVersion = (kept.body as TemplateReceipt).version;
    for (const invalid of [
      null,
      [{ archivePath: 'book/missing.zip', entryPaths: ['a.txt'] }],
      [{ archivePath: '../escape.zip', entryPaths: ['a.txt'] }],
      [...refs, refs[0]],
    ]) {
      const rejected = await teacherAgent
        .patch('/api/learning-tasks/tasks/' + id)
        .send({
          expectedVersion,
          title: 'MUST_NOT_SAVE',
          aiContextRefs: invalid,
        })
        .expect(400);
      expect(JSON.stringify(rejected.body)).not.toContain(contextRoot);
      expect((await detail()).body).toEqual(kept.body);
      expect(await readReferenceTask(id)).toEqual(before);
    }
    const reordered = [refs[1], refs[0]];
    const reversedEntries = [
      { ...refs[1] },
      { ...refs[0], entryPaths: [...refs[0].entryPaths].reverse() },
    ];
    for (const [aiContextRefs, nextVersion] of [
      [refs, 1],
      [reordered, 2],
      [reversedEntries, 3],
      [replacementRefs, 4],
      [[], 5],
      [[], 5],
      [refs, 6],
    ] as const) {
      const start = await readReferenceTask(id);
      const saved = await teacherAgent
        .patch('/api/learning-tasks/tasks/' + id)
        .send({ expectedVersion, aiContextRefs })
        .expect(200);
      expect(saved.body).toMatchObject({ aiContextRefs, version: nextVersion });
      expect((await detail()).body).toEqual(saved.body);
      const stored = await readReferenceTask(id);
      expect(stored).toMatchObject({ aiContextRefs, __v: nextVersion });
      if (nextVersion === expectedVersion) expect(stored).toEqual(start);
      expectedVersion = (saved.body as TemplateReceipt).version;
    }
    const invalidTitle = fixtureNamespace + '-invalid-published';
    await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title: invalidTitle,
        description: 'invalid',
        knowledgeModule: 'zip',
        status: 'PUBLISHED',
        aiContextRefs: [
          { archivePath: 'book/missing.zip', entryPaths: ['a.txt'] },
        ],
      })
      .expect(400);
    expect(await taskModel.countDocuments({ title: invalidTitle })).toBe(0);
  });

  it('revalidates effective saves and real template/classroom publish before any write', async () => {
    const { id: draft, version } = await contextTask(refs, 'DRAFT');
    const { id: published, version: initial } = await contextTask();
    const { id: clearable, version: toClear } = await contextTask(
      refs,
      'DRAFT',
    );
    const revised = await teacherAgent
      .patch('/api/learning-tasks/tasks/' + published)
      .send({ expectedVersion: initial, title: 'Revised ZIP task' })
      .expect(200);
    const current = (revised.body as TemplateReceipt).version;
    expect(current).toBe(initial + 1);
    const unchangedDraft = await readReferenceTask(draft);
    const publishedBefore = await readReferenceTask(published);
    expect(publishedBefore.publishedAt).toBeInstanceOf(Date);
    await rm(resolve(contextRoot, 'book/teacher.zip'));
    try {
      await teacherAgent
        .patch('/api/learning-tasks/tasks/' + draft)
        .send({ expectedVersion: version, title: 'MUST_NOT_SAVE' })
        .expect(400);
      expect(await taskModel.findById(draft).lean()).toMatchObject({
        title: 'ZIP task',
        status: 'DRAFT',
        aiContextRefs: refs,
      });
      expect(await readReferenceTask(draft)).toEqual(unchangedDraft);
      for (const patch of [{}, { status: 'DRAFT' }]) {
        await teacherAgent
          .patch('/api/learning-tasks/tasks/' + draft)
          .send({ expectedVersion: version, ...patch })
          .expect(400);
        expect(await readReferenceTask(draft)).toEqual(unchangedDraft);
      }
      await teacherAgent
        .post('/api/learning-tasks/tasks/' + draft + '/publish')
        .send({ expectedVersion: version })
        .expect(400);
      expect(await taskModel.findById(draft).lean()).toMatchObject({
        status: 'DRAFT',
      });
      await teacherAgent
        .post('/api/classrooms/' + classroomIds[0] + '/tasks')
        .send({ taskId: published, expectedTaskVersion: current })
        .expect(400);
      expect(
        await app
          .get<Model<ClassroomTask>>(getModelToken(ClassroomTask.name))
          .countDocuments({ taskId: published }),
      ).toBe(0);
      const validation = jest.spyOn(
        app.get(AiContextReaderService),
        'validateForSave',
      );
      try {
        const repeated = await teacherAgent
          .post('/api/learning-tasks/tasks/' + published + '/publish')
          .send({ expectedVersion: current })
          .expect(201);
        expect(validation).not.toHaveBeenCalled();
        expect(repeated.body).toMatchObject({
          status: 'PUBLISHED',
          version: current,
          aiContextRefs: refs,
          publishedAt: publishedBefore.publishedAt?.toISOString(),
        });
        const detail = await teacherAgent
          .get('/api/learning-tasks/tasks/' + published)
          .expect(200);
        expect(detail.body).toMatchObject({
          status: 'PUBLISHED',
          aiContextRefs: refs,
          publishedAt: publishedBefore.publishedAt?.toISOString(),
        });
        const conflict = await teacherAgent
          .patch('/api/learning-tasks/tasks/' + published)
          .send({ expectedVersion: initial, aiContextRefs: replacementRefs })
          .expect(409);
        expect(conflict.body).toEqual({
          code: 'RECORD_VERSION_CONFLICT',
          message: '记录版本不一致，请核对最新内容后再操作。',
        });
        expect(validation).not.toHaveBeenCalled();
        expect(await readReferenceTask(published)).toEqual(publishedBefore);
      } finally {
        validation.mockRestore();
      }
      const empty = await teacherAgent
        .patch('/api/learning-tasks/tasks/' + clearable)
        .send({ expectedVersion: toClear, aiContextRefs: [] })
        .expect(200);
      expect(await readReferenceTask(clearable)).toMatchObject({
        status: 'DRAFT',
        aiContextRefs: [],
      });
      await teacherAgent
        .post('/api/learning-tasks/tasks/' + clearable + '/publish')
        .send({ expectedVersion: (empty.body as TemplateReceipt).version })
        .expect(201);
      const cleared = await teacherAgent
        .get('/api/learning-tasks/tasks/' + clearable)
        .expect(200);
      expect(cleared.body).toMatchObject({
        status: 'PUBLISHED',
        aiContextRefs: [],
      });
      expect(await readReferenceTask(clearable)).toMatchObject({
        status: 'PUBLISHED',
        aiContextRefs: [],
      });
    } finally {
      await copyFile(
        resolve(__dirname, 'fixtures/ai-context/teacher.zip'),
        resolve(contextRoot, 'book/teacher.zip'),
      );
    }
    const first = await teacherAgent
      .post('/api/learning-tasks/tasks/' + draft + '/publish')
      .send({ expectedVersion: version })
      .expect(201);
    const before = await taskModel.findById(draft).lean();
    await teacherAgent
      .post('/api/learning-tasks/tasks/' + draft + '/publish')
      .send({ expectedVersion: (first.body as TemplateReceipt).version })
      .expect(201);
    expect((await taskModel.findById(draft).lean())?.publishedAt).toEqual(
      before?.publishedAt,
    );
  });

  it('rejects an omitted-reference edit after validated ZIP references change', async () => {
    const { id, version } = await contextTask(refs, 'DRAFT');
    const before = await readReferenceTask(id);
    const barrier = holdValidatedReferences();
    const pending = teacherAgent
      .patch('/api/learning-tasks/tasks/' + id)
      .timeout({ response: 12000, deadline: 15000 })
      .send({
        expectedVersion: version,
        title: 'STALE_ZIP_EDIT_MUST_NOT_SAVE',
      })
      .then((response) => response);
    const settled = Promise.allSettled([pending]);
    try {
      await barrier.waitUntilValidated();
      const replacement = await teacherAgent
        .patch('/api/learning-tasks/tasks/' + id)
        .timeout({ response: 5000, deadline: 10000 })
        .send({ expectedVersion: version, aiContextRefs: replacementRefs })
        .expect(200);
      expect(replacement.body).toMatchObject({
        version: version + 1,
        title: 'ZIP task',
        status: 'DRAFT',
        aiContextRefs: replacementRefs,
      });
      const afterReplacement = await readReferenceTask(id);
      expect(afterReplacement).toEqual({
        ...before,
        aiContextRefs: replacementRefs,
        __v: version + 1,
        updatedAt: expect.any(Date) as unknown,
      });
      barrier.release();
      const rejected = await pending;
      expect(rejected.status).toBe(409);
      expect(rejected.body).toEqual({
        code: 'RECORD_VERSION_CONFLICT',
        message: '记录版本不一致，请核对最新内容后再操作。',
      });
      const detail = await teacherAgent
        .get('/api/learning-tasks/tasks/' + id)
        .expect(200);
      expect(detail.body).toEqual(replacement.body);
      expect(detail.body).toMatchObject({
        version: version + 1,
        updatedAt: afterReplacement.updatedAt.toISOString(),
        title: 'ZIP task',
        description: 'ZIP_REQUIREMENTS',
        status: 'DRAFT',
        aiContextRefs: replacementRefs,
      });
      const final = await readReferenceTask(id);
      expect(final).toEqual(afterReplacement);
      expect(final.publishedAt).toBeUndefined();
      console.info('ZIP reference edit race', {
        taskId: id,
        sequence: 'validate old refs -> replace refs HTTP 200 -> release edit',
        status: rejected.status,
        finalStatus: final.status,
        finalVersion: final.__v,
        updatedAt: final.updatedAt,
        finalTitle: final.title,
        finalRefs: final.aiContextRefs,
      });
    } finally {
      barrier.release();
      try {
        await settled;
        await barrier.waitForRequests();
      } finally {
        barrier.restore();
      }
    }
  });

  it('rejects draft publication after validated ZIP references change', async () => {
    const { id, version } = await contextTask(refs, 'DRAFT');
    const before = await readReferenceTask(id);
    const barrier = holdValidatedReferences();
    const pending = teacherAgent
      .post('/api/learning-tasks/tasks/' + id + '/publish')
      .timeout({ response: 12000, deadline: 15000 })
      .send({ expectedVersion: version })
      .then((response) => response);
    const settled = Promise.allSettled([pending]);
    try {
      await barrier.waitUntilValidated();
      const replacement = await teacherAgent
        .patch('/api/learning-tasks/tasks/' + id)
        .timeout({ response: 5000, deadline: 10000 })
        .send({ expectedVersion: version, aiContextRefs: replacementRefs })
        .expect(200);
      expect(replacement.body).toMatchObject({
        version: version + 1,
        status: 'DRAFT',
        aiContextRefs: replacementRefs,
      });
      const afterReplacement = await readReferenceTask(id);
      expect(afterReplacement).toEqual({
        ...before,
        aiContextRefs: replacementRefs,
        __v: version + 1,
        updatedAt: expect.any(Date) as unknown,
      });
      expect(afterReplacement.publishedAt).toBeUndefined();
      barrier.release();
      const rejected = await pending;
      expect(rejected.status).toBe(409);
      expect(rejected.body).toEqual({
        code: 'RECORD_VERSION_CONFLICT',
        message: '记录版本不一致，请核对最新内容后再操作。',
      });
      const detail = await teacherAgent
        .get('/api/learning-tasks/tasks/' + id)
        .expect(200);
      expect(detail.body).toEqual(replacement.body);
      expect(detail.body).toMatchObject({
        version: version + 1,
        updatedAt: afterReplacement.updatedAt.toISOString(),
        title: 'ZIP task',
        description: 'ZIP_REQUIREMENTS',
        status: 'DRAFT',
        aiContextRefs: replacementRefs,
      });
      const final = await readReferenceTask(id);
      expect(final).toEqual(afterReplacement);
      expect(final.publishedAt).toBeUndefined();
      console.info('ZIP reference publish race', {
        taskId: id,
        sequence:
          'validate old refs -> replace refs HTTP 200 -> release publish',
        status: rejected.status,
        finalStatus: final.status,
        finalVersion: final.__v,
        updatedAt: final.updatedAt,
        finalRefs: final.aiContextRefs,
        hasPublishedAt: final.publishedAt !== undefined,
      });
    } finally {
      barrier.release();
      try {
        await settled;
        await barrier.waitForRequests();
      } finally {
        barrier.restore();
      }
    }
  });

  it('freezes the selected ZIP and teaching content once while a replacement wins before insertion', async () => {
    const { id, version } = await contextTask();
    const db = independentConnection.db;
    if (!db) throw new Error('Missing classroom publication readback');
    const scope = { taskId: new Types.ObjectId(id) };
    const classes = db.collection<Classroom & { __v: number; updatedAt: Date }>(
      'classrooms',
    );
    const parent = (classroom: string) =>
      classes.findOne(
        { _id: new Types.ObjectId(classroom) },
        { timeoutMS: 5000 },
      );
    const [first, second] = classroomIds;
    const before = await parent(first);
    const beforeSecond = await parent(second);
    if (!before || !beforeSecond) throw new Error('Missing owned classroom');
    const instances = db.collection('classroomtasks');
    const barrier = holdValidatedReferences();
    const publish = (target: string) =>
      teacherAgent
        .post('/api/classrooms/' + target + '/tasks')
        .timeout({ response: 12000, deadline: 15000 })
        .send({ taskId: id, expectedTaskVersion: version });
    const pending = publish(first).then((response) => response);
    const settled = Promise.allSettled([pending]);
    try {
      await barrier.waitUntilValidated();
      const edited = await teacherAgent
        .patch('/api/learning-tasks/tasks/' + id)
        .timeout({ response: 5000, deadline: 10000 })
        .send({
          expectedVersion: version,
          description: 'Replacement requirements',
          difficulty: 'hard',
          rubric: { criterion: 'Replacement rubric' },
          aiContextRefs: replacementRefs,
        })
        .expect(200);
      expect(edited.body).toMatchObject({ version: version + 1 });
      expect(await parent(first)).toEqual(before);
      expect(await instances.countDocuments(scope, { timeoutMS: 5000 })).toBe(
        0,
      );
      barrier.release();
      const result = await pending;
      expect(result.status).toBe(201);
      const receipt = result.body as ClassroomTaskResponseDto;
      instanceIds.push(receipt.id);
      const selected = {
        title: 'ZIP task',
        description: 'ZIP_REQUIREMENTS',
        knowledgeModule: 'zip-context',
        rubric: { criterion: 'ZIP_RUBRIC' },
      };
      expect(receipt).toMatchObject({
        version: 0,
        taskId: id,
        status: 'ACTIVE',
        classroomId: first,
      });
      expect(receipt.task).toEqual({ ...selected, status: 'PUBLISHED' });
      const stale = await publish(second).expect(409);
      expect(stale.body).toMatchObject({
        code: 'RECORD_VERSION_CONFLICT',
        message: '记录版本不一致，请核对最新内容后再操作。',
      });
      expect(barrier.validations.mock.calls).toEqual([
        [refs],
        [replacementRefs],
      ]);
      const rows = await instances.find(scope, { timeoutMS: 5000 }).toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        _id: new Types.ObjectId(receipt.id),
        classroomId: new Types.ObjectId(first),
        __v: 0,
      });
      expect(rows[0].taskSnapshot).toEqual({
        ...selected,
        aiContextRefs: refs,
      });
      expect(await parent(first)).toEqual({
        ...before,
        coordinationSeq: (before.coordinationSeq ?? 0) + 1,
      });
      expect(await parent(second)).toEqual(beforeSecond);
      expect(await readReferenceTask(id)).toMatchObject({
        __v: version + 1,
        aiContextRefs: replacementRefs,
        description: 'Replacement requirements',
      });
    } finally {
      barrier.release();
      try {
        await settled;
        await barrier.waitForRequests();
      } finally {
        barrier.restore();
      }
    }
  });

  it('sends multiple exact files in the actual HTTP model request from the frozen instance and hides references in member responses', async () => {
    clearCapturedPayloads();
    const { id, version } = await contextTask();
    const publication = await publishContext(id, version);
    const instance = publication.id;
    const database = independentConnection.db;
    if (!database) throw new Error('Missing snapshot verification database');
    const instances = database.collection<ClassroomTask & { __v: number }>(
      app.get<Model<ClassroomTask>>(getModelToken(ClassroomTask.name))
        .collection.name,
    );
    const readInstance = () =>
      instances.findOne(
        { _id: new Types.ObjectId(instance), taskId: new Types.ObjectId(id) },
        { maxTimeMS: 5000, readPreference: 'primary' },
      );
    const frozen = await readInstance();
    expect(frozen?.__v).toBe(0);
    expect(frozen?.taskSnapshot).toEqual({
      title: 'ZIP task',
      description: 'ZIP_REQUIREMENTS',
      knowledgeModule: 'zip-context',
      rubric: { criterion: 'ZIP_RUBRIC' },
      aiContextRefs: refs,
    });
    const revised = await teacherAgent
      .patch('/api/learning-tasks/tasks/' + id)
      .send({
        expectedVersion: version,
        description: 'CHANGED_TEMPLATE_REQUIREMENTS',
        rubric: { criterion: 'CHANGED_TEMPLATE_RUBRIC' },
        aiContextRefs: [
          {
            archivePath: 'book/teacher.zip',
            entryPaths: ['teacher/alternate.md'],
          },
        ],
      })
      .expect(200);
    expect(revised.body).toMatchObject({ version: 1 });
    expect(await readInstance()).toEqual(frozen);
    await teacherAgent
      .post('/api/classrooms/' + classroomIds[0] + '/tasks')
      .send({
        taskId: id,
        expectedTaskVersion: (revised.body as TemplateReceipt).version,
      })
      .expect(400);
    expect(await readInstance()).toEqual(frozen);
    const archived = await teacherAgent
      .post('/api/learning-tasks/tasks/' + id + '/archive')
      .send({ expectedVersion: (revised.body as TemplateReceipt).version })
      .expect(201);
    expect(archived.body).toMatchObject({ version: 2, status: 'ARCHIVED' });
    expect(await readReferenceTask(id)).toMatchObject({
      __v: 2,
      status: 'ARCHIVED',
      description: 'CHANGED_TEMPLATE_REQUIREMENTS',
      rubric: { criterion: 'CHANGED_TEMPLATE_RUBRIC' },
      aiContextRefs: [
        {
          archivePath: 'book/teacher.zip',
          entryPaths: ['teacher/alternate.md'],
        },
      ],
    });
    expect(await readInstance()).toEqual(frozen);
    const base = '/api/classrooms/' + classroomIds[0] + '/tasks';
    for (const [agent, path] of [
      [teacherAgent, base],
      [teacherAgent, base + '/' + instance],
      [studentAgent, base],
      [studentAgent, base + '/' + instance],
      [studentAgent, base + '/' + instance + '/my-task-detail'],
    ] as const) {
      const response = await agent
        .get(path)
        .query(path === base ? { limit: 100 } : {})
        .expect(200);
      const mine = path.endsWith('/my-task-detail');
      const row =
        path === base
          ? (response.body as { items: ClassroomTaskResponseDto[] }).items.find(
              (item) => item.id === instance,
            )
          : (response.body as ClassroomTaskResponseDto);
      expect(row).toHaveProperty(mine ? 'classroomTask.version' : 'version', 0);
      expect(row).not.toHaveProperty('task.version');
      const json = JSON.stringify(response.body);
      for (const hidden of [
        '"__v"',
        '"coordinationSeq"',
        'aiContextRefs',
        'book/teacher.zip',
        'teacher/guide.md',
        '# REF_B',
        contextRoot,
      ])
        expect(json).not.toContain(hidden);
      expect(json).toContain('ZIP_REQUIREMENTS');
      expect(json).toContain('ZIP_RUBRIC');
      expect(json).not.toContain('CHANGED_TEMPLATE_REQUIREMENTS');
      expect(json).not.toContain('CHANGED_TEMPLATE_RUBRIC');
      expect(json).not.toContain('taskSnapshotAvailable');
      expect(json).not.toContain('aiFeedbackMode');
    }
    const my = await studentAgent
      .get(base + '/' + instance + '/my-task-detail')
      .expect(200);
    expect(my.body).toMatchObject({
      participationStatus: {
        canSubmit: true,
        canRequestAiFeedback: true,
        readOnly: false,
      },
    });
    const submission = await submitContext(publication);
    await requestContext(submission);
    expect(await processOwned(1)).toMatchObject({ succeeded: 1 });
    expect(getCapturedPayloads()).toHaveLength(1);
    const payload = getCapturedPayloads()[0];
    const input =
      payload.messages?.map((m) => m.content ?? '').join('\n') ?? '';
    for (const text of [
      '# REF_A\nfirst reference\n',
      'int reference() { return 14; }\n',
      '# REF_B\nsecond reference\n',
      'ZIP_REQUIREMENTS',
      'ZIP_RUBRIC',
      'STUDENT_ZIP_CODE',
      'STUDENT_ZIP_NOTE',
      'STUDENT_ZIP_AI',
    ])
      expect(input).toContain(text);
    expect(input.indexOf('# REF_A')).toBeLessThan(
      input.indexOf('int reference()'),
    );
    expect(input.indexOf('int reference()')).toBeLessThan(
      input.indexOf('# REF_B'),
    );
    expect(input).not.toContain('ALTERNATE_REFERENCE');
    expect(input).not.toContain('CHANGED_TEMPLATE_REQUIREMENTS');
    expect(input).not.toContain('CHANGED_TEMPLATE_RUBRIC');
    expect(input).not.toContain('book/teacher.zip');
    const job = await aiFeedbackJobModel
      .findOne({ submissionId: new Types.ObjectId(submission) })
      .lean();
    expect(job?.requests?.[0].inputBytes).toBe(
      Buffer.byteLength(JSON.stringify(payload.messages), 'utf8'),
    );
    expect((await readReview(submission)).aiReview.inputCoverage).toBe('FULL');
  });

  it('keeps saved work when manually requested materials disappear', async () => {
    clearCapturedPayloads();
    const { id, version } = await contextTask();
    const instance = await publishContext(id, version);
    const submission = await submitContext(instance);
    await requestContext(submission);
    const pending = await aiFeedbackJobModel
      .findOne({ submissionId: new Types.ObjectId(submission) })
      .lean();
    expect(pending?.status).toBe('PENDING');
    await rm(resolve(contextRoot, 'book/teacher.zip'));
    try {
      expect(await processOwned(1)).toMatchObject({ processed: 1, dead: 1 });
      const detail = await readReview(submission);
      expect(detail.content).toMatchObject({
        codeText: 'STUDENT_ZIP_CODE',
        submissionNote: 'STUDENT_ZIP_NOTE',
      });
      expect(detail.aiReview).toMatchObject({
        failure: {
          code: 'AI_CONTEXT_UNAVAILABLE',
          message:
            '作业已保存，任务参考资料暂不可用，本次未生成 AI 反馈，请联系教师。',
        },
        usage: { reservedRequests: 0 },
        retryScheduled: false,
        inputCoverage: 'NOT_SENT',
      });
      expect(getCapturedPayloads()).toHaveLength(0);
      expect(
        await feedbackModel.countDocuments({
          submissionId: new Types.ObjectId(submission),
        }),
      ).toBe(0);
      expect(await submissionModel.countDocuments({ _id: submission })).toBe(1);
      const job = await aiFeedbackJobModel
        .findOne({ submissionId: new Types.ObjectId(submission) })
        .lean();
      expect(job).toMatchObject({
        status: 'DEAD',
        attempts: 1,
        failureCode: 'AI_CONTEXT_UNAVAILABLE',
        __v: 2,
        requests: [],
        notBefore: null,
        lockedAt: null,
      });
      const retry = await requestContext(submission);
      expect(retry.body).toMatchObject({ status: 'DEAD' });
      const safe = JSON.stringify(detail.aiReview);
      for (const hidden of [
        'aiContextRefs',
        'teacher.zip',
        'ENOENT',
        contextRoot,
        '# REF_B',
      ])
        expect(safe).not.toContain(hidden);
    } finally {
      await copyFile(
        resolve(__dirname, 'fixtures/ai-context/teacher.zip'),
        resolve(contextRoot, 'book/teacher.zip'),
      );
    }
  });

  it('uses the existing complete messages budget when references push an otherwise small submission over it', async () => {
    clearCapturedPayloads();
    const { id, version } = await contextTask([
      { archivePath: 'book/student.zip', entryPaths: ['limit.txt'] },
    ]);
    const instance = await publishContext(id, version);
    const submission = await submitContext(instance);
    await requestContext(submission);
    expect(await processOwned(1)).toMatchObject({ dead: 1 });
    expect(getCapturedPayloads()).toHaveLength(0);
    const job = await aiFeedbackJobModel
      .findOne({ submissionId: new Types.ObjectId(submission) })
      .lean();
    expect(job).toMatchObject({
      status: 'DEAD',
      failureCode: 'INPUT_BUDGET_EXCEEDED',
      __v: 3,
      requests: [],
    });
    expect(
      await feedbackModel.countDocuments({
        submissionId: new Types.ObjectId(submission),
      }),
    ).toBe(0);
    expect((await readReview(submission)).content.codeText).toBe(
      'STUDENT_ZIP_CODE',
    );
  });
});

import { AiContextError } from '../../ai-context/ai-context.types';
import { DefaultStubAiFeedbackProvider } from './default-stub-ai-feedback.provider';
import { AiContextReaderService } from '../../ai-context/ai-context-reader.service';
import { Test } from '@nestjs/testing';
import { InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { mongo, Types, Mongoose } from 'mongoose';
import fs from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { AiFeedbackProcessor } from './ai-feedback-processor.service';
import { AiFeedbackGuardsService } from './ai-feedback-guards.service';
import {
  AiFeedbackJob,
  AiFeedbackJobSchema,
} from '../schemas/ai-feedback-job.schema';
import { Submission } from '../../schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../../schemas/feedback.schema';
import { ClassroomTask } from '../../../classrooms/classroom-tasks/schemas/classroom-task.schema';
import { AI_FEEDBACK_PROVIDER_TOKEN } from '../interfaces/ai-feedback-provider.interface';
import type {
  AiFeedbackCompactionDiagnostic,
  AiFeedbackDiagnosticHandle,
  AiFeedbackItem,
} from '../interfaces/ai-feedback-provider.interface';
import { BailianFeedbackProvider } from '../providers/real/bailian-feedback.provider';
import { AiFeedbackRequestBodyDumper } from '../lib/ai-feedback-request-body-dumper';
import { AiFeedbackProviderError } from '../interfaces/ai-feedback-provider.error';
import * as compactor from '../lib/feedback-item-compactor';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  UnconfirmedClassroomTaskCommitError,
} from '../../../../lib/classroom-task-transaction';
const query = <T>(value: T) => {
  const q = {
    exec: jest.fn().mockResolvedValue(value),
    lean: jest.fn(),
    select: jest.fn(),
    session: jest.fn(),
    setOptions: jest.fn(),
    read: jest.fn(),
    readConcern: jest.fn(),
  };
  q.lean.mockReturnValue(q);
  q.select.mockReturnValue(q);
  q.session.mockReturnValue(q);
  q.setOptions.mockReturnValue(q);
  q.read.mockReturnValue(q);
  q.readConcern.mockReturnValue(q);
  return q;
};
const matched = { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
const missed = { acknowledged: true, matchedCount: 0, modifiedCount: 0 };

async function harness(
  claim: { __v: number; attempts: number; provider?: 'stub' | 'bailian' } = {
    __v: 1,
    attempts: 1,
  },
) {
  const job = {
    _id: new Types.ObjectId(),
    submissionId: new Types.ObjectId(),
    taskId: new Types.ObjectId(),
    classroomTaskId: new Types.ObjectId(),
    status: 'RUNNING',
    budgetVersion: 1,
    requests: [],
    ...claim,
    maxAttempts: 3,
    lockOwner: 'unit-claim',
  };
  const jobModel = {
    modelName: AiFeedbackJob.name,
    findOneAndUpdate: jest
      .fn<
        ReturnType<typeof query<unknown>>,
        [
          Record<string, unknown>,
          Record<string, unknown>,
          Record<string, unknown>?,
        ]
      >()
      .mockReturnValue(query({ _id: job._id })),
    updateOne: jest.fn().mockReturnValue(query(matched)),
    exists: jest.fn().mockResolvedValue({ _id: job._id }),
  };
  jobModel.findOneAndUpdate.mockReturnValueOnce(query({ ...job }));
  const transactionJob = {
    updateOne: jest.fn().mockReturnValue(query(matched)),
  };
  const feedback = {
    find: jest.fn().mockReturnValue(query([])),
    insertMany: jest.fn().mockResolvedValue([]),
  };
  const session = {
    startTransaction: jest.fn(),
    inTransaction: jest.fn().mockReturnValue(true),
    abortTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    endSession: jest.fn().mockResolvedValue(undefined),
  };
  const transactionModels = {
    [AiFeedbackJob.name]: transactionJob,
    [Feedback.name]: feedback,
  };
  const transactionConnection = {
    models: transactionModels,
    model: jest.fn((name: string) => transactionModels[name]),
    startSession: jest.fn().mockResolvedValue(session),
  };
  const release = jest.fn();
  const guards = {
    tryConsume: jest.fn().mockReturnValue(true),
    acquire: jest.fn().mockResolvedValue(release),
  };
  const values: Record<string, unknown> = {
    NODE_ENV: 'test',
    AI_FEEDBACK_DUMP_REQUEST_BODY: false,
    AI_FEEDBACK_MAX_INPUT_BYTES: 65536,
    AI_FEEDBACK_PROVIDER: 'bailian',
    BAILIAN_API_KEY: 'synthetic-unit-key',
    BAILIAN_BASE_URL: 'http://127.0.0.1:1',
  };
  const config = new ConfigService(values);
  // ConfigService.set also writes process.env; keep this harness entirely local.
  jest
    .spyOn(config, 'get')
    .mockImplementation((property: string) => values[property]);
  jest
    .spyOn(config, 'set')
    .mockImplementation((property: string, value: unknown) => {
      values[property] = value;
    });
  const provider = new BailianFeedbackProvider(config);
  const module = await Test.createTestingModule({
    providers: [
      AiFeedbackProcessor,
      AiContextReaderService,
      { provide: ConfigService, useValue: config },
      { provide: AiFeedbackGuardsService, useValue: guards },
      {
        provide: AI_FEEDBACK_PROVIDER_TOKEN,
        useValue: provider,
      },
      { provide: getModelToken(AiFeedbackJob.name), useValue: jobModel },
      {
        provide: getModelToken(Feedback.name),
        useValue: { modelName: Feedback.name },
      },
      {
        provide: getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
        useValue: transactionConnection,
      },
      {
        provide: getModelToken(Submission.name),
        useValue: {
          findById: jest.fn().mockReturnValue(
            query({
              _id: job.submissionId,
              taskId: job.taskId,
              classroomTaskId: job.classroomTaskId,
              attemptNo: 1,
              content: {
                codeText: 'console.log("unit");',
                language: 'javascript',
                submissionNote: 'unit note',
              },
            }),
          ),
        },
      },
      {
        provide: getModelToken(ClassroomTask.name),
        useValue: {
          findById: jest.fn().mockReturnValue(
            query({
              taskId: job.taskId,
              taskSnapshot: {
                title: 'unit',
                description: 'fixture',
                knowledgeModule: 'unit module',
                rubric: { json: '{"requirement":"unit"}' },
              },
            }),
          ),
        },
      },
    ],
  }).compile();
  return {
    config,
    module,
    processor: module.get(AiFeedbackProcessor),
    job,
    jobModel,
    transactionJob,
    session,
    transactionConnection,
    feedback,
    guards,
    release,
    provider,
  };
}

function runningAt(
  job: Awaited<ReturnType<typeof harness>>['job'],
  version: number,
) {
  const requiredConditions: unknown = expect.arrayContaining([
    { $eq: ['$budgetVersion', 1] },
    { $isArray: '$requests' },
    { $eq: ['$maxAttempts', 3] },
    { $eq: ['$status', 'RUNNING'] },
    { $eq: ['$attempts', job.attempts] },
    { $eq: ['$lockOwner', job.lockOwner] },
  ]);
  return {
    _id: job._id,
    status: 'RUNNING',
    attempts: job.attempts,
    lockOwner: job.lockOwner,
    $expr: { $and: requiredConditions },
    $and: [{ $expr: { $eq: ['$__v', version] } }],
  };
}

function diagnosticFor(submissionId: string) {
  const saveCompaction = jest
    .fn<Promise<void>, [AiFeedbackCompactionDiagnostic]>()
    .mockResolvedValue(undefined);
  const handle: AiFeedbackDiagnosticHandle = {
    traceId: 'synthetic-processor-trace',
    submissionId,
    requestFileName: 'synthetic-processor-request.json',
    createdAt: '2026-11-01T00:00:00.000Z',
    requestSaved: true,
    saveCompaction,
  };
  return { handle, saveCompaction };
}

function mockModelHttp(
  items: AiFeedbackItem[],
  usage: 'reported' | 'missing' = 'reported',
) {
  return jest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify({ items }) },
          },
        ],
        usage:
          usage === 'reported'
            ? { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
            : undefined,
      }),
    ),
  );
}

const feedbackItem = {
  severity: FeedbackSeverity.Warn,
  message: 'fixture',
};

async function removeOwnedDiagnosticDirectory(
  directory: string | undefined,
  parent: string,
): Promise<void> {
  if (!directory) return;
  if (
    dirname(directory) !== parent ||
    !basename(directory).startsWith('.tmp-ai-processor-diagnostics-')
  ) {
    throw new Error('Refusing cleanup outside the owned temporary directory');
  }
  await fs.rm(directory, { recursive: true, force: true });
}
describe('claim and paid request persistence gates (no database)', () => {
  afterEach(() => jest.restoreAllMocks());
  it('passes only the problem item to the result transaction for a mixed response', async () => {
    const h = await harness();
    const info = {
      severity: FeedbackSeverity.Info,
      message: '空列表有独立返回分支。',
    };
    const warning = {
      ...feedbackItem,
      message: '变量名未体现用途。',
      tags: ['naming'],
    };
    const fetch = mockModelHttp([{ ...info, tags: ['edge-cases'] }, warning]);
    try {
      expect(await h.processor.processOnce(1)).toMatchObject({ succeeded: 1 });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(h.feedback.insertMany).toHaveBeenCalledTimes(1);
      const scope = {
        source: FeedbackSource.AI,
        submissionId: h.job.submissionId,
      };
      expect(h.feedback.insertMany).toHaveBeenCalledWith(
        [{ ...scope, ...warning }],
        expect.objectContaining({ session: h.session }),
      );
    } finally {
      await h.module.close();
    }
  });

  it.each([
    ['description', { description: ' ' }],
    [
      'reference paths',
      {
        aiContextRefs: [
          {
            archivePath: 'fixture/teacher.zip',
            entryPaths: ['rules.md', 'rules.md'],
          },
        ],
      },
    ],
  ])(
    'ends a claimed Job with invalid %s before reading references or assigning a provider',
    async (_field, malformedSnapshot) => {
      const h = await harness();
      const classroomTasks = h.module.get<{ findById: jest.Mock }>(
        getModelToken(ClassroomTask.name),
      );
      classroomTasks.findById.mockReturnValueOnce(
        query({
          taskId: h.job.taskId,
          taskSnapshot: {
            title: 'unit',
            description: 'published description',
            knowledgeModule: 'unit',
            ...malformedSnapshot,
          },
        }),
      );
      const readContext = jest
        .spyOn(h.module.get(AiContextReaderService), 'read')
        .mockResolvedValue([]);
      const fetch = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected fetch'));
      try {
        await expect(h.processor.processOnce(1)).resolves.toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 1,
        });
        expect(readContext).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(h.jobModel.updateOne).not.toHaveBeenCalled();
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
        expect(h.jobModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject(
          runningAt(h.job, 1),
        );
        expect(h.jobModel.findOneAndUpdate.mock.calls[1][1]).toMatchObject({
          $inc: { __v: 1 },
          $set: {
            status: 'DEAD',
            failureCode: 'INTERNAL_ERROR',
            lockedAt: null,
            lockOwner: null,
          },
        });
      } finally {
        await h.module.close();
      }
    },
  );

  it('preserves explicit null in historical terminal Job ledgers without defaulting malformed records', async () => {
    const model = new Mongoose().model(AiFeedbackJob.name, AiFeedbackJobSchema);
    const fields = {
      status: 'SUCCEEDED',
      submissionId: new Types.ObjectId(),
      classroomTaskId: new Types.ObjectId(),
      studentId: new Types.ObjectId(),
      taskId: new Types.ObjectId(),
      attempts: 0,
      maxAttempts: 3,
    };
    const historical = new model({
      ...fields,
      budgetVersion: null,
      requests: null,
    });
    await expect(historical.validate()).resolves.toBeUndefined();
    expect(historical.toObject()).toMatchObject({
      budgetVersion: null,
      requests: null,
    });
    const missing = new model(fields);
    expect(missing.budgetVersion).toBeUndefined();
    expect(missing.requests).toBeUndefined();
    await expect(missing.validate()).rejects.toThrow('Invalid AI Job ledger');
    const notAnArray = new model({ ...fields, budgetVersion: 1, requests: {} });
    await expect(notAnArray.validate()).rejects.toThrow();
  });

  it('enforces v1 counter and unique reservation boundaries in the Schema', async () => {
    const model = new Mongoose().model(AiFeedbackJob.name, AiFeedbackJobSchema);
    const request = {
      claimNo: 1,
      provider: 'bailian',
      model: 'unit-model',
      inputBytes: 10,
      maxOutputTokens: 10,
      reservedAt: new Date(),
      usage: null,
    };
    const fields = {
      status: 'FAILED',
      submissionId: new Types.ObjectId(),
      classroomTaskId: new Types.ObjectId(),
      studentId: new Types.ObjectId(),
      taskId: new Types.ObjectId(),
      budgetVersion: 1,
      attempts: 3,
      maxAttempts: 3,
      requests: [request, { ...request, claimNo: 3 }],
    };
    await expect(new model(fields).validate()).resolves.toBeUndefined();
    for (const [field, value] of [
      ['attempts', 4],
      ['maxAttempts', 4],
      ['requests', [request, { ...request }]],
      ['requests', [{ ...request, claimNo: 1.5 }]],
      ['requests', [{ ...request, claimNo: '1' }]],
    ] as const) {
      await expect(
        new model({ ...fields, [field]: value }).validate(),
      ).rejects.toThrow(field);
    }
  });
  it.each([
    { previous: 'bailian', reserveAt: 4, checkAt: 5 },
    { previous: 'stub', reserveAt: 5, checkAt: 6 },
  ] as const)(
    'checks a second claim after local throttling with previous provider $previous and no reported usage',
    async ({ previous, reserveAt, checkAt }) => {
      const h = await harness({ __v: 4, attempts: 2, provider: previous });
      const fetch = mockModelHttp([], 'missing');
      try {
        expect(await h.processor.processOnce(1)).toEqual({
          processed: 1,
          succeeded: 1,
          failed: 0,
          dead: 0,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        const checks = h.jobModel.exists.mock.calls;
        if (previous === 'bailian') {
          expect(checks[0]).toMatchObject([
            { ...runningAt(h.job, 4), provider: 'bailian' },
          ]);
          expect(h.jobModel.exists.mock.invocationCallOrder[0]).toBeLessThan(
            h.jobModel.updateOne.mock.invocationCallOrder[0],
          );
          expect(h.jobModel.updateOne).toHaveBeenCalledTimes(1);
        } else {
          expect(h.jobModel.updateOne.mock.calls[0]).toMatchObject([
            runningAt(h.job, 4),
            { $inc: { __v: 1 }, $set: { provider: 'bailian' } },
          ]);
          expect(h.jobModel.updateOne).toHaveBeenCalledTimes(2);
        }
        expect(h.jobModel.updateOne.mock.calls.at(-1)).toMatchObject([
          { ...runningAt(h.job, reserveAt), 'requests.claimNo': { $ne: 2 } },
          {
            $inc: { __v: 1 },
            $push: { requests: { claimNo: 2, usage: null } },
          },
        ]);
        expect(checks.slice(-2)).toMatchObject([
          [
            {
              ...runningAt(h.job, checkAt),
              requests: {
                $elemMatch: { claimNo: 2, usage: { $type: 'null' } },
              },
            },
          ],
          [runningAt(h.job, checkAt)],
        ]);
        expect(h.transactionJob.updateOne.mock.calls).toMatchObject([
          [
            runningAt(h.job, checkAt),
            { $inc: { __v: 1 }, $set: { status: 'SUCCEEDED' } },
            { session: h.session },
          ],
        ]);
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
      } finally {
        await h.module.close();
      }
    },
  );

  it.each([
    { stage: 'same provider', writes: 0, calls: 0, version: 4 },
    { stage: 'null usage', writes: 1, calls: 1, version: 5 },
    { stage: 'reported usage', writes: 2, calls: 1, version: 5 },
  ])(
    'stops at a rejected $stage guard and does not count a stale failure',
    async ({ stage, writes, calls, version }) => {
      const h = await harness({ __v: 4, attempts: 2, provider: 'bailian' });
      const fetch = mockModelHttp(
        [feedbackItem],
        stage === 'null usage' ? 'missing' : 'reported',
      );
      h.jobModel.findOneAndUpdate.mockReturnValueOnce(query(null));
      if (stage === 'same provider')
        h.jobModel.exists.mockResolvedValueOnce(null);
      else if (stage === 'null usage') {
        h.jobModel.exists
          .mockResolvedValueOnce({ _id: h.job._id })
          .mockResolvedValueOnce(null);
      } else {
        h.jobModel.updateOne
          .mockReturnValueOnce(query(matched))
          .mockReturnValueOnce(query(missed));
      }
      try {
        expect(await h.processor.processOnce(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 0,
        });
        expect(fetch).toHaveBeenCalledTimes(calls);
        expect(h.jobModel.updateOne).toHaveBeenCalledTimes(writes);
        expect(h.jobModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject(
          runningAt(h.job, version),
        );
        expect(h.transactionConnection.startSession).not.toHaveBeenCalled();
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
        expect(h.release).toHaveBeenCalledTimes(calls);
      } finally {
        await h.module.close();
      }
    },
  );

  it('refuses a further step or failure write when the claim exhausted the safe version range', async () => {
    const h = await harness({ __v: Number.MAX_SAFE_INTEGER, attempts: 1 });
    const fetch = mockModelHttp([]);
    try {
      await expect(h.processor.processOnce(1)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(h.jobModel.updateOne).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(h.transactionConnection.startSession).not.toHaveBeenCalled();
    } finally {
      await h.module.close();
    }
  });

  it.each(['unmatched', 'database failure'])(
    'blocks fetch when reservation is %s and never schedules a paid replay',
    async (mode) => {
      const h = await harness();
      const fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected fetch'));
      h.jobModel.updateOne.mockReturnValueOnce(query(matched));
      const reserve = query(missed);
      if (mode === 'database failure') {
        reserve.exec.mockRejectedValue(new mongo.MongoNetworkError('timeout'));
        h.jobModel.exists.mockReturnValueOnce(query(null));
      }
      h.jobModel.updateOne.mockReturnValueOnce(reserve);
      try {
        expect(await h.processor.processOnce(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 1,
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(h.jobModel.updateOne).toHaveBeenCalledTimes(2);
        expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
        expect(h.jobModel.exists).toHaveBeenCalledTimes(
          mode === 'database failure' ? 1 : 0,
        );
        const claim = h.jobModel.findOneAndUpdate.mock.calls[0];
        const requiredConditions: unknown = expect.arrayContaining([
          { $eq: ['$budgetVersion', 1] },
          { $in: ['$status', ['PENDING', 'FAILED']] },
          { $eq: ['$maxAttempts', 3] },
          { $in: ['$attempts', [0, 1, 2]] },
        ]);
        expect(claim[0]).toMatchObject({
          budgetVersion: 1,
          status: { $in: ['PENDING', 'FAILED'] },
          $expr: { $and: requiredConditions },
        });
        expect(claim[1]).toMatchObject({
          $inc: { attempts: 1, __v: 1 },
          $set: { status: 'RUNNING' },
        });
        expect(claim[2]).toMatchObject({
          returnDocument: 'after',
          sort: { createdAt: 1 },
        });
        const final = h.jobModel.findOneAndUpdate.mock.calls[1];
        expect(final[0]).toMatchObject(runningAt(h.job, 2));
        expect(final[1]).toMatchObject({
          $set: {
            status: 'DEAD',
            failureCode: 'INTERNAL_ERROR',
            notBefore: null,
          },
        });
        expect(final[1].$inc).toEqual({ __v: 1 });
      } finally {
        await h.module.close();
      }
    },
  );
  it.each(['usage', 'feedback'])(
    'does not retry HTTP when %s persistence fails after a response',
    async (stage) => {
      const h = await harness();
      const fetchMock = mockModelHttp([feedbackItem]);
      if (stage === 'usage') {
        h.jobModel.updateOne
          .mockReturnValueOnce(query(matched))
          .mockReturnValueOnce(query(matched));
        const failure = query(null);
        failure.exec.mockRejectedValue(new mongo.MongoNetworkError('timeout'));
        h.jobModel.updateOne.mockReturnValueOnce(failure);
        h.jobModel.exists.mockReturnValueOnce(query(null));
      } else
        h.feedback.insertMany.mockRejectedValue(
          new mongo.MongoServerError({
            code: 11000,
            errmsg: 'synthetic unexpected duplicate during feedback insertion',
          }),
        );
      try {
        expect(await h.processor.processOnce(1)).toMatchObject({
          dead: 1,
          failed: 0,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(h.jobModel.updateOne).toHaveBeenCalledTimes(3);
        expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
        expect(h.jobModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject(
          runningAt(h.job, stage === 'feedback' ? 4 : 3),
        );
        expect(h.jobModel.findOneAndUpdate.mock.calls[1][1]).toMatchObject({
          $inc: { __v: 1 },
          $set: { failureCode: 'INTERNAL_ERROR', status: 'DEAD' },
        });
        expect(h.session.abortTransaction).toHaveBeenCalledTimes(
          stage === 'feedback' ? 1 : 0,
        );
        expect(h.session.commitTransaction).not.toHaveBeenCalled();
      } finally {
        await h.module.close();
      }
    },
  );
  it('consumes the claim but reserves no request when locally rate limited', async () => {
    const h = await harness();
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected fetch'));
    h.guards.tryConsume.mockReturnValue(false);
    try {
      expect(await h.processor.processOnce(1)).toMatchObject({ failed: 1 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(h.jobModel.updateOne).toHaveBeenCalledTimes(1);
      expect(h.jobModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject(
        runningAt(h.job, 2),
      );
      expect(h.jobModel.findOneAndUpdate.mock.calls[1][1]).toMatchObject({
        $inc: { __v: 1 },
        $set: { status: 'FAILED', failureCode: 'RATE_LIMITED' },
      });
    } finally {
      await h.module.close();
    }
  });
  it('rejects oversized material as DEAD even when the local limiter would reject', async () => {
    const h = await harness();
    h.config.set('AI_FEEDBACK_MAX_INPUT_BYTES', 16384);
    h.guards.tryConsume.mockReturnValue(false);
    const classroomModel = h.module.get<{ findById: jest.Mock }>(
      getModelToken(ClassroomTask.name),
    );
    classroomModel.findById.mockReturnValue(
      query({
        taskId: h.job.taskId,
        taskSnapshot: {
          title: 'unit',
          description: '中'.repeat(20000),
          knowledgeModule: 'unit module',
        },
      }),
    );
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected fetch'));
    try {
      expect(await h.processor.processOnce(1)).toMatchObject({
        dead: 1,
        failed: 0,
      });
      expect(h.guards.tryConsume).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(h.jobModel.findOneAndUpdate.mock.calls[1][1]).toMatchObject({
        $set: { failureCode: 'INPUT_BUDGET_EXCEEDED' },
      });
    } finally {
      await h.module.close();
    }
  });
});

describe('lost claim-step receipts (no database)', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    { stage: 'provider', writes: 1, version: 2, calls: 0 },
    { stage: 'reservation', writes: 2, version: 3, calls: 0 },
    { stage: 'usage', writes: 3, version: 4, calls: 1 },
  ])(
    'uses exact $stage evidence only to close the failed claim, never to resume processing',
    async ({ stage, writes, version, calls }) => {
      const h = await harness();
      const fetch = mockModelHttp([feedbackItem]);
      for (let i = 1; i < writes; ++i)
        h.jobModel.updateOne.mockReturnValueOnce(query(matched));
      const lost = query(null);
      lost.exec.mockRejectedValue(new mongo.MongoNetworkError('reply lost'));
      h.jobModel.updateOne.mockReturnValueOnce(lost);
      const proof = query({ _id: h.job._id });
      h.jobModel.exists.mockReturnValueOnce(proof);
      try {
        expect(await h.processor.processOnce(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 1,
        });
        const expectProof = (facts: Record<string, unknown>) =>
          expect(h.jobModel.exists.mock.calls).toMatchObject([
            [{ ...runningAt(h.job, version), ...facts }],
          ]);
        if (stage === 'provider') {
          expectProof({ provider: 'bailian' });
        } else if (stage === 'reservation') {
          const inputBytes: unknown = expect.any(Number);
          const reservedAt: unknown = expect.any(Date);
          expectProof({
            requests: {
              $elemMatch: {
                claimNo: 1,
                provider: 'bailian',
                model: 'qwen-plus',
                maxOutputTokens: 2048,
                inputBytes,
                reservedAt,
                usage: { $type: 'null' },
              },
            },
          });
        } else {
          expectProof({
            requests: {
              $elemMatch: {
                claimNo: 1,
                usage: {
                  promptTokens: 10,
                  completionTokens: 2,
                  totalTokens: 12,
                  inputTextTokens: null,
                  cachedInputTokens: null,
                  outputTextTokens: null,
                  reasoningTokens: null,
                },
              },
            },
          });
        }
        expect(proof.read).toHaveBeenCalledWith('primary');
        expect(proof.readConcern).toHaveBeenCalledWith('majority');
        expect(proof.setOptions).toHaveBeenCalledTimes(1);
        expect(proof.exec).toHaveBeenCalledTimes(1);
        expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
        expect(h.jobModel.findOneAndUpdate.mock.calls[1]).toMatchObject([
          runningAt(h.job, version),
          {
            $inc: { __v: 1 },
            $set: { status: 'DEAD', failureCode: 'INTERNAL_ERROR' },
          },
        ]);
        expect(h.jobModel.updateOne).toHaveBeenCalledTimes(writes);
        expect(fetch).toHaveBeenCalledTimes(calls);
        expect(h.transactionConnection.startSession).not.toHaveBeenCalled();
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
        expect(h.release).toHaveBeenCalledTimes(stage === 'provider' ? 0 : 1);
      } finally {
        await h.module.close();
      }
    },
  );

  it.each(['read fails', 'conditional close misses'])(
    'propagates an unconfirmed reservation without sending a request when the %s',
    async (mode) => {
      const h = await harness();
      const fetch = mockModelHttp([]);
      const reserve = query(null);
      reserve.exec.mockRejectedValue(new mongo.MongoNetworkError('reply lost'));
      h.jobModel.updateOne
        .mockReturnValueOnce(query(matched))
        .mockReturnValueOnce(reserve);
      const proof = query(null);
      if (mode === 'read fails')
        proof.exec.mockRejectedValue(
          new mongo.MongoNetworkError('read failed'),
        );
      h.jobModel.exists.mockReturnValueOnce(proof);
      h.jobModel.findOneAndUpdate.mockReturnValueOnce(query(null));
      try {
        await expect(h.processor.processOnce(1)).rejects.toThrow(
          'Job write unconfirmed',
        );
        expect(h.jobModel.exists).toHaveBeenCalledTimes(1);
        expect(h.jobModel.updateOne).toHaveBeenCalledTimes(2);
        expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(
          mode === 'read fails' ? 1 : 2,
        );
        if (mode === 'conditional close misses')
          expect(h.jobModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject(
            runningAt(h.job, 2),
          );
        expect(h.release).toHaveBeenCalledTimes(1);
        expect(h.transactionConnection.startSession).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        await h.module.close();
      }
    },
  );
});

describe('claim-scoped result commit (no database)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('skips feedback and terminal counts when the final claim update matches no Job', async () => {
    const h = await harness();
    const fetch = mockModelHttp([feedbackItem]);
    h.transactionJob.updateOne.mockReturnValue(query(missed));

    try {
      expect(await h.processor.processOnce(1)).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 0,
        dead: 0,
      });
      expect(h.transactionJob.updateOne.mock.calls).toMatchObject([
        [
          runningAt(h.job, 4),
          { $inc: { __v: 1 }, $set: { status: 'SUCCEEDED' } },
          { session: h.session },
        ],
      ]);
      expect(h.feedback.find).not.toHaveBeenCalled();
      expect(h.feedback.insertMany).not.toHaveBeenCalled();
      expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(h.release).toHaveBeenCalledTimes(1);
    } finally {
      await h.module.close();
    }
  });

  it.each([
    {
      status: 'FAILED',
      error: new AiFeedbackProviderError('TIMEOUT', true, 'synthetic timeout'),
    },
    { status: 'DEAD', error: new Error('synthetic terminal error') },
  ])(
    'does not count an unmatched $status transition',
    async ({ status, error }) => {
      const h = await harness();
      const analyze = jest
        .spyOn(h.provider, 'analyzeSubmission')
        .mockRejectedValue(error);
      h.jobModel.findOneAndUpdate.mockReturnValueOnce(query(null));

      try {
        expect(await h.processor.processOnce(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 0,
        });
        expect(h.jobModel.findOneAndUpdate.mock.calls[1]).toMatchObject([
          runningAt(h.job, 2),
          { $inc: { __v: 1 }, $set: { status } },
        ]);
        expect(h.transactionConnection.startSession).not.toHaveBeenCalled();
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
        expect(analyze).toHaveBeenCalledTimes(1);
        expect(h.release).toHaveBeenCalledTimes(1);
      } finally {
        await h.module.close();
      }
    },
  );

  it('retries a transient result write on the same session without replaying provider, budget, or usage', async () => {
    const h = await harness();
    const fetch = mockModelHttp([feedbackItem]);
    const compact = jest.spyOn(compactor, 'compactAiFeedbackItems');
    const conflict = new mongo.MongoServerError({
      code: 112,
      errmsg: 'synthetic write conflict',
    });
    conflict.addErrorLabel(mongo.MongoErrorLabel.TransientTransactionError);
    h.feedback.insertMany.mockRejectedValueOnce(conflict);
    const existingFeedback = query([]);
    h.feedback.find.mockReturnValue(existingFeedback);

    try {
      expect(await h.processor.processOnce(1)).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(compact).toHaveBeenCalledTimes(1);
      expect(h.jobModel.updateOne).toHaveBeenCalledTimes(3);
      expect(h.jobModel.updateOne.mock.calls[0]).toMatchObject([
        runningAt(h.job, 1),
        { $inc: { __v: 1 }, $set: { provider: 'bailian' } },
      ]);
      expect(h.jobModel.updateOne.mock.calls[1]).toMatchObject([
        { ...runningAt(h.job, 2), 'requests.claimNo': { $ne: 1 } },
        {
          $inc: { __v: 1 },
          $push: { requests: { claimNo: 1, usage: null } },
        },
      ]);
      expect(h.jobModel.updateOne.mock.calls[2]).toMatchObject([
        {
          ...runningAt(h.job, 3),
          requests: { $elemMatch: { claimNo: 1, usage: { $type: 'null' } } },
        },
        {
          $inc: { __v: 1 },
          $set: { 'requests.$.usage': { totalTokens: 12 } },
        },
      ]);
      expect(h.jobModel.exists.mock.calls).toMatchObject([
        [runningAt(h.job, 4)],
      ]);
      expect(h.transactionConnection.startSession).toHaveBeenCalledTimes(1);
      expect(h.session.startTransaction).toHaveBeenCalledTimes(2);
      expect(h.session.abortTransaction).toHaveBeenCalledTimes(1);
      expect(h.session.commitTransaction).toHaveBeenCalledTimes(1);
      expect(h.session.endSession).toHaveBeenCalledTimes(1);
      expect(h.transactionJob.updateOne).toHaveBeenCalledTimes(2);
      for (const call of h.transactionJob.updateOne.mock.calls) {
        expect(call).toMatchObject([
          runningAt(h.job, 4),
          { $inc: { __v: 1 }, $set: { status: 'SUCCEEDED' } },
          { session: h.session },
        ]);
      }
      expect(h.feedback.find).toHaveBeenCalledTimes(2);
      expect(existingFeedback.session.mock.calls).toEqual([
        [h.session],
        [h.session],
      ]);
      expect(h.feedback.insertMany).toHaveBeenCalledTimes(2);
      expect(h.feedback.insertMany).toHaveBeenLastCalledWith(
        [
          expect.objectContaining({
            ...feedbackItem,
            submissionId: h.job.submissionId,
            source: FeedbackSource.AI,
          }),
        ],
        expect.objectContaining({ session: h.session }),
      );
      expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(h.release).toHaveBeenCalledTimes(1);
    } finally {
      await h.module.close();
    }
  });

  it.each([true, false])(
    'requires same-claim success evidence after two inconclusive commit replies (proof=%s)',
    async (committed) => {
      const h = await harness();
      const fetch = mockModelHttp([feedbackItem]);
      const uncertain = new mongo.MongoServerError({
        errmsg: 'synthetic unknown commit result',
      });
      uncertain.addErrorLabel(
        mongo.MongoErrorLabel.UnknownTransactionCommitResult,
      );
      let committedJob: { _id: Types.ObjectId } | null = null;
      h.session.commitTransaction
        .mockImplementationOnce(() => {
          if (committed) committedJob = { _id: h.job._id };
          return Promise.reject(uncertain);
        })
        .mockRejectedValueOnce(uncertain);
      const proof = query(null);
      proof.exec.mockImplementation(() => Promise.resolve(committedJob));
      h.jobModel.exists
        .mockResolvedValueOnce({ _id: h.job._id })
        .mockReturnValueOnce(proof);

      try {
        const processing = h.processor.processOnce(1);
        if (committed) {
          await expect(processing).resolves.toEqual({
            processed: 1,
            succeeded: 1,
            failed: 0,
            dead: 0,
          });
        } else {
          await expect(processing).rejects.toThrow(
            UnconfirmedClassroomTaskCommitError,
          );
        }
        expect(h.jobModel.exists).toHaveBeenLastCalledWith({
          _id: h.job._id,
          attempts: h.job.attempts,
          status: 'SUCCEEDED',
          $expr: { $eq: ['$__v', 5] },
        });
        expect(proof.read).toHaveBeenCalledWith('primary');
        expect(proof.readConcern).toHaveBeenCalledWith('majority');
        expect(proof.exec).toHaveBeenCalledTimes(1);
        expect(h.transactionConnection.startSession).toHaveBeenCalledTimes(1);
        expect(h.session.startTransaction).toHaveBeenCalledTimes(1);
        expect(h.session.commitTransaction).toHaveBeenCalledTimes(2);
        expect(h.session.abortTransaction).not.toHaveBeenCalled();
        expect(h.session.endSession).toHaveBeenCalledTimes(1);
        expect(h.transactionJob.updateOne).toHaveBeenCalledTimes(1);
        expect(h.feedback.insertMany).toHaveBeenCalledTimes(1);
        expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(h.release).toHaveBeenCalledTimes(1);
      } finally {
        await h.module.close();
      }
    },
  );
});

describe('shutdown of shared AI feedback processing (no database)', () => {
  afterEach(() => jest.restoreAllMocks());

  function held<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  it('does not issue a second claim after shutdown while an empty claim is pending', async () => {
    const h = await harness();
    const pendingClaim = held<null>();
    const claim = query(null);
    claim.exec.mockReturnValueOnce(pendingClaim.promise);
    h.jobModel.findOneAndUpdate.mockReset().mockReturnValueOnce(claim);
    const batch = h.processor.processOnce(2);
    try {
      expect(claim.exec).toHaveBeenCalledTimes(1);
      const shutdown = h.processor.stopAndDrain();
      const closed = jest.fn();
      void shutdown.then(closed);
      await expect(h.processor.processOnce(2)).resolves.toEqual({
        processed: 0,
        succeeded: 0,
        failed: 0,
        dead: 0,
      });
      expect(closed).not.toHaveBeenCalled();
      pendingClaim.resolve(null);
      await expect(batch).resolves.toEqual({
        processed: 0,
        succeeded: 0,
        failed: 0,
        dead: 0,
      });
      await shutdown;
      expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(h.session.startTransaction).not.toHaveBeenCalled();
    } finally {
      pendingClaim.resolve(null);
      await Promise.allSettled([batch, h.processor.stopAndDrain()]);
      await h.module.close();
    }
  });

  it('finishes a claim issued before shutdown even when the Job returns afterward', async () => {
    const h = await harness();
    const claimIssued = held<void>();
    const pendingClaim = held<typeof h.job | null>();
    const claim = query(null);
    claim.exec.mockImplementationOnce(() => {
      claimIssued.resolve();
      return pendingClaim.promise;
    });
    h.jobModel.findOneAndUpdate.mockReset().mockReturnValueOnce(claim);
    const model = mockModelHttp([]);
    const batch = h.processor.processOnce(2);

    try {
      await claimIssued.promise;
      const shutdown = h.processor.stopAndDrain();
      pendingClaim.resolve(h.job);
      await expect(batch).resolves.toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
      await shutdown;
      expect(model).toHaveBeenCalledTimes(1);
      expect(h.session.commitTransaction).toHaveBeenCalledTimes(1);
      expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    } finally {
      pendingClaim.resolve(null);
      await Promise.allSettled([batch, h.processor.stopAndDrain()]);
      await h.module.close();
    }
  });

  it('waits for all admitted manual batches despite one rejection, and shares the shutdown promise', async () => {
    const h = await harness();
    const pendingClaim = held<null>();
    const failedClaim = query(null);
    failedClaim.exec.mockReturnValueOnce(pendingClaim.promise);
    h.jobModel.findOneAndUpdate
      .mockReset()
      .mockReturnValueOnce(query(h.job))
      .mockReturnValueOnce(failedClaim);
    const modelEntered = held<void>();
    const releaseModel = held<AiFeedbackItem[]>();
    const analyze = jest
      .spyOn(h.provider, 'analyzeSubmission')
      .mockImplementation(() => {
        modelEntered.resolve();
        return releaseModel.promise;
      });
    const first = h.processor.processOnce(2);
    const second = h.processor.processOnce(2);
    const failure = expect(second).rejects.toThrow('synthetic claim failure');

    try {
      await modelEntered.promise;
      const shutdown = h.processor.stopAndDrain();
      expect(h.processor.stopAndDrain()).toBe(shutdown);
      const closed = jest.fn();
      void shutdown.then(closed);
      pendingClaim.reject(new Error('synthetic claim failure'));
      await failure;
      expect(closed).not.toHaveBeenCalled();

      releaseModel.resolve([]);
      await expect(first).resolves.toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
      await shutdown;
      expect(closed).toHaveBeenCalledTimes(1);
      expect(analyze).toHaveBeenCalledTimes(1);
      expect(h.jobModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
    } finally {
      pendingClaim.resolve(null);
      releaseModel.resolve([]);
      await Promise.allSettled([first, second, h.processor.stopAndDrain()]);
      await h.module.close();
    }
  });
});

describe('claim-local pre-persistence compaction diagnostics (no database)', () => {
  const temporaryParent = resolve(
    __dirname,
    '../../../../../..',
    '.local/deliverables',
  );

  afterEach(() => jest.restoreAllMocks());

  it('correlates real request, response and compaction files for a full fake-fetch result', async () => {
    const h = await harness();
    let ownedDirectory: string | undefined;
    try {
      await fs.mkdir(temporaryParent, { recursive: true });
      const directory = await fs.mkdtemp(
        resolve(temporaryParent, '.tmp-ai-processor-diagnostics-'),
      );
      ownedDirectory = directory;
      const dumper = new AiFeedbackRequestBodyDumper(
        { log: jest.fn(), warn: jest.fn() },
        directory,
      );
      Object.defineProperty(h.provider, 'requestBodyDumper', { value: dumper });
      const createHandle = jest.spyOn(dumper, 'createHandle');
      h.config.set('NODE_ENV', 'development');
      h.config.set('AI_FEEDBACK_DUMP_REQUEST_BODY', true);
      const rawResponse = JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                items: [
                  {
                    severity: 'INFO',
                    message: '有证据的肯定。',
                    tags: ['style'],
                  },
                  {
                    severity: 'ERROR',
                    message: '第 12 行缺少分号',
                    suggestion: '在 `foo()` 后补齐分号。',
                  },
                  {
                    severity: 'ERROR',
                    message: '第 26 行缺少分号',
                    suggestion: '在 `Foo()` 后补齐分号。',
                  },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
      const fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(rawResponse));
      expect(await h.processor.processOnce(1)).toMatchObject({ succeeded: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(createHandle).toHaveBeenCalledTimes(1);
      const createdHandle = createHandle.mock.results[0];
      if (!createdHandle || createdHandle.type !== 'return') {
        throw new Error('Expected one returned diagnostic handle');
      }
      const handle = createdHandle.value;
      expect(
        await fs.readFile(resolve(directory, handle.requestFileName), 'utf8'),
      ).toBe(fetchMock.mock.calls[0][1]?.body);
      const response: unknown = JSON.parse(
        await fs.readFile(
          resolve(directory, 'diagnostics', `${handle.traceId}.response.json`),
          'utf8',
        ),
      );
      const compaction: unknown = JSON.parse(
        await fs.readFile(
          resolve(
            directory,
            'diagnostics',
            `${handle.traceId}.compaction.json`,
          ),
          'utf8',
        ),
      );
      for (const record of [response, compaction]) {
        expect(record).toMatchObject({
          traceId: handle.traceId,
          submissionId: h.job.submissionId.toString(),
          requestFileName: handle.requestFileName,
          requestSaved: true,
        });
      }
      expect(response).toMatchObject({
        rawResponseBody: rawResponse,
        reachedStage: 'items_normalized',
      });
      expect(compaction).toMatchObject({
        jobId: h.job._id.toString(),
        claimNo: 1,
        resultMeaning: 'pre_persistence_candidates',
        compactionReached: true,
        compactorInput: [
          { severity: 'INFO', message: '有证据的肯定。' },
          { message: '第 12 行缺少分号' },
          { message: '第 26 行缺少分号' },
        ],
        compactorOutput: [
          {
            message: '第 12 行缺少分号',
            suggestion: '在 `foo()` 后补齐分号。',
          },
          {
            message: '第 26 行缺少分号',
            suggestion: '在 `Foo()` 后补齐分号。',
          },
        ],
        reason: null,
      });
      expect(h.feedback.insertMany).toHaveBeenCalledTimes(1);
      expect(h.release).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await h.module.close();
      } finally {
        await removeOwnedDiagnosticDirectory(ownedDirectory, temporaryParent);
      }
    }
  });

  it('captures independent snapshots before persistence can mutate the candidates', async () => {
    const h = await harness();
    const diagnostic = diagnosticFor(h.job.submissionId.toString());
    const items: AiFeedbackItem[] = [
      {
        severity: FeedbackSeverity.Error,
        message: '第 12 行缺少分号',
        suggestion: '在 `foo()` 后补齐分号。',
      },
      {
        severity: FeedbackSeverity.Error,
        message: '第 26 行缺少分号',
        suggestion: '在 `Foo()` 后补齐分号。',
      },
    ];
    const originalItems = structuredClone(items);
    jest
      .spyOn(h.provider, 'analyzeSubmission')
      .mockImplementation(async (_context, execution) => {
        await execution.onDiagnosticHandle?.(diagnostic.handle);
        return items;
      });
    h.feedback.insertMany.mockImplementation((documents: AiFeedbackItem[]) => {
      items[0].message = 'synthetic mutation after compaction';
      documents[0].message = 'synthetic persistence mutation';
      return Promise.resolve([]);
    });

    try {
      expect(await h.processor.processOnce(1)).toMatchObject({ succeeded: 1 });
      expect(diagnostic.saveCompaction).toHaveBeenCalledTimes(1);
      expect(diagnostic.saveCompaction).toHaveBeenCalledWith({
        jobId: h.job._id.toString(),
        claimNo: 1,
        compactionReached: true,
        compactorInput: originalItems,
        compactorOutput: originalItems,
        reason: null,
        captureFailed: false,
      });
      expect(h.release).toHaveBeenCalledTimes(1);
    } finally {
      await h.module.close();
    }
  });

  it.each(['provider', 'claim', 'compactor'] as const)(
    'records an unreached output when %s fails without changing the business failure',
    async (stage) => {
      const h = await harness();
      const diagnostic = diagnosticFor(h.job.submissionId.toString());
      const items: AiFeedbackItem[] = [
        {
          severity: FeedbackSeverity.Warn,
          message: '合成问题',
        },
      ];
      jest
        .spyOn(h.provider, 'analyzeSubmission')
        .mockImplementation(async (_context, execution) => {
          await execution.onDiagnosticHandle?.(diagnostic.handle);
          if (stage === 'provider') {
            throw new AiFeedbackProviderError(
              'TIMEOUT',
              true,
              'synthetic timeout',
            );
          }
          return items;
        });
      if (stage === 'claim') {
        h.jobModel.exists.mockResolvedValue(null);
        h.jobModel.findOneAndUpdate.mockReturnValueOnce(query(null));
      }
      if (stage === 'compactor') {
        jest
          .spyOn(compactor, 'compactAiFeedbackItems')
          .mockImplementation(() => {
            throw new Error('synthetic compactor failure');
          });
      }

      try {
        expect(await h.processor.processOnce(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: stage === 'provider' ? 1 : 0,
          dead: stage === 'compactor' ? 1 : 0,
        });
        expect(diagnostic.saveCompaction).toHaveBeenCalledWith({
          jobId: h.job._id.toString(),
          claimNo: 1,
          compactionReached: stage === 'compactor',
          compactorInput: stage === 'compactor' ? items : null,
          compactorOutput: null,
          reason:
            stage === 'provider'
              ? 'PROVIDER_NOT_COMPLETED'
              : stage === 'claim'
                ? 'CLAIM_NOT_VALIDATED'
                : 'COMPACTION_NOT_COMPLETED',
          captureFailed: false,
        });
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
        expect(h.release).toHaveBeenCalledTimes(1);
        expect(h.jobModel.findOneAndUpdate.mock.calls[1][1]).toMatchObject({
          $set: {
            failureCode:
              stage === 'provider' ? 'UPSTREAM_UNAVAILABLE' : 'INTERNAL_ERROR',
          },
        });
      } finally {
        await h.module.close();
      }
    },
  );

  it('awaits the diagnostic for a legitimate empty result before releasing the guard', async () => {
    const h = await harness();
    const diagnostic = diagnosticFor(h.job.submissionId.toString());
    let finishSave: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const saveFinished = new Promise<void>((resolveSaved) => {
      finishSave = resolveSaved;
    });
    const saveStarted = new Promise<void>((resolveStarted) => {
      markStarted = resolveStarted;
    });
    diagnostic.saveCompaction.mockImplementation(async () => {
      markStarted();
      await saveFinished;
    });
    const analyze = jest
      .spyOn(h.provider, 'analyzeSubmission')
      .mockImplementation(async (_context, execution) => {
        await execution.onDiagnosticHandle?.(diagnostic.handle);
        return [];
      });
    const processing = h.processor.processOnce(1);
    try {
      await Promise.race([
        saveStarted,
        processing.then((result) => {
          throw new Error(
            `Processor completed before compaction diagnostics: ${JSON.stringify(result)}`,
          );
        }),
      ]);
      expect(diagnostic.saveCompaction).toHaveBeenCalledWith(
        expect.objectContaining({
          compactionReached: true,
          compactorInput: [],
          compactorOutput: [],
          reason: null,
        }),
      );
      expect(h.feedback.insertMany).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
      finishSave();
      expect(await processing).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        dead: 0,
      });
      expect(h.transactionJob.updateOne).toHaveBeenCalledWith(
        runningAt(h.job, 2),
        {
          $inc: { __v: 1 },
          $set: {
            status: 'SUCCEEDED',
            lockedAt: null,
            lockOwner: null,
            notBefore: null,
            lastError: null,
            failureCode: null,
          },
        },
        expect.objectContaining({ session: h.session }),
      );
      expect(h.feedback.find).not.toHaveBeenCalled();
      expect(h.feedback.insertMany).not.toHaveBeenCalled();
      expect(h.session.commitTransaction).toHaveBeenCalledTimes(1);
      expect(analyze).toHaveBeenCalledTimes(1);
      expect(h.release).toHaveBeenCalledTimes(1);
    } finally {
      finishSave();
      try {
        await processing;
      } finally {
        await h.module.close();
      }
    }
  });

  it('marks a failed input snapshot without changing compaction or persistence', async () => {
    const h = await harness();
    const diagnostic = diagnosticFor(h.job.submissionId.toString());
    const items: AiFeedbackItem[] = [
      {
        severity: FeedbackSeverity.Info,
        message: '有具体依据的肯定',
      },
    ];
    jest
      .spyOn(h.provider, 'analyzeSubmission')
      .mockImplementation(async (_context, execution) => {
        await execution.onDiagnosticHandle?.(diagnostic.handle);
        return items;
      });
    jest.spyOn(globalThis, 'structuredClone').mockImplementationOnce(() => {
      throw new Error('synthetic clone failure');
    });
    try {
      expect(await h.processor.processOnce(1)).toMatchObject({ succeeded: 1 });
      expect(diagnostic.saveCompaction).toHaveBeenCalledWith(
        expect.objectContaining({
          compactionReached: true,
          compactorInput: null,
          compactorOutput: [expect.objectContaining(items[0])],
          reason: null,
          captureFailed: true,
        }),
      );
      expect(h.feedback.insertMany).toHaveBeenCalledTimes(1);
      expect(h.release).toHaveBeenCalledTimes(1);
    } finally {
      await h.module.close();
    }
  });

  it.each([false, true])(
    'isolates compaction write and logging failures when providerFailed=%s',
    async (providerFailed) => {
      const h = await harness();
      let ownedDirectory: string | undefined;
      try {
        await fs.mkdir(temporaryParent, { recursive: true });
        const directory = await fs.mkdtemp(
          resolve(temporaryParent, '.tmp-ai-processor-diagnostics-'),
        );
        ownedDirectory = directory;
        const warn = jest.fn(() => {
          throw new Error('synthetic diagnostic logger failure');
        });
        const dumper = new AiFeedbackRequestBodyDumper(
          { log: jest.fn(), warn },
          directory,
        );
        const handle = dumper.createHandle(h.job.submissionId.toString());
        const diagnosticFile = resolve(
          directory,
          'diagnostics',
          `${handle.traceId}.compaction.json`,
        );
        const writeFile = fs.writeFile;
        jest
          .spyOn(fs, 'writeFile')
          .mockImplementation((file, data, options) => {
            if (file === diagnosticFile) {
              return Promise.reject(
                new Error('private synthetic diagnostic error'),
              );
            }
            return writeFile(file, data, options);
          });
        const analyze = jest
          .spyOn(h.provider, 'analyzeSubmission')
          .mockImplementation(async (_context, execution) => {
            await execution.onDiagnosticHandle?.(handle);
            if (providerFailed) {
              throw new AiFeedbackProviderError(
                'TIMEOUT',
                true,
                'synthetic timeout',
              );
            }
            return [];
          });
        expect(await h.processor.processOnce(1)).toMatchObject(
          providerFailed ? { failed: 1, dead: 0 } : { succeeded: 1, dead: 0 },
        );
        expect(warn).toHaveBeenCalledWith(
          `AI feedback compaction diagnostics retention failed: submissionId=${handle.submissionId}`,
        );
        if (providerFailed) {
          expect(h.jobModel.findOneAndUpdate.mock.calls[1][1]).toMatchObject({
            $set: {
              status: 'FAILED',
              lastError: 'AI_FEEDBACK: TIMEOUT',
              failureCode: 'UPSTREAM_UNAVAILABLE',
              lockedAt: null,
              lockOwner: null,
            },
          });
        }
        expect(analyze).toHaveBeenCalledTimes(1);
        expect(h.release).toHaveBeenCalledTimes(1);
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
      } finally {
        try {
          await h.module.close();
        } finally {
          await removeOwnedDiagnosticDirectory(ownedDirectory, temporaryParent);
        }
      }
    },
  );
});

describe('reference failures are terminal before every provider, including stub', () => {
  afterEach(() => jest.restoreAllMocks());
  it.each(['AI_CONTEXT_UNAVAILABLE', 'AI_CONTEXT_LIMIT_EXCEEDED'] as const)(
    'terminates %s without request reservation or feedback',
    async (code) => {
      const h = await harness();
      const stub = new DefaultStubAiFeedbackProvider();
      const provider = h.module.get<BailianFeedbackProvider>(
        AI_FEEDBACK_PROVIDER_TOKEN,
      );
      const analyze = jest
        .spyOn(provider, 'analyzeSubmission')
        .mockImplementation((context) => stub.analyzeSubmission(context));
      h.config.set('AI_FEEDBACK_PROVIDER', 'stub');
      jest
        .spyOn(h.module.get(AiContextReaderService), 'read')
        .mockRejectedValue(new AiContextError(code, '安全原因', 1, 2));
      const fetch = jest.spyOn(globalThis, 'fetch');
      try {
        expect(await h.processor.processOnce(1)).toEqual({
          processed: 1,
          succeeded: 0,
          failed: 0,
          dead: 1,
        });
        expect(analyze).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(h.jobModel.updateOne).not.toHaveBeenCalled();
        expect(h.feedback.insertMany).not.toHaveBeenCalled();
        expect(h.jobModel.findOneAndUpdate.mock.calls[1][1]).toMatchObject({
          $set: {
            status: 'DEAD',
            failureCode: code,
            lastError: 'AI_FEEDBACK: ' + code,
            notBefore: null,
            lockedAt: null,
            lockOwner: null,
          },
        });
      } finally {
        await h.module.close();
      }
    },
  );
});

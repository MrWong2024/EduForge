import { AiContextReaderService } from '../../ai-context/ai-context-reader.service';
import { AiContextError } from '../../ai-context/ai-context.types';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  type Connection,
  Model,
  type QueryFilter,
  Types,
  type UpdateQuery,
  type UpdateResult,
} from 'mongoose';
import { Feedback, FeedbackSource } from '../../schemas/feedback.schema';
import { Submission } from '../../schemas/submission.schema';
import {
  requireSubmissionAttemptNo,
  requireSubmissionText,
  submissionTextProjection,
} from '../../submission-persisted-fields';
import { ClassroomTask } from '../../../classrooms/classroom-tasks/schemas/classroom-task.schema';
import {
  classroomTaskSnapshotProjection,
  requireProjectedClassroomTaskSnapshot,
  type TaskSnapshot,
} from '../../../classrooms/classroom-tasks/classroom-task-content';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../schemas/ai-feedback-job.schema';
import { AI_FEEDBACK_PROVIDER_TOKEN } from '../interfaces/ai-feedback-provider.interface';
import type {
  AiFeedbackCompactionDiagnostic,
  AiFeedbackDiagnosticHandle,
  AiFeedbackExecution,
  AiFeedbackItem,
  AiFeedbackProvider,
} from '../interfaces/ai-feedback-provider.interface';
import { AiFeedbackProviderError } from '../interfaces/ai-feedback-provider.error';
import { AI_FEEDBACK_ERROR_CODES } from '../interfaces/ai-feedback-provider.error-codes';
import { AI_JOB_MAX_ATTEMPTS } from '../lib/ai-job-persistence';
import { AiFeedbackGuardsService } from './ai-feedback-guards.service';
import {
  nextRecordVersion,
  recordVersionFilter,
  requirePersistedRecordVersion,
} from '../../../../common/persistence/record-version';
import { WithId } from '../../../../common/types/with-id.type';
import { WithTimestamps } from '../../../../common/types/with-timestamps.type';
import { AiSubmissionAnalysisContext } from '../interfaces/ai-submission-analysis-context.interface';
import { AiReviewFailureCode } from '../lib/ai-review-summary';
import { compactAiFeedbackItems } from '../lib/feedback-item-compactor';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomTaskTransaction,
  UnconfirmedClassroomTaskCommitError,
  type ClassroomTaskTransaction,
} from '../../../../lib/classroom-task-transaction';
import { withMongoOperationDeadline } from '../../../../lib/mongo-operation-deadline';

type AiFeedbackJobWithMeta = AiFeedbackJob & WithId & WithTimestamps;
type ClaimedJob = AiFeedbackJobWithMeta & { __v: number };
class UnconfirmedJobWriteError extends Error {}
class MissingJobReceiptError extends Error {}
type ProcessResult = {
  processed: number;
  succeeded: number;
  failed: number;
  dead: number;
};
type SubmissionAnalysisSource = Pick<
  Submission,
  'taskId' | 'classroomTaskId' | 'attemptNo' | 'content' | 'meta'
> &
  WithId;
type ClassroomTaskAnalysisSource = Pick<ClassroomTask, 'taskId'> & {
  taskSnapshot?: unknown;
};
class AiFeedbackEligibilityError extends Error {}
type TaskAnalysisSource = Pick<
  TaskSnapshot,
  'title' | 'description' | 'rubric'
>;
type FeedbackIdentity = Pick<Feedback, 'severity' | 'message'>;
const feedbackIdentity = ({ severity, message }: FeedbackIdentity) =>
  JSON.stringify([severity, message]);
const claimableStatuses = [
  AiFeedbackJobStatus.Pending,
  AiFeedbackJobStatus.Failed,
];
const isWorkerNumeric = (field: string) => ({
  $in: [{ $type: field }, ['int', 'long', 'double']],
});
// Guard arithmetic inside $cond: other queue entries may not be numeric.
const incrementableVersion = {
  $cond: [
    isWorkerNumeric('$__v'),
    {
      $and: [
        { $gte: ['$__v', 0] },
        { $lt: ['$__v', Number.MAX_SAFE_INTEGER] },
        { $eq: ['$__v', { $trunc: '$__v' }] },
      ],
    },
    false,
  ],
};
const currentLedger = [
  isWorkerNumeric('$budgetVersion'),
  { $eq: ['$budgetVersion', 1] },
  { $isArray: '$requests' },
];
const currentAttemptBudget = [
  isWorkerNumeric('$maxAttempts'),
  { $eq: ['$maxAttempts', AI_JOB_MAX_ATTEMPTS] },
  isWorkerNumeric('$attempts'),
];

@Injectable()
export class AiFeedbackProcessor {
  private static readonly DEFAULT_BATCH_SIZE = 5;
  private static readonly LOCK_TTL_MS = 5 * 60 * 1000;
  private static readonly BASE_BACKOFF_MS = 30 * 1000;
  private static readonly MAX_BACKOFF_MS = 10 * 60 * 1000;
  private static readonly LOCK_OWNER_PREFIX = 'ai-feedback-processor';
  private readonly logger = new Logger(AiFeedbackProcessor.name);
  private readonly inFlight = new Set<Promise<ProcessResult>>();
  private shutdown?: Promise<void>;

  constructor(
    @InjectModel(AiFeedbackJob.name)
    private readonly aiFeedbackJobModel: Model<AiFeedbackJob>,
    @InjectModel(Submission.name)
    private readonly submissionModel: Model<Submission>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Feedback.name)
    private readonly feedbackModel: Model<Feedback>,
    @Inject(AI_FEEDBACK_PROVIDER_TOKEN)
    private readonly aiFeedbackProvider: AiFeedbackProvider,
    private readonly aiFeedbackGuards: AiFeedbackGuardsService,
    private readonly configService: ConfigService,
    private readonly aiContextReader: AiContextReaderService,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly transactionConnection: Connection,
  ) {}

  async processOnce(batchSize = AiFeedbackProcessor.DEFAULT_BATCH_SIZE) {
    const results: ProcessResult = {
      processed: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
    };
    if (this.shutdown) return results;

    const batch = this.processBatch(batchSize, results);
    this.inFlight.add(batch);
    try {
      return await batch;
    } finally {
      this.inFlight.delete(batch);
    }
  }

  stopAndDrain(): Promise<void> {
    this.shutdown ??= Promise.allSettled(this.inFlight).then(() => undefined);
    return this.shutdown;
  }

  private async processBatch(batchSize: number, results: ProcessResult) {
    for (let index = 0; index < batchSize && !this.shutdown; index += 1) {
      const job = await this.claimNextJob();
      if (!job) {
        break;
      }
      results.processed += 1;

      try {
        const submission = await this.submissionModel
          .findById(job.submissionId)
          .select({
            _id: 1,
            taskId: 1,
            classroomTaskId: 1,
            attemptNo: 1,
            meta: 1,
            ...submissionTextProjection,
          })
          .lean<SubmissionAnalysisSource>()
          .exec();
        if (!submission) {
          throw new Error('Submission not found');
        }
        const classroomTaskObjectId = submission.classroomTaskId;
        if (
          !(classroomTaskObjectId instanceof Types.ObjectId) ||
          !(job.classroomTaskId instanceof Types.ObjectId) ||
          !classroomTaskObjectId.equals(job.classroomTaskId)
        ) {
          throw new AiFeedbackEligibilityError(
            'AI_ELIGIBILITY: CLASSROOM_TASK_ASSOCIATION_INVALID',
          );
        }
        const classroomTask = await this.classroomTaskModel
          .findById(classroomTaskObjectId)
          .select({ taskId: 1, taskSnapshot: classroomTaskSnapshotProjection })
          .lean<ClassroomTaskAnalysisSource>()
          .exec();
        if (
          !classroomTask ||
          !(classroomTask.taskId instanceof Types.ObjectId) ||
          !classroomTask.taskId.equals(submission.taskId)
        ) {
          throw new AiFeedbackEligibilityError(
            'AI_ELIGIBILITY: CLASSROOM_TASK_ASSOCIATION_INVALID',
          );
        }
        const taskSnapshot = requireProjectedClassroomTaskSnapshot(
          classroomTask.taskSnapshot,
        );
        const classroomTaskId = classroomTaskObjectId.toHexString();
        const analysisContext = this.buildAnalysisContext(
          submission,
          taskSnapshot,
          classroomTaskId,
        );
        analysisContext.referenceFiles = await this.aiContextReader.read(
          taskSnapshot.aiContextRefs,
        );
        const provider =
          this.configService.get<string>('AI_FEEDBACK_PROVIDER') === 'bailian'
            ? 'bailian'
            : 'stub';
        if (job.provider === provider) {
          await this.requireCurrentClaim(job, { provider });
        } else {
          await this.writeClaimStep(
            job,
            this.claimFilter(job),
            { $set: { provider } },
            { provider },
          );
        }
        // Oversized complete input is terminal, including when locally throttled.
        this.aiFeedbackProvider.assertInputEligible?.(analysisContext);
        if (!this.aiFeedbackGuards.tryConsume(classroomTaskId)) {
          this.logger.debug(
            `AI feedback rate-limited locally: jobId=${job._id.toString()}, submissionId=${job.submissionId.toString()}, classroomTaskId=${classroomTaskId}, code=${AI_FEEDBACK_ERROR_CODES.RATE_LIMIT_LOCAL}`,
          );
          throw new AiFeedbackProviderError(
            AI_FEEDBACK_ERROR_CODES.RATE_LIMIT_LOCAL,
            true,
            'AI_FEEDBACK_PROVIDER: RATE_LIMIT_LOCAL',
          );
        }
        const release = await this.aiFeedbackGuards.acquire();
        let items: AiFeedbackItem[] = [];
        let diagnosticHandle: AiFeedbackDiagnosticHandle | undefined;
        let compactionDiagnostic: AiFeedbackCompactionDiagnostic | undefined;
        try {
          items = await this.aiFeedbackProvider.analyzeSubmission(
            analysisContext,
            this.executionFor(job, (handle) => {
              try {
                const record: AiFeedbackCompactionDiagnostic = {
                  jobId: job._id.toString(),
                  claimNo: job.attempts,
                  compactionReached: false,
                  compactorInput: null,
                  compactorOutput: null,
                  reason: 'PROVIDER_NOT_COMPLETED',
                  captureFailed: false,
                };
                diagnosticHandle = handle;
                compactionDiagnostic = record;
              } catch {
                this.warnCompactionDiagnostic(job, 'INITIALIZATION_FAILED');
              }
            }),
          );
          if (compactionDiagnostic)
            compactionDiagnostic.reason = 'CLAIM_NOT_VALIDATED';
          await this.requireCurrentClaim(job);
          if (compactionDiagnostic) {
            compactionDiagnostic.reason = 'COMPACTION_NOT_COMPLETED';
            compactionDiagnostic.compactorInput = this.snapshotCompactionItems(
              items,
              compactionDiagnostic,
              job,
              'INPUT_CLONE_FAILED',
            );
          }
          if (compactionDiagnostic)
            compactionDiagnostic.compactionReached = true;
          const compactedItems = compactAiFeedbackItems(items, {
            maxItems: this.configService.get<number>('AI_FEEDBACK_MAX_ITEMS'),
          });
          if (compactionDiagnostic) {
            compactionDiagnostic.reason = null;
            compactionDiagnostic.compactorOutput = this.snapshotCompactionItems(
              compactedItems,
              compactionDiagnostic,
              job,
              'OUTPUT_CLONE_FAILED',
            );
          }
          if (compactedItems.length !== items.length) {
            this.logger.debug(
              `AI feedback compacted before persistence: jobId=${job._id.toString()}, submissionId=${job.submissionId.toString()}, originalItems=${items.length}, compactedItems=${compactedItems.length}`,
            );
          }
          if (await this.commitResult(job, compactedItems)) {
            results.succeeded += 1;
          }
        } finally {
          try {
            if (diagnosticHandle && compactionDiagnostic) {
              await diagnosticHandle.saveCompaction(compactionDiagnostic);
            }
          } finally {
            release();
          }
        }
      } catch (error) {
        if (
          error instanceof UnconfirmedClassroomTaskCommitError ||
          error instanceof UnconfirmedJobWriteError
        )
          throw error;
        const handled = await this.handleJobFailure(job, error);
        if (!handled && error instanceof MissingJobReceiptError)
          throw new UnconfirmedJobWriteError('Job write unconfirmed', {
            cause: error,
          });
        if (handled === AiFeedbackJobStatus.Dead) {
          results.dead += 1;
        } else if (handled === AiFeedbackJobStatus.Failed) {
          results.failed += 1;
        }
      }
    }

    return results;
  }

  private buildAnalysisContext(
    submission: SubmissionAnalysisSource,
    task: TaskAnalysisSource,
    classroomTaskId: string,
  ): AiSubmissionAnalysisContext {
    return {
      submissionId: submission._id.toString(),
      classroomTaskId,
      attemptNo: requireSubmissionAttemptNo(submission.attemptNo),
      language: requireSubmissionText(
        submission.content?.language,
        'content.language',
      ),
      codeText: requireSubmissionText(
        submission.content?.codeText,
        'content.codeText',
      ),
      submissionNote: submission.content?.submissionNote ?? '',
      aiUsageDeclaration: submission.meta?.aiUsageDeclaration,
      taskId: submission.taskId.toString(),
      taskTitle: task.title,
      taskDescription: task.description,
      taskRubric: task.rubric,
    };
  }

  private async claimNextJob(): Promise<ClaimedJob | null> {
    const now = new Date();
    const lockExpiredAt = new Date(
      now.getTime() - AiFeedbackProcessor.LOCK_TTL_MS,
    );
    const lockOwner = `${AiFeedbackProcessor.LOCK_OWNER_PREFIX}:${process.pid}`;

    const job = await this.aiFeedbackJobModel
      .findOneAndUpdate(
        {
          budgetVersion: 1,
          status: { $in: claimableStatuses },
          $expr: {
            $and: [
              ...currentLedger,
              ...currentAttemptBudget,
              incrementableVersion,
              { $in: ['$status', claimableStatuses] },
              { $in: ['$attempts', [0, 1, 2]] },
            ],
          },
          $and: [
            {
              $or: [
                { notBefore: { $lte: now } },
                { notBefore: null },
                { notBefore: { $exists: false } },
              ],
            },
            {
              $or: [
                { lockedAt: { $exists: false } },
                { lockedAt: null },
                { lockedAt: { $lte: lockExpiredAt } },
              ],
            },
          ],
        },
        {
          $inc: { attempts: 1, __v: 1 },
          $set: {
            status: AiFeedbackJobStatus.Running,
            lockedAt: now,
            lockOwner,
          },
        },
        {
          returnDocument: 'after',
          sort: { createdAt: 1 },
        },
      )
      .lean<AiFeedbackJobWithMeta & { __v?: unknown }>()
      .exec();
    return job && { ...job, __v: requirePersistedRecordVersion(job.__v) };
  }

  private async commitResult(
    job: ClaimedJob,
    items: AiFeedbackItem[],
  ): Promise<boolean> {
    // The callback can run again after rollback. Keep its input version fixed.
    const successVersion = nextRecordVersion(job.__v);
    try {
      return await runClassroomTaskTransaction(
        this.transactionConnection,
        async (transaction) => {
          const result = await transaction
            .model(this.aiFeedbackJobModel)
            .updateOne(
              this.claimFilter(job),
              {
                $inc: { __v: 1 },
                $set: {
                  status: AiFeedbackJobStatus.Succeeded,
                  lockedAt: null,
                  lockOwner: null,
                  notBefore: null,
                  lastError: null,
                  failureCode: null,
                },
              },
              { session: transaction.session, ...transaction.readOptions() },
            )
            .exec();
          if (result.matchedCount !== 1) return false;

          await this.persistFeedback(job, items, transaction);
          return true;
        },
        { distinguishUnconfirmedCommit: true },
      );
    } catch (error) {
      if (!(error instanceof UnconfirmedClassroomTaskCommitError)) throw error;

      // Durable success at the same attempt confirms this claim. RUNNING does
      // not establish that the commit was rolled back.
      const confirmed = await this.confirmJobWrite({
        _id: job._id,
        attempts: job.attempts,
        status: AiFeedbackJobStatus.Succeeded,
        ...recordVersionFilter(successVersion),
      }).catch(() => null);
      if (confirmed) return true;
      throw error;
    }
  }

  private async persistFeedback(
    job: AiFeedbackJobWithMeta,
    items: AiFeedbackItem[],
    transaction: ClassroomTaskTransaction,
  ) {
    if (items.length === 0) {
      return;
    }

    const scope = { submissionId: job.submissionId, source: FeedbackSource.AI };
    const feedbackModel = transaction.model(this.feedbackModel);
    const existing = await feedbackModel
      .find({
        ...scope,
        $or: items.map(({ severity, message }) => ({ severity, message })),
      })
      .select('severity message')
      .session(transaction.session)
      .read('primary')
      .setOptions(transaction.readOptions())
      .lean<FeedbackIdentity[]>()
      .exec();
    const known = new Set(existing.map(feedbackIdentity));
    const missing = items.filter((item) => {
      const key = feedbackIdentity(item);
      if (known.has(key)) return false;
      known.add(key);
      return true;
    });
    if (missing.length === 0) return;

    transaction.remainingMs();
    const docs = missing.map((item) => ({
      ...scope,
      severity: item.severity,
      message: item.message,
      suggestion: item.suggestion,
      tags: item.tags,
      scoreHint: item.scoreHint,
    }));

    await feedbackModel.insertMany(docs, { session: transaction.session });
  }

  private claimFilter(job: ClaimedJob, ...guards: Record<string, unknown>[]) {
    return {
      _id: job._id,
      status: AiFeedbackJobStatus.Running,
      attempts: job.attempts,
      lockOwner: job.lockOwner,
      $and: [recordVersionFilter(job.__v)],
      $expr: {
        $and: [
          ...currentLedger,
          ...currentAttemptBudget,
          { $eq: ['$status', AiFeedbackJobStatus.Running] },
          { $eq: ['$attempts', job.attempts] },
          { $eq: ['$lockOwner', job.lockOwner] },
          ...guards,
        ],
      },
    };
  }

  private async requireCurrentClaim(
    job: ClaimedJob,
    condition: QueryFilter<AiFeedbackJob> = {},
  ) {
    const filter = { ...this.claimFilter(job), ...condition };
    if (!(await this.aiFeedbackJobModel.exists(filter)))
      throw new Error('Claim no longer current');
  }

  private confirmJobWrite(filter: QueryFilter<AiFeedbackJob>) {
    return withMongoOperationDeadline(3000, (deadline) =>
      this.aiFeedbackJobModel
        .exists(filter)
        .read('primary')
        .readConcern('majority')
        .setOptions({
          signal: deadline.signal,
          maxTimeMS: deadline.remainingMs(),
        })
        .exec(),
    );
  }

  private async writeClaimStep(
    job: ClaimedJob,
    filter: QueryFilter<AiFeedbackJob>,
    update: UpdateQuery<AiFeedbackJob>,
    evidence: QueryFilter<AiFeedbackJob>,
    rejected = 'Claim no longer current',
  ) {
    const next = nextRecordVersion(job.__v);
    let result: UpdateResult;
    try {
      result = await this.aiFeedbackJobModel
        .updateOne(filter, { ...update, $inc: { __v: 1 } })
        .exec();
      if (!result.acknowledged) throw new Error('Missing Job write receipt');
    } catch (cause) {
      // Only finish the failed attempt. Never resume the provider after a lost
      // receipt, even if this exact step can be attributed to the claim.
      const applied = await this.confirmJobWrite({
        ...this.claimFilter({ ...job, __v: next }),
        ...evidence,
      }).catch(() => {
        throw new UnconfirmedJobWriteError('Job write unconfirmed', { cause });
      });
      // A negative read cannot rule out a late write. Only a successful
      // conditional close on the original version can settle that race.
      if (applied) job.__v = next;
      throw new MissingJobReceiptError('Job step failed', { cause });
    }
    if (result.matchedCount !== 1) throw new Error(rejected);
    job.__v = next;
  }

  private snapshotCompactionItems(
    items: AiFeedbackItem[],
    diagnostic: AiFeedbackCompactionDiagnostic,
    job: AiFeedbackJobWithMeta,
    reason: 'INPUT_CLONE_FAILED' | 'OUTPUT_CLONE_FAILED',
  ): AiFeedbackItem[] | null {
    try {
      return structuredClone(items);
    } catch {
      diagnostic.captureFailed = true;
      this.warnCompactionDiagnostic(job, reason);
      return null;
    }
  }

  private warnCompactionDiagnostic(
    job: AiFeedbackJobWithMeta,
    reason:
      'INITIALIZATION_FAILED' | 'INPUT_CLONE_FAILED' | 'OUTPUT_CLONE_FAILED',
  ): void {
    try {
      this.logger.warn(
        `AI feedback compaction diagnostic failed: jobId=${job._id.toString()}, submissionId=${job.submissionId.toString()}, reason=${reason}`,
      );
    } catch {
      // Diagnostic logging must not replace the business result or exception.
    }
  }

  private executionFor(
    job: ClaimedJob,
    onDiagnosticHandle?: AiFeedbackExecution['onDiagnosticHandle'],
  ): AiFeedbackExecution {
    return {
      onDiagnosticHandle,
      reserveRequest: async (request) => {
        const record = { ...request, claimNo: job.attempts, usage: null };
        await this.writeClaimStep(
          job,
          {
            ...this.claimFilter(job, {
              $cond: [
                { $isArray: '$requests' },
                { $lt: [{ $size: '$requests' }, AI_JOB_MAX_ATTEMPTS] },
                false,
              ],
            }),
            'requests.claimNo': { $ne: job.attempts },
          },
          { $push: { requests: record } },
          { requests: { $elemMatch: { ...record, usage: { $type: 'null' } } } },
          'Request reservation not persisted',
        );
      },
      reportUsage: async (usage) => {
        const claimNo = job.attempts;
        const pending = {
          requests: { $elemMatch: { claimNo, usage: { $type: 'null' } } },
        } as const;
        if (usage === null) return this.requireCurrentClaim(job, pending);
        await this.writeClaimStep(
          job,
          { ...this.claimFilter(job), ...pending },
          { $set: { 'requests.$.usage': usage } },
          { requests: { $elemMatch: { claimNo, usage } } },
          'Request usage not persisted',
        );
      },
    };
  }

  private async handleJobFailure(job: ClaimedJob, error: unknown) {
    const providerCode =
      error instanceof AiFeedbackProviderError ? error.code : null;
    const failureCode: AiReviewFailureCode =
      error instanceof AiContextError
        ? error.code
        : error instanceof AiFeedbackEligibilityError
          ? 'TASK_INELIGIBLE'
          : providerCode === 'INPUT_BUDGET_EXCEEDED'
            ? 'INPUT_BUDGET_EXCEEDED'
            : providerCode === 'OUTPUT_LIMIT_REACHED'
              ? 'OUTPUT_LIMIT_REACHED'
              : ['UNAUTHORIZED', 'MISSING_API_KEY', 'UPSTREAM_4XX'].includes(
                    providerCode ?? '',
                  )
                ? 'PROVIDER_CONFIGURATION'
                : ['RATE_LIMIT_UPSTREAM', 'RATE_LIMIT_LOCAL'].includes(
                      providerCode ?? '',
                    )
                  ? 'RATE_LIMITED'
                  : ['TIMEOUT', 'UPSTREAM_5XX'].includes(providerCode ?? '')
                    ? 'UPSTREAM_UNAVAILABLE'
                    : providerCode === 'BAD_RESPONSE'
                      ? 'INVALID_RESPONSE'
                      : 'INTERNAL_ERROR';
    if (error instanceof AiContextError) {
      this.logger.warn(
        `AI context rejected: jobId=${job._id.toString()}, submissionId=${job.submissionId.toString()}, code=${error.code}, reason=${error.message}`,
      );
    }
    const retryable =
      error instanceof AiFeedbackProviderError &&
      error.retryable &&
      [
        'RATE_LIMIT_UPSTREAM',
        'RATE_LIMIT_LOCAL',
        'UPSTREAM_5XX',
        'TIMEOUT',
      ].includes(error.code);
    const dead = !retryable || job.attempts >= job.maxAttempts;
    const status = dead ? AiFeedbackJobStatus.Dead : AiFeedbackJobStatus.Failed;
    const backoff = Math.min(
      AiFeedbackProcessor.MAX_BACKOFF_MS,
      AiFeedbackProcessor.BASE_BACKOFF_MS * Math.pow(2, job.attempts - 1),
    );
    nextRecordVersion(job.__v);
    const updated = await this.aiFeedbackJobModel
      .findOneAndUpdate(this.claimFilter(job), {
        $inc: { __v: 1 },
        $set: {
          status,
          notBefore: dead ? null : new Date(Date.now() + backoff),
          lockedAt: null,
          lockOwner: null,
          lastError: 'AI_FEEDBACK: ' + (providerCode ?? failureCode),
          failureCode,
        },
      })
      .exec();
    return updated ? status : null;
  }
}

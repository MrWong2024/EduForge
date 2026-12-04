import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import { requirePersistedField } from '../../../../common/persistence/require-persisted-field';
import {
  persistedDateIsValidExpression,
  requireValidPersistedDateAggregate,
} from '../../../../common/persistence/persisted-date';
import type { ClassroomReadSnapshot } from '../../../../lib/classroom-task-transaction';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../../../learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import {
  readAiJobErrorCode,
  requireAiJobAttempts,
  requireAiJobBudgetVersion,
  requireAiJobStatus,
} from '../../../learning-tasks/ai-feedback/lib/ai-job-persistence';
import {
  Feedback,
  FeedbackSource,
} from '../../../learning-tasks/schemas/feedback.schema';

type AiJobMetricsBucket = {
  _id: {
    classroomTaskId: Types.ObjectId;
    status: unknown;
    attempts?: unknown;
    budgetVersion?: unknown;
    lastErrorType: unknown;
    lastError?: unknown;
  };
  count: number;
};

type TopTagAgg = {
  tag: string;
  count: number;
};
type TopTagsAgg = {
  tags: TopTagAgg[];
  hasInvalidCreatedAt?: boolean;
};

type NormalizedJobStatus =
  'pending' | 'running' | 'succeeded' | 'failed' | 'dead';

type JobMetricSelection = { includeAvgAttempts?: boolean };

const STATUS_BUCKET: Record<AiFeedbackJobStatus, NormalizedJobStatus> = {
  [AiFeedbackJobStatus.Pending]: 'pending',
  [AiFeedbackJobStatus.Running]: 'running',
  [AiFeedbackJobStatus.Succeeded]: 'succeeded',
  [AiFeedbackJobStatus.Failed]: 'failed',
  [AiFeedbackJobStatus.Dead]: 'dead',
};

export type AiFeedbackAggregatedJobMetrics = {
  jobs: {
    total: number;
    pending: number;
    running: number;
    succeeded: number;
    failed: number;
    dead: number;
  };
  avgAttempts: number;
  errors: Array<{ code: string; count: number }>;
};

@Injectable()
export class AiFeedbackMetricsAggregator {
  constructor(
    @InjectModel(AiFeedbackJob.name)
    private readonly aiFeedbackJobModel: Model<AiFeedbackJob>,
    @InjectModel(Feedback.name)
    private readonly feedbackModel: Model<Feedback>,
  ) {}

  async aggregateJobsByClassroomTaskIds(
    classroomTaskIds: Types.ObjectId[],
    lowerBound: Date | null,
    timeField: 'createdAt' | 'updatedAt' = 'createdAt',
    snapshot?: ClassroomReadSnapshot,
    selection?: JobMetricSelection,
  ) {
    const grouped = await this.aggregateJobsGroupedByClassroomTaskIds(
      classroomTaskIds,
      lowerBound,
      timeField,
      undefined,
      snapshot,
      selection,
    );
    const jobs = this.createEmptyJobs();
    let weightedAttempts = 0;
    let totalForAttempts = 0;
    const errorCountMap = new Map<string, number>();

    for (const metrics of grouped.values()) {
      jobs.total += metrics.jobs.total;
      jobs.pending += metrics.jobs.pending;
      jobs.running += metrics.jobs.running;
      jobs.succeeded += metrics.jobs.succeeded;
      jobs.failed += metrics.jobs.failed;
      jobs.dead += metrics.jobs.dead;
      weightedAttempts += metrics.avgAttempts * metrics.jobs.total;
      totalForAttempts += metrics.jobs.total;

      for (const error of metrics.errors) {
        const count = errorCountMap.get(error.code) ?? 0;
        errorCountMap.set(error.code, count + error.count);
      }
    }

    const errors = this.toSortedErrors(errorCountMap);
    return {
      jobs,
      avgAttempts:
        totalForAttempts > 0 ? weightedAttempts / totalForAttempts : 0,
      errors,
    };
  }

  async aggregateJobsGroupedByClassroomTaskIds(
    classroomTaskIds: Types.ObjectId[],
    lowerBound: Date | null,
    timeField: 'createdAt' | 'updatedAt' = 'createdAt',
    topErrorsLimit?: number,
    snapshot?: ClassroomReadSnapshot,
    { includeAvgAttempts = false }: JobMetricSelection = {},
  ) {
    const result = new Map<string, AiFeedbackAggregatedJobMetrics>();
    if (classroomTaskIds.length === 0) {
      return result;
    }

    const uniqueTaskIds = Array.from(
      new Set(classroomTaskIds.map((id) => id.toString())),
    );
    for (const taskId of uniqueTaskIds) {
      result.set(taskId, this.createEmptyMetrics());
    }

    const match: Record<string, unknown> = {
      classroomTaskId: { $in: classroomTaskIds },
    };
    if (lowerBound) {
      match[timeField] = { $gte: lowerBound };
    }

    const pipeline: PipelineStage[] = [
      { $match: match },
      // Group exact persisted values so validation covers every contributing Job.
      {
        $group: {
          _id: {
            classroomTaskId: '$classroomTaskId',
            status: '$status',
            ...(includeAvgAttempts
              ? {
                  attempts: '$attempts',
                  attemptsType: { $type: '$attempts' },
                  budgetVersion: '$budgetVersion',
                  budgetVersionType: { $type: '$budgetVersion' },
                }
              : {}),
            lastError: '$lastError',
            lastErrorType: { $type: '$lastError' },
          },
          count: { $sum: 1 },
        },
      },
    ];

    const model = snapshot
      ? snapshot.model(this.aiFeedbackJobModel)
      : this.aiFeedbackJobModel;
    const aggregation = model.aggregate<AiJobMetricsBucket>(pipeline, {
      collation: { locale: 'simple' },
    });
    if (snapshot) {
      aggregation.session(snapshot.session).option(snapshot.readOptions());
    }
    const aggregated = await aggregation.exec();
    const taskAttemptTotals = new Map<string, number>();
    const taskErrorMap = new Map<string, Map<string, number>>();
    for (const { _id, count } of aggregated) {
      const taskId = _id.classroomTaskId.toString();
      const current = result.get(taskId) ?? this.createEmptyMetrics();
      const status = requireAiJobStatus(_id.status);
      const lastErrorType = requirePersistedField(
        'AiJob.lastError',
        _id.lastErrorType,
        (value): value is 'missing' | 'null' | 'string' =>
          value === 'missing' || value === 'null' || value === 'string',
      );
      const code = readAiJobErrorCode(
        lastErrorType === 'missing' ? undefined : _id.lastError,
        status,
      );
      current.jobs.total += count;
      current.jobs[STATUS_BUCKET[status]] += count;
      result.set(taskId, current);
      if (includeAvgAttempts) {
        const budgetVersion = requireAiJobBudgetVersion(
          status,
          _id.budgetVersion,
        );
        const attempts = requireAiJobAttempts(_id.attempts, budgetVersion);
        taskAttemptTotals.set(
          taskId,
          (taskAttemptTotals.get(taskId) ?? 0) + attempts * count,
        );
      }
      if (code) {
        const errors = taskErrorMap.get(taskId) ?? new Map<string, number>();
        errors.set(code, (errors.get(code) ?? 0) + count);
        taskErrorMap.set(taskId, errors);
      }
    }

    for (const [taskId, current] of result) {
      const attemptTotal = taskAttemptTotals.get(taskId);
      if (attemptTotal !== undefined) {
        current.avgAttempts = attemptTotal / current.jobs.total;
      }
      const codeCountMap = taskErrorMap.get(taskId);
      if (!codeCountMap) continue;
      const errors = this.toSortedErrors(codeCountMap);
      current.errors =
        typeof topErrorsLimit === 'number' && topErrorsLimit > 0
          ? errors.slice(0, topErrorsLimit)
          : errors;
    }

    return result;
  }

  async aggregateTopTagsByClassroomTaskIds(
    classroomTaskIds: Types.ObjectId[],
    lowerBound: Date | null,
    limit: number,
    snapshot?: ClassroomReadSnapshot,
  ) {
    if (classroomTaskIds.length === 0 || limit <= 0) {
      return [] as TopTagAgg[];
    }

    const topTagsMatch: Record<string, unknown> = {
      source: FeedbackSource.AI,
      tags: { $exists: true, $ne: [] },
    };
    if (lowerBound) {
      topTagsMatch.createdAt = { $gte: lowerBound };
    }
    const model = snapshot
      ? snapshot.model(this.feedbackModel)
      : this.feedbackModel;
    const aggregation = model.aggregate<TopTagsAgg>(
      [
        {
          $match: topTagsMatch,
        },
        {
          $lookup: {
            from: 'submissions',
            localField: 'submissionId',
            foreignField: '_id',
            pipeline: [
              { $match: { classroomTaskId: { $in: classroomTaskIds } } },
              { $project: { _id: 1 } },
            ],
            as: 'submission',
          },
        },
        { $match: { submission: { $ne: [] } } },
        { $unwind: '$tags' },
        {
          $group: {
            _id: '$tags',
            count: { $sum: 1 },
            ...(lowerBound && {
              hasInvalidCreatedAt: {
                $max: { $not: [persistedDateIsValidExpression('$createdAt')] },
              },
            }),
          },
        },
        {
          $group: {
            _id: null,
            tags: {
              $topN: {
                n: limit,
                sortBy: { count: -1, _id: 1 },
                output: { tag: '$_id', count: '$count' },
              },
            },
            ...(lowerBound && {
              hasInvalidCreatedAt: { $max: '$hasInvalidCreatedAt' },
            }),
          },
        },
      ],
      snapshot
        ? { session: snapshot.session, ...snapshot.readOptions() }
        : undefined,
    );
    const [row] = await aggregation.exec();
    if (!row) return [];
    if (lowerBound) {
      requireValidPersistedDateAggregate(
        'Feedback.createdAt',
        row.hasInvalidCreatedAt,
      );
    }
    return row.tags;
  }

  private createEmptyJobs() {
    return {
      total: 0,
      pending: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
    };
  }

  private createEmptyMetrics(): AiFeedbackAggregatedJobMetrics {
    return {
      jobs: this.createEmptyJobs(),
      avgAttempts: 0,
      errors: [],
    };
  }

  private toSortedErrors(errorCountMap: Map<string, number>) {
    return Array.from(errorCountMap.entries())
      .map(([code, count]) => ({ code, count }))
      .sort((left, right) =>
        left.count === right.count
          ? left.code.localeCompare(right.code)
          : right.count - left.count,
      );
  }
}

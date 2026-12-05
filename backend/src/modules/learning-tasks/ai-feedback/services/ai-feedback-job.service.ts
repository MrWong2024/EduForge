import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../schemas/ai-feedback-job.schema';
import { Submission } from '../../schemas/submission.schema';
import { AiFeedbackStatus } from '../interfaces/ai-feedback-status.enum';
import { AiReviewJob } from '../lib/ai-review-summary';
import {
  AI_JOB_MAX_ATTEMPTS,
  requireAiJobAttempts,
  requireAiJobBudgetVersion,
  requireAiJobLastError,
  requireAiJobMaxAttempts,
  requireAiJobStatus,
} from '../lib/ai-job-persistence';
import { WithId } from '../../../../common/types/with-id.type';
import { WithTimestamps } from '../../../../common/types/with-timestamps.type';
import type { ClassroomReadSnapshot } from '../../../../lib/classroom-task-transaction';
import type { MongoTransaction } from '../../../../lib/mongo-transaction';

export type AiFeedbackJobListItem = {
  id: string;
  submissionId: string;
  status: AiFeedbackJobStatus;
  attempts: number;
  maxAttempts: number;
  notBefore?: Date | null;
  lockedAt?: Date | null;
  lockOwner?: string | null;
  lastError?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
};

type AiFeedbackJobLean = AiFeedbackJob & WithId & WithTimestamps;
type AiFeedbackJobIdAndStatus = Pick<AiFeedbackJob, 'status'> & WithId;
export type AiFeedbackJobEnsureResult = {
  jobId: string;
  status: AiFeedbackJobStatus;
};

@Injectable()
export class AiFeedbackJobService {
  private static readonly DEFAULT_LIST_LIMIT = 20;
  private static readonly MAX_LIST_LIMIT = 100;

  constructor(
    @InjectModel(AiFeedbackJob.name)
    private readonly aiFeedbackJobModel: Model<AiFeedbackJob>,
  ) {}

  async ensureJobForSubmission(
    submission: Submission & { _id: Types.ObjectId },
  ): Promise<AiFeedbackJobEnsureResult> {
    const existing = await this.findJobBySubmissionId(submission._id);
    if (existing) {
      return existing;
    }

    try {
      const created = await this.aiFeedbackJobModel.create(
        this.toNewJobDocument(submission),
      );
      return {
        jobId: created._id.toString(),
        status: created.status,
      };
    } catch (error) {
      const mongoError = error as { code?: number };
      if (mongoError.code !== 11000) {
        throw error;
      }
      const duplicated = await this.findJobBySubmissionId(submission._id);
      if (duplicated) {
        return duplicated;
      }
      throw error;
    }
  }

  async getReviewJob(
    submissionId: Types.ObjectId,
    snapshot?: ClassroomReadSnapshot,
    readBudget?: Pick<MongoTransaction, 'readOptions'>,
  ) {
    const query = (
      snapshot?.model(this.aiFeedbackJobModel) ?? this.aiFeedbackJobModel
    )
      .findOne({ submissionId })
      .select(
        'status budgetVersion provider failureCode requests attempts maxAttempts notBefore',
      )
      .lean<AiReviewJob>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    } else if (readBudget) {
      query.read('primary').setOptions(readBudget.readOptions());
    }
    return query.exec();
  }

  async listJobs(params: { status?: AiFeedbackJobStatus; limit?: number }) {
    const rawLimit = params.limit ?? AiFeedbackJobService.DEFAULT_LIST_LIMIT;
    const limit = Math.max(
      1,
      Math.min(rawLimit, AiFeedbackJobService.MAX_LIST_LIMIT),
    );
    const filter: Record<string, unknown> = {};
    if (params.status) {
      filter.status = params.status;
    }

    const jobs = await this.aiFeedbackJobModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean<AiFeedbackJobLean[]>()
      .exec();

    return jobs.map((job): AiFeedbackJobListItem => {
      const status = requireAiJobStatus(job.status);
      const version = requireAiJobBudgetVersion(status, job.budgetVersion);
      return {
        id: job._id.toString(),
        submissionId: job.submissionId.toString(),
        status,
        attempts: requireAiJobAttempts(job.attempts, version),
        maxAttempts: requireAiJobMaxAttempts(job.maxAttempts, version),
        notBefore: job.notBefore ?? null,
        lockedAt: job.lockedAt ?? null,
        lockOwner: job.lockOwner ?? null,
        lastError: requireAiJobLastError(job.lastError, status),
        createdAt: job.createdAt ?? null,
        updatedAt: job.updatedAt ?? null,
      };
    });
  }

  async getStatusMapBySubmissionIds(
    ids: Types.ObjectId[],
    readPreference?: 'primary',
    snapshot?: ClassroomReadSnapshot,
  ): Promise<Map<string, AiFeedbackStatus>> {
    const statusMap = new Map<string, AiFeedbackStatus>();
    if (ids.length === 0) {
      return statusMap;
    }
    const model = snapshot
      ? snapshot.model(this.aiFeedbackJobModel)
      : this.aiFeedbackJobModel;
    const query = model
      .find({ submissionId: { $in: ids } })
      .select('submissionId status')
      .lean<Pick<AiFeedbackJob, 'submissionId' | 'status'>[]>();
    if (readPreference) query.read(readPreference);
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const jobs = await query.exec();

    for (const job of jobs) {
      statusMap.set(
        job.submissionId.toString(),
        this.mapAiFeedbackStatus(job.status),
      );
    }

    return statusMap;
  }

  private mapAiFeedbackStatus(status: AiFeedbackJobStatus) {
    return {
      [AiFeedbackJobStatus.Pending]: AiFeedbackStatus.Pending,
      [AiFeedbackJobStatus.Running]: AiFeedbackStatus.Running,
      [AiFeedbackJobStatus.Succeeded]: AiFeedbackStatus.Succeeded,
      [AiFeedbackJobStatus.Failed]: AiFeedbackStatus.Failed,
      [AiFeedbackJobStatus.Dead]: AiFeedbackStatus.Dead,
    }[requireAiJobStatus(status)];
  }

  async findJobBySubmissionId(
    submissionId: Types.ObjectId,
    snapshot?: ClassroomReadSnapshot,
  ): Promise<AiFeedbackJobEnsureResult | null> {
    const query = (
      snapshot?.model(this.aiFeedbackJobModel) ?? this.aiFeedbackJobModel
    )
      .findOne({ submissionId })
      .select('_id status')
      .lean<AiFeedbackJobIdAndStatus>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const existing = await query.exec();
    if (!existing) {
      return null;
    }
    return {
      jobId: existing._id.toString(),
      status: requireAiJobStatus(existing.status),
    };
  }

  private toNewJobDocument(submission: Submission & { _id: Types.ObjectId }) {
    return {
      budgetVersion: 1 as const,
      requests: [],
      submissionId: submission._id,
      taskId: submission.taskId,
      classroomTaskId: submission.classroomTaskId,
      studentId: submission.studentId,
      status: AiFeedbackJobStatus.Pending,
      attempts: 0,
      maxAttempts: AI_JOB_MAX_ATTEMPTS,
      notBefore: new Date(),
    };
  }
}

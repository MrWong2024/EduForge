import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Model, Types, type Connection } from 'mongoose';
import { WithId } from '../../../common/types/with-id.type';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
  type ClassroomReadSnapshot,
} from '../../../lib/classroom-task-transaction';
import { Course } from '../../courses/schemas/course.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../../learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import {
  requireAiJobAttempts,
  requireAiJobLedger,
  requireAiJobStatus,
} from '../../learning-tasks/ai-feedback/lib/ai-job-persistence';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../../learning-tasks/schemas/feedback.schema';
import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import { requireSubmissionSubmittedAt } from '../../learning-tasks/submission-first-facts';
import {
  projectSubmissionBsonString,
  requireSubmissionAttemptNo,
  requireSubmissionText,
} from '../../learning-tasks/submission-persisted-fields';
import {
  isSubmissionContentRevision,
  Submission,
} from '../../learning-tasks/schemas/submission.schema';
import { User } from '../../users/schemas/user.schema';
import {
  hasAnyRole,
  TEACHER_ROLES,
} from '../../users/schemas/user-roles.constants';
import { requireUserRoles } from '../../users/schemas/user-roles.persistence';
import { ClassroomTask } from '../classroom-tasks/schemas/classroom-task.schema';
import { requireClassroomTaskSnapshotTitle } from '../classroom-tasks/classroom-task-content';
import { requireClassroomTaskPublishedAt } from '../classroom-tasks/classroom-task-persisted-dates';
import {
  CLASSROOM_TASK_STATUS_ACTIVE,
  CLASSROOM_TASK_STATUS_CLOSED,
} from '../classroom-tasks/classroom-task-status.constants';
import {
  AI_LEARNING_ANALYTICS_WINDOWS,
  AiLearningAnalyticsWindow,
  QueryAiLearningAnalyticsDto,
  QueryAiLearningAnalyticsStudentsDto,
} from '../dto/query-ai-learning-analytics.dto';
import { EnrollmentService } from '../enrollments/services/enrollment.service';
import { Classroom } from '../schemas/classroom.schema';
import {
  AI_LEARNING_ANALYTICS_DISCLAIMER,
  AI_LEARNING_ANALYTICS_QUALITY_PROXY,
  AI_LEARNING_ANALYTICS_SAMPLE_UNIT,
  AI_LEARNING_ANALYTICS_SCOPE,
  AI_LEARNING_ANALYTICS_VERSION,
  AI_LEARNING_ANALYTICS_COMPARISON_WARNINGS,
} from '../types/ai-learning-analytics.types';
import type {
  AiLearningAnalyticsDetailedOutcome,
  AiLearningAnalyticsEngagementStatus,
  AiLearningAnalyticsGrowthTrend,
  AiLearningAnalyticsOutcome,
  AiLearningAnalyticsOverallOutcome,
  AiLearningAnalyticsComparisonWarning,
  AiLearningAnalyticsReview,
  AiLearningAnalyticsEvidenceSummary,
} from '../types/ai-learning-analytics.types';

export {
  AI_LEARNING_ANALYTICS_DETAILED_OUTCOMES,
  AI_LEARNING_ANALYTICS_DISCLAIMER,
  AI_LEARNING_ANALYTICS_ENGAGEMENT_STATUSES,
  AI_LEARNING_ANALYTICS_GROWTH_TRENDS,
  AI_LEARNING_ANALYTICS_OUTCOMES,
  AI_LEARNING_ANALYTICS_OVERALL_OUTCOMES,
  AI_LEARNING_ANALYTICS_QUALITY_PROXY,
  AI_LEARNING_ANALYTICS_SAMPLE_UNIT,
  AI_LEARNING_ANALYTICS_SCOPE,
  AI_LEARNING_ANALYTICS_VERSION,
} from '../types/ai-learning-analytics.types';
export type {
  AiLearningAnalyticsDetailedOutcome,
  AiLearningAnalyticsEngagementStatus,
  AiLearningAnalyticsGrowthTrend,
  AiLearningAnalyticsOutcome,
  AiLearningAnalyticsOverallOutcome,
} from '../types/ai-learning-analytics.types';

type ClassroomContextLean = Pick<Classroom, 'courseId' | 'name'> & WithId;
type CourseContextLean = Pick<Course, 'code' | 'name' | 'term'> & WithId;
type ClassroomTaskAnalyticsLean = Pick<
  ClassroomTask,
  'taskId' | 'publishedAt'
> &
  WithId & { taskSnapshot?: unknown };
type StudentPublicLean = Pick<User, 'name' | 'studentNo'> & WithId;
type RawAnalyticsSubmissionLean = Pick<
  Submission,
  'classroomTaskId' | 'studentId' | 'lastEditedAt'
> & {
  attemptNo?: unknown;
  content?: unknown;
  contentRevision?: unknown;
  submittedAt?: unknown;
} & WithId;
type AnalyticsSubmissionLean = Omit<
  RawAnalyticsSubmissionLean,
  'attemptNo' | 'contentRevision' | 'submittedAt'
> &
  Pick<Submission, 'attemptNo' | 'contentRevision' | 'submittedAt'>;
type AnalyticsJobLean = Pick<AiFeedbackJob, 'submissionId'> &
  WithId & {
    updatedAt?: Date;
    status?: unknown;
    provider?: unknown;
    budgetVersion?: unknown;
    attempts?: unknown;
    requests?: unknown;
  };
type AnalyticsJob = Omit<AnalyticsJobLean, 'status'> & {
  status: AiFeedbackJobStatus;
};
type AnalyticsFeedbackLean = Pick<
  Feedback,
  'submissionId' | 'source' | 'severity'
> &
  WithId;

type AnalyticsTask = {
  classroomTaskId: string;
  taskId: string;
  taskSnapshot?: unknown;
  publishedAt: Date;
};
type AnalyticsStudent = {
  studentId: string;
  studentName: string;
  studentNo: string | null;
};
type AnalyticsMethodology = {
  scope: typeof AI_LEARNING_ANALYTICS_SCOPE;
  version: typeof AI_LEARNING_ANALYTICS_VERSION;
  sampleUnit: typeof AI_LEARNING_ANALYTICS_SAMPLE_UNIT;
  qualityProxy: typeof AI_LEARNING_ANALYTICS_QUALITY_PROXY;
  disclaimer: string;
};
type AnalyticsContext = {
  classroomId: string;
  classroomName: string;
  courseId: string;
  courseName: string | null;
  courseCode: string | null;
  courseTerm: string | null;
  generatedAt: string;
  window: AiLearningAnalyticsWindow;
  effectiveTaskCount: number;
  excludedTaskIds: string[];
};

export type AiLearningAnalyticsStandardSample = {
  studentId: string;
  classroomTaskId: string;
  attemptsCount: number;
  aiRequested: boolean;
  aiDelivered: boolean;
  postFeedbackResubmitted: boolean;
  postFeedbackRevised: boolean;
  postFeedbackCodeChanged: boolean;
  qualityComparable: boolean;
  issueLoadBeforeHalfUnits: number | null;
  issueLoadAfterHalfUnits: number | null;
  issueLoadDeltaHalfUnits: number | null;
  detailedOutcome: AiLearningAnalyticsDetailedOutcome;
  outcome: AiLearningAnalyticsOutcome;
  baselineReview: AiLearningAnalyticsReview | null;
  comparisonReview: AiLearningAnalyticsReview | null;
  latestRevision: AiLearningAnalyticsReview | null;
  hasNewerUncomparedRevision: boolean | null;
  comparisonWarnings: AiLearningAnalyticsComparisonWarning[];
};

type SampleAggregate = {
  submittedCount: number;
  aiRequestedCount: number;
  aiDeliveredCount: number;
  postFeedbackResubmittedCount: number;
  postFeedbackRevisedCount: number;
  postFeedbackCodeChangedCount: number;
  qualityComparableCount: number;
  improvedCount: number;
  remainedCleanCount: number;
  unchangedWithIssuesCount: number;
  stableCount: number;
  regressedCount: number;
  averageIssueLoadBefore: number | null;
  averageIssueLoadAfter: number | null;
  averageIssueLoadDelta: number | null;
  evidenceSummary: AiLearningAnalyticsEvidenceSummary;
  issueLoadDeltaHalfUnitsTotal: number;
};

type BaseAnalyticsData = {
  context: AnalyticsContext;
  methodology: AnalyticsMethodology;
  tasks: AnalyticsTask[];
  activeStudentIds: string[];
};

const toValidTimestamp = (value: Date | undefined): number | null => {
  if (!(value instanceof Date)) {
    return null;
  }
  const timestamp = value.getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
};

export const normalizeAiLearningAnalyticsCode = (codeText: string) =>
  codeText.replace(/\r\n/g, '\n');

const analyticsCode = (content: unknown) => {
  const codeText =
    typeof content === 'object' &&
    content !== null &&
    !Array.isArray(content) &&
    'codeText' in content
      ? content.codeText
      : undefined;
  return normalizeAiLearningAnalyticsCode(
    requireSubmissionText(codeText, 'content.codeText'),
  );
};

const compareAnalyticsSubmissions = (
  left: AnalyticsSubmissionLean,
  right: AnalyticsSubmissionLean,
) => {
  if (left.attemptNo !== right.attemptNo) {
    return left.attemptNo - right.attemptNo;
  }
  const leftSubmittedAt = left.submittedAt.getTime();
  const rightSubmittedAt = right.submittedAt.getTime();
  if (leftSubmittedAt !== rightSubmittedAt) {
    return leftSubmittedAt - rightSubmittedAt;
  }
  return left._id.toString().localeCompare(right._id.toString());
};

const toIssueLoadHalfUnits = (feedbackItems: AnalyticsFeedbackLean[]) => {
  let halfUnits = 0;
  for (const feedback of feedbackItems) {
    if (feedback.source !== FeedbackSource.AI) {
      continue;
    }
    if (feedback.severity === FeedbackSeverity.Error) {
      halfUnits += 2;
    } else if (feedback.severity === FeedbackSeverity.Warn) {
      halfUnits += 1;
    }
  }
  return halfUnits;
};

const classifyAiLearningAnalyticsOutcome = (
  issueLoadBeforeHalfUnits: number,
  issueLoadAfterHalfUnits: number,
): {
  detailedOutcome: AiLearningAnalyticsDetailedOutcome;
  outcome: AiLearningAnalyticsOutcome;
} => {
  const issueLoadDeltaHalfUnits =
    issueLoadBeforeHalfUnits - issueLoadAfterHalfUnits;
  if (issueLoadDeltaHalfUnits > 0) {
    return { detailedOutcome: 'IMPROVED', outcome: 'IMPROVED' };
  }
  if (issueLoadDeltaHalfUnits < 0) {
    return { detailedOutcome: 'REGRESSED', outcome: 'REGRESSED' };
  }
  return issueLoadBeforeHalfUnits === 0
    ? { detailedOutcome: 'REMAINED_CLEAN', outcome: 'STABLE' }
    : { detailedOutcome: 'UNCHANGED_WITH_ISSUES', outcome: 'STABLE' };
};

export const deriveAiLearningAnalyticsOverallOutcome = (
  qualityComparableTasksCount: number,
  issueLoadDeltaHalfUnitsTotal: number,
): AiLearningAnalyticsOverallOutcome => {
  if (qualityComparableTasksCount === 0) {
    return 'INSUFFICIENT_DATA';
  }
  if (issueLoadDeltaHalfUnitsTotal > 0) {
    return 'IMPROVED_OVERALL';
  }
  return issueLoadDeltaHalfUnitsTotal < 0
    ? 'REGRESSED_OVERALL'
    : 'NO_NET_CHANGE';
};

export const mapAiLearningAnalyticsOverallOutcomeToGrowthTrend = (
  overallOutcome: AiLearningAnalyticsOverallOutcome,
): AiLearningAnalyticsGrowthTrend => {
  const mapping: Record<
    AiLearningAnalyticsOverallOutcome,
    AiLearningAnalyticsGrowthTrend
  > = {
    INSUFFICIENT_DATA: 'INSUFFICIENT_DATA',
    IMPROVED_OVERALL: 'IMPROVING',
    NO_NET_CHANGE: 'STABLE',
    REGRESSED_OVERALL: 'DECLINING',
  };
  return mapping[overallOutcome];
};

export const deriveAiLearningAnalyticsEngagementStatus = (metrics: {
  submittedTasksCount: number;
  aiRequestedTasksCount: number;
  aiDeliveredTasksCount: number;
  postFeedbackRevisedTasksCount: number;
  qualityComparableTasksCount: number;
}): AiLearningAnalyticsEngagementStatus => {
  if (metrics.submittedTasksCount === 0) {
    return 'NO_SUBMISSION';
  }
  if (metrics.aiRequestedTasksCount === 0) {
    return 'SUBMITTED_WITHOUT_AI_REQUEST';
  }
  if (metrics.aiDeliveredTasksCount === 0) {
    return 'AI_REQUESTED_WITHOUT_DELIVERY';
  }
  if (metrics.postFeedbackRevisedTasksCount === 0) {
    return 'AI_DELIVERED_WITHOUT_REVISION';
  }
  return metrics.qualityComparableTasksCount === 0
    ? 'REVISED_WITHOUT_COMPARABLE'
    : 'QUALITY_COMPARABLE';
};

const contentVersionTimestamp = (
  submission: AnalyticsSubmissionLean,
): number | null => {
  const revision = submission.contentRevision;
  const submittedAt = submission.submittedAt.getTime();
  if (revision > 0) {
    const editedAt = toValidTimestamp(submission.lastEditedAt);
    return editedAt !== null && editedAt >= submittedAt ? editedAt : null;
  }
  return submission.lastEditedAt === undefined ? submittedAt : null;
};

const compareContentVersions = (
  left: AnalyticsSubmissionLean,
  right: AnalyticsSubmissionLean,
) =>
  (contentVersionTimestamp(left) ?? 0) -
    (contentVersionTimestamp(right) ?? 0) ||
  compareAnalyticsSubmissions(left, right);

const analyticsJobProvider = (value: unknown) =>
  value === undefined || value === null
    ? null
    : requirePersistedField(
        'AiJob.provider',
        value,
        (candidate): candidate is 'bailian' | 'stub' =>
          candidate === 'bailian' || candidate === 'stub',
      );

const successfulRequestModel = (
  job: AnalyticsJob | undefined,
  provider: ReturnType<typeof analyticsJobProvider>,
): string | null => {
  if (job?.status !== AiFeedbackJobStatus.Succeeded) return null;
  const requests = requireAiJobLedger(
    job.status,
    job.budgetVersion,
    job.requests,
  );
  if (requests === null || requests.length === 0 || provider !== 'bailian') {
    return null;
  }
  const attempts = requireAiJobAttempts(job.attempts, 1);
  const matching = requests.find((record) => record.claimNo === attempts);
  if (matching === undefined) return null;
  const record = requirePersistedField(
    'AiJob.requests',
    matching,
    (value): value is { provider: 'bailian'; model: string } =>
      typeof value === 'object' &&
      value !== null &&
      'provider' in value &&
      value.provider === 'bailian' &&
      'model' in value &&
      typeof value.model === 'string' &&
      value.model.trim().length > 0,
  );
  return record.model;
};

const timestampIso = (value: number | null) =>
  value === null ? null : new Date(value).toISOString();
const reviewProjection = (
  submission: AnalyticsSubmissionLean,
  job: AnalyticsJob | undefined,
): AiLearningAnalyticsReview => {
  const provider = analyticsJobProvider(job?.provider);
  return {
    submissionId: submission._id.toString(),
    attemptNo: submission.attemptNo,
    contentRevision: submission.contentRevision,
    submittedAt: submission.submittedAt.toISOString(),
    lastEditedAt: timestampIso(toValidTimestamp(submission.lastEditedAt)),
    contentVersionAt: timestampIso(contentVersionTimestamp(submission)),
    feedbackCompletedAt:
      job?.status === AiFeedbackJobStatus.Succeeded
        ? timestampIso(toValidTimestamp(job.updatedAt))
        : null,
    provider,
    model: successfulRequestModel(job, provider),
  };
};

export const buildAiLearningAnalyticsStandardSamples = (
  submissions: RawAnalyticsSubmissionLean[],
  jobs: AnalyticsJobLean[],
  feedbackItems: AnalyticsFeedbackLean[],
): AiLearningAnalyticsStandardSample[] => {
  const jobsBySubmissionId = new Map<string, AnalyticsJob[]>();
  for (const job of jobs) {
    const key = job.submissionId.toString();
    const bucket = jobsBySubmissionId.get(key) ?? [];
    bucket.push({ ...job, status: requireAiJobStatus(job.status) });
    jobsBySubmissionId.set(key, bucket);
  }
  for (const bucket of jobsBySubmissionId.values())
    bucket.sort(
      (left, right) =>
        (toValidTimestamp(left.updatedAt) ?? Infinity) -
          (toValidTimestamp(right.updatedAt) ?? Infinity) ||
        left._id.toString().localeCompare(right._id.toString()),
    );
  const feedbackBySubmissionId = new Map<string, AnalyticsFeedbackLean[]>();
  for (const feedback of feedbackItems) {
    if (feedback.source !== FeedbackSource.AI) continue;
    const key = feedback.submissionId.toString();
    const bucket = feedbackBySubmissionId.get(key) ?? [];
    bucket.push(feedback);
    feedbackBySubmissionId.set(key, bucket);
  }
  const grouped = new Map<string, AnalyticsSubmissionLean[]>();
  for (const submission of submissions) {
    if (!submission.classroomTaskId) continue;
    const key =
      submission.studentId.toString() +
      ':' +
      submission.classroomTaskId.toString();
    const bucket = grouped.get(key) ?? [];
    const attemptNo = requireSubmissionAttemptNo(submission.attemptNo);
    const contentRevision = requirePersistedField(
      'Submission.contentRevision',
      submission.contentRevision,
      isSubmissionContentRevision,
    );
    const submittedAt = requireSubmissionSubmittedAt(submission.submittedAt);
    bucket.push({ ...submission, attemptNo, contentRevision, submittedAt });
    grouped.set(key, bucket);
  }
  const samples: AiLearningAnalyticsStandardSample[] = [];
  for (const bucket of grouped.values()) {
    bucket.sort(compareAnalyticsSubmissions);
    const classroomTaskId = bucket[0].classroomTaskId;
    if (!classroomTaskId) continue;
    const warnings = new Set<AiLearningAnalyticsComparisonWarning>();
    const available: Array<{
      submission: AnalyticsSubmissionLean;
      job: AnalyticsJob;
    }> = [];
    let aiRequested = false;
    for (const submission of bucket) {
      if (contentVersionTimestamp(submission) === null)
        warnings.add('TIME_UNKNOWN');
      const submissionJobs =
        jobsBySubmissionId.get(submission._id.toString()) ?? [];
      aiRequested ||= submissionJobs.length > 0;
      const succeeded = submissionJobs
        .filter((job) => job.status === AiFeedbackJobStatus.Succeeded)
        .map((job) => ({
          ...job,
          provider: analyticsJobProvider(job.provider),
        }));
      const feedbacks =
        feedbackBySubmissionId.get(submission._id.toString()) ?? [];
      if (succeeded.length > 0 && feedbacks.length === 0)
        warnings.add('EMPTY_FEEDBACK');
      if (succeeded.some((job) => job.provider === 'stub'))
        warnings.add('SIMULATED_REVIEW_EXCLUDED');
      const effective = succeeded.find(
        (job) => job.provider !== 'stub' && feedbacks.length > 0,
      );
      if (effective) {
        available.push({ submission, job: effective });
        if (toValidTimestamp(effective.updatedAt) === null)
          warnings.add('TIME_UNKNOWN');
      }
    }
    const timed = available.filter(
      (entry) => toValidTimestamp(entry.job.updatedAt) !== null,
    );
    timed.sort(
      (left, right) =>
        (toValidTimestamp(left.job.updatedAt) ?? 0) -
          (toValidTimestamp(right.job.updatedAt) ?? 0) ||
        compareAnalyticsSubmissions(left.submission, right.submission),
    );
    const baseline = timed[0];
    const completedAt = toValidTimestamp(baseline?.job.updatedAt);
    const otherSubmissions = bucket.filter(
      (submission) =>
        submission._id.toString() !== baseline?.submission._id.toString(),
    );
    const laterVersions =
      completedAt === null
        ? []
        : otherSubmissions.filter(
            (submission) =>
              (contentVersionTimestamp(submission) ?? -Infinity) > completedAt,
          );
    const postFeedbackResubmitted =
      completedAt !== null &&
      otherSubmissions.some(
        (submission) => submission.submittedAt.getTime() > completedAt,
      );
    const postFeedbackRevised =
      postFeedbackResubmitted || laterVersions.length > 0;
    const postFeedbackCodeChanged =
      baseline !== undefined &&
      laterVersions.some(
        (submission) =>
          analyticsCode(submission.content) !==
          analyticsCode(baseline.submission.content),
      );
    const comparable = available.filter((entry) =>
      laterVersions.includes(entry.submission),
    );
    comparable.sort((left, right) =>
      compareContentVersions(right.submission, left.submission),
    );
    const comparison = comparable[0];
    const qualityComparable =
      baseline !== undefined && comparison !== undefined;
    const before = qualityComparable
      ? toIssueLoadHalfUnits(
          feedbackBySubmissionId.get(baseline.submission._id.toString()) ?? [],
        )
      : null;
    const after = qualityComparable
      ? toIssueLoadHalfUnits(
          feedbackBySubmissionId.get(comparison.submission._id.toString()) ??
            [],
        )
      : null;
    const delta = before !== null && after !== null ? before - after : null;
    const outcome =
      before !== null && after !== null
        ? classifyAiLearningAnalyticsOutcome(before, after)
        : {
            detailedOutcome: 'NOT_COMPARABLE' as const,
            outcome: 'NOT_COMPARABLE' as const,
          };
    const baselineReview = baseline
      ? reviewProjection(baseline.submission, baseline.job)
      : null;
    const comparisonReview = comparison
      ? reviewProjection(comparison.submission, comparison.job)
      : null;
    for (const review of [baselineReview, comparisonReview]) {
      if (!review) continue;
      if (review.provider === null) warnings.add('SOURCE_UNKNOWN');
      if (review.model === null) warnings.add('MODEL_UNKNOWN');
    }
    if (
      baselineReview?.model &&
      comparisonReview?.model &&
      baselineReview.model !== comparisonReview.model
    )
      warnings.add('MODEL_CHANGED');
    const orderedVersions = bucket.every(
      (submission) => contentVersionTimestamp(submission) !== null,
    )
      ? [...bucket].sort((left, right) => compareContentVersions(right, left))
      : null;
    const latest = orderedVersions?.[0];
    const latestJob = latest
      ? (jobsBySubmissionId.get(latest._id.toString()) ?? [])[0]
      : undefined;
    const reference = comparison?.submission ?? baseline?.submission;
    let hasNewerUncomparedRevision: boolean | null = null;
    if (reference && contentVersionTimestamp(reference) !== null) {
      const otherVersions = bucket.filter(
        (submission) => submission._id.toString() !== reference._id.toString(),
      );
      if (
        otherVersions.some(
          (submission) =>
            contentVersionTimestamp(submission) !== null &&
            compareContentVersions(submission, reference) > 0,
        )
      ) {
        hasNewerUncomparedRevision = true;
      } else {
        hasNewerUncomparedRevision = otherVersions.some(
          (submission) => contentVersionTimestamp(submission) === null,
        )
          ? null
          : false;
      }
    }
    samples.push({
      studentId: bucket[0].studentId.toString(),
      classroomTaskId: classroomTaskId.toString(),
      attemptsCount: bucket.length,
      aiRequested,
      aiDelivered: available.length > 0,
      postFeedbackResubmitted,
      postFeedbackRevised,
      postFeedbackCodeChanged,
      qualityComparable,
      issueLoadBeforeHalfUnits: before,
      issueLoadAfterHalfUnits: after,
      issueLoadDeltaHalfUnits: delta,
      ...outcome,
      baselineReview,
      comparisonReview,
      latestRevision: latest ? reviewProjection(latest, latestJob) : null,
      hasNewerUncomparedRevision,
      comparisonWarnings: AI_LEARNING_ANALYTICS_COMPARISON_WARNINGS.filter(
        (warning) => warnings.has(warning),
      ),
    });
  }
  return samples.sort(
    (left, right) =>
      left.studentId.localeCompare(right.studentId) ||
      left.classroomTaskId.localeCompare(right.classroomTaskId),
  );
};

@Injectable()
export class AiLearningAnalyticsService {
  private static readonly DEFAULT_WINDOW: AiLearningAnalyticsWindow = 'all';
  private static readonly DEFAULT_PAGE = 1;
  private static readonly DEFAULT_LIMIT = 20;
  private static readonly MAX_LIMIT = 100;
  private static readonly WINDOW_MS_MAP: Record<
    Exclude<AiLearningAnalyticsWindow, 'all'>,
    number
  > = {
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  };

  constructor(
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(Course.name)
    private readonly courseModel: Model<Course>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Submission.name)
    private readonly submissionModel: Model<Submission>,
    @InjectModel(AiFeedbackJob.name)
    private readonly aiFeedbackJobModel: Model<AiFeedbackJob>,
    @InjectModel(Feedback.name)
    private readonly feedbackModel: Model<Feedback>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly enrollmentService: EnrollmentService,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly transactionConnection: Connection,
  ) {}

  getOverview(
    classroomId: string,
    query: QueryAiLearningAnalyticsDto,
    teacherId: string,
  ) {
    return runClassroomReadSnapshot(
      this.transactionConnection,
      async (snapshot) => {
        const { base, samples } = await this.loadOverviewData(
          classroomId,
          query,
          teacherId,
          snapshot,
        );
        return this.buildOverview(base, samples);
      },
    );
  }

  getReport(
    classroomId: string,
    query: QueryAiLearningAnalyticsStudentsDto,
    teacherId: string,
  ) {
    return runClassroomReadSnapshot(
      this.transactionConnection,
      async (snapshot) => {
        const { base, samples } = await this.loadOverviewData(
          classroomId,
          query,
          teacherId,
          snapshot,
        );
        const overview = this.buildOverview(base, samples);
        const students = await this.buildStudents(
          base,
          query,
          snapshot,
          samples,
        );
        return { overview, students };
      },
    );
  }

  private async loadOverviewData(
    classroomId: string,
    query: QueryAiLearningAnalyticsDto,
    teacherId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const base = await this.loadBaseAnalyticsData(
      classroomId,
      query,
      teacherId,
      snapshot,
    );
    const samples = await this.loadStandardSamples(
      base.tasks.map((task) => task.classroomTaskId),
      base.activeStudentIds,
      snapshot,
    );
    return { base, samples };
  }

  private buildOverview(
    base: BaseAnalyticsData,
    samples: AiLearningAnalyticsStandardSample[],
  ) {
    const aggregate = this.aggregateSamples(samples);
    const samplesByTaskId = this.groupSamplesBy(
      samples,
      (sample) => sample.classroomTaskId,
    );
    const requestedStudentIds = new Set(
      samples
        .filter((sample) => sample.aiRequested)
        .map((sample) => sample.studentId),
    );

    return {
      context: base.context,
      methodology: base.methodology,
      summary: {
        activeStudentsCount: base.activeStudentIds.length,
        submittedStudentTaskCount: aggregate.submittedCount,
        aiRequestedStudentTaskCount: aggregate.aiRequestedCount,
        aiDeliveredStudentTaskCount: aggregate.aiDeliveredCount,
        postFeedbackResubmittedStudentTaskCount:
          aggregate.postFeedbackResubmittedCount,
        postFeedbackRevisedStudentTaskCount: aggregate.postFeedbackRevisedCount,
        postFeedbackCodeChangedStudentTaskCount:
          aggregate.postFeedbackCodeChangedCount,
        qualityComparableStudentTaskCount: aggregate.qualityComparableCount,
        improvedStudentTaskCount: aggregate.improvedCount,
        remainedCleanStudentTaskCount: aggregate.remainedCleanCount,
        unchangedWithIssuesStudentTaskCount: aggregate.unchangedWithIssuesCount,
        stableStudentTaskCount: aggregate.stableCount,
        regressedStudentTaskCount: aggregate.regressedCount,
        aiStudentCoverageRate: this.toRate(
          requestedStudentIds.size,
          base.activeStudentIds.length,
        ),
        aiTaskCoverageRate: this.toRate(
          aggregate.aiRequestedCount,
          aggregate.submittedCount,
        ),
        aiDeliveryRate: this.toRate(
          aggregate.aiDeliveredCount,
          aggregate.aiRequestedCount,
        ),
        postFeedbackResubmissionRate: this.toRate(
          aggregate.postFeedbackResubmittedCount,
          aggregate.aiDeliveredCount,
        ),
        postFeedbackRevisionRate: this.toRate(
          aggregate.postFeedbackRevisedCount,
          aggregate.aiDeliveredCount,
        ),
        postFeedbackCodeChangeRate: this.toRate(
          aggregate.postFeedbackCodeChangedCount,
          aggregate.postFeedbackRevisedCount,
        ),
        qualityComparableRate: this.toRate(
          aggregate.qualityComparableCount,
          aggregate.aiDeliveredCount,
        ),
        improvedRate: this.toRate(
          aggregate.improvedCount,
          aggregate.qualityComparableCount,
        ),
        remainedCleanRate: this.toRate(
          aggregate.remainedCleanCount,
          aggregate.qualityComparableCount,
        ),
        unchangedWithIssuesRate: this.toRate(
          aggregate.unchangedWithIssuesCount,
          aggregate.qualityComparableCount,
        ),
        regressedRate: this.toRate(
          aggregate.regressedCount,
          aggregate.qualityComparableCount,
        ),
        averageIssueLoadBefore: aggregate.averageIssueLoadBefore,
        averageIssueLoadAfter: aggregate.averageIssueLoadAfter,
        averageIssueLoadDelta: aggregate.averageIssueLoadDelta,
        evidenceSummary: aggregate.evidenceSummary,
      },
      taskTrends: base.tasks.map((task) =>
        this.buildTaskTrend(
          task,
          samplesByTaskId.get(task.classroomTaskId) ?? [],
        ),
      ),
    };
  }

  getStudents(
    classroomId: string,
    query: QueryAiLearningAnalyticsStudentsDto,
    teacherId: string,
  ) {
    return runClassroomReadSnapshot(
      this.transactionConnection,
      async (snapshot) => {
        const base = await this.loadBaseAnalyticsData(
          classroomId,
          query,
          teacherId,
          snapshot,
        );
        return this.buildStudents(base, query, snapshot);
      },
    );
  }

  private async buildStudents(
    base: BaseAnalyticsData,
    query: QueryAiLearningAnalyticsStudentsDto,
    snapshot: ClassroomReadSnapshot,
    reportSamples?: AiLearningAnalyticsStandardSample[],
  ) {
    const page = query.page ?? AiLearningAnalyticsService.DEFAULT_PAGE;
    const limit = Math.min(
      query.limit ?? AiLearningAnalyticsService.DEFAULT_LIMIT,
      AiLearningAnalyticsService.MAX_LIMIT,
    );
    const pageStart = (page - 1) * limit;
    const students = await this.loadStudents(base.activeStudentIds, snapshot);
    students.sort((left, right) => this.compareStudents(left, right));
    const trimmedQuery = query.q?.trim();
    const normalizedQuery = trimmedQuery ? trimmedQuery : undefined;
    const searchedStudents = normalizedQuery
      ? students.filter((student) =>
          this.matchesStudentSearch(student, normalizedQuery),
        )
      : students;
    const hasMetricsFilter = Boolean(
      query.overallOutcome || query.engagementStatus,
    );
    const metricStudents = hasMetricsFilter
      ? searchedStudents
      : searchedStudents.slice(pageStart, pageStart + limit);
    const samples =
      reportSamples ??
      (await this.loadStandardSamples(
        base.tasks.map((task) => task.classroomTaskId),
        metricStudents.map((student) => student.studentId),
        snapshot,
      ));
    const samplesByStudentId = this.groupSamplesBy(
      samples,
      (sample) => sample.studentId,
    );
    const measuredStudents = metricStudents.map((student) => ({
      ...student,
      ...this.buildStudentMetrics(
        samplesByStudentId.get(student.studentId) ?? [],
      ),
    }));
    const filteredStudents = hasMetricsFilter
      ? measuredStudents.filter(
          (student) =>
            (!query.overallOutcome ||
              student.overallOutcome === query.overallOutcome) &&
            (!query.engagementStatus ||
              student.engagementStatus === query.engagementStatus),
        )
      : measuredStudents;
    const items = hasMetricsFilter
      ? filteredStudents.slice(pageStart, pageStart + limit)
      : filteredStudents;

    return {
      context: base.context,
      methodology: base.methodology,
      page,
      limit,
      total: hasMetricsFilter
        ? filteredStudents.length
        : searchedStudents.length,
      activeStudentsTotal: students.length,
      filters: {
        q: normalizedQuery ?? null,
        overallOutcome: query.overallOutcome ?? null,
        engagementStatus: query.engagementStatus ?? null,
      },
      items,
    };
  }

  getStudentDetail(
    classroomId: string,
    studentId: string,
    query: QueryAiLearningAnalyticsDto,
    teacherId: string,
  ) {
    return runClassroomReadSnapshot(this.transactionConnection, (snapshot) =>
      this.buildStudentDetail(
        classroomId,
        studentId,
        query,
        teacherId,
        snapshot,
      ),
    );
  }

  private async buildStudentDetail(
    classroomId: string,
    studentId: string,
    query: QueryAiLearningAnalyticsDto,
    teacherId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const canonicalStudentId = studentId.toLowerCase();
    const base = await this.loadBaseAnalyticsData(
      classroomId,
      query,
      teacherId,
      snapshot,
      canonicalStudentId,
    );
    const [student] = await this.loadStudents([canonicalStudentId], snapshot);
    const resolvedStudent =
      student ?? this.toStudentFallback(canonicalStudentId);
    const samples = await this.loadStandardSamples(
      base.tasks.map((task) => task.classroomTaskId),
      [canonicalStudentId],
      snapshot,
    );
    const sampleByTaskId = new Map(
      samples.map((sample) => [sample.classroomTaskId, sample]),
    );

    return {
      context: base.context,
      methodology: base.methodology,
      student: resolvedStudent,
      summary: this.buildStudentMetrics(samples),
      taskPoints: base.tasks.map((task) =>
        this.buildStudentTaskPoint(
          task,
          sampleByTaskId.get(task.classroomTaskId),
        ),
      ),
    };
  }

  private async loadBaseAnalyticsData(
    classroomId: string,
    query: QueryAiLearningAnalyticsDto,
    teacherId: string,
    snapshot: ClassroomReadSnapshot,
    requiredActiveStudentId?: string,
  ): Promise<BaseAnalyticsData> {
    const teacher = await snapshot
      .model(this.userModel)
      .findById(teacherId)
      .select('roles')
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<{ roles?: unknown }>()
      .exec();
    if (!teacher) {
      throw new ForbiddenException('Not allowed');
    }
    if (!hasAnyRole(requireUserRoles(teacher.roles), TEACHER_ROLES)) {
      throw new ForbiddenException('Not allowed to manage classrooms');
    }
    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const { window, lowerBound } = this.resolveWindow(
      query.window,
      snapshot.referenceTime,
    );
    const excludedTaskIds = this.normalizeExcludedTaskIds(
      query.excludedTaskIds,
    );
    const excludedTaskObjectIds = excludedTaskIds.map(
      (taskId) => new Types.ObjectId(taskId),
    );

    const classroom = await snapshot
      .model(this.classroomModel)
      .findOne({
        _id: classroomObjectId,
        teacherId: new Types.ObjectId(teacherId),
      })
      .select('_id courseId name')
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<ClassroomContextLean>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    if (
      requiredActiveStudentId !== undefined &&
      !this.isCanonicalObjectId(requiredActiveStudentId)
    ) {
      throw new NotFoundException('Student not found');
    }

    const taskFilter: Record<string, unknown> = {
      classroomId: classroomObjectId,
      status: {
        $in: [CLASSROOM_TASK_STATUS_ACTIVE, CLASSROOM_TASK_STATUS_CLOSED],
        $not: { $type: 'array' },
      },
    };
    if (lowerBound) {
      taskFilter.publishedAt = { $gte: lowerBound };
    }
    if (excludedTaskObjectIds.length > 0) {
      taskFilter._id = { $nin: excludedTaskObjectIds };
    }

    const readClassroomTasks = () =>
      snapshot
        .model(this.classroomTaskModel)
        .find(taskFilter)
        .select('_id taskId publishedAt taskSnapshot.title')
        .sort({ publishedAt: 1, _id: 1 })
        .session(snapshot.session)
        .setOptions(snapshot.readOptions())
        .lean<ClassroomTaskAnalyticsLean[]>()
        .exec();
    let classroomTasks =
      requiredActiveStudentId === undefined
        ? await readClassroomTasks()
        : undefined;
    const activeStudentIds = await this.enrollmentService.listActiveStudentIds(
      classroomObjectId,
      snapshot,
    );
    const canonicalActiveStudentIds = Array.from(
      new Set(
        activeStudentIds
          .filter((studentId) => this.isCanonicalObjectId(studentId))
          .map((studentId) => new Types.ObjectId(studentId).toString()),
      ),
    );
    if (
      requiredActiveStudentId !== undefined &&
      !canonicalActiveStudentIds.includes(requiredActiveStudentId)
    ) {
      throw new NotFoundException('Student not found');
    }
    classroomTasks ??= await readClassroomTasks();

    const course = await snapshot
      .model(this.courseModel)
      .findById(classroom.courseId)
      .select('_id code name term')
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<CourseContextLean>()
      .exec();

    const tasks = classroomTasks.map((classroomTask) => ({
      classroomTaskId: classroomTask._id.toString(),
      taskId: classroomTask.taskId.toString(),
      taskSnapshot: classroomTask.taskSnapshot,
      publishedAt: requireClassroomTaskPublishedAt(classroomTask.publishedAt),
    }));

    return {
      context: {
        classroomId: classroom._id.toString(),
        classroomName: classroom.name,
        courseId: classroom.courseId.toString(),
        courseName: course?.name ?? null,
        courseCode: course?.code ?? null,
        courseTerm: course?.term ?? null,
        generatedAt: snapshot.referenceTime.toISOString(),
        window,
        effectiveTaskCount: tasks.length,
        excludedTaskIds,
      },
      methodology: this.buildMethodology(),
      tasks,
      activeStudentIds: canonicalActiveStudentIds,
    };
  }

  private async loadStudents(
    studentIds: string[],
    snapshot: ClassroomReadSnapshot,
  ): Promise<AnalyticsStudent[]> {
    if (studentIds.length === 0) {
      return [];
    }
    const students = await snapshot
      .model(this.userModel)
      .find({
        _id: {
          $in: studentIds.map((studentId) => new Types.ObjectId(studentId)),
        },
      })
      .select('_id name studentNo')
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<StudentPublicLean[]>()
      .exec();
    const studentMap = new Map(
      students.map((student) => [
        student._id.toString(),
        this.toStudentPublic(student),
      ]),
    );
    return studentIds.map(
      (studentId) =>
        studentMap.get(studentId) ?? this.toStudentFallback(studentId),
    );
  }

  private async loadStandardSamples(
    classroomTaskIds: string[],
    studentIds: string[],
    snapshot: ClassroomReadSnapshot,
  ) {
    if (classroomTaskIds.length === 0 || studentIds.length === 0) {
      return [];
    }
    const submissions = await snapshot
      .model(this.submissionModel)
      .find({
        classroomTaskId: {
          $in: classroomTaskIds.map(
            (classroomTaskId) => new Types.ObjectId(classroomTaskId),
          ),
        },
        studentId: {
          $in: studentIds.map((studentId) => new Types.ObjectId(studentId)),
        },
      })
      .select({
        _id: 1,
        classroomTaskId: 1,
        studentId: 1,
        attemptNo: 1,
        submittedAt: 1,
        'content.codeText': projectSubmissionBsonString('content.codeText'),
        contentRevision: 1,
        lastEditedAt: 1,
      })
      .sort({
        studentId: 1,
        classroomTaskId: 1,
        attemptNo: 1,
        submittedAt: 1,
        _id: 1,
      })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<RawAnalyticsSubmissionLean[]>()
      .exec();
    if (submissions.length === 0) {
      return [];
    }

    const submissionIds = submissions.map((submission) => submission._id);
    const jobs = await snapshot
      .model(this.aiFeedbackJobModel)
      .find({ submissionId: { $in: submissionIds } })
      .read('primary')
      .select({
        _id: 1,
        submissionId: 1,
        status: 1,
        updatedAt: 1,
        provider: 1,
        attempts: 1,
        budgetVersion: 1,
        // Keep ledger shape while selecting only the metadata needed for model evidence.
        requests: {
          $switch: {
            branches: [
              {
                case: { $isArray: '$requests' },
                then: {
                  $map: {
                    input: '$requests',
                    as: 'request',
                    in: {
                      claimNo: '$$request.claimNo',
                      provider: '$$request.provider',
                      model: '$$request.model',
                    },
                  },
                },
              },
              {
                case: { $in: [{ $type: '$requests' }, ['missing', 'null']] },
                then: '$requests',
              },
            ],
            default: false,
          },
        },
      })
      .sort({ submissionId: 1, _id: 1 })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<AnalyticsJobLean[]>()
      .exec();
    const feedbackItems = await snapshot
      .model(this.feedbackModel)
      .find({
        submissionId: { $in: submissionIds },
        source: FeedbackSource.AI,
      })
      .read('primary')
      .select('_id submissionId source severity')
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<AnalyticsFeedbackLean[]>()
      .exec();

    return buildAiLearningAnalyticsStandardSamples(
      submissions,
      jobs,
      feedbackItems,
    );
  }

  private aggregateSamples(
    samples: AiLearningAnalyticsStandardSample[],
  ): SampleAggregate {
    let aiRequestedCount = 0;
    let aiDeliveredCount = 0;
    let postFeedbackResubmittedCount = 0;
    let postFeedbackRevisedCount = 0;
    let postFeedbackCodeChangedCount = 0;
    let qualityComparableCount = 0;
    let improvedCount = 0;
    let remainedCleanCount = 0;
    let unchangedWithIssuesCount = 0;
    let stableCount = 0;
    let regressedCount = 0;
    let issueLoadBeforeHalfUnitsTotal = 0;
    let issueLoadAfterHalfUnitsTotal = 0;
    let issueLoadDeltaHalfUnitsTotal = 0;
    const evidenceSummary: AiLearningAnalyticsEvidenceSummary = {
      sourceUncertainComparableCount: 0,
      modelChangedComparableCount: 0,
      simulatedExcludedSampleCount: 0,
    };

    for (const sample of samples) {
      aiRequestedCount += sample.aiRequested ? 1 : 0;
      aiDeliveredCount += sample.aiDelivered ? 1 : 0;
      postFeedbackResubmittedCount += sample.postFeedbackResubmitted ? 1 : 0;
      postFeedbackRevisedCount += sample.postFeedbackRevised ? 1 : 0;
      postFeedbackCodeChangedCount += sample.postFeedbackCodeChanged ? 1 : 0;
      qualityComparableCount += sample.qualityComparable ? 1 : 0;
      improvedCount += sample.detailedOutcome === 'IMPROVED' ? 1 : 0;
      remainedCleanCount += sample.detailedOutcome === 'REMAINED_CLEAN' ? 1 : 0;
      unchangedWithIssuesCount +=
        sample.detailedOutcome === 'UNCHANGED_WITH_ISSUES' ? 1 : 0;
      stableCount +=
        sample.detailedOutcome === 'REMAINED_CLEAN' ||
        sample.detailedOutcome === 'UNCHANGED_WITH_ISSUES'
          ? 1
          : 0;
      regressedCount += sample.detailedOutcome === 'REGRESSED' ? 1 : 0;
      if (sample.qualityComparable) {
        issueLoadBeforeHalfUnitsTotal += sample.issueLoadBeforeHalfUnits ?? 0;
        issueLoadAfterHalfUnitsTotal += sample.issueLoadAfterHalfUnits ?? 0;
        issueLoadDeltaHalfUnitsTotal += sample.issueLoadDeltaHalfUnits ?? 0;
        if (
          !sample.baselineReview?.provider ||
          !sample.comparisonReview?.provider ||
          !sample.baselineReview.model ||
          !sample.comparisonReview.model
        )
          evidenceSummary.sourceUncertainComparableCount += 1;
        if (sample.comparisonWarnings.includes('MODEL_CHANGED'))
          evidenceSummary.modelChangedComparableCount += 1;
      }
      if (sample.comparisonWarnings.includes('SIMULATED_REVIEW_EXCLUDED'))
        evidenceSummary.simulatedExcludedSampleCount += 1;
    }

    return {
      submittedCount: samples.length,
      aiRequestedCount,
      aiDeliveredCount,
      postFeedbackResubmittedCount,
      postFeedbackRevisedCount,
      postFeedbackCodeChangedCount,
      qualityComparableCount,
      improvedCount,
      remainedCleanCount,
      unchangedWithIssuesCount,
      stableCount,
      regressedCount,
      averageIssueLoadBefore: this.toIssueLoadAverage(
        issueLoadBeforeHalfUnitsTotal,
        qualityComparableCount,
      ),
      averageIssueLoadAfter: this.toIssueLoadAverage(
        issueLoadAfterHalfUnitsTotal,
        qualityComparableCount,
      ),
      averageIssueLoadDelta: this.toIssueLoadAverage(
        issueLoadDeltaHalfUnitsTotal,
        qualityComparableCount,
      ),
      issueLoadDeltaHalfUnitsTotal,
      evidenceSummary,
    };
  }

  private buildTaskTrend(
    task: AnalyticsTask,
    samples: AiLearningAnalyticsStandardSample[],
  ) {
    const aggregate = this.aggregateSamples(samples);
    return {
      classroomTaskId: task.classroomTaskId,
      taskId: task.taskId,
      taskTitle: requireClassroomTaskSnapshotTitle(task.taskSnapshot),
      publishedAt: task.publishedAt,
      submittedStudentCount: aggregate.submittedCount,
      aiRequestedStudentCount: aggregate.aiRequestedCount,
      aiDeliveredStudentCount: aggregate.aiDeliveredCount,
      postFeedbackResubmittedStudentCount:
        aggregate.postFeedbackResubmittedCount,
      postFeedbackRevisedStudentCount: aggregate.postFeedbackRevisedCount,
      postFeedbackCodeChangedStudentCount:
        aggregate.postFeedbackCodeChangedCount,
      qualityComparableStudentCount: aggregate.qualityComparableCount,
      improvedStudentCount: aggregate.improvedCount,
      remainedCleanStudentCount: aggregate.remainedCleanCount,
      unchangedWithIssuesStudentCount: aggregate.unchangedWithIssuesCount,
      stableStudentCount: aggregate.stableCount,
      regressedStudentCount: aggregate.regressedCount,
      aiTaskCoverageRate: this.toRate(
        aggregate.aiRequestedCount,
        aggregate.submittedCount,
      ),
      postFeedbackResubmissionRate: this.toRate(
        aggregate.postFeedbackResubmittedCount,
        aggregate.aiDeliveredCount,
      ),
      postFeedbackRevisionRate: this.toRate(
        aggregate.postFeedbackRevisedCount,
        aggregate.aiDeliveredCount,
      ),
      postFeedbackCodeChangeRate: this.toRate(
        aggregate.postFeedbackCodeChangedCount,
        aggregate.postFeedbackRevisedCount,
      ),
      qualityComparableRate: this.toRate(
        aggregate.qualityComparableCount,
        aggregate.aiDeliveredCount,
      ),
      improvedRate: this.toRate(
        aggregate.improvedCount,
        aggregate.qualityComparableCount,
      ),
      remainedCleanRate: this.toRate(
        aggregate.remainedCleanCount,
        aggregate.qualityComparableCount,
      ),
      unchangedWithIssuesRate: this.toRate(
        aggregate.unchangedWithIssuesCount,
        aggregate.qualityComparableCount,
      ),
      regressedRate: this.toRate(
        aggregate.regressedCount,
        aggregate.qualityComparableCount,
      ),
      averageIssueLoadBefore: aggregate.averageIssueLoadBefore,
      averageIssueLoadAfter: aggregate.averageIssueLoadAfter,
      averageIssueLoadDelta: aggregate.averageIssueLoadDelta,
      evidenceSummary: aggregate.evidenceSummary,
    };
  }

  private buildStudentMetrics(samples: AiLearningAnalyticsStandardSample[]) {
    const aggregate = this.aggregateSamples(samples);
    const overallOutcome = deriveAiLearningAnalyticsOverallOutcome(
      aggregate.qualityComparableCount,
      aggregate.issueLoadDeltaHalfUnitsTotal,
    );
    const baseMetrics = {
      submittedTasksCount: aggregate.submittedCount,
      aiRequestedTasksCount: aggregate.aiRequestedCount,
      aiDeliveredTasksCount: aggregate.aiDeliveredCount,
      postFeedbackResubmittedTasksCount: aggregate.postFeedbackResubmittedCount,
      postFeedbackRevisedTasksCount: aggregate.postFeedbackRevisedCount,
      postFeedbackRevisionRate: this.toRate(
        aggregate.postFeedbackRevisedCount,
        aggregate.aiDeliveredCount,
      ),
      postFeedbackCodeChangedTasksCount: aggregate.postFeedbackCodeChangedCount,
      qualityComparableTasksCount: aggregate.qualityComparableCount,
      improvedTasksCount: aggregate.improvedCount,
      remainedCleanTasksCount: aggregate.remainedCleanCount,
      unchangedWithIssuesTasksCount: aggregate.unchangedWithIssuesCount,
      stableTasksCount: aggregate.stableCount,
      regressedTasksCount: aggregate.regressedCount,
      averageIssueLoadBefore: aggregate.averageIssueLoadBefore,
      averageIssueLoadAfter: aggregate.averageIssueLoadAfter,
      averageIssueLoadDelta: aggregate.averageIssueLoadDelta,
      evidenceSummary: aggregate.evidenceSummary,
      overallOutcome,
      growthTrend:
        mapAiLearningAnalyticsOverallOutcomeToGrowthTrend(overallOutcome),
    };
    return {
      ...baseMetrics,
      engagementStatus: deriveAiLearningAnalyticsEngagementStatus(baseMetrics),
    };
  }

  private buildStudentTaskPoint(
    task: AnalyticsTask,
    sample: AiLearningAnalyticsStandardSample | undefined,
  ) {
    return {
      classroomTaskId: task.classroomTaskId,
      taskId: task.taskId,
      taskTitle: requireClassroomTaskSnapshotTitle(task.taskSnapshot),
      publishedAt: task.publishedAt,
      attemptsCount: sample?.attemptsCount ?? 0,
      aiRequested: sample?.aiRequested ?? false,
      aiDelivered: sample?.aiDelivered ?? false,
      postFeedbackResubmitted: sample?.postFeedbackResubmitted ?? false,
      postFeedbackRevised: sample?.postFeedbackRevised ?? false,
      postFeedbackCodeChanged: sample?.postFeedbackCodeChanged ?? false,
      qualityComparable: sample?.qualityComparable ?? false,
      issueLoadBefore: this.toNullableIssueLoad(
        sample?.issueLoadBeforeHalfUnits,
      ),
      issueLoadAfter: this.toNullableIssueLoad(sample?.issueLoadAfterHalfUnits),
      issueLoadDelta: this.toNullableIssueLoad(sample?.issueLoadDeltaHalfUnits),
      detailedOutcome: sample?.detailedOutcome ?? 'NOT_COMPARABLE',
      outcome: sample?.outcome ?? 'NOT_COMPARABLE',
      baselineReview: sample?.baselineReview ?? null,
      comparisonReview: sample?.comparisonReview ?? null,
      latestRevision: sample?.latestRevision ?? null,
      hasNewerUncomparedRevision: sample
        ? sample.hasNewerUncomparedRevision
        : null,
      comparisonWarnings: sample?.comparisonWarnings ?? [],
    };
  }

  private buildMethodology(): AnalyticsMethodology {
    return {
      scope: AI_LEARNING_ANALYTICS_SCOPE,
      version: AI_LEARNING_ANALYTICS_VERSION,
      sampleUnit: AI_LEARNING_ANALYTICS_SAMPLE_UNIT,
      qualityProxy: AI_LEARNING_ANALYTICS_QUALITY_PROXY,
      disclaimer: AI_LEARNING_ANALYTICS_DISCLAIMER,
    };
  }

  private groupSamplesBy(
    samples: AiLearningAnalyticsStandardSample[],
    getKey: (sample: AiLearningAnalyticsStandardSample) => string,
  ) {
    const grouped = new Map<string, AiLearningAnalyticsStandardSample[]>();
    for (const sample of samples) {
      const key = getKey(sample);
      const bucket = grouped.get(key) ?? [];
      bucket.push(sample);
      grouped.set(key, bucket);
    }
    return grouped;
  }

  private resolveWindow(
    window: AiLearningAnalyticsWindow | undefined,
    referenceTime: Date,
  ) {
    const resolvedWindow = AI_LEARNING_ANALYTICS_WINDOWS.includes(
      window as AiLearningAnalyticsWindow,
    )
      ? (window as AiLearningAnalyticsWindow)
      : AiLearningAnalyticsService.DEFAULT_WINDOW;
    if (resolvedWindow === 'all') {
      return { window: resolvedWindow, lowerBound: null };
    }
    return {
      window: resolvedWindow,
      lowerBound: new Date(
        referenceTime.getTime() -
          AiLearningAnalyticsService.WINDOW_MS_MAP[resolvedWindow],
      ),
    };
  }

  private normalizeExcludedTaskIds(excludedTaskIds: string[] | undefined) {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const taskId of excludedTaskIds ?? []) {
      if (!this.isCanonicalObjectId(taskId)) {
        throw new BadRequestException(
          'excludedTaskIds must contain valid ObjectIds',
        );
      }
      const canonicalTaskId = new Types.ObjectId(taskId).toString();
      if (!seen.has(canonicalTaskId)) {
        seen.add(canonicalTaskId);
        normalized.push(canonicalTaskId);
      }
    }
    return normalized;
  }

  private compareStudents(left: AnalyticsStudent, right: AnalyticsStudent) {
    if (left.studentNo !== right.studentNo) {
      if (left.studentNo === null) {
        return 1;
      }
      if (right.studentNo === null) {
        return -1;
      }
      const studentNoComparison = left.studentNo.localeCompare(right.studentNo);
      if (studentNoComparison !== 0) {
        return studentNoComparison;
      }
    }
    const studentNameComparison = left.studentName.localeCompare(
      right.studentName,
    );
    return studentNameComparison !== 0
      ? studentNameComparison
      : left.studentId.localeCompare(right.studentId);
  }

  private matchesStudentSearch(student: AnalyticsStudent, query: string) {
    const normalizedQuery = query.toLowerCase();
    const nameMatches =
      student.studentName !== '未知学生' &&
      student.studentName.toLowerCase().includes(normalizedQuery);
    const studentNoMatches =
      student.studentNo?.toLowerCase().includes(normalizedQuery) ?? false;
    return nameMatches || studentNoMatches;
  }

  private toStudentPublic(student: StudentPublicLean): AnalyticsStudent {
    const studentName = student.name?.trim();
    const studentNo = student.studentNo?.trim();
    return {
      studentId: student._id.toString(),
      studentName:
        studentName && studentName.length > 0 ? studentName : '未知学生',
      studentNo: studentNo && studentNo.length > 0 ? studentNo : null,
    };
  }

  private toStudentFallback(studentId: string): AnalyticsStudent {
    return {
      studentId,
      studentName: '未知学生',
      studentNo: null,
    };
  }

  private toRate(numerator: number, denominator: number) {
    return denominator > 0 ? numerator / denominator : null;
  }

  private toIssueLoadAverage(totalHalfUnits: number, count: number) {
    return count > 0 ? totalHalfUnits / 2 / count : null;
  }

  private toNullableIssueLoad(value: number | null | undefined) {
    return value === null || value === undefined ? null : value / 2;
  }

  private parseObjectId(value: string, fieldName: string) {
    if (!this.isCanonicalObjectId(value)) {
      throw new BadRequestException(`${fieldName} must be a valid ObjectId`);
    }
    return new Types.ObjectId(value);
  }

  private isCanonicalObjectId(value: string) {
    return /^[0-9a-fA-F]{24}$/.test(value) && Types.ObjectId.isValid(value);
  }
}

import { safeGet } from "@/lib/ui/format";
import { requireClassroomTaskContent } from "@/lib/api/classroom-task-content";
import {
  isClassroomTaskTimestamp,
  isNullableClassroomTaskTimestamp,
  readClassroomTaskDueAt,
  requireClassroomTaskPublishedAt,
} from "@/lib/api/classroom-task-dates";
import { readClassroomTaskAllowLate } from "@/lib/classroom-task-allow-late";
import { isObjectIdString, isSameObjectId } from "./object-id";
import { requireRecordVersion } from "./record-version";
import {
  requireSubmissionAttemptNo,
  requireSubmissionFirstLateness,
  requireSubmissionTimestamp,
} from "@/lib/api/submission-facts";
import {
  requireClassroomStatus,
  requireClassroomTaskStatus,
  type ClassroomStatus,
  type ClassroomTaskStatus,
} from "@/lib/classroom-status";
import { normalizeAiStatus, type AiStatus } from "@/lib/learning-tasks/ai-review";
import {
  readAiContextRefs,
  type TaskAiContextRef,
} from "@/lib/learning-tasks/ai-context-refs";
import { TASK_COURSE_LABELS, type TaskCourseLabel } from "@/lib/learning-tasks/course-labels";
import {
  readTaskDifficulty,
  type TaskDifficultyInputValue,
} from "@/lib/learning-tasks/difficulty";
import {
  readTaskTemplateVisibility,
  type TaskTemplateScope,
  type TaskTemplateVisibility,
} from "@/lib/learning-tasks/template-visibility-scope";
import { isValidContentRevision } from "@/lib/learning-tasks/text-submission";
import {
  toFeedbackItem,
  toListFeedbackResponse,
  toSubmissionDetailResponse as toStudentSubmissionDetailResponse,
  type FeedbackItem,
  type ListFeedbackResponse,
  type SubmissionDetailResponse as StudentSubmissionDetailResponse,
} from "@/lib/api/types-student";

export type { ClassroomStatus, ClassroomTaskStatus } from "@/lib/classroom-status";

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {};

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const asOptionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const asNullableString = (value: unknown): string | null | undefined => {
  if (value === null) {
    return null;
  }
  return asString(value);
};

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asNullableNumber = (value: unknown): number | null | undefined => {
  if (value === null) {
    return null;
  }
  return asNumber(value);
};

const asRecordArray = (value: unknown): UnknownRecord[] =>
  Array.isArray(value) ? value.map((item) => asRecord(item)) : [];

const toPublisherSummary = (value: unknown): PublisherSummary | null => {
  const record = asRecord(value);
  const id = asString(record.id);
  if (!id) {
    return null;
  }

  const name = asString(record.name);
  return name ? { id, name } : { id };
};

export type ClassroomSummary = {
  id: string;
  name?: string;
  joinCode?: string;
  status: ClassroomStatus;
  courseId?: string;
  course?: ClassroomCourseSummary;
};

export type ClassroomCourseSummary = {
  id?: string;
  code?: string;
  name?: string;
  term?: string;
  courseLabel?: string;
  status?: CourseStatus;
};

export type ClassroomListResponse = {
  items: (ClassroomSummary & { version: number; teacherId: string })[];
  page: number;
  limit: number;
  total: number;
};

export type CourseSummary = {
  id: string;
  code?: string;
  name?: string;
  term?: string;
  courseLabel?: string;
  status: CourseStatus;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type CourseListResponse = {
  items: (CourseSummary & { version: number; createdBy: string })[];
  page: number;
  limit: number;
  total: number;
};

export type CreateCourseRequest = {
  code: string;
  name: string;
  term: string;
  courseLabel?: TaskCourseLabel;
};

export type UpdateCourseRequest = {
  expectedVersion: number;
  code?: string;
  name?: string;
  term?: string;
  courseLabel?: TaskCourseLabel | "";
  status?: CourseStatus;
};

export const COURSE_STATUSES = ["ACTIVE", "ARCHIVED"] as const;
export type CourseStatus = (typeof COURSE_STATUSES)[number];

type CourseSummaryWithLabel = CourseSummary & { courseLabel?: TaskCourseLabel };
export type CourseDetailResponse = CourseSummaryWithLabel & {
  version: number;
  createdBy: string;
  code: string;
  name: string;
  term: string;
};
export type CourseCreateResponse = CourseDetailResponse;
export type CourseUpdateResponse = CourseDetailResponse;

export type CourseOverviewErrorItem = {
  code?: string;
  count?: number;
};

export type CourseOverviewItem = {
  classroomId: string;
  name?: string;
  studentsCount?: number;
  publishedClassroomTasks?: number;
  distinctStudentsSubmitted?: number;
  overallSubmissionCoverage: number;
  submissionRate?: number;
  lateSubmissionsCount?: number;
  lateStudentsCount?: number;
  aiJobsTotal?: number;
  aiPendingJobs?: number;
  aiFailedJobs?: number;
  aiSuccessRate?: number | null;
  topErrors: CourseOverviewErrorItem[];
};

export type CourseOverviewResponse = {
  course: CourseSummary;
  window?: string;
  generatedAt?: string;
  page: number;
  limit: number;
  total: number;
  items: CourseOverviewItem[];
};

export type ClassroomTaskSummary = {
  rubric?: Record<string, unknown>;
  classroomTaskId: string;
  taskId: string;
  title: string;
  description: string;
  status: ClassroomTaskStatus;
  taskStatus: LearningTaskStatus;
  knowledgeModule: string;
  dueAt?: string;
  allowLate?: boolean;
  taskPublisher?: PublisherSummary | null;
  publishedAt: string;
};

export type CreateClassroomRequest = {
  courseId: string;
  name: string;
};

export type UpdateClassroomRequest = {
  expectedVersion: number;
  name?: string;
  status?: ClassroomStatus;
};

export type ClassroomDetailResponse = ClassroomSummary & {
  version: number;
  teacherId: string;
  courseId: string;
  joinCode: string;
  name: string;
};
export type ClassroomEditDetailResponse = ClassroomDetailResponse;
export type ClassroomCreateResponse = ClassroomDetailResponse;
export type ClassroomUpdateResponse = ClassroomDetailResponse;

export type ClassroomTasksResponse = TaskPage<ClassroomTaskSummary>;

export type TeacherDashboardTaskItem = {
  classroomTaskId: string;
  title: string;
  dueAt: string | null;
  classroomTaskStatus: ClassroomTaskStatus;
  taskTemplateStatus: string | null;
  taskPublisher: PublisherSummary | null;
  submissionsCount: number;
  distinctStudentsSubmitted: number;
  lateSubmissionsCount: number;
  lateDistinctStudentsCount: number;
  aiFeedback: {
    pending: number;
    running: number;
    succeeded: number;
    failed: number;
    dead: number;
    notRequested: number;
  };
  topTags: { tag: string; count: number }[];
};

export const TEACHER_CLASSROOM_ARCHIVE_SUGGESTION_REASONS = [
  "NO_ACTIVE_TASKS",
  "NO_RECENT_SUBMISSIONS",
  "NO_ACTIVE_TASKS_AND_NO_RECENT_SUBMISSIONS",
] as const;

export type TeacherClassroomArchiveSuggestionReason =
  (typeof TEACHER_CLASSROOM_ARCHIVE_SUGGESTION_REASONS)[number];

export type TeacherClassroomArchiveSuggestion = {
  suggested: boolean;
  reason: TeacherClassroomArchiveSuggestionReason | null;
  message: string | null;
  lastSubmissionAt: string | null;
  latestActiveTaskDueAt: string | null;
  inactiveDays: number | null;
};

export type DashboardResponse = {
  classroom: { id: string; name: string; status: ClassroomStatus };
  summary: { studentsCount: number; publishedTasksCount: number; lateStudentsTotal: number };
  archiveSuggestion: TeacherClassroomArchiveSuggestion;
  tasks: TeacherDashboardTaskItem[];
};

export type ClassroomTask = {
  difficulty?: string;
  rubric?: Record<string, unknown>;
  id: string;
  classroomId?: string;
  taskId: string;
  status: ClassroomTaskStatus;
  title: string;
  description: string;
  knowledgeModule: string;
  dueAt?: string;
  allowLate?: boolean;
  taskStatus: LearningTaskStatus;
  taskPublisher?: PublisherSummary | null;
  publishedAt: string;
  raw: UnknownRecord;
};

export type SubmitTaskResponse = Omit<ClassroomTask, "publishedAt" | "taskStatus"> & {
  publishedAt: unknown;
  taskStatus: LearningTaskStatus | undefined;
};

export type TaskCreateRequest = {
  title: string;
  description: string;
  dueAt?: string;
  allowLate?: boolean;
  feedbackEnabled?: boolean;
  taskId?: string;
};

export type PublishClassroomTaskRequest = {
  taskId: string;
  dueAt?: string;
  settings?: {
    allowLate?: boolean;
  };
};

export type UpdateClassroomTaskStatusRequest = {
  status: ClassroomTaskStatus;
};

export type UpdateClassroomTaskRequest = {
  dueAt?: string | null;
  allowLate?: boolean;
};

export const LEARNING_TASK_STATUSES = [
  "DRAFT",
  "PUBLISHED",
  "ARCHIVED",
] as const;
export type LearningTaskStatus = (typeof LEARNING_TASK_STATUSES)[number];

export type CreateLearningTaskRequest = {
  difficulty?: TaskDifficultyInputValue;
  title: string;
  description: string;
  knowledgeModule: string;
  courseLabel?: string;
  visibility?: TaskTemplateVisibility;
  status: "DRAFT" | "PUBLISHED";
  rubric?: Record<string, unknown>;
  aiContextRefs?: TaskAiContextRef[];
};

export type UpdateLearningTaskRequest = {
  expectedVersion: number;
  difficulty?: TaskDifficultyInputValue;
  title?: string;
  description?: string;
  knowledgeModule?: string;
  courseLabel?: string | null;
  visibility?: TaskTemplateVisibility;
  rubric?: Record<string, unknown>;
  aiContextRefs?: TaskAiContextRef[];
};

export type ListLearningTasksRequest = {
  page?: number;
  limit?: number;
  scope?: TaskTemplateScope;
  status?: LearningTaskStatus;
  knowledgeModule?: string;
  courseLabel?: TaskCourseLabel;
};

export type ListPublishableTaskTemplatesRequest = {
  page?: number;
  limit?: number;
  courseLabel?: TaskCourseLabel;
  onlyMine?: boolean;
  knowledgeModule?: string;
};

export type PublishableTaskTemplate = {
  difficulty?: TaskDifficultyInputValue;
  id: string;
  title: string;
  description: string;
  status: LearningTaskStatus;
  knowledgeModule: string;
  courseLabel?: string;
  visibility?: string;
  publisher?: PublisherSummary | null;
};

export type LearningTaskOption = PublishableTaskTemplate & {
  version: number;
  createdById: string;
  createdAt: string;
  updatedAt: string;
  rubric?: Record<string, unknown> | null;
  aiContextRefs?: TaskAiContextRef[];
  raw: UnknownRecord;
};

export type PublisherSummary = {
  id: string;
  name?: string;
};

type TaskPage<T> = {
  items: T[];
  page: number;
  limit: number;
  total: number;
};

export type LearningTaskListResponse = TaskPage<LearningTaskOption> & {
  raw: unknown;
};

export type PublishableTaskTemplateListResponse =
  TaskPage<PublishableTaskTemplate>;

export type LearningTaskDetailResponse = LearningTaskOption & {
  courseLabel?: TaskCourseLabel;
  visibility: TaskTemplateVisibility;
};
export type LearningTaskCreateResponse = LearningTaskDetailResponse;
export type LearningTaskUpdateResponse = LearningTaskDetailResponse;

export type ClassroomTaskSubmissionItem = {
  submissionId: string;
  studentId?: string;
  studentName: string | null;
  submittedAt: string;
  aiFeedbackStatus: AiStatus;
  attemptNo: number;
  feedbackCount: number;
};

export type ClassroomTaskSubmissionsResponse = {
  items: ClassroomTaskSubmissionItem[];
  page: number;
  limit: number;
  total: number;
};

export type TeacherFeedbackItem = FeedbackItem;

export type AuthoredTeacherFeedbackItem = Extract<TeacherFeedbackItem, { source: "TEACHER" }>;

export type TeacherFeedbackListResponse = ListFeedbackResponse;

export type CreateTeacherFeedbackRequest = {
  expectedRevision: number;
  source: "TEACHER";
  severity: string;
  message: string;
  suggestion?: string;
  tags?: string[];
  scoreHint?: number;
};

export type UpdateTeacherFeedbackRequest = {
  severity?: string;
  message?: string;
  suggestion?: string;
  tags?: string[];
  scoreHint?: number;
  expected?: { message?: string; suggestion?: string | null };
};

export type TeacherFeedbackWriteRequest = CreateTeacherFeedbackRequest | UpdateTeacherFeedbackRequest;

export type SubmissionDetailResponse = StudentSubmissionDetailResponse;

export type TeacherSubmissionContext = {
  submissionId: string;
  classroomId?: string;
  classroomTaskId?: string;
  taskTitle?: string;
  studentName?: string;
  language?: string;
  submittedAt?: string;
  attemptNo?: number;
  isLate?: boolean;
  lateBySeconds?: number;
  codeText?: string;
};

export type GroupedTeacherFeedbackItems = {
  teacher: TeacherFeedbackItem[];
  ai: TeacherFeedbackItem[];
};

export const LEARNING_TRAJECTORY_WINDOWS = ["24h", "7d", "30d", "all"] as const;

export type LearningTrajectoryResponse = {
  classroomId: string;
  classroomTaskId: string;
  window: (typeof LEARNING_TRAJECTORY_WINDOWS)[number];
  generatedAt?: string;
  page: number;
  limit: number;
  total: number;
  items: LearningTrajectoryItem[];
};

type LearningTrajectoryStudentPublic = {
  id: string;
  name: string | null;
  studentNo: string | null;
  email: string | null;
};

type LearningTrajectoryTag = { tag: string; count: number };

type LearningTrajectoryTrend = {
  errorCountFirst?: number | null;
  errorCountLatest?: number | null;
  errorDelta: number | null;
  topTagsFirst: LearningTrajectoryTag[];
  topTagsLatest: LearningTrajectoryTag[];
};

type LearningTrajectoryAttempt = {
  submissionId: string;
  attemptNo: number;
  createdAt: string;
  isLate: boolean;
  lateBySeconds: number;
  aiFeedbackStatus: AiStatus;
  feedbackCount: number;
  feedbackSummary: {
    totalItems: number;
    severityBreakdown: { ERROR: number };
  };
};

type LearningTrajectoryItem = {
  studentId: string;
  studentName: string | null;
  student: LearningTrajectoryStudentPublic;
  attemptsCount: number;
  latestAttemptAt: string | null;
  latestAiFeedbackStatus: AiStatus | null;
  trend: LearningTrajectoryTrend;
  attempts: LearningTrajectoryAttempt[];
};

export type ReviewPackResponse = {
  overview: ReviewPackOverview;
  commonIssues: {
    topTags: ReviewPackIssueCount[];
    topSeverities: ReviewPackIssueCount[];
  };
  examples: ReviewPackExampleItem[];
  studentTiers: ReviewPackStudentTiers;
};

export type ReviewPackOverview = {
  studentsCount: number;
  submittedStudentsCount: number;
  submissionRate: number;
  attemptsDistribution: Record<"0" | "1" | "2" | "3plus", number>;
  lateSubmissionsCount: number;
  lateStudentsCount: number;
  ai: { jobsTotal: number; successRate: number };
};

export type ReviewPackIssueCount = { label: string; count: number };

export type ReviewPackExampleItem = {
  feedbackId: string;
  submissionId: string;
  attemptNo: number;
  severity: string;
  message: string;
  suggestion?: string;
  source: string;
  primaryTag: string;
  matchedTags: string[];
  tags: string[];
};

export type ReviewPackStudentIdentity = {
  studentId: string;
  studentName: string;
  studentNo: string | null;
};

export type ReviewPackTierStudentItem = ReviewPackStudentIdentity & {
  attemptsCount: number;
  latestErrorCount: number;
};

export type ReviewPackStudentTiers = {
  good: ReviewPackTierStudentItem[];
  watch: ReviewPackTierStudentItem[];
  notSubmitted: ReviewPackStudentIdentity[];
};

const AI_METRICS_JOB_KEYS = ["total", "pending", "running", "succeeded", "failed", "dead"] as const;

export type AiMetricsResponse = {
  summary: {
    jobs: Record<(typeof AI_METRICS_JOB_KEYS)[number], number>;
    successRate: number;
    avgAttempts: number;
    avgLatencyMs: number | null;
  };
  feedback: {
    avgItemsPerSubmission: number;
    totalItems: number;
    topTags: ReportCount<"tag">[];
  };
  errors: ReportCount<"code">[];
  hasCoreData: boolean;
};

const WEEKLY_REPORT_WINDOWS = ["1h", "24h", "7d", "30d", "all"] as const;
const WEEKLY_PROGRESS_COUNTS = [
  "studentsCount", "publishedClassroomTasks", "dueClassroomTasks",
  "distinctStudentsSubmitted", "lateSubmissionsCount", "lateStudentsCount",
] as const;
const WEEKLY_JOB_COUNTS = ["total", "succeeded", "failed", "pending", "running", "dead"] as const;
const WEEKLY_AI_RATIOS = ["successRate", "rateLimitRatio", "timeoutRatio"] as const;
const ASSESSMENT_ROW_COUNTS = [
  "submittedTasksCount", "publishedTasksCount", "iteratedTasksCount",
  "aiRequestedCount", "aiSucceededCount", "aiRequestedTasksCount", "aiSucceededTasksCount",
] as const;
const ASSESSMENT_ROW_MEANS = ["avgWarnItems", "avgErrorItems"] as const;
const ASSESSMENT_RUBRIC_WEIGHTS = [
  "submittedTasksRate", "submissionsCount", "aiRequestQualityProxy", "codeQualityProxy",
] as const;
export const PROCESS_ASSESSMENT_WINDOWS = ["term", "7d", "30d", "all"] as const;

type ReportCount<Key extends string> = Record<Key, string> & { count: number };

export type WeeklyReportResponse = {
  classroom: { name: string };
  window: (typeof WEEKLY_REPORT_WINDOWS)[number];
  generatedAt: string;
  progress: Record<(typeof WEEKLY_PROGRESS_COUNTS)[number] | "submissionRate", number>;
  atRisk: { notSubmittedStudentsCount: number };
  aiHealth: Record<(typeof WEEKLY_AI_RATIOS)[number], number> & {
    jobs: Record<(typeof WEEKLY_JOB_COUNTS)[number], number>;
    errors: ReportCount<"code">[];
  };
  topTags: ReportCount<"tag">[];
};

export type ProcessAssessmentItem = Record<
  (typeof ASSESSMENT_ROW_COUNTS)[number] | (typeof ASSESSMENT_ROW_MEANS)[number] | "submittedTasksRate" | "score",
  number
> & {
  studentId: string;
  studentName: string;
  studentNo: string | null;
  riskLevel: "LOW" | "MEDIUM" | "HIGH";
  topTags: ReportCount<"tag">[];
};

export type ProcessAssessmentResponse = {
  classroomId: string;
  window: (typeof PROCESS_ASSESSMENT_WINDOWS)[number];
  page: number;
  limit: number;
  total: number;
  items: ProcessAssessmentItem[];
  generatedAt: string;
  rubric: Record<(typeof ASSESSMENT_RUBRIC_WEIGHTS)[number], number>;
};

export type AiLearningAnalyticsEvidenceSummary = {
  sourceUncertainComparableCount: number;
  modelChangedComparableCount: number;
  simulatedExcludedSampleCount: number;
};

export const AI_LEARNING_ANALYTICS_COMPARISON_WARNINGS = [
  "EMPTY_FEEDBACK",
  "SIMULATED_REVIEW_EXCLUDED",
  "SOURCE_UNKNOWN",
  "MODEL_UNKNOWN",
  "MODEL_CHANGED",
  "TIME_UNKNOWN",
] as const;
export type AiLearningAnalyticsComparisonWarning =
  (typeof AI_LEARNING_ANALYTICS_COMPARISON_WARNINGS)[number];
export type AiLearningAnalyticsReviewEndpoint = {
  submissionId: string;
  attemptNo: number;
  contentRevision: number;
  submittedAt: string;
  lastEditedAt: string | null;
  contentVersionAt: string | null;
  feedbackCompletedAt: string | null;
  provider: string | null;
  model: string | null;
};

export const AI_LEARNING_ANALYTICS_WINDOWS = ["all", "7d", "30d"] as const;
export type AiLearningAnalyticsWindow =
  (typeof AI_LEARNING_ANALYTICS_WINDOWS)[number];

export const AI_LEARNING_ANALYTICS_METHODOLOGY_VERSIONS = [
  "AI_FEEDBACK_INTERVENTION_V1_2",
] as const;
export type AiLearningAnalyticsMethodologyVersion =
  (typeof AI_LEARNING_ANALYTICS_METHODOLOGY_VERSIONS)[number];

export const AI_LEARNING_ANALYTICS_GROWTH_TRENDS = [
  "IMPROVING",
  "STABLE",
  "DECLINING",
  "INSUFFICIENT_DATA",
] as const;
export type AiLearningAnalyticsGrowthTrend =
  (typeof AI_LEARNING_ANALYTICS_GROWTH_TRENDS)[number];

export const AI_LEARNING_ANALYTICS_OUTCOMES = [
  "IMPROVED",
  "STABLE",
  "REGRESSED",
  "NOT_COMPARABLE",
] as const;
export type AiLearningAnalyticsOutcome =
  (typeof AI_LEARNING_ANALYTICS_OUTCOMES)[number];

export const AI_LEARNING_ANALYTICS_DETAILED_OUTCOMES = [
  "IMPROVED",
  "REMAINED_CLEAN",
  "UNCHANGED_WITH_ISSUES",
  "REGRESSED",
  "NOT_COMPARABLE",
] as const;
export type AiLearningAnalyticsDetailedOutcome =
  (typeof AI_LEARNING_ANALYTICS_DETAILED_OUTCOMES)[number];

export const AI_LEARNING_ANALYTICS_OVERALL_OUTCOMES = [
  "INSUFFICIENT_DATA",
  "IMPROVED_OVERALL",
  "NO_NET_CHANGE",
  "REGRESSED_OVERALL",
] as const;
export type AiLearningAnalyticsOverallOutcome =
  (typeof AI_LEARNING_ANALYTICS_OVERALL_OUTCOMES)[number];

export const AI_LEARNING_ANALYTICS_ENGAGEMENT_STATUSES = [
  "NO_SUBMISSION",
  "SUBMITTED_WITHOUT_AI_REQUEST",
  "AI_REQUESTED_WITHOUT_DELIVERY",
  "AI_DELIVERED_WITHOUT_REVISION",
  "REVISED_WITHOUT_COMPARABLE",
  "QUALITY_COMPARABLE",
] as const;
export type AiLearningAnalyticsEngagementStatus =
  (typeof AI_LEARNING_ANALYTICS_ENGAGEMENT_STATUSES)[number];

export type AiLearningAnalyticsContext = {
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

export type AiLearningAnalyticsMethodology = {
  scope: string;
  version: AiLearningAnalyticsMethodologyVersion;
  sampleUnit: string;
  qualityProxy: string;
  disclaimer: string;
};

export type AiLearningAnalyticsSummary = {
  activeStudentsCount: number;
  submittedStudentTaskCount: number;
  aiRequestedStudentTaskCount: number;
  aiDeliveredStudentTaskCount: number;
  postFeedbackResubmittedStudentTaskCount: number;
  postFeedbackRevisedStudentTaskCount: number;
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
  evidenceSummary: AiLearningAnalyticsEvidenceSummary;
  averageIssueLoadBefore: number | null;
  averageIssueLoadAfter: number | null;
  averageIssueLoadDelta: number | null;
};

export type AiLearningAnalyticsTaskTrend = {
  classroomTaskId: string;
  taskId: string;
  taskTitle: string;
  publishedAt: string;
  submittedStudentCount: number;
  aiRequestedStudentCount: number;
  aiDeliveredStudentCount: number;
  postFeedbackResubmittedStudentCount: number;
  postFeedbackRevisedStudentCount: number;
  postFeedbackCodeChangedStudentCount: number;
  qualityComparableStudentCount: number;
  improvedStudentCount: number;
  remainedCleanStudentCount: number;
  unchangedWithIssuesStudentCount: number;
  stableStudentCount: number;
  regressedStudentCount: number;
  aiTaskCoverageRate: number | null;
  postFeedbackResubmissionRate: number | null;
  postFeedbackRevisionRate: number | null;
  postFeedbackCodeChangeRate: number | null;
  qualityComparableRate: number | null;
  improvedRate: number | null;
  remainedCleanRate: number | null;
  unchangedWithIssuesRate: number | null;
  regressedRate: number | null;
  evidenceSummary: AiLearningAnalyticsEvidenceSummary;
  averageIssueLoadBefore: number | null;
  averageIssueLoadAfter: number | null;
  averageIssueLoadDelta: number | null;
};

export type AiLearningAnalyticsOverviewResponse = {
  context: AiLearningAnalyticsContext;
  methodology: AiLearningAnalyticsMethodology;
  summary: AiLearningAnalyticsSummary;
  taskTrends: AiLearningAnalyticsTaskTrend[];
};

export type AiLearningAnalyticsStudentMetrics = {
  submittedTasksCount: number;
  aiRequestedTasksCount: number;
  aiDeliveredTasksCount: number;
  postFeedbackResubmittedTasksCount: number;
  postFeedbackRevisedTasksCount: number;
  postFeedbackCodeChangedTasksCount: number;
  qualityComparableTasksCount: number;
  improvedTasksCount: number;
  remainedCleanTasksCount: number;
  unchangedWithIssuesTasksCount: number;
  stableTasksCount: number;
  regressedTasksCount: number;
  evidenceSummary: AiLearningAnalyticsEvidenceSummary;
  averageIssueLoadBefore: number | null;
  averageIssueLoadAfter: number | null;
  averageIssueLoadDelta: number | null;
  overallOutcome: AiLearningAnalyticsOverallOutcome;
  engagementStatus: AiLearningAnalyticsEngagementStatus;
  postFeedbackRevisionRate: number | null;
  growthTrend?: AiLearningAnalyticsGrowthTrend;
};

export type AiLearningAnalyticsStudentItem =
  AiLearningAnalyticsStudentMetrics & {
    studentId: string;
    studentName: string;
    studentNo: string | null;
  };

export type AiLearningAnalyticsStudentsResponse = {
  methodology: AiLearningAnalyticsMethodology;
  context: AiLearningAnalyticsContext;
  page: number;
  limit: number;
  total: number;
  activeStudentsTotal: number;
  filters: {
    q: string | null;
    overallOutcome: AiLearningAnalyticsOverallOutcome | null;
    engagementStatus: AiLearningAnalyticsEngagementStatus | null;
  };
  items: AiLearningAnalyticsStudentItem[];
};

export type AiLearningAnalyticsReportResponse = {
  overview: AiLearningAnalyticsOverviewResponse;
  students: AiLearningAnalyticsStudentsResponse;
};

export type AiLearningAnalyticsTaskPoint = {
  classroomTaskId: string;
  taskId: string;
  taskTitle: string;
  publishedAt: string;
  attemptsCount: number;
  aiRequested: boolean;
  aiDelivered: boolean;
  postFeedbackResubmitted: boolean;
  postFeedbackRevised: boolean;
  baselineReview: AiLearningAnalyticsReviewEndpoint | null;
  comparisonReview: AiLearningAnalyticsReviewEndpoint | null;
  latestRevision: AiLearningAnalyticsReviewEndpoint | null;
  hasNewerUncomparedRevision: boolean | null;
  comparisonWarnings: AiLearningAnalyticsComparisonWarning[];
  postFeedbackCodeChanged: boolean;
  qualityComparable: boolean;
  issueLoadBefore: number | null;
  issueLoadAfter: number | null;
  issueLoadDelta: number | null;
  detailedOutcome: AiLearningAnalyticsDetailedOutcome;
  outcome?: AiLearningAnalyticsOutcome;
};

export type AiLearningAnalyticsStudentDetailResponse = {
  context: AiLearningAnalyticsContext;
  methodology: AiLearningAnalyticsMethodology;
  student: {
    studentId: string;
    studentName: string;
    studentNo: string | null;
  };
  summary: AiLearningAnalyticsStudentMetrics;
  taskPoints: AiLearningAnalyticsTaskPoint[];
};

export type ExportSnapshotResponse = {
  classroomId: string;
  window: "7d" | "30d" | "term";
  meta: UnknownRecord;
  notes: string[];
  summary: UnknownRecord;
  raw: UnknownRecord;
};

export type ClassroomStudent = {
  id: string;
  enrollmentVersion: number;
  name: string | null;
  email: string;
  studentNo: string | null;
  status: "ACTIVE" | "REMOVED";
  joinedAt: string;
};

export type ClassroomStudentsResponse = {
  items: ClassroomStudent[];
  total: number;
  page: number;
  limit: number;
};

const requireTeacherEntityId = (value: unknown, errorMessage: string, expectedId?: string): string => {
  if (!isObjectIdString(value) || (expectedId !== undefined && !isSameObjectId(value, expectedId))) {
    throw new Error(errorMessage);
  }
  return value;
};

const readTeacherEntityPage = (record: UnknownRecord, errorMessage: string) => {
  const { items } = record;
  const total = asNumber(record.total);
  const page = asNumber(record.page);
  const limit = asNumber(record.limit);
  if (
    !Array.isArray(items) ||
    total === undefined || !Number.isSafeInteger(total) || total < 0 ||
    page === undefined || !Number.isSafeInteger(page) || page < 1 ||
    limit === undefined || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
  ) {
    throw new Error(errorMessage);
  }
  return { items: items as unknown[], total, page, limit };
};

const readClassroomIdentity = (record: UnknownRecord, expectedId?: string) => ({
  id: requireTeacherEntityId(record.id, "Invalid classroom response", expectedId),
  status: requireClassroomStatus(record.status),
});

const readClassroomFields = (record: UnknownRecord, expectedId?: string) => ({
  ...readClassroomIdentity(record, expectedId),
  joinCode: asString(record.joinCode),
  courseId: asString(record.courseId),
  course: toClassroomCourseSummary(record.course),
});

export const toClassroomSummary = (value: unknown, expectedId?: string): ClassroomSummary => {
  const record = asRecord(value);
  return { ...readClassroomFields(record, expectedId), name: asString(record.name) };
};

const readCourseLabel = (value: unknown): TaskCourseLabel | undefined => {
  if (value === undefined) return undefined;
  const courseLabel = TASK_COURSE_LABELS.find((label) => label === value);
  if (courseLabel === undefined) throw new Error("Invalid course response");
  return courseLabel;
};

const toClassroomCourseSummary = (
  value: unknown,
): ClassroomCourseSummary | undefined => {
  const record = asRecord(value);
  const course = {
    id: asString(record.id),
    code: asString(record.code),
    name: asString(record.name),
    term: asString(record.term),
    courseLabel: asOptionalString(record.courseLabel),
    status: record.status === undefined ? undefined : requireCourseStatus(record.status),
  };
  const hasReadableCourse =
    Boolean(course.id) ||
    Boolean(course.code) ||
    Boolean(course.name) ||
    Boolean(course.term) ||
    Boolean(course.courseLabel) ||
    Boolean(course.status);
  return hasReadableCourse ? course : undefined;
};

const classroomVersionFields = (record: UnknownRecord) => ({
  version: requireRecordVersion(record.version, "Invalid classroom response"),
  teacherId: requireTeacherEntityId(record.teacherId, "Invalid classroom response"),
});

export const toClassroomEditDetailResponse = (
  payload: unknown,
  expectedId?: string,
): ClassroomEditDetailResponse => {
  const source = asRecord(payload);
  const { name, joinCode } = source;
  if (typeof name !== "string" || typeof joinCode !== "string" || !joinCode.trim()) {
    throw new Error("Invalid classroom response");
  }
  return {
    ...readClassroomFields(source, expectedId),
    ...classroomVersionFields(source),
    courseId: requireTeacherEntityId(source.courseId, "Invalid classroom response"),
    name,
    joinCode,
  };
};

export const toClassroomDetailResponse = (
  payload: unknown,
  expectedId?: string,
): ClassroomDetailResponse => {
  const detail = toClassroomEditDetailResponse(payload, expectedId);
  return { ...detail, name: detail.name.trim() };
};

export const toClassroomCreateResponse = (payload: unknown): ClassroomCreateResponse => {
  const classroom = toClassroomEditDetailResponse(payload);
  if (classroom.version !== 0 || classroom.status !== "ACTIVE") throw new Error("Invalid classroom response");
  return classroom;
};

export const toClassroomUpdateResponse = toClassroomEditDetailResponse;

export const toEnrollmentResponse = (payload: unknown) => {
  const classroom = toClassroomEditDetailResponse(payload);
  const { userId, status, version } = asRecord(asRecord(payload).enrollment);
  if (!isObjectIdString(userId) || (status !== "ACTIVE" && status !== "REMOVED")) {
    throw new Error("Invalid enrollment response");
  }
  return {
    ...classroom,
    enrollment: { userId, status, version: requireRecordVersion(version, "Invalid enrollment response") } as const,
  };
};

export const toClassroomListResponse = (
  payload: unknown,
): ClassroomListResponse => {
  const page = readTeacherEntityPage(asRecord(payload), "Invalid classroom list response");
  return {
    ...page,
    items: page.items.map((item) => ({
      ...toClassroomSummary(item),
      ...classroomVersionFields(asRecord(item)),
    })),
  };
};

const courseVersionFields = (record: UnknownRecord) => ({
  version: requireRecordVersion(record.version, "Invalid course response"),
  createdBy: requireTeacherEntityId(record.createdBy, "Invalid course response"),
});

const readCourseOptionFields = (record: UnknownRecord, expectedId?: string) => ({
  id: requireTeacherEntityId(record.id, "Invalid course response", expectedId),
  code: asString(record.code),
  createdBy: asString(record.createdBy),
});

const readCourseFields = (record: UnknownRecord, expectedId?: string) => ({
  ...readCourseOptionFields(record, expectedId),
  status: requireCourseStatus(record.status),
  createdAt: asString(record.createdAt),
  updatedAt: asString(record.updatedAt),
});

const readCourseSummaryFields = (record: UnknownRecord, expectedId?: string) => ({
  ...readCourseFields(record, expectedId),
  name: asString(record.name),
  term: asString(record.term),
});

export const toCourseSummary = (value: unknown, expectedId?: string): CourseSummaryWithLabel => {
  const record = asRecord(value);
  return {
    ...readCourseSummaryFields(record, expectedId),
    courseLabel: readCourseLabel(record.courseLabel),
  };
};

export const toCourseDetailResponse = (
  payload: unknown,
  expectedId?: string,
): CourseDetailResponse => {
  const source = asRecord(payload);
  const { name, term, code } = source;
  if (typeof name !== "string" || typeof term !== "string" || typeof code !== "string") {
    throw new Error("Invalid course response");
  }
  return {
    ...readCourseFields(source, expectedId),
    ...courseVersionFields(source),
    code: code.trim(),
    courseLabel: readCourseLabel(source.courseLabel),
    name,
    term,
  };
};

export const toCourseCreateResponse = (payload: unknown): CourseCreateResponse => {
  const course = toCourseDetailResponse(payload);
  if (course.version !== 0 || course.status !== "ACTIVE") throw new Error("Invalid course response");
  return course;
};

export const toCourseUpdateResponse = toCourseDetailResponse;

const toCourseOverviewErrorItem = (value: unknown): CourseOverviewErrorItem => {
  const record = asRecord(value);
  return {
    code: asString(record.code),
    count: asNumber(record.count),
  };
};

const toCourseOverviewItem = (value: unknown): CourseOverviewItem => {
  const record = asRecord(value);
  const aiRecord = asRecord(safeGet(record, "ai", undefined));
  const overallSubmissionCoverage = asNumber(record.overallSubmissionCoverage);
  if (overallSubmissionCoverage === undefined) throw new Error("Invalid course overview row");

  return {
    classroomId: requireTeacherEntityId(record.classroomId, "Invalid course overview row"),
    name: asString(record.name),
    studentsCount: asNumber(record.studentsCount),
    publishedClassroomTasks: asNumber(record.publishedClassroomTasks),
    distinctStudentsSubmitted: asNumber(record.distinctStudentsSubmitted),
    overallSubmissionCoverage,
    submissionRate: asNumber(record.submissionRate),
    lateSubmissionsCount: asNumber(record.lateSubmissionsCount),
    lateStudentsCount: asNumber(record.lateStudentsCount),
    aiJobsTotal: asNumber(aiRecord.jobsTotal),
    aiPendingJobs: asNumber(aiRecord.pendingJobs),
    aiFailedJobs: asNumber(aiRecord.failedJobs),
    aiSuccessRate: asNullableNumber(aiRecord.aiSuccessRate),
    topErrors: asRecordArray(safeGet(aiRecord, "topErrors", undefined)).map(
      (item) => toCourseOverviewErrorItem(item),
    ),
  };
};

export const toCourseListResponse = (payload: unknown): CourseListResponse => {
  const page = readTeacherEntityPage(asRecord(payload), "Invalid course list response");
  return {
    ...page,
    items: page.items.map((item) => {
      const record = asRecord(item);
      return {
        ...readCourseSummaryFields(record),
        ...courseVersionFields(record),
        courseLabel: asOptionalString(record.courseLabel),
      };
    }),
  };
};

export const toClassroomCreationCourseListResponse = (payload: unknown) => {
  const page = readTeacherEntityPage(asRecord(payload), "Invalid course list response");
  return {
    ...page,
    items: page.items.map((item) => {
      const record = asRecord(item);
      return { ...readCourseOptionFields(record), name: asString(record.name) };
    }),
  };
};

export const toClassroomCreationCourseResponse = (payload: unknown) => {
  const record = asRecord(payload);
  return { ...readCourseOptionFields(record), name: asOptionalString(record.name) };
};

export const toCourseOverviewResponse = (
  payload: unknown,
  expectedId?: string,
): CourseOverviewResponse => {
  const record = asRecord(payload);
  const page = readTeacherEntityPage(record, "Invalid course overview response");
  return {
    ...page,
    course: toCourseSummary(record.course, expectedId),
    window: asString(record.window),
    generatedAt: asString(record.generatedAt),
    items: page.items.map(toCourseOverviewItem),
  };
};

const readTemplateStatus = (value: unknown) =>
  LEARNING_TASK_STATUSES.find((status) => status === value);

const readTaskId = (value: unknown): string | undefined => {
  const id = asString(value);
  return id === value ? id : undefined;
};

export const toClassroomTaskSummary = (value: unknown): ClassroomTaskSummary => {
  const task = toClassroomTask(value);
  return {
    rubric: task.rubric,
    classroomTaskId: task.id,
    taskId: task.taskId,
    title: task.title,
    description: task.description,
    status: task.status,
    taskStatus: task.taskStatus,
    knowledgeModule: task.knowledgeModule,
    dueAt: task.dueAt,
    allowLate: task.allowLate,
    taskPublisher: task.taskPublisher,
    publishedAt: task.publishedAt,
  };
};

const readClassroomTaskFields = (
  payload: unknown,
  expected?: { classroomId: string; classroomTaskId: string },
): Omit<SubmitTaskResponse, "publishedAt"> => {
  const record = asRecord(payload);
  const status = requireClassroomTaskStatus(record.status);
  const taskRecord = requireClassroomTaskContent(record.task);
  const { id, classroomId } = record;
  const taskId = readTaskId(record.taskId);
  const taskStatus = readTemplateStatus(taskRecord.status);
  const allowLate = readClassroomTaskAllowLate(record.settings);
  if (
    !isObjectIdString(id) || !taskId ||
    (expected !== undefined && (
      !isSameObjectId(classroomId, expected.classroomId) ||
      !isSameObjectId(id, expected.classroomTaskId)
    ))
  ) {
    throw new Error("Invalid classroom task response");
  }

  return {
    difficulty:
      typeof taskRecord.difficulty === "string"
        ? taskRecord.difficulty
        : undefined,
    rubric:
      taskRecord.rubric &&
      typeof taskRecord.rubric === "object" &&
      !Array.isArray(taskRecord.rubric)
        ? asRecord(taskRecord.rubric)
        : undefined,
    id,
    classroomId: readTaskId(classroomId),
    taskId,
    status,
    title: taskRecord.title,
    description: taskRecord.description,
    knowledgeModule: taskRecord.knowledgeModule,
    dueAt: readClassroomTaskDueAt(record.dueAt),
    allowLate,
    taskPublisher: toPublisherSummary(record.taskPublisher),
    taskStatus,
    raw: record,
  };
};

export const toClassroomTask = (
  payload: unknown,
  expected?: { classroomId: string; classroomTaskId: string },
): ClassroomTask => {
  const task = readClassroomTaskFields(payload, expected);
  const { taskStatus } = task;
  if (taskStatus === undefined) {
    throw new Error("Invalid classroom task response");
  }
  return {
    ...task,
    taskStatus,
    publishedAt: requireClassroomTaskPublishedAt(task.raw.publishedAt),
  };
};

export const toSubmitTaskResponse = (payload: unknown): SubmitTaskResponse => {
  const task = readClassroomTaskFields(payload);
  return { ...task, publishedAt: task.raw.publishedAt };
};

export const readPublishedClassroomTask = (
  payload: unknown,
  classroomId: string,
  request: PublishClassroomTaskRequest,
): { id: string; dueAt?: string; allowLate: boolean } => {
  const task = toSubmitTaskResponse(payload);
  const requestedAllowLate = request.settings?.allowLate;
  const matchesDeadline = request.dueAt === undefined
    ? task.dueAt === undefined
    : task.dueAt !== undefined && Date.parse(task.dueAt) === Date.parse(request.dueAt);
  if (
    !isSameObjectId(task.classroomId, classroomId) ||
    !isSameObjectId(task.taskId, request.taskId) ||
    task.status !== "ACTIVE" ||
    typeof task.allowLate !== "boolean" ||
    (requestedAllowLate !== undefined && task.allowLate !== requestedAllowLate) ||
    !matchesDeadline
  ) {
    throw new Error("Unexpected classroom task publish response");
  }
  return { id: task.id, dueAt: task.dueAt, allowLate: task.allowLate };
};

const toTaskTemplateFields = (record: UnknownRecord) => {
  const { title } = requireClassroomTaskContent(record);
  const { description, difficulty: rawDifficulty, knowledgeModule } = record;
  if (
    typeof description !== "string" ||
    typeof knowledgeModule !== "string" || !knowledgeModule.trim()
  ) {
    throw new Error("Invalid classroom task teaching content");
  }
  const id = readTaskId(record.id);
  const status = readTemplateStatus(record.status);
  const difficulty: TaskDifficultyInputValue | undefined =
    rawDifficulty === "" ? "" : readTaskDifficulty(rawDifficulty);
  if (!id || !status || (rawDifficulty !== undefined && difficulty === undefined)) {
    throw new Error("Invalid task template response");
  }
  return {
    difficulty,
    id,
    title,
    description,
    status,
    knowledgeModule,
    publisher: toPublisherSummary(record.publisher),
  };
};

function requireTaskTemplateResponseVisibility(value: unknown): TaskTemplateVisibility {
  const visibility = readTaskTemplateVisibility(value);
  if (visibility === undefined) {
    throw new Error("Invalid task template response");
  }
  return visibility;
}

const requireTaskTemplateTimestamp = (value: unknown): string => {
  if (isClassroomTaskTimestamp(value)) return value;
  throw new Error("Invalid task template timestamp");
};

const toLearningTaskFields = (record: UnknownRecord) => {
  const createdById = readTaskId(record.createdBy);
  const { rubric } = record;
  const rubricRecord = asRecord(rubric);
  if (!createdById || (rubric != null && rubric !== rubricRecord)) {
    throw new Error("Invalid task template response");
  }
  return {
    ...toTaskTemplateFields(record),
    version: requireRecordVersion(record.version, "Invalid task template response"),
    createdById,
    createdAt: requireTaskTemplateTimestamp(record.createdAt),
    updatedAt: requireTaskTemplateTimestamp(record.updatedAt),
    rubric: rubric == null ? rubric : rubricRecord,
    raw: record,
  };
};

const readOptionalTaskAiContextRefs = (value: unknown): TaskAiContextRef[] | undefined =>
  value === undefined ? undefined : readAiContextRefs(value, "response");

const toLearningTaskDetailFields = (record: UnknownRecord) => {
  const courseLabel = TASK_COURSE_LABELS.find((label) => label === record.courseLabel);
  if (record.courseLabel !== undefined && courseLabel === undefined) {
    throw new Error("Invalid task template response");
  }
  const task = toLearningTaskFields(record);
  if (!task.description.trim()) {
    throw new Error("Invalid classroom task teaching content");
  }
  return {
    ...task,
    courseLabel,
    visibility: requireTaskTemplateResponseVisibility(record.visibility),
  };
};

export const toLearningTaskOption = (value: unknown): LearningTaskDetailResponse => {
  const record = asRecord(value);
  return {
    ...toLearningTaskDetailFields(record),
    aiContextRefs: readOptionalTaskAiContextRefs(record.aiContextRefs),
  };
};

function toTaskPage<T>(
  payload: unknown,
  toItem: (record: UnknownRecord) => T,
): TaskPage<T> {
  const { items, page, limit, total } = asRecord(payload);
  if (
    !Array.isArray(items) ||
    typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 ||
    typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 ||
    typeof total !== "number" || !Number.isSafeInteger(total) || total < 0
  ) {
    throw new Error("Invalid task page response");
  }
  return { items: asRecordArray(items).map(toItem), page, limit, total };
}

export const toLearningTaskListResponse = (
  payload: unknown,
): LearningTaskListResponse => ({
  ...toTaskPage(payload, (record) => ({
    ...toLearningTaskFields(record),
    aiContextRefs: readOptionalTaskAiContextRefs(record.aiContextRefs),
    courseLabel: asOptionalString(record.courseLabel),
    visibility: asOptionalString(record.visibility),
  })),
  raw: payload,
});

export const toPublishableTaskTemplateListResponse = (
  payload: unknown,
): PublishableTaskTemplateListResponse =>
  toTaskPage(payload, (record) => ({
    ...toTaskTemplateFields(record),
    courseLabel: asOptionalString(record.courseLabel),
    visibility: asOptionalString(record.visibility),
  }));

export const toLearningTaskDetailResponse = (
  payload: unknown,
): LearningTaskDetailResponse => toLearningTaskOption(payload);

function requireCreatedTask(task: LearningTaskDetailResponse) {
  if (task.version !== 0 || task.status === "ARCHIVED" ||
    !isObjectIdString(task.id) || !isObjectIdString(task.createdById)) {
    throw new Error("Invalid task template creation response");
  }
  return task;
}

export const toLearningTaskCreateResponse = (
  payload: unknown,
): LearningTaskCreateResponse => requireCreatedTask(toLearningTaskOption(payload));

export function isConfirmedLearningTaskCreateResponse(
  payload: unknown,
  status: LearningTaskStatus,
  viewerId: string,
): boolean {
  try {
    const task = toLearningTaskCreateResponse(payload);
    return task.status === status && isSameObjectId(task.createdById, viewerId);
  } catch {
    return false;
  }
}

export const toLearningTaskUpdateResponse = (
  payload: unknown,
): LearningTaskUpdateResponse => toLearningTaskOption(payload);

export const toClassroomTasksResponse = (
  payload: unknown,
): ClassroomTasksResponse => toTaskPage(payload, toClassroomTaskSummary);

const normalizeTeacherClassroomArchiveSuggestionReason = (
  value: unknown,
): TeacherClassroomArchiveSuggestionReason | null => {
  const reason = asString(value);
  if (
    reason === "NO_ACTIVE_TASKS" ||
    reason === "NO_RECENT_SUBMISSIONS" ||
    reason === "NO_ACTIVE_TASKS_AND_NO_RECENT_SUBMISSIONS"
  ) {
    return reason;
  }
  return null;
};

const toTeacherClassroomArchiveSuggestion = (
  value: unknown,
): TeacherClassroomArchiveSuggestion => {
  const record = asRecord(value);
  const { suggested, latestActiveTaskDueAt } = record;
  if (typeof suggested !== "boolean") {
    throw new Error("Invalid classroom dashboard response");
  }

  return {
    suggested,
    reason: normalizeTeacherClassroomArchiveSuggestionReason(record.reason),
    message: asNullableString(record.message) ?? null,
    lastSubmissionAt: asNullableString(record.lastSubmissionAt) ?? null,
    latestActiveTaskDueAt: latestActiveTaskDueAt as string | null,
    inactiveDays: asNullableNumber(record.inactiveDays) ?? null,
  };
};

const requireDashboardCount = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid classroom dashboard response");
  }
  return value;
};

const toDashboardTaskItem = (value: unknown): TeacherDashboardTaskItem => {
  const record = asRecord(value);
  const classroomTaskId = asString(record.classroomTaskId);
  const title = asString(record.title);
  const { dueAt } = record;
  if (!classroomTaskId || !title || !isNullableClassroomTaskTimestamp(dueAt) || !Array.isArray(record.topTags)) {
    throw new Error("Invalid classroom dashboard response");
  }

  const aiFeedback = asRecord(record.aiFeedback);
  return {
    classroomTaskId,
    title,
    dueAt,
    classroomTaskStatus: requireClassroomTaskStatus(record.classroomTaskStatus),
    taskTemplateStatus: typeof record.taskTemplateStatus === "string"
      ? record.taskTemplateStatus
      : null,
    taskPublisher: toPublisherSummary(record.taskPublisher),
    submissionsCount: requireDashboardCount(record.submissionsCount),
    distinctStudentsSubmitted: requireDashboardCount(record.distinctStudentsSubmitted),
    lateSubmissionsCount: requireDashboardCount(record.lateSubmissionsCount),
    lateDistinctStudentsCount: requireDashboardCount(record.lateDistinctStudentsCount),
    aiFeedback: {
      pending: requireDashboardCount(aiFeedback.pending),
      running: requireDashboardCount(aiFeedback.running),
      succeeded: requireDashboardCount(aiFeedback.succeeded),
      failed: requireDashboardCount(aiFeedback.failed),
      dead: requireDashboardCount(aiFeedback.dead),
      notRequested: requireDashboardCount(aiFeedback.notRequested),
    },
    topTags: record.topTags.map((value) => {
      const { tag, count } = asRecord(value);
      if (typeof tag !== "string") {
        throw new Error("Invalid classroom dashboard response");
      }
      return { tag, count: requireDashboardCount(count) };
    }),
  };
};

export const toDashboardResponse = (payload: unknown): DashboardResponse => {
  const record = asRecord(payload);
  const classroom = asRecord(record.classroom);
  const id = asString(classroom.id);
  const name = asString(classroom.name);
  if (!id || !name || !Array.isArray(record.tasks)) {
    throw new Error("Invalid classroom dashboard response");
  }

  const summary = asRecord(record.summary);
  return {
    classroom: { id, name, status: requireClassroomStatus(classroom.status) },
    summary: {
      studentsCount: requireDashboardCount(summary.studentsCount),
      publishedTasksCount: requireDashboardCount(summary.publishedTasksCount),
      lateStudentsTotal: requireDashboardCount(summary.lateStudentsTotal),
    },
    archiveSuggestion: toTeacherClassroomArchiveSuggestion(record.archiveSuggestion),
    tasks: record.tasks.map(toDashboardTaskItem),
  };
};

const requireTrajectoryCount = (value: unknown): number => {
  if (!isClassroomSubmissionCount(value)) {
    throw new Error("Invalid learning trajectory response");
  }
  return value;
};

const requireTrajectoryText = (value: unknown): string | null => {
  if (value !== null && (typeof value !== "string" || !value.trim())) {
    throw new Error("Invalid learning trajectory response");
  }
  return value;
};

const toLearningTrajectoryTags = (value: unknown): LearningTrajectoryTag[] => {
  if (!Array.isArray(value)) {
    throw new Error("Invalid learning trajectory response");
  }
  return value.map((item) => {
    const { tag, count } = asRecord(item);
    if (typeof tag !== "string" || !tag.trim()) {
      throw new Error("Invalid learning trajectory response");
    }
    return { tag, count: requireTrajectoryCount(count) };
  });
};

const toLearningTrajectoryTrend = (value: unknown): LearningTrajectoryTrend => {
  const { errorCountFirst, errorCountLatest, errorDelta, topTagsFirst, topTagsLatest } = asRecord(value);
  if (errorDelta !== null && (typeof errorDelta !== "number" || !Number.isSafeInteger(errorDelta))) {
    throw new Error("Invalid learning trajectory response");
  }
  return {
    errorCountFirst: asNullableNumber(errorCountFirst),
    errorCountLatest: asNullableNumber(errorCountLatest),
    errorDelta,
    topTagsFirst: toLearningTrajectoryTags(topTagsFirst),
    topTagsLatest: toLearningTrajectoryTags(topTagsLatest),
  };
};

const toLearningTrajectoryAttempt = (value: unknown): LearningTrajectoryAttempt => {
  const record = asRecord(value);
  const { submissionId } = record;
  const aiFeedbackStatus = normalizeAiStatus(record.aiFeedbackStatus);
  if (!isObjectIdString(submissionId) || !aiFeedbackStatus) {
    throw new Error("Invalid learning trajectory response");
  }
  const feedbackSummary = asRecord(record.feedbackSummary);

  return {
    submissionId,
    attemptNo: requireSubmissionAttemptNo(record.attemptNo),
    createdAt: requireSubmissionTimestamp(record.createdAt),
    ...requireSubmissionFirstLateness(record),
    aiFeedbackStatus,
    feedbackCount: requireTrajectoryCount(record.feedbackCount),
    feedbackSummary: {
      totalItems: requireTrajectoryCount(feedbackSummary.totalItems),
      severityBreakdown: {
        ERROR: requireTrajectoryCount(asRecord(feedbackSummary.severityBreakdown).ERROR),
      },
    },
  };
};

const toLearningTrajectoryItem = (value: unknown): LearningTrajectoryItem => {
  const record = asRecord(value);
  const student = asRecord(record.student);
  const { studentId, latestAttemptAt, attempts } = record;
  const latestAiFeedbackStatus = record.latestAiFeedbackStatus === null
    ? null
    : normalizeAiStatus(record.latestAiFeedbackStatus);
  if (
    !isObjectIdString(studentId) ||
    !isObjectIdString(student.id) ||
    latestAiFeedbackStatus === undefined ||
    !Array.isArray(attempts)
  ) {
    throw new Error("Invalid learning trajectory response");
  }

  return {
    studentId,
    studentName: requireTrajectoryText(record.studentName),
    student: {
      id: student.id,
      name: requireTrajectoryText(student.name),
      studentNo: requireTrajectoryText(student.studentNo),
      email: requireTrajectoryText(student.email),
    },
    attemptsCount: requireTrajectoryCount(record.attemptsCount),
    latestAttemptAt: latestAttemptAt === null ? null : requireSubmissionTimestamp(latestAttemptAt),
    latestAiFeedbackStatus,
    trend: toLearningTrajectoryTrend(record.trend),
    attempts: attempts.map(toLearningTrajectoryAttempt),
  };
};

export const toLearningTrajectoryResponse = (
  payload: unknown,
  expected?: Pick<LearningTrajectoryResponse, "classroomId" | "classroomTaskId">,
): LearningTrajectoryResponse => {
  const record = asRecord(payload);
  const { classroomId, classroomTaskId, generatedAt, items, window: windowValue } = record;
  const window = LEARNING_TRAJECTORY_WINDOWS.find((value) => value === windowValue);
  const page = requireTrajectoryCount(record.page);
  const limit = requireTrajectoryCount(record.limit);

  if (
    !isObjectIdString(classroomId) || !isObjectIdString(classroomTaskId) ||
    (expected && (!isSameObjectId(expected.classroomId, classroomId) ||
      !isSameObjectId(expected.classroomTaskId, classroomTaskId))) ||
    !window || !Array.isArray(items) || page < 1 || limit < 1 || limit > 100
  ) {
    throw new Error("Invalid learning trajectory response");
  }

  return {
    classroomId,
    classroomTaskId,
    window,
    generatedAt: asOptionalString(generatedAt),
    page,
    limit,
    total: requireTrajectoryCount(record.total),
    items: items.map(toLearningTrajectoryItem),
  };
};

const requireReviewPackText = (value: unknown, error: Error): string => {
  const text = asString(value);
  if (text === undefined) throw error;
  return text;
};

const readReviewPackList = <Item>(
  value: unknown,
  error: Error,
  readItem: (item: unknown, error: Error) => Item,
): Item[] => {
  if (!Array.isArray(value)) throw error;
  return value.map((item) => readItem(item, error));
};

const toReviewPackExampleItem = (value: unknown, error: Error): ReviewPackExampleItem => {
  const record = asRecord(value);
  const { feedbackId, submissionId, message, suggestion } = record;
  if (!isObjectIdString(feedbackId) || !isObjectIdString(submissionId) ||
      typeof message !== "string" || message.length === 0 ||
      (suggestion !== undefined && typeof suggestion !== "string")) {
    throw error;
  }
  return {
    feedbackId,
    submissionId,
    attemptNo: requireSubmissionAttemptNo(record.attemptNo),
    severity: requireReviewPackText(record.severity, error),
    message,
    suggestion: asString(suggestion),
    source: requireReviewPackText(record.source, error),
    primaryTag: requireReviewPackText(record.primaryTag, error),
    matchedTags: readReviewPackList(record.matchedTags, error, requireReviewPackText),
    tags: readReviewPackList(record.tags, error, requireReviewPackText),
  };
};

const toReviewPackStudentIdentity = (value: unknown, error: Error): ReviewPackStudentIdentity => {
  const { studentId, studentName, studentNo } = asRecord(value);
  if (!isObjectIdString(studentId)) throw error;
  return {
    studentId,
    studentName: requireReviewPackText(studentName, error),
    studentNo: studentNo === null ? null : requireReviewPackText(studentNo, error),
  };
};

const toReviewPackTierStudentItem = (value: unknown, error: Error): ReviewPackTierStudentItem => ({
  ...toReviewPackStudentIdentity(value, error),
  ...readReportNumbers(value, ["attemptsCount", "latestErrorCount"], error, Number.isSafeInteger),
});

export const toReviewPackResponse = (payload: unknown): ReviewPackResponse => {
  const record = asRecord(payload);
  const error = new Error("Invalid class review pack response");
  const overview = asRecord(record.overview);
  const commonIssues = asRecord(record.commonIssues);
  const studentTiers = asRecord(record.studentTiers);

  return {
    overview: {
      ...readReportNumbers(overview, [
        "studentsCount", "submittedStudentsCount", "lateSubmissionsCount", "lateStudentsCount",
      ], error, Number.isSafeInteger),
      ...readReportNumbers(overview, ["submissionRate"], error),
      attemptsDistribution: readReportNumbers(
        overview.attemptsDistribution, ["0", "1", "2", "3plus"], error, Number.isSafeInteger,
      ),
      ai: {
        ...readReportNumbers(overview.ai, ["jobsTotal"], error, Number.isSafeInteger),
        ...readReportNumbers(overview.ai, ["successRate"], error),
      },
    },
    commonIssues: {
      topTags: readReportCounts(commonIssues.topTags, "tag", error),
      topSeverities: readReportCounts(commonIssues.topSeverities, "severity", error),
    },
    examples: readReviewPackList(record.examples, error, toReviewPackExampleItem),
    studentTiers: {
      good: readReviewPackList(studentTiers.good, error, toReviewPackTierStudentItem),
      watch: readReviewPackList(studentTiers.watch, error, toReviewPackTierStudentItem),
      notSubmitted: readReviewPackList(studentTiers.notSubmitted, error, toReviewPackStudentIdentity),
    },
  };
};

export const toAiMetricsResponse = (payload: unknown): AiMetricsResponse => {
  const record = asRecord(payload);
  const error = new Error("Invalid AI metrics response");
  const summary = asRecord(record.summary);
  const feedback = asRecord(record.feedback);
  const { avgLatencyMs } = summary;
  if (avgLatencyMs !== null &&
      (typeof avgLatencyMs !== "number" || !Number.isFinite(avgLatencyMs) || avgLatencyMs < 0)) {
    throw error;
  }
  const jobs = readReportNumbers(summary.jobs, AI_METRICS_JOB_KEYS, error, Number.isSafeInteger);
  const { avgAttempts } = readReportNumbers(summary, ["avgAttempts"], error);
  const { successRate } = readReportNumbers(summary, ["successRate"], error);
  const { avgItemsPerSubmission } = readReportNumbers(feedback, ["avgItemsPerSubmission"], error);
  const { totalItems } = readReportNumbers(feedback, ["totalItems"], error, Number.isSafeInteger);
  const topTags = readReportCounts(feedback.topTags, "tag", error)
    .map(({ label, count }) => ({ tag: label, count }));
  const errors = readReportCounts(record.errors, "code", error)
    .map(({ label, count }) => ({ code: label, count }));
  return {
    summary: { jobs, avgAttempts, successRate, avgLatencyMs },
    feedback: { avgItemsPerSubmission, totalItems, topTags },
    errors,
    hasCoreData: totalItems > 0 || Object.values(jobs).some((count) => count > 0) ||
      topTags.some(({ count }) => count > 0) || errors.some(({ count }) => count > 0),
  };
};

const readReportNumbers = <Key extends string>(
  value: unknown,
  keys: readonly Key[],
  error: Error,
  accepts: (value: number) => boolean = () => true,
): Record<Key, number> => {
  const record = asRecord(value);
  return Object.fromEntries(keys.map((key) => {
    const metric = record[key];
    if (typeof metric !== "number" || !Number.isFinite(metric) || metric < 0 || !accepts(metric)) {
      throw error;
    }
    return [key, metric];
  })) as Record<Key, number>;
};

const isUnitRatio = (value: number): boolean => value <= 1;
const isReportTimestamp = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));

const readReportCounts = (
  value: unknown,
  key: "tag" | "code" | "severity",
  error: Error,
) => {
  if (!Array.isArray(value)) throw error;
  return value.map((item) => {
    const record = asRecord(item);
    const label = record[key];
    const count = record.count;
    if (typeof label !== "string" || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw error;
    }
    return { label, count };
  });
};

export const toWeeklyReportResponse = (payload: unknown): WeeklyReportResponse => {
  const root = asRecord(payload);
  const error = new Error("Invalid classroom weekly report response");
  const name = asRecord(root.classroom).name;
  const window = WEEKLY_REPORT_WINDOWS.find((candidate) => candidate === root.window);
  const { generatedAt } = root;
  if (typeof name !== "string" || !window || !isReportTimestamp(generatedAt)) {
    throw error;
  }
  const aiHealth = asRecord(root.aiHealth);

  return {
    classroom: { name },
    window,
    generatedAt,
    progress: {
      ...readReportNumbers(root.progress, WEEKLY_PROGRESS_COUNTS, error, Number.isSafeInteger),
      ...readReportNumbers(root.progress, ["submissionRate"], error),
    },
    atRisk: readReportNumbers(root.atRisk, ["notSubmittedStudentsCount"], error, Number.isSafeInteger),
    aiHealth: {
      ...readReportNumbers(aiHealth, WEEKLY_AI_RATIOS, error),
      jobs: readReportNumbers(aiHealth.jobs, WEEKLY_JOB_COUNTS, error, Number.isSafeInteger),
      errors: readReportCounts(aiHealth.errors, "code", error).map(({ label, count }) => ({ code: label, count })),
    },
    topTags: readReportCounts(root.topTags, "tag", error).map(({ label, count }) => ({ tag: label, count })),
  };
};

const isReportPageNumber = (value: number): boolean => Number.isInteger(value) && value >= 1;
const isReportPageSize = (value: number): boolean => isReportPageNumber(value) && value <= 100;

export const toProcessAssessmentResponse = (
  payload: unknown,
  expected?: Pick<ProcessAssessmentResponse, "classroomId" | "window">,
): ProcessAssessmentResponse => {
  const root = asRecord(payload);
  const error = new Error("Invalid process assessment response");
  const { page } = readReportNumbers(root, ["page"], error, isReportPageNumber);
  const { limit } = readReportNumbers(root, ["limit"], error, isReportPageSize);
  const { total } = readReportNumbers(root, ["total"], error, Number.isSafeInteger);
  const { classroomId, generatedAt } = root;
  const window = PROCESS_ASSESSMENT_WINDOWS.find((candidate) => candidate === root.window);
  if (
    !isObjectIdString(classroomId) ||
    !window ||
    !isReportTimestamp(generatedAt) ||
    !Array.isArray(root.items)
  ) {
    throw error;
  }
  if (expected && (
    !isSameObjectId(classroomId, expected.classroomId) ||
    window !== expected.window
  )) {
    throw error;
  }
  const items = root.items.map((item): ProcessAssessmentItem => {
    const record = asRecord(item);
    const { studentId, studentName, studentNo, riskLevel } = record;
    if (typeof studentId !== "string" || !studentId.trim() || typeof studentName !== "string" ||
        (studentNo !== null && typeof studentNo !== "string") ||
        (riskLevel !== "LOW" && riskLevel !== "MEDIUM" && riskLevel !== "HIGH")) {
      throw error;
    }
    return {
      studentId,
      studentName,
      studentNo,
      riskLevel,
      ...readReportNumbers(record, ASSESSMENT_ROW_COUNTS, error, Number.isSafeInteger),
      ...readReportNumbers(record, ASSESSMENT_ROW_MEANS, error),
      ...readReportNumbers(record, ["submittedTasksRate", "score"], error),
      topTags: readReportCounts(record.topTags, "tag", error).map(({ label, count }) => ({ tag: label, count })),
    };
  });
  return {
    classroomId, window, page, limit, total, items, generatedAt,
    rubric: readReportNumbers(root.rubric, ASSESSMENT_RUBRIC_WEIGHTS, error),
  };
};

const aiLearningAnalyticsResponseError = () =>
  new Error("Invalid AI learning analytics response");

const requireAiLearningAnalyticsEnum = <Value>(
  value: unknown,
  values: readonly Value[],
): Value => {
  const match = values.find((candidate) => candidate === value);
  if (match === undefined) throw aiLearningAnalyticsResponseError();
  return match;
};

const requireAiLearningAnalyticsNumber = (
  value: unknown,
  accepts?: (value: number) => boolean,
): number => {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (accepts && !accepts(value))
  ) {
    throw aiLearningAnalyticsResponseError();
  }
  return value;
};

const requireAiLearningAnalyticsNullableNumber = (
  value: unknown,
  accepts?: (value: number) => boolean,
): number | null => value === null ? null : requireAiLearningAnalyticsNumber(value, accepts);

const isAiLearningAnalyticsNonNegativeNumber = (value: number): boolean => value >= 0;
const isAiLearningAnalyticsCount = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;

const requireAiLearningAnalyticsRate = (value: unknown): number | null =>
  requireAiLearningAnalyticsNullableNumber(value, (rate) => rate >= 0 && isUnitRatio(rate));

const requireAiLearningAnalyticsString = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) throw aiLearningAnalyticsResponseError();
  return value;
};

const requireAiLearningAnalyticsNullableString = (value: unknown): string | null => {
  if (value !== null && typeof value !== "string") throw aiLearningAnalyticsResponseError();
  return value;
};

const requireAiLearningAnalyticsObjectId = (value: unknown): string => {
  if (!isObjectIdString(value)) throw aiLearningAnalyticsResponseError();
  return value;
};

const toAiLearningAnalyticsEvidenceSummary = (
  value: unknown,
): AiLearningAnalyticsEvidenceSummary => readReportNumbers(value, [
  "sourceUncertainComparableCount",
  "modelChangedComparableCount",
  "simulatedExcludedSampleCount",
], aiLearningAnalyticsResponseError(), Number.isSafeInteger);

const toAiLearningAnalyticsReviewEndpoint = (
  value: unknown,
): AiLearningAnalyticsReviewEndpoint | null => {
  if (value === null) return null;
  const record = asRecord(value);
  const revision = record.contentRevision;
  if (!isValidContentRevision(revision)) throw aiLearningAnalyticsResponseError();
  const nullableTimestamp = (value: unknown): string | null =>
    value === null ? null : requireSubmissionTimestamp(value);
  return {
    submissionId: requireAiLearningAnalyticsObjectId(record.submissionId),
    attemptNo: requireSubmissionAttemptNo(record.attemptNo),
    contentRevision: revision,
    submittedAt: requireSubmissionTimestamp(record.submittedAt),
    lastEditedAt: nullableTimestamp(record.lastEditedAt),
    contentVersionAt: nullableTimestamp(record.contentVersionAt),
    feedbackCompletedAt: nullableTimestamp(record.feedbackCompletedAt),
    provider: requireAiLearningAnalyticsNullableString(record.provider),
    model:
      record.model === null ? null : requireAiLearningAnalyticsString(record.model),
  };
};

const toAiLearningAnalyticsContext = (
  value: unknown,
): AiLearningAnalyticsContext => {
  const record = asRecord(value);
  if (!Array.isArray(record.excludedTaskIds)) throw aiLearningAnalyticsResponseError();
  return {
    classroomId: requireAiLearningAnalyticsObjectId(record.classroomId),
    classroomName: requireAiLearningAnalyticsString(record.classroomName),
    courseId: requireAiLearningAnalyticsObjectId(record.courseId),
    courseName: requireAiLearningAnalyticsNullableString(record.courseName),
    courseCode: requireAiLearningAnalyticsNullableString(record.courseCode),
    courseTerm: requireAiLearningAnalyticsNullableString(record.courseTerm),
    generatedAt: requireSubmissionTimestamp(record.generatedAt),
    window: requireAiLearningAnalyticsEnum(record.window, AI_LEARNING_ANALYTICS_WINDOWS),
    effectiveTaskCount: requireAiLearningAnalyticsNumber(
      record.effectiveTaskCount,
      isAiLearningAnalyticsCount,
    ),
    excludedTaskIds: record.excludedTaskIds.map(requireAiLearningAnalyticsObjectId),
  };
};

const toAiLearningAnalyticsMethodology = (
  value: unknown,
): AiLearningAnalyticsMethodology => {
  const record = asRecord(value);
  return {
    scope: requireAiLearningAnalyticsEnum(record.scope, ["AI_FEEDBACK_INTERVENTION_V1"]),
    version: requireAiLearningAnalyticsEnum(record.version, AI_LEARNING_ANALYTICS_METHODOLOGY_VERSIONS),
    sampleUnit: requireAiLearningAnalyticsEnum(record.sampleUnit, ["STUDENT_CLASSROOM_TASK"]),
    qualityProxy: requireAiLearningAnalyticsEnum(record.qualityProxy, ["ERROR_PLUS_HALF_WARN"]),
    disclaimer: requireAiLearningAnalyticsString(record.disclaimer),
  };
};

const readAiLearningAnalyticsAverageLoads = (record: UnknownRecord) => ({
  averageIssueLoadBefore: requireAiLearningAnalyticsNullableNumber(
    record.averageIssueLoadBefore,
    isAiLearningAnalyticsNonNegativeNumber,
  ),
  averageIssueLoadAfter: requireAiLearningAnalyticsNullableNumber(
    record.averageIssueLoadAfter,
    isAiLearningAnalyticsNonNegativeNumber,
  ),
  averageIssueLoadDelta: requireAiLearningAnalyticsNullableNumber(record.averageIssueLoadDelta),
});

const readAiLearningAnalyticsTaskRates = (record: UnknownRecord) => ({
  aiTaskCoverageRate: requireAiLearningAnalyticsNullableNumber(
    record.aiTaskCoverageRate,
    isAiLearningAnalyticsNonNegativeNumber,
  ),
  postFeedbackResubmissionRate: requireAiLearningAnalyticsRate(record.postFeedbackResubmissionRate),
  postFeedbackRevisionRate: requireAiLearningAnalyticsRate(record.postFeedbackRevisionRate),
  postFeedbackCodeChangeRate: requireAiLearningAnalyticsRate(record.postFeedbackCodeChangeRate),
  qualityComparableRate: requireAiLearningAnalyticsRate(record.qualityComparableRate),
  improvedRate: requireAiLearningAnalyticsRate(record.improvedRate),
  remainedCleanRate: requireAiLearningAnalyticsRate(record.remainedCleanRate),
  unchangedWithIssuesRate: requireAiLearningAnalyticsRate(record.unchangedWithIssuesRate),
  regressedRate: requireAiLearningAnalyticsRate(record.regressedRate),
});

const toAiLearningAnalyticsSummary = (
  value: unknown,
): AiLearningAnalyticsSummary => {
  const record = asRecord(value);
  return {
    ...readReportNumbers(record, [
      "activeStudentsCount",
      "submittedStudentTaskCount",
      "aiRequestedStudentTaskCount",
      "aiDeliveredStudentTaskCount",
      "postFeedbackResubmittedStudentTaskCount",
      "postFeedbackRevisedStudentTaskCount",
      "postFeedbackCodeChangedStudentTaskCount",
      "qualityComparableStudentTaskCount",
      "improvedStudentTaskCount",
      "remainedCleanStudentTaskCount",
      "unchangedWithIssuesStudentTaskCount",
      "stableStudentTaskCount",
      "regressedStudentTaskCount",
    ], aiLearningAnalyticsResponseError(), Number.isSafeInteger),
    aiStudentCoverageRate: requireAiLearningAnalyticsRate(record.aiStudentCoverageRate),
    aiDeliveryRate: requireAiLearningAnalyticsRate(record.aiDeliveryRate),
    ...readAiLearningAnalyticsTaskRates(record),
    evidenceSummary: toAiLearningAnalyticsEvidenceSummary(record.evidenceSummary),
    ...readAiLearningAnalyticsAverageLoads(record),
  };
};

const toAiLearningAnalyticsTaskTrend = (
  value: unknown,
): AiLearningAnalyticsTaskTrend => {
  const record = asRecord(value);
  return {
    classroomTaskId: requireAiLearningAnalyticsObjectId(record.classroomTaskId),
    taskId: requireAiLearningAnalyticsObjectId(record.taskId),
    taskTitle: requireAiLearningAnalyticsString(record.taskTitle),
    publishedAt: requireSubmissionTimestamp(record.publishedAt),
    ...readReportNumbers(record, [
      "submittedStudentCount",
      "aiRequestedStudentCount",
      "aiDeliveredStudentCount",
      "postFeedbackResubmittedStudentCount",
      "postFeedbackRevisedStudentCount",
      "postFeedbackCodeChangedStudentCount",
      "qualityComparableStudentCount",
      "improvedStudentCount",
      "remainedCleanStudentCount",
      "unchangedWithIssuesStudentCount",
      "stableStudentCount",
      "regressedStudentCount",
    ], aiLearningAnalyticsResponseError(), Number.isSafeInteger),
    ...readAiLearningAnalyticsTaskRates(record),
    evidenceSummary: toAiLearningAnalyticsEvidenceSummary(record.evidenceSummary),
    ...readAiLearningAnalyticsAverageLoads(record),
  };
};

const toAiLearningAnalyticsStudentMetrics = (
  value: unknown,
): AiLearningAnalyticsStudentMetrics => {
  const record = asRecord(value);
  return {
    ...readReportNumbers(record, [
      "submittedTasksCount",
      "aiRequestedTasksCount",
      "aiDeliveredTasksCount",
      "postFeedbackResubmittedTasksCount",
      "postFeedbackRevisedTasksCount",
      "postFeedbackCodeChangedTasksCount",
      "qualityComparableTasksCount",
      "improvedTasksCount",
      "remainedCleanTasksCount",
      "unchangedWithIssuesTasksCount",
      "stableTasksCount",
      "regressedTasksCount",
    ], aiLearningAnalyticsResponseError(), Number.isSafeInteger),
    evidenceSummary: toAiLearningAnalyticsEvidenceSummary(record.evidenceSummary),
    ...readAiLearningAnalyticsAverageLoads(record),
    overallOutcome: requireAiLearningAnalyticsEnum(record.overallOutcome, AI_LEARNING_ANALYTICS_OVERALL_OUTCOMES),
    engagementStatus: requireAiLearningAnalyticsEnum(record.engagementStatus, AI_LEARNING_ANALYTICS_ENGAGEMENT_STATUSES),
    postFeedbackRevisionRate: requireAiLearningAnalyticsRate(record.postFeedbackRevisionRate),
    growthTrend: AI_LEARNING_ANALYTICS_GROWTH_TRENDS.find((value) => value === record.growthTrend),
  };
};

const toAiLearningAnalyticsStudentIdentity = (record: UnknownRecord) => ({
  studentId: requireAiLearningAnalyticsObjectId(record.studentId),
  studentName: requireAiLearningAnalyticsString(record.studentName),
  studentNo: requireAiLearningAnalyticsNullableString(record.studentNo),
});

const toAiLearningAnalyticsStudentItem = (
  value: unknown,
): AiLearningAnalyticsStudentItem => {
  const record = asRecord(value);
  return {
    ...toAiLearningAnalyticsStudentIdentity(record),
    ...toAiLearningAnalyticsStudentMetrics(record),
  };
};

const requireAiLearningAnalyticsBoolean = (value: unknown): boolean => {
  if (typeof value !== "boolean") {
    throw aiLearningAnalyticsResponseError();
  }
  return value;
};

const toAiLearningAnalyticsTaskPoint = (
  value: unknown,
): AiLearningAnalyticsTaskPoint => {
  const record = asRecord(value);
  if (!Array.isArray(record.comparisonWarnings)) {
    throw aiLearningAnalyticsResponseError();
  }

  return {
    classroomTaskId: requireAiLearningAnalyticsObjectId(record.classroomTaskId),
    taskId: requireAiLearningAnalyticsObjectId(record.taskId),
    taskTitle: requireAiLearningAnalyticsString(record.taskTitle),
    publishedAt: requireSubmissionTimestamp(record.publishedAt),
    attemptsCount: requireAiLearningAnalyticsNumber(
      record.attemptsCount,
      isAiLearningAnalyticsCount,
    ),
    aiRequested: requireAiLearningAnalyticsBoolean(record.aiRequested),
    aiDelivered: requireAiLearningAnalyticsBoolean(record.aiDelivered),
    postFeedbackResubmitted: requireAiLearningAnalyticsBoolean(
      record.postFeedbackResubmitted,
    ),
    postFeedbackRevised: requireAiLearningAnalyticsBoolean(record.postFeedbackRevised),
    postFeedbackCodeChanged: requireAiLearningAnalyticsBoolean(
      record.postFeedbackCodeChanged,
    ),
    qualityComparable: requireAiLearningAnalyticsBoolean(record.qualityComparable),
    issueLoadBefore: requireAiLearningAnalyticsNullableNumber(
      record.issueLoadBefore,
      isAiLearningAnalyticsNonNegativeNumber,
    ),
    issueLoadAfter: requireAiLearningAnalyticsNullableNumber(
      record.issueLoadAfter,
      isAiLearningAnalyticsNonNegativeNumber,
    ),
    issueLoadDelta: requireAiLearningAnalyticsNullableNumber(record.issueLoadDelta),
    detailedOutcome: requireAiLearningAnalyticsEnum(
      record.detailedOutcome,
      AI_LEARNING_ANALYTICS_DETAILED_OUTCOMES,
    ),
    outcome: AI_LEARNING_ANALYTICS_OUTCOMES.find((value) => value === record.outcome),
    baselineReview: toAiLearningAnalyticsReviewEndpoint(record.baselineReview),
    comparisonReview: toAiLearningAnalyticsReviewEndpoint(
      record.comparisonReview,
    ),
    latestRevision: toAiLearningAnalyticsReviewEndpoint(record.latestRevision),
    hasNewerUncomparedRevision:
      record.hasNewerUncomparedRevision === null
        ? null
        : requireAiLearningAnalyticsBoolean(record.hasNewerUncomparedRevision),
    comparisonWarnings: record.comparisonWarnings.map((warning) =>
      requireAiLearningAnalyticsEnum(warning, AI_LEARNING_ANALYTICS_COMPARISON_WARNINGS),
    ),
  };
};

export const toAiLearningAnalyticsOverviewResponse = (
  payload: unknown,
): AiLearningAnalyticsOverviewResponse => {
  const source = asRecord(payload);
  if (!Array.isArray(source.taskTrends)) throw aiLearningAnalyticsResponseError();
  return {
    context: toAiLearningAnalyticsContext(source.context),
    methodology: toAiLearningAnalyticsMethodology(source.methodology),
    summary: toAiLearningAnalyticsSummary(source.summary),
    taskTrends: source.taskTrends.map(toAiLearningAnalyticsTaskTrend),
  };
};

export const toAiLearningAnalyticsStudentsResponse = (
  payload: unknown,
): AiLearningAnalyticsStudentsResponse => {
  const source = asRecord(payload);
  const filters = asRecord(source.filters);
  const page = requireAiLearningAnalyticsNumber(source.page, isReportPageNumber);
  const limit = requireAiLearningAnalyticsNumber(source.limit, isReportPageSize);
  const total = requireAiLearningAnalyticsNumber(source.total, isAiLearningAnalyticsCount);
  const activeStudentsTotal = requireAiLearningAnalyticsNumber(source.activeStudentsTotal, isAiLearningAnalyticsCount);
  if (
    total > activeStudentsTotal ||
    !Array.isArray(source.items)
  ) {
    throw aiLearningAnalyticsResponseError();
  }
  return {
    methodology: toAiLearningAnalyticsMethodology(source.methodology),
    context: toAiLearningAnalyticsContext(source.context),
    page,
    limit,
    total,
    activeStudentsTotal,
    filters: {
      q: filters.q === null ? null : requireAiLearningAnalyticsString(filters.q),
      overallOutcome: filters.overallOutcome === null ? null :
        requireAiLearningAnalyticsEnum(filters.overallOutcome, AI_LEARNING_ANALYTICS_OVERALL_OUTCOMES),
      engagementStatus: filters.engagementStatus === null ? null :
        requireAiLearningAnalyticsEnum(filters.engagementStatus, AI_LEARNING_ANALYTICS_ENGAGEMENT_STATUSES),
    },
    items: source.items.map(toAiLearningAnalyticsStudentItem),
  };
};

export const toRequiredAiLearningAnalyticsOverviewResponse = toAiLearningAnalyticsOverviewResponse;

export const toAiLearningAnalyticsReportResponse = (
  payload: unknown,
): AiLearningAnalyticsReportResponse => {
  const source = asRecord(payload);
  return {
    overview: toAiLearningAnalyticsOverviewResponse(source.overview),
    students: toAiLearningAnalyticsStudentsResponse(source.students),
  };
};

export const toAiLearningAnalyticsStudentDetailResponse = (
  payload: unknown,
): AiLearningAnalyticsStudentDetailResponse => {
  const source = asRecord(payload);
  if (!Array.isArray(source.taskPoints)) {
    throw aiLearningAnalyticsResponseError();
  }
  return {
    context: toAiLearningAnalyticsContext(source.context),
    methodology: toAiLearningAnalyticsMethodology(source.methodology),
    student: toAiLearningAnalyticsStudentIdentity(asRecord(source.student)),
    summary: toAiLearningAnalyticsStudentMetrics(source.summary),
    taskPoints: source.taskPoints.map(toAiLearningAnalyticsTaskPoint),
  };
};

export const toExportSnapshotResponse = (
  payload: unknown,
  expectedClassroomId?: string,
): ExportSnapshotResponse => {
  const record = asRecord(payload);
  const errorMessage = "Invalid classroom export snapshot response";
  const classroomId = requireTeacherEntityId(
    asRecord(record.classroom).id,
    errorMessage,
    expectedClassroomId,
  );
  const { generatedAt, window, effectiveWindow, notes } = asRecord(record.meta);
  const summary = asRecord(record.summary);

  if (
    !isReportTimestamp(generatedAt) ||
    (window !== "7d" && window !== "30d" && window !== "term") ||
    (effectiveWindow !== "7d" && effectiveWindow !== "30d") ||
    !Array.isArray(notes) ||
    !notes.every((note) => typeof note === "string") ||
    summary !== record.summary
  ) {
    throw new Error(errorMessage);
  }

  return {
    classroomId,
    window,
    meta: { generatedAt, window, effectiveWindow, notes },
    notes,
    summary,
    raw: record,
  };
};

const requireCourseStatus = (value: unknown): CourseStatus => {
  const status = COURSE_STATUSES.find((candidate) => candidate === value);
  if (status === undefined) throw new Error("Invalid course response");
  return status;
};

const toClassroomStudent = (value: unknown): ClassroomStudent => {
  const record = asRecord(value);
  const { id, status, name, studentNo, joinedAt } = record;
  const email = asString(record.email);
  if (
    !isObjectIdString(id) ||
    (status !== "ACTIVE" && status !== "REMOVED") ||
    (name !== null && typeof name !== "string") ||
    (studentNo !== null && typeof studentNo !== "string") ||
    !email || typeof joinedAt !== "string" || !Number.isFinite(Date.parse(joinedAt))
  ) {
    throw new Error("Invalid classroom member response");
  }

  return {
    id,
    name: asString(name) ?? null,
    email,
    studentNo: asString(studentNo) ?? null,
    enrollmentVersion: requireRecordVersion(record.enrollmentVersion, "Invalid classroom member response"),
    status,
    joinedAt,
  };
};

export const toClassroomStudentsResponse = (
  payload: unknown,
): ClassroomStudentsResponse => {
  const page = readTeacherEntityPage(asRecord(payload), "Invalid classroom members page");
  return { ...page, items: page.items.map(toClassroomStudent) };
};

const isClassroomSubmissionCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const toClassroomTaskSubmissionItem = (
  value: unknown,
): ClassroomTaskSubmissionItem => {
  const record = asRecord(value);
  const { id: submissionId, feedbackCount } = record;
  const { id: studentId, name: studentName } = asRecord(record.student);
  const aiFeedbackStatus = normalizeAiStatus(record.aiFeedbackStatus);

  if (
    !isObjectIdString(submissionId) ||
    (studentName !== null && typeof studentName !== "string") ||
    aiFeedbackStatus === undefined ||
    !isClassroomSubmissionCount(feedbackCount)
  ) {
    throw new Error("Invalid classroom task submission row");
  }

  return {
    submissionId,
    studentId: isObjectIdString(studentId) ? studentId : undefined,
    studentName,
    submittedAt: requireSubmissionTimestamp(record.submittedAt),
    aiFeedbackStatus,
    attemptNo: requireSubmissionAttemptNo(record.attemptNo),
    feedbackCount,
  };
};

export const toClassroomTaskSubmissionsResponse = (
  payload: unknown,
): ClassroomTaskSubmissionsResponse => {
  const { items, total, page, limit } = asRecord(payload);
  if (
    !Array.isArray(items) ||
    !isClassroomSubmissionCount(total) ||
    !isClassroomSubmissionCount(page) ||
    page < 1 ||
    !isClassroomSubmissionCount(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw new Error("Invalid classroom task submissions response");
  }

  return {
    items: items.map(toClassroomTaskSubmissionItem),
    page,
    limit,
    total,
  };
};

export const toTeacherFeedbackListResponse = (
  payload: unknown,
  submissionId?: string,
): TeacherFeedbackListResponse => toListFeedbackResponse(payload, submissionId);

export const isTeacherFeedbackByViewer = (
  item: TeacherFeedbackItem,
  submissionId: string,
  viewerId: string,
): item is AuthoredTeacherFeedbackItem =>
  item.source === "TEACHER" &&
  isSameObjectId(item.submissionId, submissionId) &&
  isSameObjectId(item.createdBy, viewerId);

const matchesTeacherFeedbackTags = (actual: string[], requested: string[]): boolean => {
  const expected = new Set(requested);
  return actual.length === expected.size && [...expected].every((tag) => actual.includes(tag));
};

export const matchesTeacherFeedbackWrite = (
  item: AuthoredTeacherFeedbackItem,
  request: TeacherFeedbackWriteRequest,
  evidence: "receipt" | "later-read" = "receipt",
): boolean => {
  // Only the original POST receipt proves the default for omitted tags.
  const tags = request.severity === "INFO" ? [] :
    request.tags ?? (evidence === "receipt" && "expectedRevision" in request ? [] : undefined);
  return (
    (request.severity === undefined || item.severity === request.severity) &&
    (request.message === undefined || item.message === request.message) &&
    (request.suggestion === undefined || item.suggestion === request.suggestion) &&
    (request.scoreHint === undefined || item.scoreHint === request.scoreHint) &&
    (tags === undefined || matchesTeacherFeedbackTags(item.tags, tags))
  );
};

export const toTeacherFeedbackWriteReceipt = (
  payload: unknown,
  submissionId: string,
  viewerId: string,
  request: TeacherFeedbackWriteRequest,
  feedbackId?: string,
): AuthoredTeacherFeedbackItem | null => {
  try {
    const item = toFeedbackItem(payload, submissionId);
    return isTeacherFeedbackByViewer(item, submissionId, viewerId) &&
      (feedbackId === undefined || isSameObjectId(item.id, feedbackId)) &&
      matchesTeacherFeedbackWrite(item, request)
      ? item
      : null;
  } catch {
    return null;
  }
};

export const toSubmissionDetailResponse = (
  payload: unknown,
): SubmissionDetailResponse => toStudentSubmissionDetailResponse(payload);

export const resolveTeacherFeedbackItem = (
  item: TeacherFeedbackItem,
  confirmed: TeacherFeedbackItem | undefined,
  readAfter?: TeacherFeedbackItem,
): TeacherFeedbackItem => {
  if (
    !confirmed ||
    confirmed.source !== "TEACHER" ||
    confirmed.id !== item.id ||
    confirmed.submissionId !== item.submissionId ||
    confirmed.createdBy !== item.createdBy
  ) {
    return item;
  }
  const listTime = Date.parse(item.updatedAt);
  const confirmationTime = Date.parse(confirmed.updatedAt);
  return listTime > confirmationTime ||
    (listTime === confirmationTime && readAfter === confirmed)
    ? item
    : confirmed;
};

export const hasSameTeacherFeedbackTime = (
  item: TeacherFeedbackItem,
  confirmed: TeacherFeedbackItem,
): boolean =>
  Date.parse(item.updatedAt) === Date.parse(confirmed.updatedAt);

const sortFeedbackByCreatedAtDesc = (
  items: TeacherFeedbackItem[],
): TeacherFeedbackItem[] =>
  [...items].sort(
    (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
  );

export const groupTeacherFeedbackItems = (
  items: TeacherFeedbackItem[],
): GroupedTeacherFeedbackItems => {
  const grouped: GroupedTeacherFeedbackItems = {
    teacher: [],
    ai: [],
  };

  for (const item of items) {
    grouped[item.source === "TEACHER" ? "teacher" : "ai"].push(item);
  }

  return {
    teacher: sortFeedbackByCreatedAtDesc(grouped.teacher),
    ai: sortFeedbackByCreatedAtDesc(grouped.ai),
  };
};

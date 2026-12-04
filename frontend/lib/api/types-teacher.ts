import { safeGet } from "@/lib/ui/format";
import { requireClassroomTaskContent } from "@/lib/api/classroom-task-content";
import { readClassroomTaskAllowLate } from "@/lib/classroom-task-allow-late";
import { isObjectIdString, isSameObjectId } from "./object-id";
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
import {
  normalizeTaskCourseLabel,
  TASK_COURSE_LABELS,
  type TaskCourseLabel,
} from "@/lib/learning-tasks/course-labels";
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

const asNullableString = (value: unknown): string | null | undefined => {
  if (value === null) {
    return null;
  }
  return asString(value);
};

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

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

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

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
  items: ClassroomSummary[];
  page: number;
  limit: number;
  total: number;
};

export type CourseSummary = {
  id: string;
  code?: string;
  name?: string;
  term?: string;
  courseLabel?: TaskCourseLabel;
  status: CourseStatus;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type CourseListResponse = {
  items: CourseSummary[];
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
  code?: string;
  name?: string;
  term?: string;
  courseLabel?: TaskCourseLabel | "";
  status?: CourseStatus;
};

export const COURSE_STATUSES = ["ACTIVE", "ARCHIVED"] as const;
export type CourseStatus = (typeof COURSE_STATUSES)[number];

export type CourseCreateResponse = Pick<CourseSummary, "id" | "status">;

export type CourseDetailResponse = CourseSummary;
export type CourseUpdateResponse = CourseCreateResponse;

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
  overallSubmissionCoverage?: number;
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
  publishedAt?: string;
};

export type CreateClassroomRequest = {
  courseId: string;
  name: string;
};

export type UpdateClassroomRequest = {
  name?: string;
  status?: ClassroomStatus;
};

export type ClassroomCreateResponse = Pick<ClassroomSummary, "id" | "status">;

export type ClassroomDetailResponse = ClassroomSummary;
export type ClassroomUpdateResponse = ClassroomCreateResponse;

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
  publishedAt?: string;
  raw: UnknownRecord;
};

export type SubmitTaskResponse = ClassroomTask;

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
  difficulty?: string;
  title: string;
  description: string;
  knowledgeModule: string;
  courseLabel?: string;
  visibility?: TaskTemplateVisibility;
  status: LearningTaskStatus;
  rubric?: Record<string, unknown>;
  aiContextRefs?: TaskAiContextRef[];
};

export type TaskTemplateEditExpected = {
  description?: { value: string };
  rubric?: { value?: Record<string, unknown> | null };
  aiContextRefs?: { value?: TaskAiContextRef[] };
};

export type UpdateLearningTaskRequest = {
  difficulty?: string;
  title?: string;
  description?: string;
  knowledgeModule?: string;
  courseLabel?: string | null;
  visibility?: TaskTemplateVisibility;
  rubric?: Record<string, unknown>;
  aiContextRefs?: TaskAiContextRef[];
  expected?: TaskTemplateEditExpected;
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
  difficulty?: string;
  id: string;
  title: string;
  description: string;
  status: LearningTaskStatus;
  knowledgeModule: string;
  courseLabel?: TaskCourseLabel;
  visibility: TaskTemplateVisibility;
  publisher?: PublisherSummary | null;
};

export type LearningTaskOption = PublishableTaskTemplate & {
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

export type LearningTaskDetailResponse = LearningTaskOption;
export type LearningTaskCreateResponse = LearningTaskOption;
export type LearningTaskUpdateResponse = LearningTaskOption;

export type ClassroomTaskSubmissionItem = {
  submissionId: string;
  studentId: string;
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

export type AuthoredTeacherFeedbackItem = TeacherFeedbackItem & {
  id: string;
  submissionId: string;
  source: "TEACHER";
  createdBy: string;
};

export type TeacherFeedbackListResponse = ListFeedbackResponse;

export type CreateTeacherFeedbackRequest = {
  expectedRevision: number;
  source: "TEACHER";
  type: string;
  severity: string;
  message: string;
  suggestion?: string;
  tags?: string[];
};

export type UpdateTeacherFeedbackRequest = {
  type?: string;
  severity?: string;
  message?: string;
  suggestion?: string;
  tags?: string[];
  expected?: { message?: string; suggestion?: string | null };
};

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
  other: TeacherFeedbackItem[];
};

export const LEARNING_TRAJECTORY_WINDOWS = ["24h", "7d", "30d", "all"] as const;

export type LearningTrajectoryResponse = {
  classroomId: string;
  classroomTaskId: string;
  window: (typeof LEARNING_TRAJECTORY_WINDOWS)[number];
  generatedAt: string;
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
    topTypes: ReviewPackIssueCount[];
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
  type: string;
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
  provider: "bailian" | "stub" | null;
  model: string | null;
};

export const AI_LEARNING_ANALYTICS_WINDOWS = ["all", "7d", "30d"] as const;
export type AiLearningAnalyticsWindow =
  (typeof AI_LEARNING_ANALYTICS_WINDOWS)[number];

export const AI_LEARNING_ANALYTICS_METHODOLOGY_VERSIONS = [
  "AI_FEEDBACK_INTERVENTION_V1_2",
] as const;
export type AiLearningAnalyticsMethodologyVersion =
  (typeof AI_LEARNING_ANALYTICS_METHODOLOGY_VERSIONS)[number] | "UNKNOWN";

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
  publishedAt: string | null;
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
  raw: UnknownRecord;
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
  growthTrend: AiLearningAnalyticsGrowthTrend;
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
  raw: UnknownRecord;
};

export type AiLearningAnalyticsReportResponse = {
  overview: AiLearningAnalyticsOverviewResponse;
  students: AiLearningAnalyticsStudentsResponse;
};

export type AiLearningAnalyticsTaskPoint = {
  classroomTaskId: string;
  taskId: string;
  taskTitle: string;
  publishedAt: string | null;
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
  outcome: AiLearningAnalyticsOutcome;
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
  raw: UnknownRecord;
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

const readClassroomIdentity = (record: UnknownRecord, expectedId?: string): ClassroomCreateResponse => ({
  id: requireTeacherEntityId(record.id, "Invalid classroom response", expectedId),
  status: requireClassroomStatus(record.status),
});

export const toClassroomSummary = (value: unknown, expectedId?: string): ClassroomSummary => {
  const record = asRecord(value);
  return {
    ...readClassroomIdentity(record, expectedId),
    name: asString(record.name),
    joinCode: asString(record.joinCode),
    courseId: asString(record.courseId),
    course: toClassroomCourseSummary(record.course),
  };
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
    courseLabel: asString(record.courseLabel),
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

export const toClassroomCreateResponse = (
  payload: unknown,
): ClassroomCreateResponse => readClassroomIdentity(asRecord(payload));

export const toClassroomDetailResponse = (
  payload: unknown,
  expectedId?: string,
): ClassroomDetailResponse => toClassroomSummary(payload, expectedId);

export const toClassroomEditDetailResponse = (
  payload: unknown,
  expectedId?: string,
): ClassroomDetailResponse => {
  const source = asRecord(payload);
  const name = source.name;
  return {
    ...toClassroomSummary(source, expectedId),
    name: typeof name === "string" && name.trim() ? name : undefined,
  };
};

export const toClassroomUpdateResponse = (
  payload: unknown,
  expectedId?: string,
): ClassroomUpdateResponse => readClassroomIdentity(asRecord(payload), expectedId);

export const toClassroomListResponse = (
  payload: unknown,
): ClassroomListResponse => {
  const page = readTeacherEntityPage(asRecord(payload), "Invalid classroom list response");
  return { ...page, items: page.items.map((item) => toClassroomSummary(item)) };
};

const readCourseIdentity = (record: UnknownRecord, expectedId?: string): CourseCreateResponse => ({
  id: requireTeacherEntityId(record.id, "Invalid course response", expectedId),
  status: requireCourseStatus(record.status),
});

export const toCourseSummary = (value: unknown, expectedId?: string): CourseSummary => {
  const record = asRecord(value);
  return {
    ...readCourseIdentity(record, expectedId),
    code: asString(record.code),
    name: asString(record.name),
    term: asString(record.term),
    courseLabel: normalizeTaskCourseLabel(record.courseLabel),
    createdBy: asString(record.createdBy),
    createdAt: asString(record.createdAt),
    updatedAt: asString(record.updatedAt),
  };
};

export const toCourseCreateResponse = (
  payload: unknown,
): CourseCreateResponse => readCourseIdentity(asRecord(payload));

export const toCourseDetailResponse = (
  payload: unknown,
  expectedId?: string,
): CourseDetailResponse => {
  const source = asRecord(payload);
  const { name, term } = source;
  return {
    ...toCourseSummary(source, expectedId),
    name: typeof name === "string" && name.trim() ? name : undefined,
    term: typeof term === "string" && term.trim() ? term : undefined,
  };
};

export const toCourseUpdateResponse = (
  payload: unknown,
  expectedId?: string,
): CourseUpdateResponse => readCourseIdentity(asRecord(payload), expectedId);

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

  return {
    classroomId: requireTeacherEntityId(record.classroomId, "Invalid course overview row"),
    name: asString(record.name),
    studentsCount: asNumber(record.studentsCount),
    publishedClassroomTasks: asNumber(record.publishedClassroomTasks),
    distinctStudentsSubmitted: asNumber(record.distinctStudentsSubmitted),
    overallSubmissionCoverage: asNumber(record.overallSubmissionCoverage),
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
  return { ...page, items: page.items.map((item) => toCourseSummary(item)) };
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

export const toClassroomTask = (
  payload: unknown,
  expected?: { classroomId: string; classroomTaskId: string },
): ClassroomTask => {
  const record = asRecord(payload);
  const status = requireClassroomTaskStatus(record.status);
  const taskRecord = requireClassroomTaskContent(record.task);
  const { id, classroomId } = record;
  const taskId = readTaskId(record.taskId);
  const taskStatus = readTemplateStatus(taskRecord.status);
  const { dueAt, settings } = record;
  const allowLate = readClassroomTaskAllowLate(settings);
  if (
    !isObjectIdString(id) || !taskId || !taskStatus ||
    (expected !== undefined && (
      !isSameObjectId(classroomId, expected.classroomId) ||
      !isSameObjectId(id, expected.classroomTaskId)
    )) ||
    (dueAt != null && (typeof dueAt !== "string" || !Number.isFinite(Date.parse(dueAt))))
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
    dueAt: dueAt ?? undefined,
    allowLate,
    taskPublisher: toPublisherSummary(record.taskPublisher),
    taskStatus,
    publishedAt: asString(record.publishedAt),
    raw: record,
  };
};

export const toSubmitTaskResponse = (payload: unknown): SubmitTaskResponse =>
  toClassroomTask(payload);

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
    task.taskStatus !== "PUBLISHED" ||
    typeof task.allowLate !== "boolean" ||
    (requestedAllowLate !== undefined && task.allowLate !== requestedAllowLate) ||
    !matchesDeadline
  ) {
    throw new Error("Unexpected classroom task publish response");
  }
  return { id: task.id, dueAt: task.dueAt, allowLate: task.allowLate };
};

const toTaskTemplateFields = (
  record: UnknownRecord,
): PublishableTaskTemplate => {
  const { title, description, knowledgeModule } = requireClassroomTaskContent(record);
  const id = readTaskId(record.id);
  const status = readTemplateStatus(record.status);
  const visibility = readTaskTemplateVisibility(record.visibility);
  const courseLabel = TASK_COURSE_LABELS.find(
    (label) => label === record.courseLabel,
  );
  if (
    !id || !status || !visibility ||
    (record.courseLabel !== undefined && courseLabel === undefined)
  ) {
    throw new Error("Invalid task template response");
  }
  return {
    difficulty:
      typeof record.difficulty === "string" ? record.difficulty : undefined,
    id,
    title,
    description,
    status,
    knowledgeModule,
    courseLabel,
    visibility,
    publisher: toPublisherSummary(record.publisher),
  };
};

const requireTaskTemplateTimestamp = (value: unknown): string => {
  if (typeof value === "string") {
    const time = Date.parse(value);
    if (Number.isFinite(time) && new Date(time).toISOString() === value) {
      return value;
    }
  }
  throw new Error("Invalid task template timestamp");
};

export const toLearningTaskOption = (value: unknown): LearningTaskOption => {
  const record = asRecord(value);
  const createdById = readTaskId(record.createdBy);
  const { rubric } = record;
  const rubricRecord = asRecord(rubric);
  if (!createdById || (rubric != null && rubric !== rubricRecord)) {
    throw new Error("Invalid task template response");
  }
  return {
    ...toTaskTemplateFields(record),
    createdById,
    createdAt: requireTaskTemplateTimestamp(record.createdAt),
    updatedAt: requireTaskTemplateTimestamp(record.updatedAt),
    rubric: rubric == null ? rubric : rubricRecord,
    aiContextRefs:
      record.aiContextRefs === undefined
        ? undefined
        : readAiContextRefs(record.aiContextRefs),
    raw: record,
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
  ...toTaskPage(payload, toLearningTaskOption),
  raw: payload,
});

export const toPublishableTaskTemplateListResponse = (
  payload: unknown,
): PublishableTaskTemplateListResponse =>
  toTaskPage(payload, (record) => {
    const template = toTaskTemplateFields(record);
    if (template.status !== "PUBLISHED") {
      throw new Error("Invalid publishable task template response");
    }
    return template;
  });

export const toLearningTaskDetailResponse = (
  payload: unknown,
): LearningTaskDetailResponse => toLearningTaskOption(payload);

export const toLearningTaskCreateResponse = (
  payload: unknown,
): LearningTaskCreateResponse => toLearningTaskOption(payload);

export function isConfirmedLearningTaskCreateResponse(
  payload: unknown,
  status: LearningTaskStatus,
): boolean {
  try {
    const task = toLearningTaskCreateResponse(payload);
    return task.status === status;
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
  if (typeof record.suggested !== "boolean") {
    throw new Error("Invalid classroom dashboard response");
  }

  return {
    suggested: record.suggested,
    reason: normalizeTeacherClassroomArchiveSuggestionReason(record.reason),
    message: asNullableString(record.message) ?? null,
    lastSubmissionAt: asNullableString(record.lastSubmissionAt) ?? null,
    latestActiveTaskDueAt:
      asNullableString(record.latestActiveTaskDueAt) ?? null,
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
  const dueAt = asNullableString(record.dueAt);
  if (!classroomTaskId || !title || dueAt === undefined || !Array.isArray(record.topTags)) {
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
    !isSameObjectId(studentId, student.id) ||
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
    generatedAt: requireSubmissionTimestamp(generatedAt),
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
    type: requireReviewPackText(record.type, error),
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
      ...readReportNumbers(overview, ["submissionRate"], error, isUnitRatio),
      attemptsDistribution: readReportNumbers(
        overview.attemptsDistribution, ["0", "1", "2", "3plus"], error, Number.isSafeInteger,
      ),
      ai: {
        ...readReportNumbers(overview.ai, ["jobsTotal"], error, Number.isSafeInteger),
        ...readReportNumbers(overview.ai, ["successRate"], error, isUnitRatio),
      },
    },
    commonIssues: {
      topTags: readReportCounts(commonIssues.topTags, "tag", error),
      topTypes: readReportCounts(commonIssues.topTypes, "type", error),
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
  const { successRate } = readReportNumbers(summary, ["successRate"], error, isUnitRatio);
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
const isAssessmentScore = (value: number): boolean => value <= 100;
const isReportTimestamp = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));

const readReportCounts = (
  value: unknown,
  key: "tag" | "code" | "type" | "severity",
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
      ...readReportNumbers(root.progress, ["submissionRate"], error, isUnitRatio),
    },
    atRisk: readReportNumbers(root.atRisk, ["notSubmittedStudentsCount"], error, Number.isSafeInteger),
    aiHealth: {
      ...readReportNumbers(aiHealth, WEEKLY_AI_RATIOS, error, isUnitRatio),
      jobs: readReportNumbers(aiHealth.jobs, WEEKLY_JOB_COUNTS, error, Number.isSafeInteger),
      errors: readReportCounts(aiHealth.errors, "code", error).map(({ label, count }) => ({ code: label, count })),
    },
    topTags: readReportCounts(root.topTags, "tag", error).map(({ label, count }) => ({ tag: label, count })),
  };
};

export const toProcessAssessmentResponse = (payload: unknown): ProcessAssessmentResponse => {
  const root = asRecord(payload);
  const error = new Error("Invalid process assessment response");
  const { page, limit, total } = readReportNumbers(root, ["page", "limit", "total"], error, Number.isSafeInteger);
  const { generatedAt } = root;
  if (page < 1 || limit < 1 || !Array.isArray(root.items) || !isReportTimestamp(generatedAt)) {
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
      ...readReportNumbers(record, ["submittedTasksRate"], error, isUnitRatio),
      ...readReportNumbers(record, ["score"], error, isAssessmentScore),
      topTags: readReportCounts(record.topTags, "tag", error).map(({ label, count }) => ({ tag: label, count })),
    };
  });
  return {
    page, limit, total, items, generatedAt,
    rubric: readReportNumbers(root.rubric, ASSESSMENT_RUBRIC_WEIGHTS, error, isUnitRatio),
  };
};

const toAiLearningAnalyticsNullableNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const toAiLearningAnalyticsEvidenceSummary = (
  value: unknown,
): AiLearningAnalyticsEvidenceSummary => {
  const record = asRecord(value);
  return {
    sourceUncertainComparableCount: toRequiredNumber(
      record.sourceUncertainComparableCount,
    ),
    modelChangedComparableCount: toRequiredNumber(
      record.modelChangedComparableCount,
    ),
    simulatedExcludedSampleCount: toRequiredNumber(
      record.simulatedExcludedSampleCount,
    ),
  };
};

const toAiLearningAnalyticsReviewEndpoint = (
  value: unknown,
): AiLearningAnalyticsReviewEndpoint | null => {
  if (value === undefined || value === null) return null;
  const record = asRecord(value);
  const submissionId = asString(record.submissionId);
  const revision = record.contentRevision;
  if (!submissionId || !isValidContentRevision(revision))
    throw new Error("Invalid AI learning analytics response");
  const timestamp = (value: unknown): string | null =>
    typeof value === "string" && Number.isFinite(Date.parse(value))
      ? value
      : null;
  return {
    submissionId,
    attemptNo: requireSubmissionAttemptNo(record.attemptNo),
    contentRevision: revision,
    submittedAt: requireSubmissionTimestamp(record.submittedAt),
    lastEditedAt: timestamp(record.lastEditedAt),
    contentVersionAt: timestamp(record.contentVersionAt),
    feedbackCompletedAt: timestamp(record.feedbackCompletedAt),
    provider:
      record.provider === "bailian" || record.provider === "stub"
        ? record.provider
        : null,
    model: asNullableString(record.model) ?? null,
  };
};

const unwrapAiLearningAnalyticsRecord = (payload: unknown): UnknownRecord => {
  const record = asRecord(payload);
  const dataRecord = asRecord(safeGet(record, "data", undefined));
  return Object.keys(dataRecord).length > 0 ? dataRecord : record;
};

const toRequiredString = (value: unknown, fallback = ""): string =>
  asString(value) ?? fallback;

const toRequiredNumber = (value: unknown): number => asNumber(value) ?? 0;

const normalizeAiLearningAnalyticsWindow = (
  value: unknown,
): AiLearningAnalyticsWindow => {
  const window = asString(value);
  return window === "7d" || window === "30d" || window === "all"
    ? window
    : "all";
};

const normalizeAiLearningAnalyticsGrowthTrend = (
  value: unknown,
): AiLearningAnalyticsGrowthTrend => {
  const trend = asString(value);
  if (
    trend === "IMPROVING" ||
    trend === "STABLE" ||
    trend === "DECLINING" ||
    trend === "INSUFFICIENT_DATA"
  ) {
    return trend;
  }
  return "INSUFFICIENT_DATA";
};

const normalizeAiLearningAnalyticsOutcome = (
  value: unknown,
): AiLearningAnalyticsOutcome => {
  const outcome = asString(value);
  if (
    outcome === "IMPROVED" ||
    outcome === "STABLE" ||
    outcome === "REGRESSED" ||
    outcome === "NOT_COMPARABLE"
  ) {
    return outcome;
  }
  return "NOT_COMPARABLE";
};

const normalizeAiLearningAnalyticsMethodologyVersion = (
  value: unknown,
): AiLearningAnalyticsMethodologyVersion =>
  asString(value) === "AI_FEEDBACK_INTERVENTION_V1_2"
    ? "AI_FEEDBACK_INTERVENTION_V1_2"
    : "UNKNOWN";

const normalizeAiLearningAnalyticsDetailedOutcome = (
  value: unknown,
): AiLearningAnalyticsDetailedOutcome => {
  const outcome = asString(value);
  if (
    outcome === "IMPROVED" ||
    outcome === "REMAINED_CLEAN" ||
    outcome === "UNCHANGED_WITH_ISSUES" ||
    outcome === "REGRESSED" ||
    outcome === "NOT_COMPARABLE"
  ) {
    return outcome;
  }
  return "NOT_COMPARABLE";
};

const normalizeAiLearningAnalyticsOverallOutcome = (
  value: unknown,
): AiLearningAnalyticsOverallOutcome => {
  const outcome = asString(value);
  if (
    outcome === "INSUFFICIENT_DATA" ||
    outcome === "IMPROVED_OVERALL" ||
    outcome === "NO_NET_CHANGE" ||
    outcome === "REGRESSED_OVERALL"
  ) {
    return outcome;
  }
  return "INSUFFICIENT_DATA";
};

const normalizeAiLearningAnalyticsEngagementStatus = (
  value: unknown,
): AiLearningAnalyticsEngagementStatus => {
  const status = asString(value);
  if (
    status === "NO_SUBMISSION" ||
    status === "SUBMITTED_WITHOUT_AI_REQUEST" ||
    status === "AI_REQUESTED_WITHOUT_DELIVERY" ||
    status === "AI_DELIVERED_WITHOUT_REVISION" ||
    status === "REVISED_WITHOUT_COMPARABLE" ||
    status === "QUALITY_COMPARABLE"
  ) {
    return status;
  }
  return "NO_SUBMISSION";
};

const toAiLearningAnalyticsContext = (
  value: unknown,
): AiLearningAnalyticsContext => {
  const record = asRecord(value);
  return {
    classroomId: toRequiredString(record.classroomId),
    classroomName: toRequiredString(record.classroomName, "未命名班级"),
    courseId: toRequiredString(record.courseId),
    courseName: asNullableString(record.courseName) ?? null,
    courseCode: asNullableString(record.courseCode) ?? null,
    courseTerm: asNullableString(record.courseTerm) ?? null,
    generatedAt: toRequiredString(record.generatedAt),
    window: normalizeAiLearningAnalyticsWindow(record.window),
    effectiveTaskCount: toRequiredNumber(record.effectiveTaskCount),
    excludedTaskIds: asStringArray(record.excludedTaskIds)
      .map((taskId) => taskId.trim())
      .filter((taskId) => taskId.length > 0),
  };
};

const toAiLearningAnalyticsMethodology = (
  value: unknown,
): AiLearningAnalyticsMethodology => {
  const record = asRecord(value);
  return {
    scope: toRequiredString(record.scope, "AI_FEEDBACK_INTERVENTION_V1"),
    version: normalizeAiLearningAnalyticsMethodologyVersion(record.version),
    sampleUnit: toRequiredString(record.sampleUnit, "STUDENT_CLASSROOM_TASK"),
    qualityProxy: toRequiredString(record.qualityProxy, "ERROR_PLUS_HALF_WARN"),
    disclaimer: toRequiredString(
      record.disclaimer,
      "本分析仅反映 EduForge AI 反馈介入后的作品更新与反馈条目负荷变化，不代表 AI 对学习成绩或能力提升的因果贡献。",
    ),
  };
};

const toAiLearningAnalyticsSummary = (
  value: unknown,
): AiLearningAnalyticsSummary => {
  const record = asRecord(value);
  return {
    activeStudentsCount: toRequiredNumber(record.activeStudentsCount),
    submittedStudentTaskCount: toRequiredNumber(
      record.submittedStudentTaskCount,
    ),
    aiRequestedStudentTaskCount: toRequiredNumber(
      record.aiRequestedStudentTaskCount,
    ),
    aiDeliveredStudentTaskCount: toRequiredNumber(
      record.aiDeliveredStudentTaskCount,
    ),
    postFeedbackRevisedStudentTaskCount: toRequiredNumber(
      record.postFeedbackRevisedStudentTaskCount,
    ),
    postFeedbackResubmittedStudentTaskCount: toRequiredNumber(
      record.postFeedbackResubmittedStudentTaskCount,
    ),
    postFeedbackCodeChangedStudentTaskCount: toRequiredNumber(
      record.postFeedbackCodeChangedStudentTaskCount,
    ),
    qualityComparableStudentTaskCount: toRequiredNumber(
      record.qualityComparableStudentTaskCount,
    ),
    improvedStudentTaskCount: toRequiredNumber(record.improvedStudentTaskCount),
    remainedCleanStudentTaskCount: toRequiredNumber(
      record.remainedCleanStudentTaskCount,
    ),
    unchangedWithIssuesStudentTaskCount: toRequiredNumber(
      record.unchangedWithIssuesStudentTaskCount,
    ),
    stableStudentTaskCount: toRequiredNumber(record.stableStudentTaskCount),
    regressedStudentTaskCount: toRequiredNumber(
      record.regressedStudentTaskCount,
    ),
    aiStudentCoverageRate: toAiLearningAnalyticsNullableNumber(
      record.aiStudentCoverageRate,
    ),
    aiTaskCoverageRate: toAiLearningAnalyticsNullableNumber(
      record.aiTaskCoverageRate,
    ),
    aiDeliveryRate: toAiLearningAnalyticsNullableNumber(record.aiDeliveryRate),
    postFeedbackResubmissionRate: toAiLearningAnalyticsNullableNumber(
      record.postFeedbackResubmissionRate,
    ),
    postFeedbackRevisionRate: toAiLearningAnalyticsNullableNumber(
      record.postFeedbackRevisionRate,
    ),
    postFeedbackCodeChangeRate: toAiLearningAnalyticsNullableNumber(
      record.postFeedbackCodeChangeRate,
    ),
    qualityComparableRate: toAiLearningAnalyticsNullableNumber(
      record.qualityComparableRate,
    ),
    improvedRate: toAiLearningAnalyticsNullableNumber(record.improvedRate),
    remainedCleanRate: toAiLearningAnalyticsNullableNumber(
      record.remainedCleanRate,
    ),
    unchangedWithIssuesRate: toAiLearningAnalyticsNullableNumber(
      record.unchangedWithIssuesRate,
    ),
    regressedRate: toAiLearningAnalyticsNullableNumber(record.regressedRate),
    evidenceSummary: toAiLearningAnalyticsEvidenceSummary(
      record.evidenceSummary,
    ),
    averageIssueLoadBefore: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadBefore,
    ),
    averageIssueLoadAfter: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadAfter,
    ),
    averageIssueLoadDelta: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadDelta,
    ),
  };
};

const toAiLearningAnalyticsTaskTrend = (
  value: unknown,
): AiLearningAnalyticsTaskTrend => {
  const record = asRecord(value);
  return {
    classroomTaskId: toRequiredString(record.classroomTaskId),
    taskId: toRequiredString(record.taskId),
    taskTitle: toRequiredString(record.taskTitle, "未知任务"),
    publishedAt: asNullableString(record.publishedAt) ?? null,
    submittedStudentCount: toRequiredNumber(record.submittedStudentCount),
    aiRequestedStudentCount: toRequiredNumber(record.aiRequestedStudentCount),
    aiDeliveredStudentCount: toRequiredNumber(record.aiDeliveredStudentCount),
    postFeedbackRevisedStudentCount: toRequiredNumber(
      record.postFeedbackRevisedStudentCount,
    ),
    postFeedbackResubmittedStudentCount: toRequiredNumber(
      record.postFeedbackResubmittedStudentCount,
    ),
    postFeedbackCodeChangedStudentCount: toRequiredNumber(
      record.postFeedbackCodeChangedStudentCount,
    ),
    qualityComparableStudentCount: toRequiredNumber(
      record.qualityComparableStudentCount,
    ),
    improvedStudentCount: toRequiredNumber(record.improvedStudentCount),
    remainedCleanStudentCount: toRequiredNumber(
      record.remainedCleanStudentCount,
    ),
    unchangedWithIssuesStudentCount: toRequiredNumber(
      record.unchangedWithIssuesStudentCount,
    ),
    stableStudentCount: toRequiredNumber(record.stableStudentCount),
    regressedStudentCount: toRequiredNumber(record.regressedStudentCount),
    aiTaskCoverageRate: toAiLearningAnalyticsNullableNumber(
      record.aiTaskCoverageRate,
    ),
    postFeedbackResubmissionRate: toAiLearningAnalyticsNullableNumber(
      record.postFeedbackResubmissionRate,
    ),
    postFeedbackRevisionRate: toAiLearningAnalyticsNullableNumber(
      record.postFeedbackRevisionRate,
    ),
    postFeedbackCodeChangeRate: toAiLearningAnalyticsNullableNumber(
      record.postFeedbackCodeChangeRate,
    ),
    qualityComparableRate: toAiLearningAnalyticsNullableNumber(
      record.qualityComparableRate,
    ),
    improvedRate: toAiLearningAnalyticsNullableNumber(record.improvedRate),
    remainedCleanRate: toAiLearningAnalyticsNullableNumber(
      record.remainedCleanRate,
    ),
    unchangedWithIssuesRate: toAiLearningAnalyticsNullableNumber(
      record.unchangedWithIssuesRate,
    ),
    regressedRate: toAiLearningAnalyticsNullableNumber(record.regressedRate),
    evidenceSummary: toAiLearningAnalyticsEvidenceSummary(
      record.evidenceSummary,
    ),
    averageIssueLoadBefore: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadBefore,
    ),
    averageIssueLoadAfter: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadAfter,
    ),
    averageIssueLoadDelta: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadDelta,
    ),
  };
};

const toAiLearningAnalyticsStudentMetrics = (
  value: unknown,
): AiLearningAnalyticsStudentMetrics => {
  const record = asRecord(value);
  return {
    submittedTasksCount: toRequiredNumber(record.submittedTasksCount),
    aiRequestedTasksCount: toRequiredNumber(record.aiRequestedTasksCount),
    aiDeliveredTasksCount: toRequiredNumber(record.aiDeliveredTasksCount),
    postFeedbackRevisedTasksCount: toRequiredNumber(
      record.postFeedbackRevisedTasksCount,
    ),
    postFeedbackResubmittedTasksCount: toRequiredNumber(
      record.postFeedbackResubmittedTasksCount,
    ),
    postFeedbackCodeChangedTasksCount: toRequiredNumber(
      record.postFeedbackCodeChangedTasksCount,
    ),
    qualityComparableTasksCount: toRequiredNumber(
      record.qualityComparableTasksCount,
    ),
    improvedTasksCount: toRequiredNumber(record.improvedTasksCount),
    remainedCleanTasksCount: toRequiredNumber(record.remainedCleanTasksCount),
    unchangedWithIssuesTasksCount: toRequiredNumber(
      record.unchangedWithIssuesTasksCount,
    ),
    stableTasksCount: toRequiredNumber(record.stableTasksCount),
    regressedTasksCount: toRequiredNumber(record.regressedTasksCount),
    evidenceSummary: toAiLearningAnalyticsEvidenceSummary(
      record.evidenceSummary,
    ),
    averageIssueLoadBefore: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadBefore,
    ),
    averageIssueLoadAfter: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadAfter,
    ),
    averageIssueLoadDelta: toAiLearningAnalyticsNullableNumber(
      record.averageIssueLoadDelta,
    ),
    overallOutcome: normalizeAiLearningAnalyticsOverallOutcome(
      record.overallOutcome,
    ),
    engagementStatus: normalizeAiLearningAnalyticsEngagementStatus(
      record.engagementStatus,
    ),
    postFeedbackRevisionRate: toAiLearningAnalyticsNullableNumber(
      record.postFeedbackRevisionRate,
    ),
    growthTrend: normalizeAiLearningAnalyticsGrowthTrend(record.growthTrend),
  };
};

const toAiLearningAnalyticsStudentItem = (
  value: unknown,
): AiLearningAnalyticsStudentItem => {
  const record = asRecord(value);
  return {
    studentId: toRequiredString(record.studentId),
    studentName: toRequiredString(record.studentName, "未知学生"),
    studentNo: asNullableString(record.studentNo) ?? null,
    ...toAiLearningAnalyticsStudentMetrics(record),
  };
};

const toAiLearningAnalyticsTaskPoint = (
  value: unknown,
): AiLearningAnalyticsTaskPoint => {
  const record = asRecord(value);
  return {
    classroomTaskId: toRequiredString(record.classroomTaskId),
    taskId: toRequiredString(record.taskId),
    taskTitle: toRequiredString(record.taskTitle, "未知任务"),
    publishedAt: asNullableString(record.publishedAt) ?? null,
    attemptsCount: toRequiredNumber(record.attemptsCount),
    aiRequested: asBoolean(record.aiRequested) ?? false,
    aiDelivered: asBoolean(record.aiDelivered) ?? false,
    postFeedbackRevised: asBoolean(record.postFeedbackRevised) ?? false,
    baselineReview: toAiLearningAnalyticsReviewEndpoint(record.baselineReview),
    comparisonReview: toAiLearningAnalyticsReviewEndpoint(
      record.comparisonReview,
    ),
    latestRevision: toAiLearningAnalyticsReviewEndpoint(record.latestRevision),
    hasNewerUncomparedRevision:
      asBoolean(record.hasNewerUncomparedRevision) ?? null,
    comparisonWarnings: AI_LEARNING_ANALYTICS_COMPARISON_WARNINGS.filter(
      (warning) => asStringArray(record.comparisonWarnings).includes(warning),
    ),
    postFeedbackResubmitted: asBoolean(record.postFeedbackResubmitted) ?? false,
    postFeedbackCodeChanged: asBoolean(record.postFeedbackCodeChanged) ?? false,
    qualityComparable: asBoolean(record.qualityComparable) ?? false,
    issueLoadBefore: toAiLearningAnalyticsNullableNumber(
      record.issueLoadBefore,
    ),
    issueLoadAfter: toAiLearningAnalyticsNullableNumber(record.issueLoadAfter),
    issueLoadDelta: toAiLearningAnalyticsNullableNumber(record.issueLoadDelta),
    detailedOutcome: normalizeAiLearningAnalyticsDetailedOutcome(
      record.detailedOutcome,
    ),
    outcome: normalizeAiLearningAnalyticsOutcome(record.outcome),
  };
};

export const toAiLearningAnalyticsOverviewResponse = (
  payload: unknown,
): AiLearningAnalyticsOverviewResponse => {
  const source = unwrapAiLearningAnalyticsRecord(payload);
  return {
    context: toAiLearningAnalyticsContext(source.context),
    methodology: toAiLearningAnalyticsMethodology(source.methodology),
    summary: toAiLearningAnalyticsSummary(source.summary),
    taskTrends: asRecordArray(source.taskTrends).map((item) =>
      toAiLearningAnalyticsTaskTrend(item),
    ),
    raw: source,
  };
};

export const toAiLearningAnalyticsStudentsResponse = (
  payload: unknown,
): AiLearningAnalyticsStudentsResponse => {
  const source = unwrapAiLearningAnalyticsRecord(payload);
  const filtersRecord = asRecord(source.filters);
  return {
    methodology: toAiLearningAnalyticsMethodology(source.methodology),
    context: toAiLearningAnalyticsContext(source.context),
    page: Math.max(1, toRequiredNumber(source.page) || 1),
    limit: Math.max(1, toRequiredNumber(source.limit) || 20),
    total: Math.max(0, toRequiredNumber(source.total)),
    activeStudentsTotal: Math.max(
      0,
      toRequiredNumber(source.activeStudentsTotal),
    ),
    filters: {
      q: asNullableString(filtersRecord.q) ?? null,
      overallOutcome:
        filtersRecord.overallOutcome === null ||
        filtersRecord.overallOutcome === undefined
          ? null
          : normalizeAiLearningAnalyticsOverallOutcome(
              filtersRecord.overallOutcome,
            ),
      engagementStatus:
        filtersRecord.engagementStatus === null ||
        filtersRecord.engagementStatus === undefined
          ? null
          : normalizeAiLearningAnalyticsEngagementStatus(
              filtersRecord.engagementStatus,
            ),
    },
    items: asRecordArray(source.items).map((item) =>
      toAiLearningAnalyticsStudentItem(item),
    ),
    raw: source,
  };
};

const isAnalyticsCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const hasAnalyticsReportContext = (payload: UnknownRecord): boolean => {
  const context = asRecord(payload.context);
  return Boolean(
    asString(context.classroomId) &&
    asString(context.courseId) &&
    typeof context.generatedAt === "string" &&
    Number.isFinite(Date.parse(context.generatedAt)) &&
    AI_LEARNING_ANALYTICS_WINDOWS.some((window) => window === context.window) &&
    isAnalyticsCount(context.effectiveTaskCount) &&
    Array.isArray(context.excludedTaskIds) &&
    asString(asRecord(payload.methodology).version)
  );
};

export const toRequiredAiLearningAnalyticsOverviewResponse = (
  payload: unknown,
): AiLearningAnalyticsOverviewResponse => {
  const source = unwrapAiLearningAnalyticsRecord(payload);
  const summary = asRecord(source.summary);
  if (
    !hasAnalyticsReportContext(source) ||
    ![
      summary.activeStudentsCount,
      summary.submittedStudentTaskCount,
      summary.aiRequestedStudentTaskCount,
      summary.aiDeliveredStudentTaskCount,
      summary.qualityComparableStudentTaskCount,
    ].every(isAnalyticsCount) ||
    !Array.isArray(source.taskTrends)
  ) {
    throw new Error("Invalid AI learning analytics overview response");
  }
  return toAiLearningAnalyticsOverviewResponse(source);
};

export const toAiLearningAnalyticsReportResponse = (
  payload: unknown,
): AiLearningAnalyticsReportResponse => {
  const source = unwrapAiLearningAnalyticsRecord(payload);
  const overview = toRequiredAiLearningAnalyticsOverviewResponse(source.overview);
  const studentPayload = unwrapAiLearningAnalyticsRecord(source.students);
  const filters = asRecord(studentPayload.filters);
  if (
    !hasAnalyticsReportContext(studentPayload) ||
    !isAnalyticsCount(studentPayload.page) ||
    studentPayload.page < 1 ||
    !isAnalyticsCount(studentPayload.limit) ||
    studentPayload.limit < 1 ||
    !isAnalyticsCount(studentPayload.total) ||
    !isAnalyticsCount(studentPayload.activeStudentsTotal) ||
    studentPayload.total > studentPayload.activeStudentsTotal ||
    !Object.hasOwn(filters, "q") ||
    !Object.hasOwn(filters, "overallOutcome") ||
    !Object.hasOwn(filters, "engagementStatus") ||
    !Array.isArray(studentPayload.items) ||
    studentPayload.items.length > Math.min(studentPayload.limit, studentPayload.total) ||
    !studentPayload.items.every((item) => {
      const record = asRecord(item);
      return asString(record.studentId) && isAnalyticsCount(record.aiDeliveredTasksCount);
    })
  ) {
    throw new Error("Invalid AI learning analytics students response");
  }
  const students = toAiLearningAnalyticsStudentsResponse(studentPayload);
  if (
    overview.context.classroomId !== students.context.classroomId ||
    overview.context.window !== students.context.window ||
    overview.context.generatedAt !== students.context.generatedAt ||
    overview.summary.activeStudentsCount !== students.activeStudentsTotal
  ) {
    throw new Error("Inconsistent AI learning analytics report response");
  }
  return { overview, students };
};

export const toAiLearningAnalyticsStudentDetailResponse = (
  payload: unknown,
): AiLearningAnalyticsStudentDetailResponse => {
  const source = unwrapAiLearningAnalyticsRecord(payload);
  const studentRecord = asRecord(source.student);
  return {
    context: toAiLearningAnalyticsContext(source.context),
    methodology: toAiLearningAnalyticsMethodology(source.methodology),
    student: {
      studentId: toRequiredString(studentRecord.studentId),
      studentName: toRequiredString(studentRecord.studentName, "未知学生"),
      studentNo: asNullableString(studentRecord.studentNo) ?? null,
    },
    summary: toAiLearningAnalyticsStudentMetrics(source.summary),
    taskPoints: asRecordArray(source.taskPoints).map((item) =>
      toAiLearningAnalyticsTaskPoint(item),
    ),
    raw: source,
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
    effectiveWindow !== (window === "7d" ? "7d" : "30d") ||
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
    !isObjectIdString(studentId) ||
    (studentName !== null && typeof studentName !== "string") ||
    aiFeedbackStatus === undefined ||
    !isClassroomSubmissionCount(feedbackCount)
  ) {
    throw new Error("Invalid classroom task submission row");
  }

  return {
    submissionId,
    studentId,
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
    limit > 100 ||
    items.length > limit ||
    items.length > total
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
): TeacherFeedbackListResponse => toListFeedbackResponse(payload);

export const isTeacherFeedbackByViewer = (
  item: TeacherFeedbackItem,
  submissionId: string,
  viewerId: string,
): item is AuthoredTeacherFeedbackItem =>
  !!item.id &&
  !!viewerId &&
  item.submissionId === submissionId &&
  item.source === "TEACHER" &&
  item.createdBy === viewerId &&
  item.raw.createdBy === viewerId;

export const toTeacherFeedbackWriteReceipt = (
  payload: unknown,
  submissionId: string,
  viewerId: string,
  feedbackId?: string,
): AuthoredTeacherFeedbackItem | null => {
  if (!viewerId || asRecord(payload).createdBy !== viewerId) return null;
  const item = toFeedbackItem(payload);
  return isTeacherFeedbackByViewer(item, submissionId, viewerId) &&
    item.raw.id === item.id &&
    item.raw.submissionId === submissionId &&
    item.raw.source === "TEACHER" &&
    (feedbackId === undefined || item.id === feedbackId) &&
    !!item.message?.trim()
    ? item
    : null;
};

export const toSubmissionDetailResponse = (
  payload: unknown,
): SubmissionDetailResponse => toStudentSubmissionDetailResponse(payload);

const toEpochTime = (iso: string | undefined): number => {
  if (!iso) {
    return Number.NEGATIVE_INFINITY;
  }
  const timestamp = new Date(iso).getTime();
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
};

export const resolveTeacherFeedbackItem = (
  item: TeacherFeedbackItem,
  confirmed: TeacherFeedbackItem | undefined,
  readAfter?: TeacherFeedbackItem,
): TeacherFeedbackItem => {
  if (
    !confirmed ||
    confirmed.source !== "TEACHER" ||
    item.source !== "TEACHER" ||
    confirmed.id !== item.id ||
    confirmed.submissionId !== item.submissionId ||
    confirmed.createdBy !== item.createdBy
  ) {
    return item;
  }
  const listTime = toEpochTime(item.updatedAt ?? item.createdAt);
  const confirmationTime = toEpochTime(confirmed.updatedAt ?? confirmed.createdAt);
  return listTime > confirmationTime ||
    (listTime === confirmationTime && readAfter === confirmed)
    ? item
    : confirmed;
};

export const hasSameTeacherFeedbackTime = (
  item: TeacherFeedbackItem,
  confirmed: TeacherFeedbackItem,
): boolean =>
  toEpochTime(item.updatedAt ?? item.createdAt) ===
  toEpochTime(confirmed.updatedAt ?? confirmed.createdAt);

const sortFeedbackByCreatedAtDesc = (
  items: TeacherFeedbackItem[],
): TeacherFeedbackItem[] =>
  [...items].sort(
    (left, right) => toEpochTime(right.createdAt) - toEpochTime(left.createdAt),
  );

export const groupTeacherFeedbackItems = (
  items: TeacherFeedbackItem[],
): GroupedTeacherFeedbackItems => {
  const grouped: GroupedTeacherFeedbackItems = {
    teacher: [],
    ai: [],
    other: [],
  };

  for (const item of items) {
    if (item.source === "TEACHER") {
      grouped.teacher.push(item);
      continue;
    }
    if (item.source === "AI") {
      grouped.ai.push(item);
      continue;
    }
    grouped.other.push(item);
  }

  return {
    teacher: sortFeedbackByCreatedAtDesc(grouped.teacher),
    ai: sortFeedbackByCreatedAtDesc(grouped.ai),
    other: sortFeedbackByCreatedAtDesc(grouped.other),
  };
};

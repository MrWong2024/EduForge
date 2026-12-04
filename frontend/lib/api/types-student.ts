import { readPageAccountId } from "@/lib/api/page-account";
import { readClassroomTaskAllowLate } from "@/lib/classroom-task-allow-late";
import {
  requireClassroomTaskContent,
  type ClassroomTaskContent,
} from "@/lib/api/classroom-task-content";
import { safeGet } from "@/lib/ui/format";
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

import {
  normalizeAiStatus,
  toAiReview,
  type AiReview,
  type AiStatus,
} from "@/lib/learning-tasks/ai-review";
import { isValidContentRevision } from "@/lib/learning-tasks/text-submission";

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {};

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asRecordArray = (value: unknown): UnknownRecord[] =>
  Array.isArray(value) ? value.map((item) => asRecord(item)) : [];

const asNullableString = (value: unknown): string | null | undefined => {
  if (value === null) {
    return null;
  }
  return asString(value);
};

const asNullableBoolean = (value: unknown): boolean | null | undefined => {
  if (value === null) {
    return null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return undefined;
};

export type JoinClassroomResponse = {
  id?: string;
  name?: string;
  joinCode?: string;
  status?: string;
  raw: UnknownRecord;
};

export type StudentTaskCompletionStatusValue =
  | "NOT_SUBMITTED"
  | "NO_FEEDBACK"
  | "QUALIFIED"
  | "QUALIFIED_WITH_WARNINGS"
  | "UNQUALIFIED";

export type StudentTaskCompletionSeverity = "INFO" | "WARN" | "ERROR";

export type StudentTaskCompletionSource = "TEACHER" | "AI";

export type StudentTaskCompletionStatus = {
  status: StudentTaskCompletionStatusValue;
  severity: StudentTaskCompletionSeverity | null;
  source: StudentTaskCompletionSource | null;
  latestSubmissionId: string | null;
  teacherFeedbackCount: number;
  aiFeedbackCount: number;
  teacherWorstSeverity: StudentTaskCompletionSeverity | null;
  aiWorstSeverity: StudentTaskCompletionSeverity | null;
};

export type StudentTaskVisibilityStatus =
  "CURRENT" | "RECENTLY_EXPIRED" | "HISTORICAL";

export type StudentTaskParticipationReason =
  | "ACTIVE"
  | "CLASSROOM_NOT_ACTIVE"
  | "CLASSROOM_TASK_NOT_ACTIVE";

export type StudentTaskParticipationStatus = {
  readOnly: boolean;
  canSubmit: boolean;
  canRequestAiFeedback: boolean;
  reason: StudentTaskParticipationReason;
  message: string | null;
};

export type StudentDashboardLatestSubmission = {
  submissionId: string;
  attemptNo: number;
  createdAt?: string;
  aiFeedbackStatus?: AiStatus;
};

export type StudentDashboardTaskItem = {
  classroomTaskId: string;
  taskId?: string;
  title: string;
  publishedAt?: string | null;
  dueAt: string | null;
  myLatestSubmission: StudentDashboardLatestSubmission | null;
  mySubmissionsCount: number;
  completionStatus?: StudentTaskCompletionStatus;
  studentVisibilityStatus: StudentTaskVisibilityStatus;
  isHistorical: boolean;
};

export type StudentDashboardClassroomTeacher = {
  id: string;
  name: string | null;
  employeeNo: string | null;
};

export type StudentDashboardClassroomCourse = {
  id: string;
  name: string | null;
  term: string | null;
  code: string | null;
};

export type StudentDashboardClassroomItem = {
  classroomId: string;
  classroomName: string;
  courseId?: string;
  status: ClassroomStatus;
  teacher: StudentDashboardClassroomTeacher;
  course: StudentDashboardClassroomCourse;
  tasks: StudentDashboardTaskItem[];
};

export type StudentDashboardResponse = {
  items: StudentDashboardClassroomItem[];
  total: number;
  page: number;
  limit: number;
};

export type MyTaskDetailResponse = {
  classroom: UnknownRecord & { status: ClassroomStatus };
  classroomTask: UnknownRecord & {
    status: ClassroomTaskStatus;
    settings: {
      allowLate?: boolean;
    };
  };
  task: ClassroomTaskContent;
  me: UnknownRecord;
  submissions: (UnknownRecord & { attemptNo: number })[];
  submissionsAvailable: boolean;
  latest: (UnknownRecord & { submissionId: string }) | null | undefined;
  completionStatus?: StudentTaskCompletionStatus;
  participationStatus?: StudentTaskParticipationStatus;
  raw: UnknownRecord;
};

export type SubmissionDetailResponse = {
  contentRevision: number;
  lastEditedAt?: string | null;
  lastEditIsLate?: boolean | null;
  reviewStartedAt?: string | null;
  editing: { canEdit: boolean; reason: string | null; message: string | null };
  aiReview?: AiReview;
  meta?: { aiUsageDeclaration?: string };
  id?: string;
  taskId?: string;
  classroomTaskId?: string | null;
  studentId?: string;
  studentName?: string | null;
  taskTitle: string;
  language: string;
  content: {
    language: string;
    codeText: string;
    submissionNote?: string | null;
  };
  submittedAt: string;
  attemptNo: number;
  isLate: boolean;
  lateBySeconds: number;
  aiFeedbackStatus?: string;
  raw: UnknownRecord;
};

export type FeedbackItem = {
  id?: string;
  submissionId?: string;
  createdBy?: string;
  source?: string;
  type?: string;
  severity?: string;
  message?: string;
  suggestion?: string;
  tags: string[];
  scoreHint?: number;
  createdAt?: string;
  updatedAt?: string;
  raw: UnknownRecord;
};

export type ListFeedbackResponse = {
  items: FeedbackItem[];
  raw: UnknownRecord | UnknownRecord[];
};

export type RequestAiFeedbackResponse = {
  submissionId: string;
  jobId: string;
  status: Exclude<AiStatus, "NOT_REQUESTED">;
};

export type CreateSubmissionRequest = {
  content: {
    codeText: string;
    language: string;
    submissionNote?: string;
  };
  meta?: {
    aiUsageDeclaration?: string;
  };
};

export type UpdateSubmissionRequest = {
  expectedRevision: number;
  content: {
    language: string;
    codeText: string;
    submissionNote: string;
  };
};

const toStudentDashboardTaskItem = (
  value: unknown,
): StudentDashboardTaskItem => {
  const record = asRecord(value);
  const classroomTaskId = asString(record.classroomTaskId);
  const title = asString(record.title);
  const dueAt = asNullableString(record.dueAt);
  const { studentVisibilityStatus, isHistorical } = record;
  if (
    !classroomTaskId || !title || dueAt === undefined ||
    !isStudentTaskVisibilityStatus(studentVisibilityStatus) ||
    isHistorical !== (studentVisibilityStatus === "HISTORICAL")
  ) {
    throw new Error("Invalid student dashboard response");
  }

  const myLatestSubmission = toStudentDashboardLatestSubmission(record.myLatestSubmission);
  return {
    classroomTaskId,
    taskId: asString(record.taskId),
    title,
    publishedAt: asNullableString(record.publishedAt),
    dueAt,
    myLatestSubmission,
    mySubmissionsCount: requireStudentDashboardNumber(record.mySubmissionsCount, 0),
    completionStatus: toStudentTaskCompletionStatus(
      record.completionStatus,
      myLatestSubmission?.submissionId ?? null,
    ),
    studentVisibilityStatus,
    isHistorical,
  };
};

const isCompletionStatusValue = (
  value: unknown,
): value is StudentTaskCompletionStatusValue =>
  value === "NOT_SUBMITTED" ||
  value === "NO_FEEDBACK" ||
  value === "QUALIFIED" ||
  value === "QUALIFIED_WITH_WARNINGS" ||
  value === "UNQUALIFIED";

const isCompletionSeverity = (
  value: unknown,
): value is StudentTaskCompletionSeverity =>
  value === "INFO" || value === "WARN" || value === "ERROR";

const isCompletionSource = (
  value: unknown,
): value is StudentTaskCompletionSource =>
  value === "TEACHER" || value === "AI";

const conclusionSeverity = {
  QUALIFIED: "INFO",
  QUALIFIED_WITH_WARNINGS: "WARN",
  UNQUALIFIED: "ERROR",
} as const;

const isFeedbackCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isStudentTaskVisibilityStatus = (
  value: unknown,
): value is StudentTaskVisibilityStatus =>
  value === "CURRENT" || value === "RECENTLY_EXPIRED" || value === "HISTORICAL";

const toStudentDashboardLatestSubmission = (
  value: unknown,
): StudentDashboardLatestSubmission | null => {
  if (value === null) {
    return null;
  }
  const record = asRecord(value);
  const submissionId = asString(record.submissionId);
  if (!submissionId) {
    throw new Error("Invalid student dashboard response");
  }

  return {
    submissionId,
    attemptNo: requireSubmissionAttemptNo(record.attemptNo),
    createdAt: asString(record.createdAt),
    aiFeedbackStatus: normalizeAiStatus(record.aiFeedbackStatus),
  };
};

const toStudentTaskCompletionStatus = (
  value: unknown,
  expectedLatestSubmissionId: string | null | undefined,
): StudentTaskCompletionStatus | undefined => {
  const record = asRecord(value);
  const {
    status, severity, source, latestSubmissionId, teacherFeedbackCount,
    aiFeedbackCount, teacherWorstSeverity, aiWorstSeverity,
  } = record;
  if (
    !isCompletionStatusValue(status) ||
    (severity !== null && !isCompletionSeverity(severity)) ||
    (source !== null && !isCompletionSource(source)) ||
    expectedLatestSubmissionId === undefined || latestSubmissionId !== expectedLatestSubmissionId ||
    !isFeedbackCount(teacherFeedbackCount) || !isFeedbackCount(aiFeedbackCount) ||
    (teacherWorstSeverity !== null && (!isCompletionSeverity(teacherWorstSeverity) || teacherFeedbackCount === 0)) ||
    (aiWorstSeverity !== null && (!isCompletionSeverity(aiWorstSeverity) || aiFeedbackCount === 0))
  ) {
    return undefined;
  }

  if (status === "NOT_SUBMITTED" || status === "NO_FEEDBACK") {
    if (
      severity !== null || source !== null || teacherWorstSeverity !== null || aiWorstSeverity !== null ||
      (status === "NOT_SUBMITTED" && (latestSubmissionId !== null || teacherFeedbackCount !== 0 || aiFeedbackCount !== 0)) ||
      (status === "NO_FEEDBACK" && latestSubmissionId === null)
    ) return undefined;
  } else if (
    latestSubmissionId === null ||
    severity !== conclusionSeverity[status] ||
    (source === "TEACHER"
      ? teacherWorstSeverity !== severity
      : source !== "AI" || teacherWorstSeverity !== null || aiWorstSeverity !== severity)
  ) {
    return undefined;
  }

  return {
    status,
    severity,
    source,
    latestSubmissionId: expectedLatestSubmissionId,
    teacherFeedbackCount,
    aiFeedbackCount,
    teacherWorstSeverity,
    aiWorstSeverity,
  };
};

const toStudentTaskParticipationStatus = (
  value: unknown,
  classroomStatus: ClassroomStatus,
  classroomTaskStatus: ClassroomTaskStatus,
): StudentTaskParticipationStatus | undefined => {
  const record = asRecord(value);
  const { reason, readOnly, canSubmit, canRequestAiFeedback, message } = record;
  const expectedReason = classroomStatus !== "ACTIVE"
    ? "CLASSROOM_NOT_ACTIVE"
    : classroomTaskStatus !== "ACTIVE" ? "CLASSROOM_TASK_NOT_ACTIVE" : "ACTIVE";
  const active = expectedReason === "ACTIVE";
  if (
    reason !== expectedReason || readOnly !== !active ||
    canSubmit !== active || canRequestAiFeedback !== active ||
    (active ? message !== null : !asString(message))
  ) return undefined;

  return {
    readOnly,
    canSubmit,
    canRequestAiFeedback,
    reason: expectedReason,
    message: typeof message === "string" ? message : null,
  };
};

const toStudentDashboardClassroomItem = (
  value: unknown,
): StudentDashboardClassroomItem => {
  const record = asRecord(value);
  const classroomRecord = asRecord(record.classroom);
  const classroomId = asString(classroomRecord.id);
  const classroomName = asString(classroomRecord.name);
  if (!classroomId || !classroomName || !Array.isArray(record.tasks)) {
    throw new Error("Invalid student dashboard response");
  }
  const teacherRecord = asRecord(classroomRecord.teacher);
  const courseRecord = asRecord(classroomRecord.course);

  return {
    classroomId,
    classroomName,
    courseId: asString(classroomRecord.courseId),
    status: requireClassroomStatus(classroomRecord.status),
    teacher: {
      id: asString(teacherRecord.id) ?? "",
      name: asNullableString(teacherRecord.name) ?? null,
      employeeNo: asNullableString(teacherRecord.employeeNo) ?? null,
    },
    course: {
      id: asString(courseRecord.id) ?? "",
      name: asNullableString(courseRecord.name) ?? null,
      term: asNullableString(courseRecord.term) ?? null,
      code: asNullableString(courseRecord.code) ?? null,
    },
    tasks: record.tasks.map(toStudentDashboardTaskItem),
  };
};

const toStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

export const toFeedbackItem = (value: unknown): FeedbackItem => {
  const record = asRecord(value);
  const source = asString(record.source);
  const createdBy =
    source === "TEACHER"
      ? readPageAccountId(record.createdBy) ?? undefined
      : asString(record.createdBy);
  if (source === "TEACHER" && !createdBy)
    throw new Error("Invalid teacher feedback response");

  return {
    id: asString(record.id),
    submissionId: asString(record.submissionId),
    createdBy,
    source,
    type: asString(record.type),
    severity: asString(record.severity),
    message: typeof record.message === "string" ? record.message : undefined,
    suggestion: typeof record.suggestion === "string" ? record.suggestion : undefined,
    tags: toStringArray(record.tags),
    scoreHint: asNumber(record.scoreHint),
    createdAt: asString(record.createdAt),
    updatedAt: asString(record.updatedAt),
    raw: record,
  };
};

export const toJoinClassroomResponse = (
  payload: unknown,
): JoinClassroomResponse => {
  const record = asRecord(payload);

  return {
    id: asString(record.id),
    name: asString(record.name),
    joinCode: asString(record.joinCode),
    status: asString(record.status),
    raw: record,
  };
};

const requireStudentDashboardNumber = (value: unknown, min: number): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Error("Invalid student dashboard response");
  }
  return value;
};

export const toStudentDashboardResponse = (payload: unknown): StudentDashboardResponse => {
  const record = asRecord(payload);
  if (!Array.isArray(record.items)) {
    throw new Error("Invalid student dashboard response");
  }

  return {
    items: record.items.map(toStudentDashboardClassroomItem),
    total: requireStudentDashboardNumber(record.total, 0),
    page: requireStudentDashboardNumber(record.page, 1),
    limit: requireStudentDashboardNumber(record.limit, 1),
  };
};

const toMyTaskLatest = (value: unknown): MyTaskDetailResponse["latest"] => {
  if (value === null) return null;
  const record = asRecord(value);
  if (!asString(record.submissionId)) return undefined;
  return record as UnknownRecord & { submissionId: string };
};

export const toMyTaskDetailResponse = (
  payload: unknown,
): MyTaskDetailResponse => {
  const record = asRecord(payload);
  const classroom = asRecord(record.classroom);
  const classroomTask = asRecord(record.classroomTask);
  const classroomStatus = requireClassroomStatus(classroom.status);
  const classroomTaskStatus = requireClassroomTaskStatus(classroomTask.status);
  const allowLate = readClassroomTaskAllowLate(classroomTask.settings);
  const latest = toMyTaskLatest(record.latest);
  const rawSubmissions = record.submissions;
  const submissions = asRecordArray(rawSubmissions)
    .map((submission) => ({
      submission,
      createdAtMs:
        typeof submission.createdAt === "string"
          ? Date.parse(submission.createdAt)
          : Number.NaN,
    }))
    .sort((left, right) => {
      if (!Number.isFinite(left.createdAtMs)) {
        return Number.isFinite(right.createdAtMs) ? 1 : 0;
      }
      if (!Number.isFinite(right.createdAtMs)) {
        return -1;
      }
      return right.createdAtMs - left.createdAtMs;
    })
    .map(({ submission }) => {
      requireSubmissionAttemptNo(submission.attemptNo);
      return submission as UnknownRecord & { attemptNo: number };
    });

  return {
    classroom: { ...classroom, status: classroomStatus },
    classroomTask: {
      ...classroomTask,
      status: classroomTaskStatus,
      settings: { allowLate },
    },
    task: requireClassroomTaskContent(record.task),
    me: asRecord(safeGet(record, "me", undefined)),
    submissions,
    submissionsAvailable:
      Array.isArray(rawSubmissions) &&
      rawSubmissions.every((item) => Boolean(asString(asRecord(item).id))),
    latest,
    completionStatus: toStudentTaskCompletionStatus(
      record.completionStatus,
      latest === null ? null : latest?.submissionId,
    ),
    participationStatus: toStudentTaskParticipationStatus(
      record.participationStatus,
      classroomStatus,
      classroomTaskStatus,
    ),
    raw: record,
  };
};

export const readCreatedSubmissionId = (payload: unknown): string | undefined => {
  const source = asRecord(payload);
  return isValidContentRevision(source.contentRevision)
    ? asString(source.id)
    : undefined;
};

export const toSubmissionDetailResponse = (
  payload: unknown,
): SubmissionDetailResponse => {
  const source = asRecord(payload);
  const contentRecord = asRecord(safeGet(source, "content", undefined));
  const meta = asRecord(source.meta);
  const editing = asRecord(source.editing);
  const revision = source.contentRevision;
  if (!isValidContentRevision(revision))
    throw new Error("Invalid submission response");
  const taskTitle = source.taskTitle;
  if (typeof taskTitle !== "string" || !taskTitle.trim())
    throw new Error("Invalid submission response");
  const nullableDate = (value: unknown): string | null | undefined =>
    value === null
      ? null
      : typeof value === "string" && Number.isFinite(Date.parse(value))
        ? value
        : undefined;
  const { codeText, language, submissionNote } = contentRecord;
  if (
    typeof codeText !== "string" || codeText.length === 0 ||
    typeof language !== "string" || language.length === 0 ||
    language !== source.language
  ) {
    throw new Error("Invalid submission content");
  }

  return {
    contentRevision: revision,
    lastEditedAt: nullableDate(source.lastEditedAt),
    lastEditIsLate: asNullableBoolean(source.lastEditIsLate),
    reviewStartedAt: nullableDate(source.reviewStartedAt),
    editing: {
      canEdit:
        editing.canEdit === true &&
        editing.reason === null &&
        editing.message === null,
      reason: asString(editing.reason) ?? null,
      message: asString(editing.message) ?? null,
    },
    aiReview: toAiReview(source.aiReview),
    meta:
      typeof meta.aiUsageDeclaration === "string"
        ? { aiUsageDeclaration: meta.aiUsageDeclaration }
        : undefined,
    id: asString(source.id),
    taskId: asString(source.taskId),
    classroomTaskId: asNullableString(source.classroomTaskId),
    studentId: asString(source.studentId),
    studentName: asNullableString(source.studentName),
    taskTitle,
    language,
    content: {
      language,
      codeText,
      submissionNote:
        submissionNote === null || typeof submissionNote === "string"
          ? submissionNote
          : undefined,
    },
    submittedAt: requireSubmissionTimestamp(source.submittedAt),
    attemptNo: requireSubmissionAttemptNo(source.attemptNo),
    ...requireSubmissionFirstLateness(source),
    aiFeedbackStatus: asString(source.aiFeedbackStatus),
    raw: source,
  };
};

export const toListFeedbackResponse = (
  payload: unknown,
): ListFeedbackResponse => {
  if (Array.isArray(payload)) {
    return {
      items: payload.map((item) => toFeedbackItem(item)),
      raw: payload.map((item) => asRecord(item)),
    };
  }

  const record = asRecord(payload);
  const candidateItems =
    safeGet<unknown>(record, "items", undefined) ??
    safeGet<unknown>(record, "data.items", undefined) ??
    safeGet<unknown>(record, "data", undefined);

  return {
    items: asRecordArray(candidateItems).map((item) => toFeedbackItem(item)),
    raw: record,
  };
};

export const toRequestAiFeedbackResponse = (
  payload: unknown,
): RequestAiFeedbackResponse | undefined => {
  const { submissionId, jobId, status, aiFeedbackStatus } = asRecord(payload);
  const jobStatus = normalizeAiStatus(status);
  if (
    typeof submissionId !== "string" ||
    !submissionId ||
    typeof jobId !== "string" ||
    !/^[\da-f]{24}$/i.test(jobId) ||
    !jobStatus ||
    jobStatus === "NOT_REQUESTED" ||
    status !== aiFeedbackStatus
  ) {
    return undefined;
  }
  return { submissionId, jobId, status: jobStatus };
};

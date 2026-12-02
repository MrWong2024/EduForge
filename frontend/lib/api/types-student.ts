import { readPageAccountId } from "@/lib/api/page-account";
import {
  requireClassroomTaskContent,
  type ClassroomTaskContent,
} from "@/lib/api/classroom-task-content";
import { safeGet } from "@/lib/ui/format";
import {
  requireClassroomStatus,
  requireClassroomTaskStatus,
  type ClassroomStatus,
  type ClassroomTaskStatus,
} from "@/lib/classroom-status";

import {
  toAiReview,
  type AiReview,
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

const asNullableNumber = (value: unknown): number | null | undefined => {
  if (value === null) {
    return null;
  }
  return asNumber(value);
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

const pickFirstNonEmptyRecord = (...candidates: unknown[]): UnknownRecord => {
  for (const candidate of candidates) {
    const record = asRecord(candidate);
    if (Object.keys(record).length > 0) {
      return record;
    }
  }
  return {};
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
  | "CLASSROOM_TASK_NOT_ACTIVE"
  // Compatibility only: backend no longer emits this reason.
  | "TASK_NOT_PUBLISHED";

export type StudentTaskParticipationStatus = {
  readOnly: boolean;
  canSubmit: boolean;
  canRequestAiFeedback: boolean;
  reason: StudentTaskParticipationReason;
  message: string | null;
};

export type StudentDashboardLatestSubmission = {
  submissionId?: string;
  attemptNo?: number;
  createdAt?: string;
  aiFeedbackStatus?: string;
  raw: UnknownRecord;
};

export type StudentDashboardTaskItem = {
  classroomTaskId?: string;
  taskId?: string;
  title?: string;
  publishedAt?: string;
  dueAt?: string;
  myLatestSubmission?: StudentDashboardLatestSubmission | null;
  mySubmissionsCount?: number;
  aiFeedbackStatus?: string;
  completionStatus?: StudentTaskCompletionStatus;
  studentVisibilityStatus?: StudentTaskVisibilityStatus;
  isHistorical?: boolean;
  raw: UnknownRecord;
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
  classroomId?: string;
  classroomName?: string;
  courseId?: string;
  status: ClassroomStatus;
  teacher: StudentDashboardClassroomTeacher;
  course: StudentDashboardClassroomCourse;
  tasks: StudentDashboardTaskItem[];
  raw: UnknownRecord;
};

export type StudentDashboardResponse = {
  items: StudentDashboardClassroomItem[];
  total?: number;
  page?: number;
  limit?: number;
  raw: UnknownRecord;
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
  submissions: UnknownRecord[];
  submissionsAvailable: boolean;
  latest: UnknownRecord | null;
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
  language?: string | null;
  content: {
    language?: string | null;
    codeText?: string | null;
    submissionNote?: string | null;
  };
  submittedAt?: string | null;
  attemptNo?: number | null;
  isLate?: boolean;
  lateBySeconds?: number;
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
  submissionId?: string;
  jobId?: string;
  status?: string;
  aiFeedbackStatus?: string;
  raw: UnknownRecord;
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
  const latestSubmission = toStudentDashboardLatestSubmission(
    safeGet(record, "myLatestSubmission", undefined),
  );
  const visibilityStatus = asString(record.studentVisibilityStatus);

  return {
    classroomTaskId: asString(record.classroomTaskId) ?? asString(record.id),
    taskId: asString(record.taskId),
    title: asString(record.title) ?? asString(record.name),
    publishedAt: asString(record.publishedAt),
    dueAt: asString(record.dueAt),
    myLatestSubmission: latestSubmission,
    mySubmissionsCount: asNumber(record.mySubmissionsCount),
    aiFeedbackStatus:
      latestSubmission?.aiFeedbackStatus ?? asString(record.aiFeedbackStatus),
    completionStatus: toStudentTaskCompletionStatus(record.completionStatus),
    studentVisibilityStatus: isStudentTaskVisibilityStatus(visibilityStatus)
      ? visibilityStatus
      : undefined,
    isHistorical: asNullableBoolean(record.isHistorical) ?? undefined,
    raw: record,
  };
};

const isCompletionStatusValue = (
  value: string | undefined,
): value is StudentTaskCompletionStatusValue =>
  value === "NOT_SUBMITTED" ||
  value === "NO_FEEDBACK" ||
  value === "QUALIFIED" ||
  value === "QUALIFIED_WITH_WARNINGS" ||
  value === "UNQUALIFIED";

const isCompletionSeverity = (
  value: string | undefined,
): value is StudentTaskCompletionSeverity =>
  value === "INFO" || value === "WARN" || value === "ERROR";

const isCompletionSource = (
  value: string | undefined,
): value is StudentTaskCompletionSource =>
  value === "TEACHER" || value === "AI";

const isStudentTaskVisibilityStatus = (
  value: string | undefined,
): value is StudentTaskVisibilityStatus =>
  value === "CURRENT" || value === "RECENTLY_EXPIRED" || value === "HISTORICAL";

const isStudentTaskParticipationReason = (
  value: string | undefined,
): value is StudentTaskParticipationReason =>
  value === "ACTIVE" ||
  value === "CLASSROOM_NOT_ACTIVE" ||
  value === "CLASSROOM_TASK_NOT_ACTIVE" ||
  value === "TASK_NOT_PUBLISHED";

const toStudentDashboardLatestSubmission = (
  value: unknown,
): StudentDashboardLatestSubmission | null => {
  if (value === null || value === undefined) {
    return null;
  }
  const record = asRecord(value);
  if (Object.keys(record).length === 0) {
    return null;
  }

  return {
    submissionId: asString(record.submissionId) ?? asString(record.id),
    attemptNo: asNumber(record.attemptNo),
    createdAt: asString(record.createdAt),
    aiFeedbackStatus: asString(record.aiFeedbackStatus),
    raw: record,
  };
};

const toStudentTaskCompletionStatus = (
  value: unknown,
): StudentTaskCompletionStatus | undefined => {
  const record = asRecord(value);
  const status = asString(record.status);
  if (!isCompletionStatusValue(status)) {
    return undefined;
  }
  const severity = asString(record.severity);
  const source = asString(record.source);
  const teacherWorstSeverity = asString(record.teacherWorstSeverity);
  const aiWorstSeverity = asString(record.aiWorstSeverity);

  return {
    status,
    severity: isCompletionSeverity(severity) ? severity : null,
    source: isCompletionSource(source) ? source : null,
    latestSubmissionId: asNullableString(record.latestSubmissionId) ?? null,
    teacherFeedbackCount: asNumber(record.teacherFeedbackCount) ?? 0,
    aiFeedbackCount: asNumber(record.aiFeedbackCount) ?? 0,
    teacherWorstSeverity: isCompletionSeverity(teacherWorstSeverity)
      ? teacherWorstSeverity
      : null,
    aiWorstSeverity: isCompletionSeverity(aiWorstSeverity)
      ? aiWorstSeverity
      : null,
  };
};

const toStudentTaskParticipationStatus = (
  value: unknown,
): StudentTaskParticipationStatus | undefined => {
  const record = asRecord(value);
  const reason = asString(record.reason);
  if (!isStudentTaskParticipationReason(reason)) {
    return undefined;
  }

  return {
    readOnly: asNullableBoolean(record.readOnly) ?? true,
    canSubmit: record.canSubmit === true,
    canRequestAiFeedback: record.canRequestAiFeedback === true,
    reason,
    message: asNullableString(record.message) ?? null,
  };
};

const toStudentDashboardClassroomItem = (
  value: unknown,
): StudentDashboardClassroomItem => {
  const record = asRecord(value);
  const classroomRecord = asRecord(safeGet(record, "classroom", undefined));
  const teacherRecord = asRecord(
    safeGet(classroomRecord, "teacher", undefined),
  );
  const courseRecord = asRecord(safeGet(classroomRecord, "course", undefined));

  return {
    classroomId:
      asString(classroomRecord.id) ??
      asString(record.classroomId) ??
      asString(record.id),
    classroomName:
      asString(classroomRecord.name) ?? asString(record.classroomName),
    courseId: asString(classroomRecord.courseId) ?? asString(record.courseId),
    status: requireClassroomStatus(
      Object.keys(classroomRecord).length === 0 ? record.status : classroomRecord.status,
    ),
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
    tasks: asRecordArray(safeGet(record, "tasks", undefined)).map((item) =>
      toStudentDashboardTaskItem(item),
    ),
    raw: record,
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

export const toStudentDashboardResponse = (
  payload: unknown,
): StudentDashboardResponse => {
  if (Array.isArray(payload)) {
    return {
      items: payload.map((item) => toStudentDashboardClassroomItem(item)),
      raw: {},
    };
  }

  const record = asRecord(payload);
  const candidateItems =
    safeGet<unknown>(record, "items", undefined) ??
    safeGet<unknown>(record, "data.items", undefined) ??
    safeGet<unknown>(record, "data", undefined);

  return {
    items: asRecordArray(candidateItems).map((item) =>
      toStudentDashboardClassroomItem(item),
    ),
    total: asNumber(record.total),
    page: asNumber(record.page),
    limit: asNumber(record.limit),
    raw: record,
  };
};

export const toMyTaskDetailResponse = (
  payload: unknown,
): MyTaskDetailResponse => {
  const record = asRecord(payload);
  const latest = safeGet<unknown>(record, "latest", null);
  const classroom = asRecord(record.classroom);
  const classroomTask = asRecord(record.classroomTask);
  const settings = asRecord(classroomTask.settings);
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
    .map(({ submission }) => submission);

  return {
    classroom: { ...classroom, status: requireClassroomStatus(classroom.status) },
    classroomTask: {
      ...classroomTask,
      status: requireClassroomTaskStatus(classroomTask.status),
      settings: {
        allowLate: asNullableBoolean(settings.allowLate) ?? undefined,
      },
    },
    task: requireClassroomTaskContent(record.task),
    me: asRecord(safeGet(record, "me", undefined)),
    submissions,
    submissionsAvailable:
      Array.isArray(rawSubmissions) &&
      rawSubmissions.every((item) => Boolean(asString(asRecord(item).id))),
    latest: latest && typeof latest === "object" ? asRecord(latest) : null,
    completionStatus: toStudentTaskCompletionStatus(record.completionStatus),
    participationStatus: toStudentTaskParticipationStatus(
      record.participationStatus,
    ),
    raw: record,
  };
};

const readSubmissionResponseRecord = (payload: unknown): UnknownRecord => {
  const record = asRecord(payload);
  const dataRecord = pickFirstNonEmptyRecord(
    safeGet(record, "data", undefined),
    safeGet(record, "submission", undefined),
  );
  return Object.keys(dataRecord).length > 0 ? dataRecord : record;
};

export const readCreatedSubmissionId = (payload: unknown): string | undefined => {
  const source = readSubmissionResponseRecord(payload);
  return isValidContentRevision(source.contentRevision)
    ? asString(source.id)
    : undefined;
};

export const toSubmissionDetailResponse = (
  payload: unknown,
): SubmissionDetailResponse => {
  const source = readSubmissionResponseRecord(payload);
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
  const originalText = (value: unknown): string | null | undefined =>
    value === null ? null : typeof value === "string" ? value : undefined;
  const originalLanguage = (value: unknown) =>
    value === "" ? undefined : originalText(value);
  const language =
    originalLanguage(source.language) ??
    originalLanguage(contentRecord.language);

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
      codeText: originalText(contentRecord.codeText),
      submissionNote: originalText(contentRecord.submissionNote),
    },
    submittedAt:
      asNullableString(source.submittedAt) ??
      asNullableString(source.createdAt),
    attemptNo: asNullableNumber(source.attemptNo),
    isLate: asNullableBoolean(source.isLate) ?? false,
    lateBySeconds: asNumber(source.lateBySeconds) ?? 0,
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
): RequestAiFeedbackResponse => {
  const record = asRecord(payload);

  return {
    submissionId: asString(record.submissionId),
    jobId: asString(record.jobId),
    status: asString(record.status),
    aiFeedbackStatus: asString(record.aiFeedbackStatus),
    raw: record,
  };
};

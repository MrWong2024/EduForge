import { readClassroomTaskAllowLate } from "@/lib/classroom-task-allow-late";
import {
  requireClassroomTaskContent,
  type ClassroomTaskContent,
} from "@/lib/api/classroom-task-content";
import {
  isClassroomTaskTimestamp,
  isNullableClassroomTaskTimestamp,
  readClassroomTaskDates,
} from "@/lib/api/classroom-task-dates";
import { safeGet } from "@/lib/ui/format";
import { isObjectIdString, isSameObjectId } from "@/lib/api/object-id";
import { requireRecordVersion } from "@/lib/api/record-version";
import {
  FEEDBACK_SEVERITIES,
  type FeedbackSeverityValue,
} from "@/lib/ui/feedback-options";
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
import {
  isValidContentRevision,
  readSubmissionHistoryIds,
} from "@/lib/learning-tasks/text-submission";

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {};

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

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

export type StudentTaskCompletionStatusValue =
  | "NOT_SUBMITTED"
  | "NO_FEEDBACK"
  | "QUALIFIED"
  | "QUALIFIED_WITH_WARNINGS"
  | "UNQUALIFIED";

export type StudentTaskCompletionSource = "TEACHER" | "AI";

export type StudentTaskCompletionStatus = {
  status: StudentTaskCompletionStatusValue;
  severity: unknown;
  source: StudentTaskCompletionSource | null;
  latestSubmissionId: unknown;
  teacherFeedbackCount: unknown;
  aiFeedbackCount: unknown;
  teacherWorstSeverity: unknown;
  aiWorstSeverity: unknown;
};

export type StudentTaskVisibilityStatus =
  "CURRENT" | "RECENTLY_EXPIRED" | "HISTORICAL";

export type StudentTaskParticipationStatus = {
  readOnly: boolean;
  canSubmit: boolean;
  canRequestAiFeedback: boolean;
  reason: unknown;
  message: string | null;
};

export type StudentDashboardLatestSubmission = {
  submissionId: string;
  attemptNo: unknown;
  createdAt?: string;
  aiFeedbackStatus?: AiStatus;
};

export type StudentDashboardTaskItem = {
  classroomTaskId: string;
  taskId?: string;
  title: string;
  publishedAt: string | null;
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
  classroom: UnknownRecord & { id: string; status: ClassroomStatus };
  classroomTask: UnknownRecord & {
    id: string;
    taskId: string;
    version: number;
    status: ClassroomTaskStatus;
    publishedAt: string;
    dueAt?: string;
    settings: {
      allowLate?: boolean;
    };
  };
  task: ClassroomTaskContent;
  me: UnknownRecord & { studentId: string };
  submissions: (UnknownRecord & { attemptNo: number })[];
  submissionHistoryIds: string[] | null;
  latest: (UnknownRecord & { submissionId: string }) | null | undefined;
  completionStatus?: StudentTaskCompletionStatus;
  participationStatus?: StudentTaskParticipationStatus;
  raw: UnknownRecord;
};

export type SubmissionDetailResponse = {
  version: number;
  classroomTaskVersion: number;
  contentRevision: number;
  lastEditedAt: string | null;
  lastEditIsLate: boolean | null;
  reviewStartedAt: string | null;
  editing: { canEdit: boolean; reason: string | null; message: string | null };
  aiReview?: AiReview;
  meta?: { aiUsageDeclaration?: string };
  id: string;
  taskId: string;
  classroomTaskId: string;
  studentId: string;
  studentName?: string | null;
  taskTitle: string;
  language: string;
  content: {
    language: string;
    codeText: string;
    submissionNote: string;
  };
  submittedAt: string;
  attemptNo: number;
  isLate: boolean;
  lateBySeconds: number;
  aiFeedbackStatus?: string;
  raw: UnknownRecord;
};

type FeedbackItemFields = {
  id: string;
  submissionId: string;
  severity: FeedbackSeverityValue;
  message: string;
  suggestion?: string;
  tags: string[];
  scoreHint?: number;
  createdAt: string;
  updatedAt: string;
  raw: UnknownRecord;
};

export type FeedbackItem = FeedbackItemFields & (
  | { source: "TEACHER"; createdBy: string; version: number }
  | { source: "AI"; createdBy?: string }
);

export type ListFeedbackResponse = {
  items: FeedbackItem[];
  raw: UnknownRecord[];
};

export type RequestAiFeedbackResponse = {
  submissionId: string;
  jobId: string;
  status: Exclude<AiStatus, "NOT_REQUESTED">;
};

export type CreateSubmissionRequest = {
  expectedClassroomTaskVersion: number;
  content: {
    codeText: string;
    language: string;
    submissionNote: string;
  };
  meta?: {
    aiUsageDeclaration?: string;
  };
};

export type UpdateSubmissionRequest = {
  expectedVersion: number;
  expectedClassroomTaskVersion: number;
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
  const { publishedAt, dueAt, studentVisibilityStatus, isHistorical } = record;
  if (
    !classroomTaskId || !title ||
    !isNullableClassroomTaskTimestamp(dueAt) ||
    !isStudentTaskVisibilityStatus(studentVisibilityStatus) ||
    typeof isHistorical !== "boolean"
  ) {
    throw new Error("Invalid student dashboard response");
  }

  const myLatestSubmission = toStudentDashboardLatestSubmission(record.myLatestSubmission);
  return {
    classroomTaskId,
    taskId: asString(record.taskId),
    title,
    publishedAt: publishedAt as string | null,
    dueAt,
    myLatestSubmission,
    mySubmissionsCount: requireStudentDashboardNumber(record.mySubmissionsCount, 0),
    completionStatus: toStudentTaskCompletionStatus(record.completionStatus),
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

const isCompletionSource = (
  value: unknown,
): value is StudentTaskCompletionSource =>
  value === "TEACHER" || value === "AI";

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
    attemptNo: record.attemptNo,
    createdAt: asString(record.createdAt),
    aiFeedbackStatus: normalizeAiStatus(record.aiFeedbackStatus),
  };
};

const toStudentTaskCompletionStatus = (
  value: unknown,
): StudentTaskCompletionStatus | undefined => {
  const record = asRecord(value);
  const {
    status, severity, source, latestSubmissionId, teacherFeedbackCount,
    aiFeedbackCount, teacherWorstSeverity, aiWorstSeverity,
  } = record;
  if (
    !isCompletionStatusValue(status) ||
    (source !== null && !isCompletionSource(source))
  ) {
    return undefined;
  }

  return {
    status,
    severity,
    source,
    latestSubmissionId,
    teacherFeedbackCount,
    aiFeedbackCount,
    teacherWorstSeverity,
    aiWorstSeverity,
  };
};

const toStudentTaskParticipationStatus = (
  value: unknown,
): StudentTaskParticipationStatus | undefined => {
  const record = asRecord(value);
  const { reason, readOnly, canSubmit, canRequestAiFeedback, message } = record;
  if (
    typeof readOnly !== "boolean" ||
    typeof canSubmit !== "boolean" ||
    typeof canRequestAiFeedback !== "boolean" ||
    (message !== null && typeof message !== "string")
  ) return undefined;

  return {
    readOnly,
    canSubmit,
    canRequestAiFeedback,
    reason,
    message,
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

function readFeedbackTimestamp(value: unknown): string {
  if (isClassroomTaskTimestamp(value)) return value;
  throw new Error("Invalid feedback timestamp");
}

export const toFeedbackItem = (
  value: unknown,
  expectedSubmissionId?: string,
): FeedbackItem => {
  const record = asRecord(value);
  const { id, submissionId, source, createdBy, message, suggestion, tags, scoreHint } = record;
  const severity = FEEDBACK_SEVERITIES.find((value) => record.severity === value);
  if (
    !isObjectIdString(id) ||
    !isObjectIdString(submissionId) ||
    (expectedSubmissionId !== undefined && !isSameObjectId(submissionId, expectedSubmissionId)) ||
    (source !== "TEACHER" && source !== "AI") ||
    !severity ||
    typeof message !== "string" || message.length === 0 ||
    (suggestion !== undefined && typeof suggestion !== "string") ||
    (tags !== undefined && (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string"))) ||
    (scoreHint !== undefined && (
      typeof scoreHint !== "number" || !Number.isFinite(scoreHint)
    ))
  ) {
    throw new Error("Invalid feedback response");
  }
  const fields: FeedbackItemFields = {
    id: id.toLowerCase(),
    submissionId: submissionId.toLowerCase(),
    severity,
    message,
    suggestion,
    tags: tags ?? [],
    scoreHint,
    createdAt: readFeedbackTimestamp(record.createdAt),
    updatedAt: readFeedbackTimestamp(record.updatedAt),
    raw: record,
  };
  if (source === "AI" && createdBy === undefined) return { ...fields, source };
  if (!isObjectIdString(createdBy)) throw new Error("Invalid feedback author");
  const authored = { ...fields, createdBy: createdBy.toLowerCase() };
  return source === "TEACHER"
    ? { ...authored, source, version: requireRecordVersion(record.version) }
    : { ...authored, source };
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
  const task = requireClassroomTaskContent(record.task);
  const me = asRecord(record.me);
  if (
    !isObjectIdString(classroom.id) ||
    !isSameObjectId(classroomTask.classroomId, classroom.id) ||
    !isObjectIdString(classroomTask.id) ||
    !isObjectIdString(classroomTask.taskId) ||
    !isSameObjectId(classroomTask.taskId, task.id) ||
    !isObjectIdString(me.studentId)
  ) throw new Error("Invalid student task identity");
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
    .sort((left, right) => right.createdAtMs - left.createdAtMs)
    .map(({ submission }) => {
      requireSubmissionAttemptNo(submission.attemptNo);
      return submission as UnknownRecord & { attemptNo: number };
    });

  return {
    classroom: { ...classroom, id: classroom.id.toLowerCase(), status: classroomStatus },
    classroomTask: {
      ...classroomTask,
      id: classroomTask.id.toLowerCase(),
      taskId: classroomTask.taskId.toLowerCase(),
      version: requireRecordVersion(classroomTask.version),
      ...readClassroomTaskDates(classroomTask),
      status: classroomTaskStatus,
      settings: { allowLate },
    },
    task,
    me: { ...me, studentId: me.studentId.toLowerCase() },
    submissions,
    submissionHistoryIds: Array.isArray(rawSubmissions)
      ? readSubmissionHistoryIds(submissions.map(({ id }) => id))
      : null,
    latest,
    completionStatus: toStudentTaskCompletionStatus(record.completionStatus),
    participationStatus: toStudentTaskParticipationStatus(record.participationStatus),
    raw: record,
  };
};

export function readCreatedSubmissionId(
  payload: unknown,
  target: { studentId: string; classroomTaskId: string; taskId: string },
  request: CreateSubmissionRequest,
): string | undefined {
  const source = asRecord(payload);
  const content = asRecord(source.content);
  if (
    !isObjectIdString(source.id) ||
    !isSameObjectId(source.studentId, target.studentId) ||
    !isSameObjectId(source.classroomTaskId, target.classroomTaskId) ||
    !isSameObjectId(source.taskId, target.taskId) ||
    source.version !== 0 || source.contentRevision !== 0 ||
    content.codeText !== request.content.codeText ||
    content.language !== request.content.language ||
    content.submissionNote !== request.content.submissionNote ||
    source.lastEditedAt !== null || source.lastEditIsLate !== null ||
    source.reviewStartedAt !== null ||
    source.status !== "SUBMITTED" || source.aiFeedbackStatus !== "NOT_REQUESTED"
  ) return undefined;
  try {
    requireSubmissionAttemptNo(source.attemptNo);
    requireSubmissionTimestamp(source.submittedAt);
    requireSubmissionFirstLateness(source);
    return source.id;
  } catch {
    return undefined;
  }
}

export const toSubmissionDetailResponse = (
  payload: unknown,
): SubmissionDetailResponse => {
  const source = asRecord(payload);
  const contentRecord = asRecord(safeGet(source, "content", undefined));
  const meta = asRecord(source.meta);
  const editing = asRecord(source.editing);
  const revision = source.contentRevision;
  const { id, studentId, taskId, classroomTaskId } = source;
  if (
    !isValidContentRevision(revision) || !isObjectIdString(classroomTaskId) ||
    !isObjectIdString(id) || !isObjectIdString(taskId) || !isObjectIdString(studentId)
  )
    throw new Error("Invalid submission response");
  const taskTitle = source.taskTitle;
  if (typeof taskTitle !== "string" || !taskTitle.trim())
    throw new Error("Invalid submission response");
  const lastEditedAt = source.lastEditedAt === null ? null : requireSubmissionTimestamp(source.lastEditedAt);
  const lastEditIsLate = asNullableBoolean(source.lastEditIsLate);
  const reviewStartedAt = source.reviewStartedAt === null ? null : requireSubmissionTimestamp(source.reviewStartedAt);
  if (
    lastEditIsLate === undefined || (lastEditedAt === null) !== (lastEditIsLate === null) ||
    typeof editing.canEdit !== "boolean" ||
    (editing.reason !== null && typeof editing.reason !== "string") ||
    (editing.message !== null && typeof editing.message !== "string") ||
    (meta.aiUsageDeclaration !== undefined && typeof meta.aiUsageDeclaration !== "string")
  ) throw new Error("Invalid submission editing facts");
  const { codeText, language, submissionNote } = contentRecord;
  if (
    typeof codeText !== "string" || codeText.length === 0 ||
    typeof language !== "string" || language.length === 0 || source.language !== language ||
    typeof submissionNote !== "string"
  ) {
    throw new Error("Invalid submission content");
  }

  return {
    version: requireRecordVersion(source.version),
    classroomTaskVersion: requireRecordVersion(source.classroomTaskVersion),
    contentRevision: revision,
    lastEditedAt,
    lastEditIsLate,
    reviewStartedAt,
    editing: {
      canEdit: editing.canEdit === true,
      reason: asString(editing.reason) ?? null,
      message: asString(editing.message) ?? null,
    },
    aiReview: toAiReview(source.aiReview),
    meta:
      typeof meta.aiUsageDeclaration === "string"
        ? { aiUsageDeclaration: meta.aiUsageDeclaration }
        : undefined,
    id: id.toLowerCase(),
    taskId: taskId.toLowerCase(),
    classroomTaskId: classroomTaskId.toLowerCase(),
    studentId: studentId.toLowerCase(),
    studentName: asNullableString(source.studentName),
    taskTitle,
    language,
    content: {
      language,
      codeText,
      submissionNote,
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
  expectedSubmissionId?: string,
): ListFeedbackResponse => {
  if (!Array.isArray(payload)) throw new Error("Invalid feedback list response");
  const items = payload.map((item) => toFeedbackItem(item, expectedSubmissionId));
  return { items, raw: items.map((item) => item.raw) };
};

export const toRequestAiFeedbackResponse = (
  payload: unknown,
): RequestAiFeedbackResponse | undefined => {
  const { submissionId, jobId, status } = asRecord(payload);
  const jobStatus = normalizeAiStatus(status);
  if (
    typeof submissionId !== "string" ||
    !submissionId ||
    typeof jobId !== "string" ||
    !/^[\da-f]{24}$/i.test(jobId) ||
    !jobStatus ||
    jobStatus === "NOT_REQUESTED"
  ) {
    return undefined;
  }
  return { submissionId, jobId, status: jobStatus };
};

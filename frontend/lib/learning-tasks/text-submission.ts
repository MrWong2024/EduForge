import { paths } from "../routes/paths";
import { getCommonErrorSummary } from "../ui/status";
import { toMultilineInputValue } from "../form-text-values";
import { isObjectIdString } from "../api/object-id";
import { isRecordVersion, isRecordVersionConflict, requireRecordVersion } from "../api/record-version";
import type { BrowserFetchJsonError } from "../api/browser-client";
import type {
  CreateSubmissionRequest,
  SubmissionDetailResponse,
  UpdateSubmissionRequest,
} from "../api/types-student";
import type { SubmissionWithFeedback } from "./read-submission-with-feedback";
export const SUBMISSION_NOTE_MAX_CODE_POINTS = 20_000;
export const countCodePoints = (value: string): number =>
  Array.from(value).length;
export function getSubmissionTextError(
  codeText: string,
  submissionNote: string,
): string | null {
  if (!codeText.trim()) return "请填写代码内容后再提交。";
  if (countCodePoints(submissionNote) > SUBMISSION_NOTE_MAX_CODE_POINTS)
    return "提交说明不能超过 20,000 个 Unicode 码点，请检查说明长度。";
  return null;
}
export const buildTextSubmissionRequest = (
  codeText: string,
  language: string,
  submissionNote: string,
  expectedClassroomTaskVersion: number,
): CreateSubmissionRequest => ({
  expectedClassroomTaskVersion: requireRecordVersion(expectedClassroomTaskVersion),
  content: { codeText, language, submissionNote },
});

export const isValidContentRevision = isRecordVersion;

export const isSubmissionReviewStarted = (
  detail: SubmissionDetailResponse,
): boolean =>
  detail.editing.reason === "REVIEW_STARTED" ||
  (typeof detail.reviewStartedAt === "string" &&
    Number.isFinite(Date.parse(detail.reviewStartedAt)));

export const canEditSubmission = (detail: SubmissionDetailResponse): boolean =>
  detail.editing.canEdit === true &&
  !isSubmissionReviewStarted(detail);

export function sameSubmission(
  before: SubmissionDetailResponse,
  after: SubmissionDetailResponse,
): boolean {
  return before.id === after.id && before.studentId === after.studentId &&
    before.taskId === after.taskId && before.classroomTaskId === after.classroomTaskId;
}

export function isSubmissionEditCurrent(
  baseline: SubmissionDetailResponse,
  current: SubmissionDetailResponse,
): boolean {
  return sameSubmission(baseline, current) &&
    baseline.version === current.version &&
    baseline.classroomTaskVersion === current.classroomTaskVersion &&
    baseline.contentRevision === current.contentRevision;
}

// Accept a complete read or keep the last known facts. Never splice eligibility
// from a newer classroom into an older submission (or the reverse).
export function canAcceptSubmissionDetail(
  current: SubmissionDetailResponse,
  next: SubmissionDetailResponse,
): boolean {
  return sameSubmission(current, next) &&
    next.version >= current.version &&
    next.contentRevision >= current.contentRevision &&
    next.classroomTaskVersion >= current.classroomTaskVersion &&
    (!isSubmissionReviewStarted(current) || isSubmissionReviewStarted(next));
}

export function acceptSubmissionEditingRead(
  local: SubmissionDetailResponse | null,
  received: SubmissionDetailResponse,
  readSequence: number,
  currentSequence: number,
): SubmissionDetailResponse | null {
  if (readSequence !== currentSequence || (local && !canAcceptSubmissionDetail(local, received))) return local;
  return received;
}

export type SubmissionEditingReadState = {
  snapshot: SubmissionWithFeedback | null;
  saved: SubmissionDetailResponse | null;
};

export function acceptSubmissionEditingSnapshot(
  previous: SubmissionEditingReadState,
  received: SubmissionWithFeedback,
): SubmissionEditingReadState {
  const current = previous.saved ?? previous.snapshot?.detail;
  if (current && !canAcceptSubmissionDetail(current, received.detail)) return previous;
  return { snapshot: received, saved: received.detail };
}

export function selectSubmissionDisplayDetail(
  pageDetail: SubmissionDetailResponse,
  savedDetail: SubmissionDetailResponse | null,
): SubmissionDetailResponse {
  if (savedDetail && (!canAcceptSubmissionDetail(savedDetail, pageDetail) ||
    (isSubmissionEditCurrent(pageDetail, savedDetail) &&
      !canEditSubmission(savedDetail) && canEditSubmission(pageDetail)))) return savedDetail;
  return pageDetail;
}

export function buildUpdateSubmissionRequest(
  baseline: SubmissionDetailResponse,
  codeText: string,
  language: string,
  submissionNote: string,
): UpdateSubmissionRequest {
  return {
    expectedVersion: requireRecordVersion(baseline.version),
    expectedClassroomTaskVersion: requireRecordVersion(baseline.classroomTaskVersion),
    content: { codeText, language, submissionNote },
  };
}

export function captureSubmissionEditBaseline(
  detail: SubmissionDetailResponse,
  requiresConfirmation = false,
): SubmissionDetailResponse | null {
  return requiresConfirmation || !canEditSubmission(detail) ? null : detail;
}

export function planSubmissionEdit(
  baseline: SubmissionDetailResponse,
  draft: Readonly<UpdateSubmissionRequest["content"]>,
): UpdateSubmissionRequest | null {
  const original = baseline.content;
  const codeChanged =
    toMultilineInputValue(draft.codeText) !==
    toMultilineInputValue(original.codeText);
  const noteChanged =
    toMultilineInputValue(draft.submissionNote) !==
    toMultilineInputValue(original.submissionNote);

  if (draft.language === original.language && !codeChanged && !noteChanged)
    return null;

  return buildUpdateSubmissionRequest(
    baseline,
    codeChanged ? draft.codeText : original.codeText,
    draft.language,
    noteChanged ? draft.submissionNote : original.submissionNote,
  );
}

export type SubmissionEditDraft = UpdateSubmissionRequest["content"] & {
  baseline: SubmissionDetailResponse;
};

export function planSubmissionRestart(
  draft: SubmissionEditDraft,
  reference: SubmissionEditDraft | null,
  checked: SubmissionDetailResponse,
  current: SubmissionDetailResponse,
  request: UpdateSubmissionRequest | null,
) {
  if (!canEditSubmission(checked) || !canEditSubmission(current) ||
      !isSubmissionEditCurrent(checked, current)) return null;

  // The request can contain original line endings instead of the actual input.
  return {
    requiresConfirmation: reference !== null && request !== null,
    reference: reference && !request ? reference : draft,
    draft: { baseline: current, ...current.content },
  };
}

export const isDraftRevisionCurrent = (
  baseRevision: unknown,
  currentRevision: unknown,
): boolean =>
  isValidContentRevision(baseRevision) && baseRevision === currentRevision;

const submissionReviewStartedMessage =
  "本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。";

const readSubmissionConflictMessage = (data: unknown) =>
  data && typeof data === "object" && "message" in data ? data.message : undefined;

export function isSubmissionReviewStartedError(data: unknown): boolean {
  return readSubmissionConflictMessage(data) === submissionReviewStartedMessage;
}

export function getSubmissionEditError(error: BrowserFetchJsonError): string {
  if (isRecordVersionConflict(error))
    return "作品或课堂规则的版本已变化。原稿已保留，请先核对最新已保存作品。";
  if (error.status === 403)
    return "当前无修改资格或已超过截止时间。原稿已保留，请查看最新已保存作品。";
  if (error.status === 404) return "提交不存在或暂不可见，请核对最新详情。";
  if (error.status === 409) {
    const message = readSubmissionConflictMessage(error.data);
    if (message === submissionReviewStartedMessage ||
        message === "提交的版本或评阅状态无效，当前操作已停止，请联系教师核对。")
      return getSubmissionRevisionError(error.data);
    if (message === "Submission has no valid classroom task" ||
        message === "Submission does not match classroom task")
      return "作品与课堂任务关联异常，原稿已保留，请联系教师核对。";
    return "提交状态已变化。原稿已保留，请先在本页核对最新详情。";
  }
  return "修改未保存，请检查内容并核对当前详情。未保存的修改已保留。";
}

export function getSubmissionRevisionError(data: unknown): string {
  switch (readSubmissionConflictMessage(data)) {
    case submissionReviewStartedMessage:
      return "本次提交已进入评阅，不能再修改作品。未保存的修改已保留，请在本页核对当前作品与反馈。";
    case "作品内容已变化，请查看最新提交并核对草稿后明确继续。":
      return "作品内容已变化，当前操作依据的是旧版作品。当前输入已保留，请在本页核对最新作品，确认后再继续。";
    case "提交的版本或评阅状态无效，当前操作已停止，请联系教师核对。":
      return "提交状态暂不可用。当前输入已保留，请在本页核对详情或联系教师。";
    default:
      return "提交状态已变化。当前输入已保留，请先在本页核对最新详情。";
  }
}

// Network completion does not clear a confirmed save.
export const canCreateTextSubmission = (
  inFlight: boolean,
  resultUncertain: boolean,
  savedSubmissionId: string | null,
): boolean => !inFlight && !resultUncertain && savedSubmissionId === null;

export function readSubmissionHistoryIds(
  values: readonly unknown[],
): string[] | null {
  const ids: string[] = [];
  for (const value of values) {
    if (!isObjectIdString(value)) return null;
    ids.push(value.toLowerCase());
  }
  return new Set(ids).size === ids.length ? ids : null;
}

export function canConfirmSubmissionHistory(
  checkedHistory: readonly string[],
  displayedHistory: readonly string[] | null,
  refreshing: boolean,
): boolean {
  if (refreshing || !displayedHistory) return false;
  const displayedIds = new Set(displayedHistory);
  return checkedHistory.length === displayedHistory.length &&
    checkedHistory.every((id) => displayedIds.has(id));
}

export const getSavedSubmissionHref = (
  submissionId: string,
  classroomId: string,
  classroomTaskId: string,
): string =>
  paths.student.submissionDetail(submissionId) +
  "?" +
  new URLSearchParams({ classroomId, classroomTaskId }).toString();

const submissionConflictMessages = new Set([
  "班级已归档，不能继续提交该任务。",
  "课堂任务已关闭，不能继续提交。",
]);
export function getTextSubmissionError(status: number, data: unknown): string {
  const message =
    data && typeof data === "object" && "message" in data
      ? data.message
      : undefined;
  if (typeof message === "string") {
    if (
      status === 403 &&
      message === "Late submission is not allowed for this classroom task"
    )
      return "已截止，禁止迟交，请联系老师。";
    if (status === 409 && submissionConflictMessages.has(message))
      return message;
    if (status === 409 && (message === "Classroom task does not match task" ||
        message === "Submission has no valid classroom task"))
      return "课堂任务关联异常，请联系教师核对。";
    if (status === 429) {
      const match =
        /^提交过于频繁。当前设置的提交冷却时间为 ([1-9]\d*) 秒，请约 ([1-9]\d*) 秒后再试。$/u.exec(
          message,
        );
      if (
        match &&
        match[0] === message &&
        Number.isSafeInteger(Number(match[1])) &&
        Number.isSafeInteger(Number(match[2]))
      )
        return message;
    }
  }
  return status === 403
    ? "无权限提交该课堂任务。"
    : getCommonErrorSummary(status, "提交作业");
}

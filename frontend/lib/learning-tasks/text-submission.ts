import { paths } from "../routes/paths";
import { getCommonErrorSummary } from "../ui/status";
import { toMultilineInputValue } from "../form-text-values";
import { isObjectIdString } from "../api/object-id";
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
): CreateSubmissionRequest => ({
  content: { codeText, language, submissionNote },
});

export const isValidContentRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const isSubmissionReviewStarted = (
  detail: SubmissionDetailResponse,
): boolean =>
  detail.editing.reason === "REVIEW_STARTED" ||
  (typeof detail.reviewStartedAt === "string" &&
    Number.isFinite(Date.parse(detail.reviewStartedAt)));

export const canEditSubmission = (detail: SubmissionDetailResponse): boolean =>
  detail.editing.canEdit === true &&
  !isSubmissionReviewStarted(detail);

export function acceptSubmissionEditingRead(
  local: SubmissionDetailResponse | null,
  received: SubmissionDetailResponse,
  readSequence: number,
  currentSequence: number,
): SubmissionDetailResponse | null {
  if (readSequence !== currentSequence) return local;
  return mergeSubmissionEditingDetail(local, received);
}

export type SubmissionEditingReadState = {
  snapshot: SubmissionWithFeedback | null;
  saved: SubmissionDetailResponse | null;
};

export function acceptSubmissionEditingSnapshot(
  previous: SubmissionEditingReadState,
  received: SubmissionWithFeedback,
): SubmissionEditingReadState {
  return {
    snapshot: received,
    saved: mergeSubmissionEditingDetail(previous.saved, received.detail),
  };
}

function mergeSubmissionEditingDetail(
  local: SubmissionDetailResponse | null,
  received: SubmissionDetailResponse,
): SubmissionDetailResponse | null {
  if (
    local &&
    (local.contentRevision > received.contentRevision ||
      (local.contentRevision === received.contentRevision &&
        isSubmissionReviewStarted(local) &&
        !isSubmissionReviewStarted(received)))
  )
    return local;
  return received;
}

export function selectSubmissionDisplayDetail(
  pageDetail: SubmissionDetailResponse,
  savedDetail: SubmissionDetailResponse | null,
): SubmissionDetailResponse {
  // A confirmed save can bridge an older page refresh.
  if (
    savedDetail &&
    (savedDetail.contentRevision > pageDetail.contentRevision ||
      (savedDetail.contentRevision === pageDetail.contentRevision &&
        !canEditSubmission(savedDetail) &&
        canEditSubmission(pageDetail)))
  )
    return savedDetail;
  return pageDetail;
}

export function buildUpdateSubmissionRequest(
  expectedRevision: number,
  codeText: string,
  language: string,
  submissionNote: string,
): UpdateSubmissionRequest {
  if (!isValidContentRevision(expectedRevision))
    throw new Error("A valid displayed content revision is required");
  return { expectedRevision, content: { codeText, language, submissionNote } };
}

export type SubmissionEditBaseline = UpdateSubmissionRequest & {
  readonly attemptNo: number;
};

export function captureSubmissionEditBaseline(
  detail: SubmissionDetailResponse,
  requiresConfirmation = false,
): SubmissionEditBaseline | null {
  const revision = detail.contentRevision;
  if (requiresConfirmation || !canEditSubmission(detail))
    return null;

  return {
    ...buildUpdateSubmissionRequest(
      revision,
      detail.content.codeText,
      detail.content.language,
      detail.content.submissionNote ?? "",
    ),
    attemptNo: detail.attemptNo,
  };
}

export function planSubmissionEdit(
  baseline: Readonly<UpdateSubmissionRequest>,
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
    baseline.expectedRevision,
    codeChanged ? draft.codeText : original.codeText,
    draft.language,
    noteChanged ? draft.submissionNote : original.submissionNote,
  );
}

export const isDraftRevisionCurrent = (
  baseRevision: unknown,
  currentRevision: unknown,
): boolean =>
  isValidContentRevision(baseRevision) && baseRevision === currentRevision;

export const isSavedSubmissionRevision = (
  baseRevision: unknown,
  returnedRevision: unknown,
): boolean =>
  isValidContentRevision(baseRevision) &&
  isValidContentRevision(returnedRevision) &&
  returnedRevision > baseRevision;

const submissionReviewStartedMessage =
  "本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。";

const readSubmissionConflictMessage = (data: unknown) =>
  data && typeof data === "object" && "message" in data ? data.message : undefined;

export function isSubmissionReviewStartedError(data: unknown): boolean {
  return readSubmissionConflictMessage(data) === submissionReviewStartedMessage;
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

export function readDistinctSubmissionHistoryIds(
  values: readonly unknown[],
): Set<string> | null {
  const ids = new Set<string>();
  for (const value of values) {
    if (!isObjectIdString(value)) return null;
    const id = value.toLowerCase();
    if (ids.has(id)) return null;
    ids.add(id);
  }
  return ids;
}

export function canConfirmSubmissionHistory(
  checkedHistory: readonly string[] | null,
  displayedHistory: readonly string[] | null,
  refreshing: boolean,
): boolean {
  if (refreshing || !checkedHistory || !displayedHistory) return false;
  const checkedIds = readDistinctSubmissionHistoryIds(checkedHistory);
  const displayedIds = readDistinctSubmissionHistoryIds(displayedHistory);
  return checkedIds !== null && displayedIds !== null &&
    checkedIds.size === displayedIds.size &&
    [...checkedIds].every((id) => displayedIds.has(id));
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

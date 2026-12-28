import {
  isTeacherFeedbackByViewer,
  matchesTeacherFeedbackTags,
  toTeacherFeedbackListResponse,
  type AuthoredTeacherFeedbackItem,
  type CreateTeacherFeedbackRequest,
  type TeacherFeedbackItem,
  type UpdateTeacherFeedbackRequest,
} from "@/lib/api/types-teacher";
import { requireRecordVersion } from "@/lib/api/record-version";
import { toMultilineInputValue } from "@/lib/form-text-values";
import { safeGet } from "@/lib/ui/format";
import { getCommonErrorSummary } from "@/lib/ui/status";
import {
  confirmSubmissionReviewViewer,
  type ReadSubmissionJson,
  type SubmissionWithFeedback,
} from "./read-submission-with-feedback";
import { getSubmissionRevisionError, sameSubmission } from "./text-submission";
import type { FeedbackSeverityValue } from "@/lib/ui/feedback-options";
import { isSameObjectId } from "@/lib/api/object-id";
import {
  FEEDBACK_TAG_OPTIONS,
  type FeedbackTagValue,
} from "@/lib/ui/feedback-tags";

export const FEEDBACK_RECEIPT_UNCONFIRMED =
  "反馈提交结果待核对。评语草稿已保留，请读取当前作品和反馈历史，避免重复提交。";

export function getCreateTeacherFeedbackErrorSummary(
  status: number,
  body: unknown,
): string {
  if (status === 409) {
    if (safeGet<unknown>(body, "message", undefined) ===
      "已有反馈与本次内容不同，请核对反馈列表后再继续。") {
      return "本次提交与已有反馈发生冲突，请先核对最新反馈列表后再继续。";
    }
    return getSubmissionRevisionError(body);
  }
  if (status >= 500) return FEEDBACK_RECEIPT_UNCONFIRMED;
  if (status === 400 &&
    safeGet<unknown>(body, "message", undefined) ===
      "Invalid tag(s), please select from predefined tags") {
    return "标签无效，请从预设标签中选择。";
  }
  return getCommonErrorSummary(status, "提交教师反馈");
}

export function getUpdateTeacherFeedbackErrorSummary(
  status: number,
  body: unknown,
): string {
  if (status === 409 &&
    safeGet<unknown>(body, "message", undefined) ===
      "该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。") {
    return "已有相同严重级别和正文的教师反馈。请核对已有反馈，修改当前反馈后再保存。";
  }
  if (status === 400) {
    if (safeGet<unknown>(body, "message", undefined) === "当前反馈为 INFO，不能添加问题标签。") {
      return "当前反馈为 INFO，不能添加问题标签。";
    }
    return "反馈内容不完整或格式不正确，请检查后再保存。";
  }
  if (status === 403) {
    return "无权限修改该反馈，或该反馈不是可修改的教师反馈。";
  }
  if (status === 404) {
    return "反馈不存在，可能已被更新或当前提交不匹配，请刷新页面后重试。";
  }
  return "保存反馈修改失败，请稍后重试。";
}

export type TeacherFeedbackEditValues = {
  severity: FeedbackSeverityValue;
  message: string;
  suggestion: string;
  tags: FeedbackTagValue[];
};

export function changeTeacherFeedbackSeverity(
  draft: TeacherFeedbackEditValues,
  severity: FeedbackSeverityValue,
): TeacherFeedbackEditValues {
  return { ...draft, severity, tags: severity === "INFO" ? [] : draft.tags };
}

export function buildTeacherFeedbackCreateRequest(
  expectedRevision: number,
  draft: TeacherFeedbackEditValues,
): CreateTeacherFeedbackRequest {
  const { severity, message, suggestion, tags } = draft;
  return {
    expectedRevision,
    source: "TEACHER",
    severity,
    message: message.trim(),
    ...(suggestion.trim() ? { suggestion: suggestion.trim() } : {}),
    ...(severity !== "INFO" && tags.length ? { tags } : {}),
  };
}

export async function readTeacherFeedbackForViewer(
  submissionId: string,
  viewerId: string,
  readJson: ReadSubmissionJson,
  signal = AbortSignal.timeout(30_000),
): Promise<TeacherFeedbackItem[]> {
  const payload = await readJson(
    `learning-tasks/submissions/${encodeURIComponent(submissionId)}/feedback`,
    { cache: "no-store", signal },
  );
  await confirmSubmissionReviewViewer({ id: viewerId, role: "TEACHER" }, readJson, signal);
  return toTeacherFeedbackListResponse(payload, submissionId).items;
}

export type PendingTeacherFeedbackSave = {
  kind: "create" | "edit";
  receipt: AuthoredTeacherFeedbackItem | null;
  resume: () => boolean;
};

export function findTeacherFeedbackForReview(
  items: readonly TeacherFeedbackItem[],
  submissionId: string,
  feedbackId: string,
  viewerId: string,
): AuthoredTeacherFeedbackItem | undefined {
  return items.find(
    (item): item is AuthoredTeacherFeedbackItem =>
      isTeacherFeedbackByViewer(item, submissionId, viewerId) &&
      isSameObjectId(item.id, feedbackId),
  );
}

export function sameTeacherFeedbackItem(
  left: TeacherFeedbackItem,
  right: TeacherFeedbackItem,
): boolean {
  return left.id === right.id &&
    left.submissionId === right.submissionId &&
    left.createdBy === right.createdBy &&
    left.source === right.source &&
    (left.source === "AI" || (right.source === "TEACHER" && left.version === right.version)) &&
    left.message === right.message &&
    left.suggestion === right.suggestion &&
    left.severity === right.severity &&
    left.scoreHint === right.scoreHint &&
    matchesTeacherFeedbackTags(left.tags, right.tags);
}

export function sameTeacherFeedbackList(
  left: readonly TeacherFeedbackItem[],
  right: readonly TeacherFeedbackItem[],
): boolean {
  if (left.length !== right.length) return false;
  const byId = new Map(right.map((item) => [item.id, item]));
  return left.every((item) => {
    const current = byId.get(item.id);
    return current !== undefined && sameTeacherFeedbackItem(item, current);
  });
}

// History can receive a partial write receipt or an older full snapshot.
// Neither can remove other rows or take an already accepted version backwards.
export function mergeTeacherFeedbackItems(
  current: TeacherFeedbackItem[],
  incoming: TeacherFeedbackItem[],
): TeacherFeedbackItem[] {
  const byId = new Map(current.map((item) => [item.id, item]));
  let changed = false;
  for (const item of incoming) {
    const known = byId.get(item.id);
    if (!known || (
      item.source === "TEACHER" && known.source === "TEACHER" &&
      item.submissionId === known.submissionId && item.createdBy === known.createdBy &&
      item.version > known.version
    )) {
      byId.set(item.id, item);
      changed = true;
    }
  }
  return changed ? [...byId.values()] : current;
}

export function findPersistedTeacherFeedback(
  work: SubmissionWithFeedback,
  receipt: AuthoredTeacherFeedbackItem | null,
  viewerId: string,
): AuthoredTeacherFeedbackItem | undefined {
  const submissionId = work.detail.id;
  if (!receipt || !submissionId || !isTeacherFeedbackByViewer(receipt, submissionId, viewerId)) return;
  const saved = findTeacherFeedbackForReview(work.feedback.items, submissionId, receipt.id, viewerId);
  if (!saved || saved.createdAt !== receipt.createdAt || saved.version < receipt.version) return;
  // The original receipt proves the write. Later edits need not retain its values.
  return saved.version > receipt.version || sameTeacherFeedbackItem(saved, receipt) ? saved : undefined;
}

export function getCheckedFeedbackRevision(
  check: SubmissionWithFeedback | null,
  page: SubmissionWithFeedback | null,
  history: readonly TeacherFeedbackItem[],
): number | null {
  if (!check || !page) return null;
  const { detail, feedback } = check;
  const current = page.detail;
  if (
    !sameSubmission(detail, current) ||
    detail.contentRevision !== current.contentRevision ||
    detail.content.language !== current.content.language ||
    detail.content.codeText !== current.content.codeText ||
    detail.content.submissionNote !== current.content.submissionNote ||
    detail.meta?.aiUsageDeclaration !== current.meta?.aiUsageDeclaration ||
    !sameTeacherFeedbackList(feedback.items, history)
  ) {
    return null;
  }
  return detail.contentRevision;
}

export function toTeacherFeedbackEditValues(
  feedback: TeacherFeedbackItem,
): TeacherFeedbackEditValues {
  return {
    severity: feedback.severity,
    message: toMultilineInputValue(feedback.message),
    suggestion: toMultilineInputValue(feedback.suggestion ?? ""),
    tags: feedback.tags.filter((tag): tag is FeedbackTagValue =>
      FEEDBACK_TAG_OPTIONS.some((option) => option.value === tag),
    ),
  };
}

export function buildTeacherFeedbackEditPatch(
  original: AuthoredTeacherFeedbackItem,
  draft: TeacherFeedbackEditValues,
): UpdateTeacherFeedbackRequest | null {
  const baseline = toTeacherFeedbackEditValues(original);
  const patch: Partial<TeacherFeedbackEditValues> = {};
  if (draft.severity !== baseline.severity) {
    patch.severity = draft.severity;
  }
  if (draft.message !== baseline.message) {
    patch.message = draft.message;
  }
  if (draft.suggestion !== baseline.suggestion) {
    patch.suggestion = draft.suggestion;
  }

  // An explicit INFO transition clears tags atomically on the server.
  if (draft.severity !== "INFO" && !matchesTeacherFeedbackTags(original.tags, draft.tags)) {
    patch.tags = [...draft.tags];
  }
  return Object.keys(patch).length
    ? { expectedVersion: requireRecordVersion(original.version), ...patch }
    : null;
}

export type DraftReference = { version: number; draft: TeacherFeedbackEditValues };

export type TeacherFeedbackEditState = {
  original: AuthoredTeacherFeedbackItem;
  draft: TeacherFeedbackEditValues;
  reference?: DraftReference;
  review?: "required" | "failed" | AuthoredTeacherFeedbackItem;
};

export function planTeacherFeedbackRestart(
  { original, draft, reference, review }: TeacherFeedbackEditState,
  latest: AuthoredTeacherFeedbackItem,
  payload: UpdateTeacherFeedbackRequest | null,
) {
  if (typeof review !== "object" || !sameTeacherFeedbackItem(latest, review)) return null;

  // The patch tells us whether anything changed. Keep the actual input, including incomplete text.
  return {
    requiresConfirmation: !!reference && !!payload,
    next: {
      original: latest,
      draft: toTeacherFeedbackEditValues(latest),
      reference: reference && !payload ? reference : { version: original.version, draft },
    },
  };
}

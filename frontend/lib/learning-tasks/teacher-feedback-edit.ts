import {
  hasSameTeacherFeedbackTime,
  isTeacherFeedbackByViewer,
  matchesTeacherFeedbackWrite,
  matchesTeacherFeedbackWriteReceipt,
  resolveTeacherFeedbackItem,
  toTeacherFeedbackListResponse,
  type AuthoredTeacherFeedbackItem,
  type TeacherFeedbackItem,
  type TeacherFeedbackWriteRequest,
  type UpdateTeacherFeedbackRequest,
} from "@/lib/api/types-teacher";
import { toMultilineInputValue } from "@/lib/form-text-values";
import { safeGet } from "@/lib/ui/format";
import { getCommonErrorSummary } from "@/lib/ui/status";
import {
  confirmSubmissionReviewViewer,
  type ReadSubmissionJson,
  type SubmissionWithFeedback,
} from "./read-submission-with-feedback";
import { getSubmissionRevisionError } from "./text-submission";
import type { FeedbackSeverityValue, FeedbackTypeValue } from "@/lib/ui/feedback-options";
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
  if (status === 409) return getSubmissionRevisionError(body);
  if (status >= 500) return FEEDBACK_RECEIPT_UNCONFIRMED;
  if (status === 400 &&
    safeGet<unknown>(body, "message", undefined) ===
      "Invalid tag(s), please select from predefined tags") {
    return "标签无效，请从预设标签中选择。";
  }
  return getCommonErrorSummary(status, "提交教师反馈");
}

export type TeacherFeedbackEditValues = {
  type: FeedbackTypeValue;
  severity: FeedbackSeverityValue;
  message: string;
  suggestion: string;
  tags: FeedbackTagValue[];
};

export type TeacherFeedbackEditSession = {
  feedbackId: string;
  original: TeacherFeedbackItem;
  draft: TeacherFeedbackEditValues;
  validationError: string | null;
  errorState: { status?: number; summary: string; detail?: string } | null;
  conflict:
    | { state: "required" | "failed" | "outdated" }
    | { state: "read"; latest: TeacherFeedbackItem; changed: boolean }
    | null;
};

export type TeacherFeedbackConfirmation = {
  item: TeacherFeedbackItem | null;
  checkedList: TeacherFeedbackItem[] | null;
};

export type TeacherFeedbackHistoryState = {
  items: TeacherFeedbackItem[] | null;
  confirmed: Map<string, TeacherFeedbackConfirmation>;
  editing: TeacherFeedbackEditSession | null;
  readChanges: TeacherFeedbackReadChanges;
};

export type TeacherFeedbackReadChanges = ReadonlyMap<
  string,
  TeacherFeedbackItem | null
>;

export async function readTeacherFeedbackForViewer(
  submissionId: string,
  viewerId: string,
  readJson: ReadSubmissionJson,
  signal = AbortSignal.timeout(30_000),
): Promise<unknown[]> {
  const payload = await readJson(
    `learning-tasks/submissions/${encodeURIComponent(submissionId)}/feedback`,
    { cache: "no-store", signal },
  );
  await confirmSubmissionReviewViewer({ id: viewerId, role: "TEACHER" }, readJson, signal);
  return toTeacherFeedbackListResponse(payload, submissionId).raw;
}

export const sameTeacherFeedbackValues = (
  left: TeacherFeedbackItem,
  right: TeacherFeedbackItem,
): boolean =>
  left.message === right.message &&
  left.suggestion === right.suggestion &&
  left.type === right.type &&
  left.severity === right.severity &&
  left.tags.length === right.tags.length &&
  left.tags.every((tag, index) => tag === right.tags[index]);

export type PendingTeacherFeedbackSave = {
  receipt: AuthoredTeacherFeedbackItem | null;
  request: TeacherFeedbackWriteRequest;
  resume: () => boolean;
};

export function findPersistedTeacherFeedback(
  work: SubmissionWithFeedback,
  receipt: TeacherFeedbackItem,
  viewerId: string,
  request: TeacherFeedbackWriteRequest,
): TeacherFeedbackItem | undefined {
  const submissionId = work.detail.id;
  if (!submissionId || !isTeacherFeedbackByViewer(receipt, submissionId, viewerId) ||
    !matchesTeacherFeedbackWriteReceipt(receipt, request)) return;
  const matching = work.feedback.items.filter((item) => isSameObjectId(item.id, receipt.id));
  const [saved] = matching;
  return matching.length === 1 &&
    isTeacherFeedbackByViewer(saved, submissionId, viewerId) &&
    matchesTeacherFeedbackWrite(saved, request)
    ? saved
    : undefined;
}

export function applyTeacherFeedbackSavedRow(
  page: SubmissionWithFeedback | null,
  receipt: TeacherFeedbackItem,
  viewerId: string,
): SubmissionWithFeedback | null {
  const submissionId = page?.detail.id;
  if (!page || !submissionId || !isTeacherFeedbackByViewer(receipt, submissionId, viewerId)) {
    return page;
  }

  const existing = page.feedback.items.find(
    (item) => item.id === receipt.id && isTeacherFeedbackByViewer(item, submissionId, viewerId),
  );
  if (!existing || resolveTeacherFeedbackItem(existing, receipt) === existing) {
    return page;
  }

  const items = page.feedback.items.map((item) =>
    item === existing ? receipt : item,
  );
  return { ...page, feedback: { items, raw: items.map((item) => item.raw) } };
}

export type TeacherFeedbackDraftCheck = {
  result: SubmissionWithFeedback;
  page: SubmissionWithFeedback | null;
  historyReads?: TeacherFeedbackReadChanges;
};

export function captureTeacherFeedbackHistoryRead(
  latestRead: () => TeacherFeedbackReadChanges | undefined,
): () => boolean {
  const startingRead = latestRead();
  return () => latestRead() === startingRead;
}

export function getCheckedFeedbackRevision(
  check: TeacherFeedbackDraftCheck | null,
  page: SubmissionWithFeedback | null,
): number | null {
  if (!check || !page) return null;
  const { detail, feedback } = check.result;
  const current = page.detail;
  if (
    detail.id !== current.id ||
    detail.contentRevision !== current.contentRevision ||
    detail.content.language !== current.content.language ||
    detail.content.codeText !== current.content.codeText ||
    detail.content.submissionNote !== current.content.submissionNote ||
    detail.meta?.aiUsageDeclaration !== current.meta?.aiUsageDeclaration ||
    feedback.items.length !== page.feedback.items.length
  ) {
    return null;
  }

  const byId = new Map(page.feedback.items.map((item) => [item.id, item]));
  const sameFeedback = feedback.items.every((item) => {
    const currentItem = byId.get(item.id);
    return (
      currentItem &&
      currentItem.source === item.source &&
      sameTeacherFeedbackValues(item, currentItem)
    );
  });
  return sameFeedback ? detail.contentRevision : null;
}

export function applyTeacherFeedbackDraftPage(
  check: TeacherFeedbackDraftCheck | null,
  page: SubmissionWithFeedback | null,
  historyReads?: TeacherFeedbackReadChanges,
): TeacherFeedbackDraftCheck | null {
  if (!check) return check;
  if (historyReads !== check.historyReads) {
    for (const [id, latest] of historyReads ?? []) {
      if (check.historyReads?.get(id) === latest) continue;
      const compared = check.result.feedback.items.find((item) => item.id === id);
      if (latest === null ? !!compared :
        !compared || compared.source !== latest.source ||
        !sameTeacherFeedbackValues(compared, latest)) {
        return null;
      }
    }
  }
  const compared = historyReads === check.historyReads ? check : { ...check, historyReads };
  if (!page || check.page === page) return compared;
  return getCheckedFeedbackRevision(compared, page) === null
    ? null
    : { ...compared, page };
}

export function resolveTeacherFeedbackHistoryItem(
  item: TeacherFeedbackItem,
  confirmed: TeacherFeedbackConfirmation | undefined,
): TeacherFeedbackItem | null {
  return confirmed?.item === null
    ? null
    : resolveTeacherFeedbackItem(item, confirmed?.item);
}

export function applyAutomaticTeacherFeedbackRead(
  history: TeacherFeedbackHistoryState,
  listAtStart: TeacherFeedbackItem[],
  candidates: ReadonlyMap<string, TeacherFeedbackConfirmation>,
  latest: TeacherFeedbackItem[],
  submissionId: string,
  viewerId: string,
): TeacherFeedbackHistoryState {
  if (history.items !== listAtStart) return history;
  let confirmed = history.confirmed;
  let { editing, readChanges } = history;
  for (const [id, startedAfter] of candidates) {
    const known = history.confirmed.get(id);
    if (known !== startedAfter || !known.item) continue;
    const item = latest.find(
      (entry) => entry.id === id && isTeacherFeedbackByViewer(entry, submissionId, viewerId),
    );
    const resolved = item
      ? resolveTeacherFeedbackItem(item, known.item, known.item)
      : null;
    if (confirmed === history.confirmed) confirmed = new Map(confirmed);
    confirmed.set(id, { item: resolved, checkedList: listAtStart });
    if (resolved && sameTeacherFeedbackValues(resolved, known.item)) continue;
    readChanges = new Map(readChanges).set(id, resolved);
    if (editing?.feedbackId === id && editing.conflict?.state === "read") {
      editing = { ...editing, conflict: { state: "outdated" } };
    }
  }
  return confirmed === history.confirmed ? history : { ...history, confirmed, editing, readChanges };
}

export function applyTeacherFeedbackConflictRead(
  history: TeacherFeedbackHistoryState,
  itemAtStart: TeacherFeedbackItem,
  listAtStart: TeacherFeedbackItem[],
  payload: unknown,
  viewerId: string,
): TeacherFeedbackHistoryState {
  const { editing } = history;
  const { id, submissionId } = itemAtStart;
  if (!id || !submissionId || editing?.feedbackId !== id || !editing.conflict) {
    return history;
  }
  const row = history.items?.find(
    (item) => item.id === id && isTeacherFeedbackByViewer(item, submissionId, viewerId),
  );
  if (!row) return history;
  const current = resolveTeacherFeedbackHistoryItem(
    row,
    history.confirmed.get(id),
  );
  if (!current) return history;

  const latest = findTeacherFeedbackForReview(payload, submissionId, id, viewerId);
  if (!latest) {
    return { ...history, editing: { ...editing, conflict: { state: "failed" } } };
  }

  // The response may tie the item it began after. It cannot use a later
  // applied item as its order proof just because that item is now displayed.
  const agreesWithCurrent =
    hasSameTeacherFeedbackTime(latest, current) &&
    sameTeacherFeedbackValues(latest, current);
  const readAfter =
    current === itemAtStart || agreesWithCurrent ? current : undefined;
  if (resolveTeacherFeedbackItem(latest, current, readAfter) !== latest) {
    return { ...history, editing: { ...editing, conflict: { state: "outdated" } } };
  }

  const changed = !sameTeacherFeedbackValues(latest, current);
  return {
    ...history,
    readChanges: changed ? new Map(history.readChanges).set(id, latest) : history.readChanges,
    confirmed: new Map(history.confirmed).set(id, {
      item: latest,
      checkedList: listAtStart,
    }),
    editing: {
      ...editing,
      conflict: {
        state: "read",
        latest,
        changed,
      },
    },
  };
}

export function toTeacherFeedbackEditValues(
  feedback: TeacherFeedbackItem,
): TeacherFeedbackEditValues {
  return {
    type: feedback.type,
    severity: feedback.severity,
    message: toMultilineInputValue(feedback.message),
    suggestion: toMultilineInputValue(feedback.suggestion ?? ""),
    tags: [...new Set(feedback.tags)].filter((tag): tag is FeedbackTagValue =>
      FEEDBACK_TAG_OPTIONS.some((option) => option.value === tag),
    ),
  };
}

function getTeacherFeedbackEdits(
  baseline: TeacherFeedbackEditValues,
  draft: TeacherFeedbackEditValues,
): Partial<TeacherFeedbackEditValues> {
  const patch: Partial<TeacherFeedbackEditValues> = {};
  if (draft.type !== baseline.type) {
    patch.type = draft.type;
  }
  if (draft.severity !== baseline.severity) {
    patch.severity = draft.severity;
  }
  if (
    toMultilineInputValue(draft.message) !== toMultilineInputValue(baseline.message)
  ) {
    patch.message = draft.message;
  }
  if (
    toMultilineInputValue(draft.suggestion) !==
    toMultilineInputValue(baseline.suggestion)
  ) {
    patch.suggestion = draft.suggestion;
  }

  // The API stores an empty selection as the single tag "other".
  const originalTags = new Set(baseline.tags.length ? baseline.tags : ["other"]);
  const editedTags = new Set(draft.tags.length ? draft.tags : ["other"]);
  if (
    editedTags.size !== originalTags.size ||
    [...editedTags].some((tag) => !originalTags.has(tag))
  ) {
    patch.tags = [...new Set(draft.tags)];
  }
  return patch;
}

export function buildTeacherFeedbackEditPatch(
  original: TeacherFeedbackItem,
  draft: TeacherFeedbackEditValues,
): UpdateTeacherFeedbackRequest {
  const patch = getTeacherFeedbackEdits(
    toTeacherFeedbackEditValues(original),
    draft,
  );
  const expected: NonNullable<UpdateTeacherFeedbackRequest["expected"]> = {};
  if (patch.message !== undefined) expected.message = original.message;
  if (patch.suggestion !== undefined) {
    expected.suggestion = original.suggestion ?? null;
  }

  return Object.keys(expected).length > 0 ? { ...patch, expected } : patch;
}

export function findTeacherFeedbackForReview(
  payload: unknown,
  submissionId: string,
  feedbackId: string,
  viewerId: string,
): TeacherFeedbackItem | undefined {
  return toTeacherFeedbackListResponse(payload, submissionId).items.find(
    (item) =>
      isTeacherFeedbackByViewer(item, submissionId, viewerId) &&
      isSameObjectId(item.id, feedbackId),
  );
}

export function rebaseTeacherFeedbackDraft(
  original: TeacherFeedbackItem,
  draft: TeacherFeedbackEditValues,
  latest: TeacherFeedbackItem,
): TeacherFeedbackEditValues {
  return {
    ...toTeacherFeedbackEditValues(latest),
    ...getTeacherFeedbackEdits(toTeacherFeedbackEditValues(original), draft),
  };
}

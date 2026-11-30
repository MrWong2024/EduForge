import {
  hasSameTeacherFeedbackTime,
  resolveTeacherFeedbackItem,
  toTeacherFeedbackListResponse,
  type TeacherFeedbackItem,
  type UpdateTeacherFeedbackRequest,
} from "@/lib/api/types-teacher";
import { toMultilineInputValue } from "@/lib/form-text-values";
import type { SubmissionWithFeedback } from "./read-submission-with-feedback";
import { isValidContentRevision } from "./text-submission";
import {
  normalizeFeedbackSeverity,
  normalizeFeedbackType,
  type FeedbackSeverityValue,
  type FeedbackTypeValue,
} from "@/lib/ui/feedback-options";
import {
  FEEDBACK_TAG_OPTIONS,
  type FeedbackTagValue,
} from "@/lib/ui/feedback-tags";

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
};

export const canEditTeacherFeedback = (
  item: TeacherFeedbackItem,
  submissionId: string,
): boolean =>
  item.source === "TEACHER" && item.submissionId === submissionId && !!item.id;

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

export function applyTeacherFeedbackSavedRow(
  page: SubmissionWithFeedback | null,
  receipt: TeacherFeedbackItem,
): SubmissionWithFeedback | null {
  const submissionId = page?.detail.id;
  if (!page || !submissionId || !canEditTeacherFeedback(receipt, submissionId)) {
    return page;
  }

  const existing = page.feedback.items.find(
    (item) =>
      item.id === receipt.id && canEditTeacherFeedback(item, submissionId),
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
  latestHistoryRead?: TeacherFeedbackItem;
};

export function captureTeacherFeedbackHistoryRead(
  latestRead: () => TeacherFeedbackItem | undefined,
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
    !isValidContentRevision(detail.contentRevision) ||
    detail.id !== current.id ||
    detail.contentRevision !== current.contentRevision ||
    detail.content.language !== current.content.language ||
    detail.content.codeText !== current.content.codeText ||
    detail.content.submissionNote !== current.content.submissionNote ||
    detail.meta?.aiUsageDeclaration !== current.meta?.aiUsageDeclaration ||
    detail.taskSnapshotAvailable !== current.taskSnapshotAvailable ||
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
  latestHistoryRead?: TeacherFeedbackItem,
): TeacherFeedbackDraftCheck | null {
  if (!check) return check;
  const historyChanged =
    latestHistoryRead && check.latestHistoryRead !== latestHistoryRead;
  if (
    historyChanged &&
    !check.result.feedback.items.some(
      (item) =>
        item.id === latestHistoryRead.id &&
        item.source === latestHistoryRead.source &&
        sameTeacherFeedbackValues(item, latestHistoryRead),
    )
  ) {
    return null;
  }

  const compared = historyChanged ? { ...check, latestHistoryRead } : check;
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

export function applyTeacherFeedbackConflictRead(
  history: TeacherFeedbackHistoryState,
  itemAtStart: TeacherFeedbackItem,
  listAtStart: TeacherFeedbackItem[],
  payload: unknown,
): TeacherFeedbackHistoryState {
  const { editing } = history;
  const { id, submissionId } = itemAtStart;
  if (!id || !submissionId || editing?.feedbackId !== id || !editing.conflict) {
    return history;
  }
  const row = history.items?.find(
    (item) => item.id === id && canEditTeacherFeedback(item, submissionId),
  );
  if (!row) return history;
  const current = resolveTeacherFeedbackHistoryItem(
    row,
    history.confirmed.get(id),
  );
  if (!current) return history;

  const latest = findTeacherFeedbackForReview(payload, submissionId, id);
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

  return {
    ...history,
    confirmed: new Map(history.confirmed).set(id, {
      item: latest,
      checkedList: listAtStart,
    }),
    editing: {
      ...editing,
      conflict: {
        state: "read",
        latest,
        changed: !sameTeacherFeedbackValues(latest, current),
      },
    },
  };
}

export function toTeacherFeedbackEditValues(
  feedback: TeacherFeedbackItem,
): TeacherFeedbackEditValues {
  return {
    type: normalizeFeedbackType(feedback.type),
    severity: normalizeFeedbackSeverity(feedback.severity),
    message: toMultilineInputValue(feedback.message ?? ""),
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
  if (patch.message !== undefined) expected.message = original.message ?? "";
  if (patch.suggestion !== undefined) {
    expected.suggestion = original.suggestion ?? null;
  }

  return Object.keys(expected).length > 0 ? { ...patch, expected } : patch;
}

export function findTeacherFeedbackForReview(
  payload: unknown,
  submissionId: string,
  feedbackId: string,
): TeacherFeedbackItem | undefined {
  return toTeacherFeedbackListResponse(payload).items.find(
    (item) =>
      item.source === "TEACHER" &&
      item.submissionId === submissionId &&
      item.id === feedbackId &&
      typeof item.message === "string",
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

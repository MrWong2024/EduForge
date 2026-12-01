"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { EmptyState } from "@/components/blocks/EmptyState";
import { TeacherFeedbackEditForm } from "@/components/teacher/TeacherFeedbackEditForm";
import {
  groupTeacherFeedbackItems,
  hasSameTeacherFeedbackTime,
  isTeacherFeedbackByViewer,
  resolveTeacherFeedbackItem,
  toTeacherFeedbackListResponse,
  type TeacherFeedbackItem,
} from "@/lib/api/types-teacher";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import {
  applyAutomaticTeacherFeedbackRead,
  applyTeacherFeedbackConflictRead,
  readTeacherFeedbackForViewer,
  resolveTeacherFeedbackHistoryItem,
  sameTeacherFeedbackValues,
  toTeacherFeedbackEditValues,
  type PendingTeacherFeedbackSave,
  type TeacherFeedbackConfirmation,
  type TeacherFeedbackReadChanges,
  type TeacherFeedbackHistoryState,
} from "@/lib/learning-tasks/teacher-feedback-edit";
import { SubmissionViewerUnavailableError } from "@/lib/learning-tasks/read-submission-with-feedback";
import { toDisplayDate, toDisplayText } from "@/lib/ui/format";
import {
  getFeedbackSourceLabel,
  getFeedbackTypeLabel,
  getFeedbackSeverityLabel,
} from "@/lib/ui/feedback-options";
import { getFeedbackTagLabel } from "@/lib/ui/feedback-tags";

type TeacherFeedbackHistoryProps = {
  items: TeacherFeedbackItem[] | null;
  submissionId: string;
  viewerId: string;
  captureRead: () => () => boolean;
  onAccessDenied: (status: 401 | 403) => void;
  onViewerUnavailable: () => void;
  onFeedbackSaved: (feedback: TeacherFeedbackItem) => void;
  onFeedbackSavePending: (
    pending: PendingTeacherFeedbackSave,
    acceptSaved: (feedback: TeacherFeedbackItem) => void,
  ) => void;
  onFeedbackReadChanged: (changes: TeacherFeedbackReadChanges) => void;
};

const hasUpdatedAtChanged = (item: TeacherFeedbackItem): boolean => {
  if (!item.updatedAt) {
    return false;
  }
  if (!item.createdAt) {
    return true;
  }
  return item.updatedAt !== item.createdAt;
};

const FeedbackReadonlyBody = ({ item }: { item: TeacherFeedbackItem }) => (
  <>
    <p className="mt-3 whitespace-pre-wrap break-words text-sm text-zinc-900">
      {item.source === "TEACHER"
        ? item.message || "—"
        : toDisplayText(item.message)}
    </p>
    <p className="mt-2 whitespace-pre-wrap break-words text-sm text-zinc-700">
      建议：
      {item.source === "TEACHER"
        ? item.suggestion || "—"
        : toDisplayText(item.suggestion)}
    </p>
    <p className="mt-1 break-words text-sm text-zinc-700">
      标签：
      {item.tags.length > 0
        ? item.tags.map(getFeedbackTagLabel).join("，")
        : "—"}
    </p>
    <div className="mt-1 space-y-1 text-xs text-zinc-500">
      <p>创建于：{toDisplayDate(item.createdAt)}</p>
      {hasUpdatedAtChanged(item) ? (
        <p>更新于：{toDisplayDate(item.updatedAt)}</p>
      ) : null}
    </div>
  </>
);

export function TeacherFeedbackHistory({
  items,
  submissionId,
  viewerId,
  captureRead,
  onAccessDenied,
  onViewerUnavailable,
  onFeedbackSaved,
  onFeedbackSavePending,
  onFeedbackReadChanged,
}: TeacherFeedbackHistoryProps) {
  const fetchJson = usePageFetch();
  const operationInFlight = useRef(false);
  const [isBusy, setIsBusy] = useState(false);
  const [history, setHistory] = useState<TeacherFeedbackHistoryState>(() => ({
    items,
    confirmed: new Map(),
    editing: null,
    readChanges: new Map(),
  }));
  const { editing, readChanges } = history;
  useLayoutEffect(() => {
    if (readChanges.size) onFeedbackReadChanged(readChanges);
  }, [readChanges, onFeedbackReadChanged]);

  // A pause hides the history without invalidating a receipt for a previously
  // visible row. The next ready list rechecks membership before it is displayed.
  if (items && history.items !== items) {
    const confirmed = new Map<string, TeacherFeedbackConfirmation>();
    for (const item of items) {
      if (!isTeacherFeedbackByViewer(item, submissionId, viewerId)) continue;
      const known = history.confirmed.get(item.id);
      if (!known) continue;
      const resolved =
        known.item && resolveTeacherFeedbackItem(item, known.item);
      confirmed.set(
        item.id,
        resolved === item ? { item, checkedList: items } : known,
      );
    }
    setHistory({ ...history, items, confirmed });
  }

  const readFeedback = useCallback(async (signal: AbortSignal, cancelled?: AbortSignal) => {
    const isCurrent = captureRead();
    try {
      const payload = await readTeacherFeedbackForViewer(submissionId, viewerId, fetchJson, signal);
      return isCurrent() && !signal.aborted ? payload : null;
    } catch (error) {
      if (!isCurrent() || cancelled?.aborted) return null;
      if (
        error instanceof BrowserFetchJsonError &&
        (error.status === 401 || error.status === 403)
      ) {
        onAccessDenied(error.status);
        return null;
      }
      if (error instanceof SubmissionViewerUnavailableError) {
        onViewerUnavailable();
        return null;
      }
      throw error;
    }
  }, [captureRead, fetchJson, onAccessDenied, onViewerUnavailable, submissionId, viewerId]);

  useEffect(() => {
    if (!items) return;
    const candidates = new Map<string, TeacherFeedbackConfirmation>();
    for (const item of items) {
      if (!isTeacherFeedbackByViewer(item, submissionId, viewerId)) continue;
      const known = history.confirmed.get(item.id);
      if (
        known?.item &&
        known.checkedList !== items &&
        hasSameTeacherFeedbackTime(item, known.item) &&
        !sameTeacherFeedbackValues(item, known.item)
      ) {
        candidates.set(item.id, known);
      }
    }
    if (candidates.size === 0) return;

    // A rendered list does not tell us when its read began. Read the same list
    // after capturing the confirmations that this particular request can supersede.
    const controller = new AbortController();
    const read = async () => {
      try {
        const payload = await readFeedback(
          AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
          controller.signal,
        );
        if (controller.signal.aborted || !payload) return;
        const latest = toTeacherFeedbackListResponse(payload).items;
        setHistory((current) =>
          applyAutomaticTeacherFeedbackRead(current, items, candidates, latest, submissionId, viewerId),
        );
      } catch {
        // The last accepted history remains visible after an ordinary list failure.
      }
    };
    void read();
    return () => controller.abort();
  }, [history.confirmed, items, readFeedback, submissionId, viewerId]);

  if (items === null) return null;

  const visibleFeedback = items.flatMap((item) => {
    const known =
      isTeacherFeedbackByViewer(item, submissionId, viewerId)
        ? history.confirmed.get(item.id)
        : undefined;
    const visible = resolveTeacherFeedbackHistoryItem(item, known);
    return visible ? [visible] : [];
  });

  if (
    editing &&
    !visibleFeedback.some(
      (item) =>
        item.id === editing.feedbackId &&
        isTeacherFeedbackByViewer(item, submissionId, viewerId),
    )
  ) {
    setHistory((current) => ({ ...current, editing: null }));
  }

  const groupedFeedback = groupTeacherFeedbackItems(visibleFeedback);

  const openEditor = (item: TeacherFeedbackItem) => {
    if (!isTeacherFeedbackByViewer(item, submissionId, viewerId)) return;
    setHistory((current) => ({
      ...current,
      editing: {
        feedbackId: item.id,
        original: item,
        draft: toTeacherFeedbackEditValues(item),
        validationError: null,
        errorState: null,
        conflict: null,
      },
    }));
  };

  const cancelEditor = () => {
    setHistory((current) => ({ ...current, editing: null }));
  };

  const startOperation = () => {
    if (operationInFlight.current) {
      return false;
    }
    operationInFlight.current = true;
    setIsBusy(true);
    return true;
  };

  const finishOperation = () => {
    operationInFlight.current = false;
    setIsBusy(false);
  };

  const acceptSaved = (feedback: TeacherFeedbackItem) => {
    if (!isTeacherFeedbackByViewer(feedback, submissionId, viewerId)) return;
    const id = feedback.id;
    setHistory((current) => {
      if (
        !current.items?.some(
          (item) => item.id === id && isTeacherFeedbackByViewer(item, submissionId, viewerId),
        )
      ) {
        return current;
      }
      if (current.confirmed.get(id)?.item === null) return current;
      return {
        ...current,
        editing: current.editing?.feedbackId === id ? null : current.editing,
        confirmed: new Map(current.confirmed).set(id, {
          item: feedback,
          checkedList: current.items,
        }),
      };
    });
  };

  const handleSaved = (feedback: TeacherFeedbackItem) => {
    acceptSaved(feedback);
    onFeedbackSaved(feedback);
  };

  const groupedSections = [
    { key: "teacher", title: "教师反馈", items: groupedFeedback.teacher },
    { key: "ai", title: "AI 辅助反馈", items: groupedFeedback.ai },
    ...(groupedFeedback.other.length > 0
      ? [
          {
            key: "other",
            title: "其他反馈（来源未识别）",
            items: groupedFeedback.other,
          },
        ]
      : []),
  ] as const;

  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold text-zinc-900">反馈历史</h2>
      {visibleFeedback.length === 0 ? (
        <EmptyState
          title="暂无反馈记录"
          description="可先在上方填写教师反馈。"
        />
      ) : (
        groupedSections.map((section) => (
          <section
            key={section.key}
            className="min-w-0 rounded-lg border border-zinc-200 bg-white p-4"
          >
            <h3 className="text-sm font-semibold text-zinc-900">
              {section.title}
            </h3>
            {section.items.length === 0 ? (
              <p className="mt-2 text-sm text-zinc-500">暂无该来源反馈。</p>
            ) : (
              <ul className="mt-3 space-y-3">
                {section.items.map((item, index) => {
                  const canEdit = isTeacherFeedbackByViewer(item, submissionId, viewerId);
                  const session =
                    canEdit && editing?.feedbackId === item.id ? editing : null;

                  return (
                    <li
                      key={item.id ?? `${section.key}-${index}`}
                      className="rounded-md border border-zinc-200 bg-zinc-50 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex flex-wrap gap-2 text-xs">
                          <span className="rounded-full bg-zinc-900 px-2 py-1 font-medium text-white">
                            {getFeedbackSourceLabel(item.source)}
                          </span>
                          <span className="rounded-full bg-zinc-200 px-2 py-1 text-zinc-700">
                            {getFeedbackSeverityLabel(item.severity)}
                          </span>
                          <span className="rounded-full bg-zinc-200 px-2 py-1 text-zinc-700">
                            {getFeedbackTypeLabel(item.type)}
                          </span>
                        </div>
                        {canEdit ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              if (operationInFlight.current) return;
                              if (session) cancelEditor();
                              else openEditor(item);
                            }}
                            className="rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium text-zinc-700 enabled:hover:bg-white disabled:cursor-not-allowed disabled:text-zinc-400"
                          >
                            {session ? "收起修改" : "修改"}
                          </button>
                        ) : null}
                      </div>

                      <FeedbackReadonlyBody item={item} />

                      {session ? (
                        <TeacherFeedbackEditForm
                          session={session}
                          submissionId={submissionId}
                          viewerId={viewerId}
                          isBusy={isBusy}
                          onChange={(update) =>
                            setHistory((current) =>
                              current.editing?.feedbackId === session.feedbackId
                                ? {
                                    ...current,
                                    editing: update(current.editing),
                                  }
                                : current,
                            )
                          }
                          onCancel={() => {
                            if (!operationInFlight.current) cancelEditor();
                          }}
                          onOperationStart={startOperation}
                          onOperationFinish={finishOperation}
                          onAccessDenied={onAccessDenied}
                          readFeedback={readFeedback}
                          onLatestRead={(payload) =>
                            setHistory((current) =>
                              applyTeacherFeedbackConflictRead(
                                current,
                                item,
                                items,
                                payload,
                                viewerId,
                              ),
                            )
                          }
                          onSaved={handleSaved}
                          onSavePending={(pending) => onFeedbackSavePending(pending, acceptSaved)}
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ))
      )}
    </section>
  );
}

"use client";

import { useRef, useState } from "react";
import { EmptyState } from "@/components/blocks/EmptyState";
import { TeacherFeedbackEditForm, type TeacherFeedbackEditSession } from "./TeacherFeedbackEditForm";
import {
  groupTeacherFeedbackItems,
  isTeacherFeedbackByViewer,
  type AuthoredTeacherFeedbackItem,
  type TeacherFeedbackItem,
} from "@/lib/api/types-teacher";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import {
  readTeacherFeedbackForViewer,
  toTeacherFeedbackEditValues,
  type PendingTeacherFeedbackSave,
} from "@/lib/learning-tasks/teacher-feedback-edit";
import { SubmissionViewerUnavailableError } from "@/lib/learning-tasks/read-submission-with-feedback";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { toDisplayDate } from "@/lib/ui/format";
import {
  getFeedbackSourceLabel,
  getFeedbackSeverityLabel,
} from "@/lib/ui/feedback-options";
import { getFeedbackTagLabel } from "@/lib/ui/feedback-tags";

type TeacherFeedbackHistoryProps = {
  items: TeacherFeedbackItem[] | null;
  submissionId: string;
  viewerId: string;
  captureRead: () => () => boolean;
  onAccessDenied: (status: 401 | 403 | 404) => void;
  onViewerUnavailable: () => void;
  onFeedbackSaved: (feedback: AuthoredTeacherFeedbackItem) => void;
  onFeedbackSavePending: (
    pending: PendingTeacherFeedbackSave,
    acceptSaved: (feedback: AuthoredTeacherFeedbackItem) => void,
  ) => void;
  onFeedbackRead: (items: TeacherFeedbackItem[]) => void;
};

const FeedbackReadonlyBody = ({ item }: { item: TeacherFeedbackItem }) => (
  <>
    <p className="mt-3 whitespace-pre-wrap wrap-anywhere text-sm text-zinc-900">
      {item.message}
    </p>
    <p className="mt-2 whitespace-pre-wrap wrap-anywhere text-sm text-zinc-700">
      建议：
      {item.suggestion || "—"}
    </p>
    <p className="mt-1 break-words text-sm text-zinc-700">
      标签：
      {item.tags.length > 0
        ? item.tags.map(getFeedbackTagLabel).join("，")
        : "—"}
    </p>
    <div className="mt-1 space-y-1 text-xs text-zinc-500">
      <p>创建于：{toDisplayDate(item.createdAt)}</p>
      {item.updatedAt !== item.createdAt ? (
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
  onFeedbackRead,
}: TeacherFeedbackHistoryProps) {
  const fetchJson = usePageFetch();
  const captureVisit = useCurrentPage();
  const operationInFlight = useRef(false);
  const [isBusy, setIsBusy] = useState(false);
  const [editing, setEditing] = useState<TeacherFeedbackEditSession | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);

  // Keep the session here while the page hides the entire editor during an identity check.
  if (items === null) return null;

  const readFeedback = async () => {
    const isOriginalVisit = captureVisit();
    const isCurrent = captureRead();
    try {
      const rows = await readTeacherFeedbackForViewer(submissionId, viewerId, fetchJson);
      if (!isCurrent()) return null;
      onFeedbackRead(rows);
      return rows;
    } catch (error) {
      if (!isOriginalVisit()) return null;
      if (error instanceof BrowserFetchJsonError &&
        (error.status === 401 || error.status === 403 || error.status === 404)) {
        onAccessDenied(error.status);
      } else if (error instanceof SubmissionViewerUnavailableError) {
        onViewerUnavailable();
      }
      return null;
    }
  };

  const groupedFeedback = groupTeacherFeedbackItems(items);

  const openEditor = (item: AuthoredTeacherFeedbackItem) => {
    setSavedId(null);
    setEditing({ original: item, draft: toTeacherFeedbackEditValues(item) });
  };

  const cancelEditor = () => {
    if (!operationInFlight.current) setEditing(null);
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

  const acceptSaved = (feedback: AuthoredTeacherFeedbackItem) => {
    setEditing((current) => current?.original.id === feedback.id ? null : current);
    setSavedId(feedback.id);
  };

  const blocked = editing && (editing.review || items.some((item) =>
    item.id === editing.original.id && item.source === "TEACHER" &&
    item.version !== editing.original.version));

  const groupedSections = [
    { key: "teacher", title: "教师反馈", items: groupedFeedback.teacher },
    { key: "ai", title: "AI 辅助反馈", items: groupedFeedback.ai },
  ] as const;

  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold text-zinc-900">反馈历史</h2>
      {items.length === 0 ? (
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
                {section.items.map((item) => {
                  const canEdit = isTeacherFeedbackByViewer(item, submissionId, viewerId);
                  const session =
                    canEdit && editing?.original.id === item.id ? editing : null;

                  return (
                    <li
                      key={item.id}
                      className="min-w-0 rounded-md border border-zinc-200 bg-zinc-50 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex flex-wrap gap-2 text-xs">
                          <span className="rounded-full bg-zinc-900 px-2 py-1 font-medium text-white">
                            {getFeedbackSourceLabel(item.source)}
                          </span>
                          <span className="rounded-full bg-zinc-200 px-2 py-1 text-zinc-700">
                            {getFeedbackSeverityLabel(item.severity)}
                          </span>
                        </div>
                        {canEdit ? (
                          <button
                            type="button"
                            disabled={isBusy || !!blocked}
                            onClick={() => {
                              if (operationInFlight.current || blocked) return;
                              if (session) setEditing(null);
                              else openEditor(item);
                            }}
                            className="rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium text-zinc-700 enabled:hover:bg-white disabled:cursor-not-allowed disabled:text-zinc-400"
                          >
                            {session ? "收起修改" : "修改"}
                          </button>
                        ) : null}
                      </div>

                      <FeedbackReadonlyBody item={item} />

                      {savedId === item.id ? <p role="status" className="mt-2 text-sm text-emerald-700">反馈修改已保存。</p> : null}
                      {session && canEdit ? (
                        <TeacherFeedbackEditForm
                          session={session}
                          submissionId={submissionId}
                          viewerId={viewerId}
                          isBusy={isBusy}
                          latest={item}
                          captureVisit={captureVisit}
                          onChange={(update) =>
                            setEditing((current) => current?.original === session.original ? update(current) : current)
                          }
                          onCancel={cancelEditor}
                          onOperationStart={startOperation}
                          onOperationFinish={finishOperation}
                          onAccessDenied={onAccessDenied}
                          readFeedback={readFeedback}
                          onSaved={(feedback) => {
                            acceptSaved(feedback);
                            onFeedbackSaved(feedback);
                          }}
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

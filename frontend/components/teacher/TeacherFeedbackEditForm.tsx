"use client";

import { useContext, useState } from "react";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { BrowserFetchJsonError, isPageAccountMismatch } from "@/lib/api/browser-client";
import { isRecordVersionConflict } from "@/lib/api/record-version";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import {
  toTeacherFeedbackWriteReceipt,
  type AuthoredTeacherFeedbackItem,
  type TeacherFeedbackItem,
} from "@/lib/api/types-teacher";
import {
  buildTeacherFeedbackEditPatch,
  changeTeacherFeedbackSeverity,
  findTeacherFeedbackForReview,
  getUpdateTeacherFeedbackErrorSummary,
  planTeacherFeedbackRestart,
  type DraftReference,
  type PendingTeacherFeedbackSave,
  type TeacherFeedbackEditState,
  type TeacherFeedbackEditValues,
} from "@/lib/learning-tasks/teacher-feedback-edit";
import {
  FEEDBACK_SEVERITIES,
  getFeedbackSeverityLabel,
  type FeedbackSeverityValue,
} from "@/lib/ui/feedback-options";
import { getFeedbackTagLabel } from "@/lib/ui/feedback-tags";
import { TeacherFeedbackTagPicker } from "./TeacherFeedbackTagPicker";

export type TeacherFeedbackEditSession = TeacherFeedbackEditState & {
  error?: { status?: number; summary: string };
};

type TeacherFeedbackEditFormProps = {
  session: TeacherFeedbackEditSession;
  latest: AuthoredTeacherFeedbackItem;
  submissionId: string;
  viewerId: string;
  isBusy: boolean;
  captureVisit: () => () => boolean;
  onChange: (
    update: (current: TeacherFeedbackEditSession) => TeacherFeedbackEditSession,
  ) => void;
  onCancel: () => void;
  onOperationStart: () => boolean;
  onOperationFinish: () => void;
  readFeedback: () => Promise<TeacherFeedbackItem[] | null>;
  onSaved: (feedback: AuthoredTeacherFeedbackItem) => void;
  onSavePending: (pending: PendingTeacherFeedbackSave) => void;
  onAccessDenied: (status: 401 | 403 | 404) => void;
};

export function TeacherFeedbackEditForm({
  session,
  latest,
  submissionId,
  viewerId,
  isBusy,
  captureVisit,
  onChange,
  onCancel,
  onOperationStart,
  onOperationFinish,
  readFeedback,
  onSaved,
  onSavePending,
  onAccessDenied,
}: TeacherFeedbackEditFormProps) {
  const fetchJson = usePageFetch();
  const account = useContext(PageAccountContext);
  const [replacement, setReplacement] = useState<{
    session: TeacherFeedbackEditSession;
    isCurrent: () => boolean;
  } | null>(null);
  const { original, draft, review, reference, error } = session;
  const { severity, message, suggestion, tags } = draft;
  const payload = buildTeacherFeedbackEditPatch(original, draft);
  const blocked = !!review || original.version !== latest.version;
  const checked = planTeacherFeedbackRestart(session, latest, payload);
  // The immutable session includes both drafts and the specific row reviewed on this visit.
  if (replacement && (!checked || replacement.session !== session)) setReplacement(null);
  const referenceCard = reference ? (
    <FeedbackComparison label="上一份参考原稿" original={reference} />
  ) : null;
  const changeDraft = (changes: Partial<TeacherFeedbackEditValues>) => {
    onChange((current) => ({
      ...current, error: undefined, draft: { ...current.draft, ...changes },
    }));
  };

  const readLatest = async () => {
    if (!blocked || isBusy || !onOperationStart()) return;
    onChange((current) => ({ ...current, review: "required" }));
    try {
      const rows = await readFeedback();
      const item = rows && findTeacherFeedbackForReview(rows, submissionId, original.id, viewerId);
      onChange((current) => ({ ...current, review: item || "failed" }));
    } finally {
      onOperationFinish();
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isBusy || blocked || !payload || !account?.canWrite()) return;
    if (payload.message !== undefined && !payload.message.trim()) {
      onChange((current) => ({ ...current, error: { summary: "反馈内容不能为空。" } }));
      return;
    }
    if (!onOperationStart()) return;
    const isCurrent = captureVisit();
    const readReceipt = (value: unknown) =>
      toTeacherFeedbackWriteReceipt(value, submissionId, viewerId, payload, original);
    const uncertain = () => onChange((current) => ({
      ...current, review: "required", error: { summary: "无法确认保存结果，请核对已保存反馈。" },
    }));
    onChange((current) => ({ ...current, error: undefined }));
    try {
      const response = await fetchJson<unknown>(
        `learning-tasks/submissions/${encodeURIComponent(submissionId)}/feedback/${encodeURIComponent(original.id)}`,
        {
          method: "PATCH",
          expectedStatus: 200,
          signal: AbortSignal.timeout(30_000),
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(payload),
        },
        (value) => (resume) => {
          if (isCurrent()) onSavePending({ kind: "edit", receipt: readReceipt(value), resume });
        },
      );
      if (!isCurrent()) return;
      const receipt = readReceipt(response);
      if (receipt) onSaved(receipt);
      else uncertain();
    } catch (error) {
      if (!isCurrent() || isPageAccountMismatch(error)) return;
      if (error instanceof BrowserFetchJsonError && error.status === 401) {
        onAccessDenied(401);
      } else if (isRecordVersionConflict(error)) {
        onChange((current) => ({ ...current, review: "required" }));
      } else if (error instanceof BrowserFetchJsonError && error.status < 500) {
        const { status, data } = error;
        onChange((current) => ({
          ...current,
          review: status === 403 || status === 404 ? "required" : undefined,
          error: { status, summary: getUpdateTeacherFeedbackErrorSummary(status, data) },
        }));
      } else {
        uncertain();
      }
    } finally {
      onOperationFinish();
    }
  };

  if (review || (blocked && !isBusy)) {
    return (
      <section
        className="mt-4 min-w-0 space-y-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-zinc-900"
        aria-label="先核对已保存反馈"
      >
        <h4 className="font-medium">先核对已保存反馈</h4>
        <p role="alert">{error?.summary ?? "该条反馈已发生变化，请核对最新内容。"} 原稿已保留。</p>
        {review === "failed" ? <p>读取最新反馈失败。请重试，暂不能保存。</p> : null}
        {typeof review === "object" && !checked ? (
          <p>反馈已再次更新，请重新读取后再确认。</p>
        ) : null}
        {referenceCard}
        <FeedbackComparison
          label="本轮草稿"
          original={{ version: original.version, draft }}
          latest={checked ? latest : undefined}
        />
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void readLatest()}
            className="text-blue-700 underline disabled:text-zinc-500"
          >
            {isBusy ? "正在读取已保存反馈…" : "查看最新已保存反馈"}
          </button>
          {checked ? (
            <>
              <button type="button" disabled={isBusy} onClick={onCancel} className="underline">
                {reference && payload
                  ? "放弃本轮草稿和上一份参考原稿，采用最新反馈"
                  : "放弃原稿，采用最新反馈"}
              </button>
              <button
                type="button"
                disabled={isBusy}
                className="font-medium text-blue-700 underline"
                onClick={() => {
                  if (checked.requiresConfirmation) {
                    setReplacement({ session, isCurrent: captureVisit() });
                  } else {
                    onChange(() => checked.next);
                  }
                }}
              >
                基于最新反馈重新编辑
              </button>
            </>
          ) : null}
        </div>
        {checked && replacement ? (
          <ConfirmDialog
            title="替换上一份参考原稿？"
            description="重新编辑后，将保留本轮草稿作为参考，并替换上一份参考原稿。若仍需上一份原稿，请先取消并复制其中的内容。"
            confirmLabel="替换并重新编辑"
            destructive
            onCancel={() => setReplacement(null)}
            onConfirm={() => {
              setReplacement(null);
              if (replacement.isCurrent()) {
                onChange((current) => current === replacement.session ? checked.next : current);
              }
            }}
          />
        ) : null}
      </section>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="mt-4 rounded-md border border-zinc-200 bg-white p-3"
    >
      {referenceCard}
      <label className="block text-sm">
        <span className="mb-1 block text-zinc-700">严重级别</span>
        <select
          disabled={isBusy}
          value={severity}
          onChange={(event) =>
            changeDraft(changeTeacherFeedbackSeverity(
              draft,
              event.target.value as FeedbackSeverityValue,
            ))
          }
          className="w-full rounded-md border border-zinc-300 px-3 py-2"
        >
          {FEEDBACK_SEVERITIES.map((option) => (
            <option key={option} value={option}>
              {getFeedbackSeverityLabel(option)}
            </option>
          ))}
        </select>
      </label>
      {severity === "INFO" && original.tags.length > 0 ? (
        <p className="mt-1 text-sm text-amber-900">保存后将清空原有问题标签。</p>
      ) : null}

      <label className="mt-3 block text-sm">
        <span className="mb-1 block text-zinc-700">反馈内容</span>
        <textarea
          disabled={isBusy}
          value={message}
          onChange={(event) => changeDraft({ message: event.target.value })}
          rows={4}
          className="w-full rounded-md border border-zinc-300 px-3 py-2"
          placeholder="请输入本次批阅反馈"
        />
      </label>

      <label className="mt-3 block text-sm">
        <span className="mb-1 block text-zinc-700">建议（可选）</span>
        <textarea
          disabled={isBusy}
          value={suggestion}
          onChange={(event) => changeDraft({ suggestion: event.target.value })}
          rows={3}
          className="w-full rounded-md border border-zinc-300 px-3 py-2"
          placeholder="可选：给学生的改进建议"
        />
      </label>

      {severity !== "INFO" ? (
        <TeacherFeedbackTagPicker
          tags={tags}
          disabled={isBusy}
          onChange={(tags) => changeDraft({ tags })}
        />
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={isBusy || !payload}
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
        >
          {isBusy ? "保存中..." : "保存修改"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={isBusy}
          className="rounded-md border border-zinc-300 px-4 py-2 text-sm font-medium text-zinc-700 disabled:cursor-not-allowed disabled:text-zinc-400"
        >
          取消
        </button>
        {!payload ? (
          <span className="text-xs text-zinc-500">内容未变化</span>
        ) : null}
      </div>

      {error ? (
        <div className="mt-4">
          <ErrorState status={error.status} title="保存反馈修改失败" description={error.summary} />
        </div>
      ) : null}
    </form>
  );
}

function FeedbackComparison({
  label,
  original,
  latest,
}: {
  label: string;
  original: DraftReference;
  latest?: AuthoredTeacherFeedbackItem;
}) {
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const versions = [
    { key: "draft", title: `${label}（起点版本 ${original.version}）`, value: original.draft },
    ...(latest ? [{ key: "latest", title: `最新已保存反馈（版本 ${latest.version}）`, value: latest }] : []),
  ];

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus(`已复制${label}。`);
    } catch {
      setCopyStatus("无法访问剪贴板，可选中文本后复制。");
    }
  };

  return (
    <>
      <div className={latest ? "grid gap-3 md:grid-cols-2" : "mb-4"}>
        {versions.map(({ key, title, value: { severity, tags, message, suggestion } }) => (
          <section
            key={key}
            aria-label={title}
            className="min-w-0 rounded border border-zinc-200 bg-white p-3"
          >
            <h5 className="font-medium">{title}</h5>
            <p className="mt-2">严重级别：{getFeedbackSeverityLabel(severity)}</p>
            <p className="break-words">
              问题标签：{tags.length ? tags.map(getFeedbackTagLabel).join("，") : "无"}
            </p>
            {[
              { label: "正文", text: message },
              { label: "建议", text: suggestion },
            ].map(({ label, text }) => (
              <div key={label} className="mt-2">
                <div className="flex items-center justify-between gap-2">
                  <p>{label}</p>
                  {text != null ? (
                    <button
                      type="button"
                      onClick={() => void copy(text, label)}
                      className="text-blue-700 underline"
                    >
                      复制{label}
                    </button>
                  ) : null}
                </div>
                {text ? (
                  <pre className="whitespace-pre-wrap wrap-anywhere font-sans">{text}</pre>
                ) : (
                  <p className="text-zinc-500">
                    {text == null ? "无建议" : "空文本"}
                  </p>
                )}
              </div>
            ))}
          </section>
        ))}
      </div>
      {copyStatus ? <p role="status">{copyStatus}</p> : null}
    </>
  );
}

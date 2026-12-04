"use client";

import { useCallback, useRef, useState, useTransition } from "react";
import type { FormEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { SubmissionContent } from "@/components/submissions/SubmissionContent";
import { SubmissionAiReview, type SubmissionAiReviewHandle } from "@/components/submissions/SubmissionAiReview";
import { SubmissionFeedbackHistory } from "@/components/student/SubmissionFeedbackHistory";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import type {
  SubmissionDetailResponse,
  UpdateSubmissionRequest,
} from "@/lib/api/types-student";
import {
  readSubmissionDetailForViewer,
  readSubmissionEditReceipt,
  SubmissionViewerUnavailableError,
  type SubmissionWithFeedback,
} from "@/lib/learning-tasks/read-submission-with-feedback";
import {
  acceptSubmissionEditingRead,
  acceptSubmissionEditingSnapshot,
  canEditSubmission,
  captureSubmissionEditBaseline,
  countCodePoints,
  getSubmissionRevisionError,
  getSubmissionTextError,
  isDraftRevisionCurrent,
  isSubmissionReviewStarted,
  isSubmissionReviewStartedError,
  planSubmissionEdit,
  selectSubmissionDisplayDetail,
  type SubmissionEditBaseline,
  type SubmissionEditingReadState,
} from "@/lib/learning-tasks/text-submission";
import { SUBMISSION_LANGUAGE_OPTIONS } from "@/lib/learning-tasks/submission-language";
import { paths } from "@/lib/routes/paths";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { toDisplayDate, toDisplayLateDuration, toDisplayText } from "@/lib/ui/format";

type Draft = UpdateSubmissionRequest["content"] & {
  baseline: SubmissionEditBaseline;
};

export type EditSubmissionContext = SubmissionWithFeedback & {
  viewerId: string;
};

type SubmissionEditorProps = {
  submissionId: string;
  context: EditSubmissionContext | null;
  overview: ReactNode;
  loadError: ReactNode;
};

export function EditSubmissionForm({
  submissionId,
  context,
  overview,
  loadError,
}: SubmissionEditorProps) {
  const layout = usePageLayoutAccount();
  const layoutSuspended = layout?.suspended === true;
  const mismatched =
    !!layout && !layoutSuspended && !!context && layout.accountId !== context.viewerId;
  const verified = layoutSuspended || mismatched ? null : context;
  const identity = verified
    ? JSON.stringify([verified.viewerId, verified.detail.id])
    : null;
  const [lastConfirmedIdentity, setLastConfirmedIdentity] = useState(identity);
  if (mismatched && lastConfirmedIdentity !== null) {
    setLastConfirmedIdentity(null);
  } else if (identity !== null && identity !== lastConfirmedIdentity) {
    setLastConfirmedIdentity(identity);
  }
  if (mismatched) return <ErrorState status={403} />;

  const editorKey = identity ?? lastConfirmedIdentity;
  const error = layoutSuspended ? (
    <ErrorState status={500} title="当前账号身份无法确认" />
  ) : loadError;
  return (
    <section className="min-w-0 space-y-4">
      {editorKey === null ? (
        <>
          {error}
          <RefreshButton label="重试加载提交详情" />
        </>
      ) : (
        <SubmissionEditorSession
          key={editorKey}
          submissionId={submissionId}
          context={verified}
          overview={overview}
          loadError={error}
        />
      )}
    </section>
  );
}

function SubmissionEditorSession(props: SubmissionEditorProps) {
  const [accessDenied, setAccessDenied] = useState<401 | 403 | null>(null);
  if (accessDenied !== null) {
    return (
      <>
        <ErrorState
          status={accessDenied}
          description={accessDenied === 403 ? "无权限查看该提交。" : undefined}
        />
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="text-sm text-blue-700 underline"
        >
          重新打开提交详情
        </button>
      </>
    );
  }
  return <SubmissionEditor {...props} onAccessDenied={setAccessDenied} />;
}

function SubmissionEditor({
  submissionId,
  context,
  overview,
  loadError,
  onAccessDenied,
}: SubmissionEditorProps & {
  onAccessDenied: (status: 401 | 403) => void;
}) {
  const router = useRouter();
  const captureCurrentPage = useCurrentPage();
  const fetchJson = usePageFetch();
  const aiReview = useRef<SubmissionAiReviewHandle>(null);
  const [viewerId] = useState(() => context?.viewerId ?? "");
  const [{ snapshot, saved }, setEditingRead] =
    useState<SubmissionEditingReadState>(() => ({ snapshot: context, saved: null }));
  const [unavailable, setUnavailable] = useState<number | "viewer" | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [checked, setChecked] = useState<SubmissionDetailResponse | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewLocked, setReviewLocked] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const inFlight = useRef(false);
  const readSequence = useRef(0);
  const draftAttemptNo = draft?.baseline.attemptNo;
  const acceptRead = useCallback(
    (result: SubmissionDetailResponse, sequence: number) => {
      if (result.id !== submissionId) return;
      const latestSequence = readSequence.current;
      setEditingRead((previous) => ({
        ...previous,
        saved: acceptSubmissionEditingRead(
          previous.saved,
          result,
          sequence,
          latestSequence,
        ),
      }));
    },
    [submissionId],
  );
  const beginDetailRead = useCallback(() => {
    if (inFlight.current) return null;
    const sequence = readSequence.current;
    const isOriginalPage = captureCurrentPage();
    return () => isOriginalPage() && sequence === readSequence.current;
  }, [captureCurrentPage]);
  const acceptSnapshot = useCallback((result: SubmissionWithFeedback) => {
    setEditingRead((previous) =>
      acceptSubmissionEditingSnapshot(previous, result),
    );
    setUnavailable(null);
  }, []);
  const suspendOnAttemptMismatch = useCallback(() => {
    setBlocked(true);
    setChecked(null);
  }, []);
  const suspendRead = useCallback((status?: number) => {
    setUnavailable(status ?? 500);
    if (status === 401) router.replace(paths.home);
  }, [router]);
  const refreshPage = () => {
    if (refreshing) return;
    const sequence = readSequence.current;
    const isOriginalPage = captureCurrentPage();
    aiReview.current?.beginPageRecovery(
      () => isOriginalPage() && sequence === readSequence.current,
    );
    startTransition(() => router.refresh());
  };
  const detail = context && unavailable === null ? snapshot?.detail ?? null : null;
  const current = detail && selectSubmissionDisplayDetail(detail, saved);
  const observedReview =
    (detail !== null && isSubmissionReviewStarted(detail)) ||
    (saved !== null && isSubmissionReviewStarted(saved));
  if (observedReview && !reviewLocked) setReviewLocked(true);
  const isReviewLocked = reviewLocked || observedReview;
  const canEdit =
    current !== null && !isReviewLocked && canEditSubmission(current);
  const startBaseline =
    current && !isReviewLocked
      ? captureSubmissionEditBaseline(current, blocked)
      : null;
  const revisionChanged =
    current !== null &&
    draft !== null &&
    !isDraftRevisionCurrent(
      draft.baseline.expectedRevision,
      current.contentRevision,
    );
  const attemptChanged =
    current !== null &&
    draftAttemptNo !== undefined &&
    current.attemptNo !== draftAttemptNo;
  const recovering = blocked || revisionChanged || attemptChanged;
  const request = draft && planSubmissionEdit(draft.baseline, draft);
  const checkedBaseline = checked && captureSubmissionEditBaseline(checked);
  const canConfirmCurrent =
    recovering &&
    draft !== null &&
    checkedBaseline !== null &&
    canEdit &&
    !attemptChanged &&
    checkedBaseline.attemptNo === draft.baseline.attemptNo &&
    checkedBaseline.expectedRevision === current?.contentRevision;
  const customLanguages = draft
    ? [...new Set([draft.baseline.content.language, draft.language])].filter(
        (language) =>
          !SUBMISSION_LANGUAGE_OPTIONS.some(
            (option) => option.value === language,
          ),
      )
    : [];
  const path = `learning-tasks/submissions/${encodeURIComponent(submissionId)}`;

  const startEdit = () => {
    if (!startBaseline || busy || refreshing || inFlight.current)
      return;
    ++readSequence.current;
    setDraft({ baseline: startBaseline, ...startBaseline.content });
    setBlocked(false);
    setChecked(null);
    setMessage(null);
  };
  const checkCurrent = async () => {
    if (!current || !recovering || busy || refreshing || inFlight.current) {
      return;
    }
    inFlight.current = true;
    const sequence = ++readSequence.current;
    const isOriginalPage = captureCurrentPage();
    const isCurrent = () => isOriginalPage() && sequence === readSequence.current;
    setBusy(true);
    setBlocked(true);
    setChecked(null);
    try {
      const result = await readSubmissionDetailForViewer(
        submissionId,
        { id: viewerId, role: "STUDENT" },
        fetchJson,
        { expectedAttemptNo: draftAttemptNo },
      );
      if (!isCurrent()) return;
      acceptRead(result, sequence);
      setChecked(result);
      if (!draft) setBlocked(false);
      setMessage(
        draft
          ? "已读取最新已保存作品。下方展示已保存作品，上方未保存的修改仍保留，尚未保存。请核对后再决定是否继续修改。"
          : "已读取最新已保存作品，下方展示当前已保存作品；修改资格与可用操作以当前页面为准。",
      );
      refreshPage();
    } catch (error) {
      if (!isCurrent()) return;
      if (
        error instanceof BrowserFetchJsonError &&
        (error.status === 401 || error.status === 403)
      ) {
        onAccessDenied(error.status);
        return;
      }
      if (error instanceof SubmissionViewerUnavailableError) {
        setUnavailable("viewer");
        return;
      }
      setChecked(null);
      setMessage(
        draft
          ? "最新已保存作品读取未完成，未保存的修改仍保留。请重试“查看最新已保存作品”，暂不能继续保存。"
          : "最新已保存作品读取未完成，请重试“查看最新已保存作品”，暂不能开始修改。",
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const confirmCurrent = () => {
    if (
      !canConfirmCurrent ||
      !draft ||
      !checkedBaseline ||
      busy ||
      refreshing ||
      inFlight.current
    )
      return;
    setDraft({ ...draft, baseline: checkedBaseline });
    setBlocked(false);
    setChecked(null);
    setMessage(
      "已核对已保存作品，未保存的修改仍保留。请继续修改，完成后再点击“保存本次修改”。",
    );
  };
  const cancelEdit = () => {
    if (busy || refreshing || inFlight.current) return;
    ++readSequence.current;
    if (revisionChanged || attemptChanged) setBlocked(true);
    setDraft(null);
    setMessage(null);
    setChecked(null);
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !request ||
      busy ||
      refreshing ||
      inFlight.current ||
      recovering ||
      draftAttemptNo === undefined ||
      !canEdit
    )
      return;
    const textError = getSubmissionTextError(
      request.content.codeText,
      request.content.submissionNote,
    );
    if (textError) {
      setMessage(textError);
      return;
    }
    inFlight.current = true;
    // A detail read begun before this save cannot clear its refusal.
    const sequence = ++readSequence.current;
    setBusy(true);
    setMessage(null);
    setChecked(null);
    try {
      const result = readSubmissionEditReceipt(
        await fetchJson<unknown>(path, {
          method: "PATCH",
          signal: AbortSignal.timeout(30_000),
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(request),
        }),
        submissionId,
        request.expectedRevision,
        draftAttemptNo,
      );
      if (!result) {
        setBlocked(true);
        setMessage(
          "保存响应不完整，结果待核对。未保存的修改已保留，请先查看最新已保存作品，避免重复保存。",
        );
        return;
      }
      setEditingRead((previous) => ({ ...previous, saved: result }));
      setDraft(null);
      setMessage("本次提交已修改；提交编号和尝试次数保持不变。");
      refreshPage();
    } catch (error) {
      if (error instanceof BrowserFetchJsonError && error.status < 500) {
        setBlocked(error.status === 409 || error.status === 403);
        if (error.status === 403 && current) {
          acceptRead(
            {
              ...current,
              editing: {
                canEdit: false,
                reason: null,
                message: "当前无修改资格或已超过截止时间。",
              },
            },
            sequence,
          );
        }
        if (error.status === 409 && isSubmissionReviewStartedError(error.data)) {
          setReviewLocked(true);
        }
        setMessage(
          error.status === 409
            ? getSubmissionRevisionError(error.data)
            : error.status === 403
              ? "当前无修改资格或已超过截止时间。未保存的修改已保留，请查看最新已保存作品。"
              : "修改未保存，请检查内容并核对当前详情。未保存的修改已保留。",
        );
      } else {
        setBlocked(true);
        setMessage(
          "网络中断、超时或服务异常，保存结果待核对。未保存的修改已保留，请先查看最新已保存作品，避免重复保存。",
        );
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const visibleContent = current && (
    <>
      <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
        <h2 className="text-base font-semibold text-zinc-900">修改本次提交</h2>
        <p>
          进入评阅前，可在参与资格与截止规则允许时修改同一份作品；教师仅查看不会锁定作品。
        </p>
        {!draft ? (
          <button
            type="button"
            onClick={startEdit}
            disabled={!startBaseline || busy || refreshing}
            className="rounded-md bg-zinc-900 px-4 py-2 text-white disabled:bg-zinc-400"
          >
            修改本次提交
          </button>
        ) : (
          <form onSubmit={save} className="space-y-3">
            <fieldset
              disabled={busy || refreshing}
              className="min-w-0 space-y-3"
            >
              <label className="block">
                编程语言
                <select
                  required
                  disabled={!canEdit}
                  value={draft.language}
                  onChange={(event) =>
                    setDraft({ ...draft, language: event.target.value })
                  }
                  className="mt-1 w-full rounded-md border border-zinc-300 px-3 py-2"
                >
                  {SUBMISSION_LANGUAGE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                  {customLanguages.map((language) => (
                    <option key={language} value={language}>
                      原语言值：{language}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                代码内容
                <textarea
                  required
                  readOnly={!canEdit}
                  rows={10}
                  value={draft.codeText}
                  onChange={(event) =>
                    setDraft({ ...draft, codeText: event.target.value })
                  }
                  className="mt-1 w-full rounded-md border border-zinc-300 px-3 py-2 font-mono"
                />
              </label>
              <label className="block">
                提交说明（可选）
                <textarea
                  readOnly={!canEdit}
                  rows={5}
                  value={draft.submissionNote}
                  onChange={(event) =>
                    setDraft({ ...draft, submissionNote: event.target.value })
                  }
                  className="mt-1 w-full rounded-md border border-zinc-300 px-3 py-2"
                />
              </label>
              <p className="text-xs text-zinc-500">
                说明 {countCodePoints(draft.submissionNote)} / 20,000 个 Unicode
                码点；代码与说明按原文保存。
              </p>
              <div className="flex flex-wrap gap-3">
                {canEdit ? (
                  <button
                    type="submit"
                    disabled={!request || recovering || busy || refreshing}
                    className="rounded-md bg-zinc-900 px-4 py-2 text-white disabled:bg-zinc-400"
                  >
                    {busy ? "保存中…" : "保存本次修改"}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={cancelEdit}
                  className="text-zinc-700 underline"
                >
                  取消修改
                </button>
              </div>
            </fieldset>
          </form>
        )}
        {!canEdit ? (
          <p className="whitespace-pre-wrap break-words">
            {isReviewLocked
              ? "本次提交已进入评阅，不能再修改作品。"
              : (current.editing.message ??
                "当前修改资格不可用，请核对已保存作品或联系任课教师。")}
            {draft ? "当前输入仍保留，可复制或取消修改。" : ""}
          </p>
        ) : null}
        {recovering ? (
          <div className="space-y-3 rounded-md border border-amber-200 bg-amber-50 p-3">
            <h3 className="font-medium text-amber-900">先核对已保存作品</h3>
            <p className="text-amber-900">
              {revisionChanged
                ? "已保存作品的版本已变化。当前输入仍基于开始修改时的版本，未保存的修改已保留；请核对后明确继续。"
                : draft
                  ? "当前修改需要先核对最新已保存作品，确认当前版本与修改资格后再继续。"
                  : "请先查看最新已保存作品，核对当前版本与修改资格后再开始修改。"}
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={busy || refreshing}
                onClick={() => void checkCurrent()}
                className="text-blue-700 underline disabled:text-zinc-500"
              >
                查看最新已保存作品
              </button>
              {canConfirmCurrent ? (
                <button
                  type="button"
                  disabled={busy || refreshing}
                  onClick={confirmCurrent}
                  className="text-blue-700 underline disabled:text-zinc-500"
                >
                  已核对，继续修改
                </button>
              ) : null}
            </div>
            {draft &&
            checked &&
            checked.contentRevision !== current.contentRevision ? (
              <p className="text-amber-900">
                已核对的版本已不是当前版本，请重新查看最新已保存作品。
              </p>
            ) : null}
          </div>
        ) : null}
        {message ? (
          <p role="status" className="whitespace-pre-wrap break-words">
            {message}
          </p>
        ) : null}
        {current.lastEditedAt ? (
          <p>
            最近修改：{toDisplayDate(current.lastEditedAt)}（
            {current.lastEditIsLate === true
              ? "本次修改已超过截止时间"
              : current.lastEditIsLate === false
                ? "本次修改未超时"
                : "修改迟交信息未知"}
            ）
          </p>
        ) : null}
      </section>
      <SubmissionContent detail={current} />
    </>
  );

  return (
    <>
      {current ? (
        <>
          {overview}
          <SubmissionOverview detail={current} />
        </>
      ) : (
        <>
          {context === null ? loadError : unavailable === "viewer" ? (
            <ErrorState status={503} title="当前账号身份无法确认" />
          ) : (
            <ErrorState status={unavailable ?? 500} title="提交详情加载失败" />
          )}
          {unavailable !== 403 ? (
            <button
              type="button"
              disabled={refreshing}
              onClick={refreshPage}
              className="text-sm text-blue-700 underline disabled:text-zinc-500"
            >
              重试加载提交详情
            </button>
          ) : null}
        </>
      )}
      {visibleContent}
      <SubmissionAiReview
        ref={aiReview}
        submissionId={submissionId}
        contentRevision={current?.contentRevision}
        expectedAttemptNo={draftAttemptNo}
        status={snapshot?.detail.aiFeedbackStatus}
        review={snapshot?.detail.aiReview}
        hasUnsavedChanges={Boolean(request)}
        autoRefresh
        suspended={!current}
        viewer={{ id: viewerId, role: "STUDENT" }}
        pageResult={context}
        pageRecoveryPending={refreshing}
        beginDetailRead={beginDetailRead}
        onReadAccepted={acceptSnapshot}
        onAttemptMismatch={suspendOnAttemptMismatch}
        onReadUnavailable={suspendRead}
      />
      {current && snapshot ? (
        <SubmissionFeedbackHistory items={snapshot.feedback.items} />
      ) : null}
    </>
  );
}

function SubmissionOverview({ detail }: { detail: SubmissionDetailResponse }) {
  const lateDurationText = detail.isLate ? toDisplayLateDuration(detail.lateBySeconds) : undefined;
  return (
    <section className="break-words rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
      <div className="grid gap-2 md:grid-cols-2">
        <p>任务标题：{toDisplayText(detail.taskTitle)}</p>
        <p>语言：<span className="whitespace-pre-wrap">{detail.language}</span></p>
        <p>首次提交时间：{toDisplayDate(detail.submittedAt)}</p>
        <p>
          最近修改时间：
          {detail.lastEditedAt
            ? toDisplayDate(detail.lastEditedAt)
            : detail.lastEditedAt === null
              ? "尚未修改"
              : "未知"}
        </p>
        <p>尝试次数：{detail.attemptNo}</p>
        <p>
          首次提交是否迟交：{toDisplayText(detail.isLate)}
          {lateDurationText ? `（${lateDurationText}）` : ""}
        </p>
        {detail.lastEditedAt ? (
          <p>
            本次修改是否迟交：
            {detail.lastEditIsLate === true
              ? "是"
              : detail.lastEditIsLate === false
                ? "否"
                : "未知"}
          </p>
        ) : null}
        <p>
          {detail.reviewStartedAt || detail.editing.reason === "REVIEW_STARTED"
            ? "已进入评阅，不能修改作品。"
            : (detail.editing.message ??
              (detail.editing.canEdit
                ? "尚未进入评阅；修改资格以保存时校验为准。"
                : "当前修改资格暂不可用，请刷新核对。"))}
        </p>
      </div>
    </section>
  );
}

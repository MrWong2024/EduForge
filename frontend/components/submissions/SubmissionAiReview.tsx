"use client";
import {
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { BrowserFetchJsonError, isPageAccountMismatch } from "@/lib/api/browser-client";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import type { SubmissionDetailResponse } from "@/lib/api/types-student";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import {
  readSubmissionForViewer,
  SubmissionViewerUnavailableError,
  type SubmissionViewer,
  type SubmissionWithFeedback,
} from "@/lib/learning-tasks/read-submission-with-feedback";
import {
  getAiRequestError,
  requestSubmissionAiFeedback,
  SubmissionAiOperations,
  type SubmissionAiReadResult,
} from "@/lib/learning-tasks/submission-ai-operations";
import { RequestAiFeedbackButton } from "@/components/student/RequestAiFeedbackButton";
import { SubmissionAutoRefresh } from "@/components/student/SubmissionAutoRefresh";
import {
  displayAiUsage,
  getAutoRefreshPhase,
  type AiReview,
} from "@/lib/learning-tasks/ai-review";
import { getAiStatusHint, getAiStatusLabel } from "@/lib/ui/status";
import { toDisplayDate } from "@/lib/ui/format";

export type SubmissionAiReviewHandle = {
  beginPageRecovery(isCurrent?: () => boolean): void;
  capturePageRead(): () => boolean;
  beginEditorOperation(): boolean;
  acceptEditorDetail(detail: SubmissionDetailResponse): boolean;
};

const incompleteDetailMessage =
  "详情返回信息不完整或与已确认申请不一致，申请入口保持关闭。请再次显式刷新核对。";

type Props = {
  ref?: Ref<SubmissionAiReviewHandle>;
  submissionId: string;
  status?: string;
  review?: AiReview;
  autoRefresh: boolean;
  contentRevision?: number;
  hasUnsavedChanges?: boolean;
  editorBusy?: boolean;
  requestBlocked?: boolean;
  onReviewChange?: (state: "pending" | "locked" | "checked") => void;
  suspended?: boolean;
  viewer: SubmissionViewer;
  pageResult: SubmissionWithFeedback | null;
  pageRecoveryPending: boolean;
  beginDetailRead?: () => (() => boolean) | null;
  onReadAccepted: (result: SubmissionWithFeedback) => void;
  onReadUnavailable: (status?: number) => void;
};
export function SubmissionAiReview(props: Props) {
  return <SubmissionAiReviewPanel key={props.submissionId} {...props} />;
}
function SubmissionAiReviewPanel({
  ref,
  submissionId,
  status,
  review: initialReview,
  autoRefresh,
  contentRevision,
  hasUnsavedChanges = false,
  editorBusy = false,
  requestBlocked = false,
  onReviewChange,
  suspended = false,
  viewer: { id: viewerId, role },
  pageResult,
  pageRecoveryPending,
  beginDetailRead,
  onReadAccepted,
  onReadUnavailable,
}: Props) {
  const fetchJson = usePageFetch();
  const account = useContext(PageAccountContext);
  const capturePage = useCurrentPage();
  const [operations] = useState(
    () =>
      new SubmissionAiOperations(
        submissionId,
        status,
        initialReview,
        contentRevision,
        pageResult?.detail,
      ),
  );
  const [view, setView] = useState(() => operations.view);
  const [requiresReopen, setRequiresReopen] = useState(false);
  const [error, setError] = useState<{
    status?: number;
    message: string;
  } | null>(null);
  const [draftConfirmation, setDraftConfirmation] = useState<{
    revision: number;
    isCurrent: () => boolean;
  } | null>(null);
  const activeAbort = useRef<AbortController | null>(null);
  const resumeRequest = useRef<(() => boolean) | null>(null);
  const suspendedRef = useRef(suspended);
  useImperativeHandle(
    ref,
    () => ({
      beginEditorOperation() {
        if (operations.view.busy === "request") return false;
        if (operations.view.busy === "read") {
          operations.cancelPending();
          activeAbort.current?.abort();
          setView(operations.view);
        }
        return true;
      },
      acceptEditorDetail(detail) {
        if (!operations.acceptEditorDetail(detail)) return false;
        setView(operations.view);
        return true;
      },
      beginPageRecovery(isCurrent) {
        if (operations.view.busy === "read") {
          operations.cancelPending();
          activeAbort.current?.abort();
          setView(operations.view);
        }
        operations.beginPageRecovery(isCurrent);
      },
      capturePageRead() {
        const sequence = operations.capturePageRecovery();
        return () => operations.isPageReadCurrent(sequence);
      },
    }),
    [operations],
  );
  const publishReadResult = useCallback(
    (result: SubmissionWithFeedback, accepted: SubmissionAiReadResult) => {
      if (accepted === null) return;
      setView(operations.view);
      if (accepted === true) {
        setError(null);
        onReadAccepted(result);
      } else {
        setError({ message: incompleteDetailMessage });
      }
    },
    [onReadAccepted, operations],
  );
  const lastPageResult = useRef(pageResult);
  useLayoutEffect(() => {
    if (pageRecoveryPending) return;
    const result = lastPageResult.current === pageResult ? null : pageResult;
    lastPageResult.current = pageResult;
    // A settled refresh consumes its checkpoint even when two failures both
    // render a null page result.
    if (result && suspendedRef.current && !suspended && !editorBusy && role === "STUDENT")
      operations.beginPageRecovery();
    const accepted = operations.finishPageRecovery(result?.detail ?? null);
    if (result) publishReadResult(result, accepted);
  }, [
    operations,
    pageResult,
    pageRecoveryPending,
    publishReadResult,
    role,
    suspended,
    editorBusy,
  ]);
  useLayoutEffect(() => {
    suspendedRef.current = suspended;
  }, [suspended]);
  useEffect(
    () => () => {
      operations.cancelPending();
      activeAbort.current?.abort();
    },
    [operations],
  );

  const readDetail = useCallback(
    async (explicit: boolean) => {
      if (suspendedRef.current) return;
      const operation = operations.beginRead(explicit);
      if (!operation) return;
      const isCurrent = beginDetailRead ? beginDetailRead() : () => true;
      if (!isCurrent) {
        operations.cancelPending();
        return;
      }
      const abort = new AbortController();
      activeAbort.current = abort;
      const mayApply = () => {
        if (abort.signal.aborted) return false;
        if (isCurrent() && !suspendedRef.current) return true;
        operations.cancelPending();
        setView(operations.view);
        return false;
      };
      setView(operations.view);
      setError(null);
      try {
        const result = await readSubmissionForViewer(
          submissionId,
          { id: viewerId, role },
          fetchJson,
          AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
        );
        if (!mayApply()) return;
        const accepted = operations.finishRead(operation, result.detail, resumeRequest.current ?? undefined);
        if (explicit && accepted && !operations.view.needsConfirmation) {
          resumeRequest.current = null;
          onReviewChange?.("checked");
        }
        publishReadResult(result, accepted);
      } catch (error) {
        if (!mayApply()) return;
        if (operations.finishRead(operation) === null) return;
        setView(operations.view);
        const cause = error instanceof SubmissionViewerUnavailableError ? error.cause : error;
        onReadUnavailable(cause instanceof BrowserFetchJsonError ? cause.status : undefined);
      } finally {
        if (activeAbort.current === abort) activeAbort.current = null;
      }
    },
    [
      beginDetailRead,
      fetchJson,
      onReadUnavailable,
      onReviewChange,
      operations,
      publishReadResult,
      role,
      submissionId,
      viewerId,
    ],
  );
  const autoRead = useCallback(() => readDetail(false), [readDetail]);
  const submitRequest = async (expectedRevision: number) => {
    if (
      suspendedRef.current || !account?.canWrite() ||
      editorBusy || requestBlocked ||
      expectedRevision !== contentRevision ||
      !operations.planRequest(expectedRevision, false)
    ) {
      return;
    }
    const operation = operations.beginRequest();
    if (!operation) return;
    onReviewChange?.("pending");
    const abort = new AbortController();
    activeAbort.current = abort;
    setView(operations.view);
    setError(null);
    try {
      const receipt = await requestSubmissionAiFeedback(
        fetchJson,
        submissionId,
        expectedRevision,
        AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
        (resume) => { resumeRequest.current = resume; },
      );
      const confirmed = operations.finishRequest(operation, receipt);
      if (confirmed === null) return;
      setView(operations.view);
      if (!confirmed) {
        setError({
          message:
            "申请响应信息不完整，结果尚未确认。请显式刷新详情核对，避免重复申请。",
        });
        return;
      }
      onReviewChange?.("locked");
      if (autoRefresh) await readDetail(false);
    } catch (error) {
      if (operations.finishRequest(operation) === null || isPageAccountMismatch(error)) return;
      if (error instanceof BrowserFetchJsonError && error.status === 401) {
        onReadUnavailable(401);
        return;
      }
      if (resumeRequest.current) onReadUnavailable(503);
      else if (account.hasPendingWrite?.()) setRequiresReopen(true);
      setView(operations.view);
      setError({
        status:
          error instanceof BrowserFetchJsonError ? error.status : undefined,
        message: getAiRequestError(error),
      });
    } finally {
      if (activeAbort.current === abort) activeAbort.current = null;
    }
  };

  const canRequestDisplayedRevision =
    !suspended && !editorBusy && !requestBlocked &&
    view.canRequest &&
    view.displayedRevision === contentRevision;
  if (draftConfirmation && (!hasUnsavedChanges || !canRequestDisplayedRevision ||
    draftConfirmation.revision !== contentRevision)) {
    setDraftConfirmation(null);
  }

  const handleRequest = async () => {
    if (!canRequestDisplayedRevision || suspendedRef.current || !account?.canWrite()) return;
    const plan = operations.planRequest(contentRevision, hasUnsavedChanges);
    if (!plan) return;
    if (plan.needsDraftConfirmation) {
      setDraftConfirmation({ revision: plan.expectedRevision, isCurrent: capturePage() });
      return;
    }
    await submitRequest(plan.expectedRevision);
  };

  if (suspended || requiresReopen) return null;

  const { status: currentStatus, review } = view;
  const receiptOnly = view.confirmedJob && !review;
  const refreshEnabled =
    !editorBusy && view.busy === null && !view.needsConfirmation;
  const polling =
    autoRefresh &&
    refreshEnabled &&
    getAutoRefreshPhase(view.status, review) !== null;
  const requestHint = view.needsConfirmation
    ? "结果需核对：只有此后手动发起并成功完成的详情读取，才能重新判断申请资格。"
    : null;
  const statusHint =
    currentStatus === "FAILED"
      ? review?.retryScheduled === true
        ? "本次处理失败，已安排自动重试；计划重试不保证已经开始或必然成功。"
        : review?.retryScheduled === false
          ? "本次处理失败，当前未安排自动重试。请刷新核对结果，不能重新创建同一提交的 AI 任务。"
          : "本次处理失败，重试安排信息暂不可用，请刷新核对。"
      : getAiStatusHint(currentStatus);
  return (
    <section className="min-w-0 space-y-3 rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-zinc-900">AI 辅助反馈</h2>
        <button
          type="button"
          disabled={editorBusy || view.busy !== null}
          onClick={() => void readDetail(true)}
          className="text-sm text-blue-700 underline disabled:cursor-not-allowed disabled:text-zinc-500"
        >
          {view.busy === "read" ? "刷新中…" : "刷新详情"}
        </button>
      </div>
      <p>{receiptOnly ? "回执状态" : view.needsConfirmation ? "上次读取状态" : "处理状态"}：{getAiStatusLabel(currentStatus)}</p>
      {receiptOnly ? (
        <p role="status">已确认该作品有 AI 处理任务。请刷新详情查看完整状态和反馈。</p>
      ) : !view.needsConfirmation ? <p>{statusHint}</p> : null}
      {view.canConfirmRevision && view.contentRevision === contentRevision &&
        !editorBusy && !requestBlocked ? (
        <div
          className="space-y-2 rounded-md bg-amber-50 p-3 text-amber-900"
          role="status"
        >
          <p>
            作品内容已更新。请查看当前已保存的作品，确认后可另行申请 AI 辅助反馈。
          </p>
          <button
            type="button"
            onClick={() => {
              if (operations.confirmDisplayedRevision(contentRevision))
                setView(operations.view);
            }}
            className="text-blue-700 underline disabled:text-zinc-500"
          >
            确认已查看当前作品
          </button>
        </div>
      ) : null}
      {review?.failure ? (
        <p
          role="status"
          className="whitespace-pre-wrap break-words rounded-md bg-amber-50 p-3 text-amber-900"
        >
          {review.failure.message}
        </p>
      ) : null}
      {review?.retryScheduled === true && currentStatus === "FAILED" ? (
        <p>
          计划重试时间：
          {review.nextRetryAt ? toDisplayDate(review.nextRetryAt) : "未知"}
        </p>
      ) : null}
      {!review && !receiptOnly ? (
        <p>AI 摘要信息暂不可用，申请入口已关闭，请刷新详情核对。</p>
      ) : review && !review.canRequest && !view.confirmedJob ? (
        <p>
          {review.requestBlockReason ?? "当前申请资格暂不可用，请刷新核对。"}
        </p>
      ) : null}
      {currentStatus !== "DEAD" ? (
        <RequestAiFeedbackButton
          disabled={!canRequestDisplayedRevision}
          isSubmitting={view.busy === "request"}
          onRequest={handleRequest}
        />
      ) : null}
      {draftConfirmation ? (
        <ConfirmDialog
          title="使用已保存作品申请 AI 反馈"
          description="AI 将评阅当前已保存的版本。这些修改尚未保存，开始评阅后可能无法再保存。"
          confirmLabel="按已保存版本继续申请"
          onCancel={() => setDraftConfirmation(null)}
          onConfirm={() => {
            setDraftConfirmation(null);
            if (draftConfirmation.isCurrent()) void submitRequest(draftConfirmation.revision);
          }}
        />
      ) : null}
      {error ? (
        <ErrorState
          status={error.status}
          title="AI 操作结果"
          description={error.message}
        />
      ) : null}
      {requestHint ? (
        <p role="status" className="break-words">
          {requestHint}
        </p>
      ) : null}
      <p>
        {polling
          ? "当前提交详情会自动刷新；页面不可见时暂停。"
          : "点击刷新查看最新结果。"}
      </p>
      {autoRefresh ? (
        <SubmissionAutoRefresh
          status={view.status}
          review={review}
          enabled={refreshEnabled}
          onRefresh={autoRead}
        />
      ) : null}
      {review ? <AiReviewDetails review={review} /> : null}
    </section>
  );
}

function AiReviewDetails({ review }: { review: AiReview }) {
  const usage = review.usage;
  return (
    <>
      <p className="text-xs text-zinc-600">
        {review?.provider === "stub"
          ? "当前为模拟反馈，未调用真实模型。"
          : review?.provider === "bailian"
            ? "反馈来自平台 AI 服务。"
            : "反馈服务信息未知。"}
      </p>
      <p className="text-xs text-zinc-600">
        {review?.inputCoverage === "FULL"
          ? "本次请求包含完整输入材料。"
          : review?.inputCoverage === "NOT_SENT"
            ? "本次尚未发送真实模型请求。"
            : "完整输入覆盖情况未知。"}{" "}
        平台未运行程序；反馈不表示作品正确、运行通过或学生已经掌握，教师评价仍需独立判断。
      </p>
      <details className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-xs">
        <summary className="cursor-pointer font-medium">
          查看请求预留与实报用量
        </summary>
        <div className="mt-2 grid gap-2 break-words sm:grid-cols-2">
          <p>请求预留数：{displayAiUsage(usage?.reservedRequests)}</p>
          <p>获得实报用量的请求数：{displayAiUsage(usage?.reportedRequests)}</p>
          <p>
            未获得实报用量的请求数（计算值）：
            {displayAiUsage(usage?.unreportedRequests)}
          </p>
          <p>输入 Token 总量：{displayAiUsage(usage?.promptTokens)}</p>
          <p>文本输入 Token：{displayAiUsage(usage?.inputTextTokens)}</p>
          <p>缓存命中输入 Token：{displayAiUsage(usage?.cachedInputTokens)}</p>
          <p>
            未命中缓存输入 Token（计算值）：
            {displayAiUsage(usage?.uncachedInputTokens)}
          </p>
          <p>
            输出 Token 总量（含思考）：
            {displayAiUsage(usage?.completionTokens)}
          </p>
          <p>
            文本输出 Token（含思考）：
            {displayAiUsage(usage?.outputTextTokens)}
          </p>
          <p>思考 Token：{displayAiUsage(usage?.reasoningTokens)}</p>
          <p>最终回答 Token（计算值）：{displayAiUsage(usage?.answerTokens)}</p>
          <p>实报总 Token：{displayAiUsage(usage?.totalTokens)}</p>
        </div>
        <p className="mt-2">
          预留不代表供应商必然收到请求；未知用量不会补算为零。本页不估算金额。
        </p>
        <p className="mt-2">
          思考包含在输出及总量中；文本与缓存是不同分类，不能将所有条目相加。
          计算值由已知实报数据得出，缺少依据时显示未知。
          最终回答用量包含模型返回的 JSON 等内容，并非页面反馈文字的单独用量。
        </p>
      </details>
    </>
  );
}

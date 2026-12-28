"use client";

import { useRouter } from "next/navigation";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { FormPageAccountBoundary, usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { SubmissionContent } from "@/components/submissions/SubmissionContent";
import {
  SubmissionAiReview,
  type SubmissionAiReviewHandle,
} from "@/components/submissions/SubmissionAiReview";
import { TeacherFeedbackForm } from "@/components/teacher/TeacherFeedbackForm";
import { TeacherFeedbackHistory } from "@/components/teacher/TeacherFeedbackHistory";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { isTeacherFeedbackByViewer, type AuthoredTeacherFeedbackItem, type TeacherFeedbackItem } from "@/lib/api/types-teacher";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import { readSubmissionForViewer, type SubmissionWithFeedback } from "@/lib/learning-tasks/read-submission-with-feedback";
import { getSubmissionLanguageLabel } from "@/lib/learning-tasks/submission-language";
import {
  mergeTeacherFeedbackItems,
  findPersistedTeacherFeedback,
  type PendingTeacherFeedbackSave,
} from "@/lib/learning-tasks/teacher-feedback-edit";
import { paths } from "@/lib/routes/paths";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { toDisplayDate, toDisplayLateDuration, toDisplayText } from "@/lib/ui/format";
import type { SubmissionDetailResponse } from "@/lib/api/types-student";

export type TeacherSubmissionReviewContext = SubmissionWithFeedback & {
  viewerId: string;
};

type TeacherSubmissionReviewProps = {
  submissionId: string;
  context: TeacherSubmissionReviewContext | null;
  overview: ReactNode;
  loadError: ReactNode;
  rubricOverview: ReactNode;
};

type FeedbackSaveRecovery = PendingTeacherFeedbackSave & {
  acceptSaved: (feedback: AuthoredTeacherFeedbackItem) => void;
};

export function TeacherSubmissionReview({
  submissionId,
  context,
  overview,
  loadError,
  rubricOverview,
}: TeacherSubmissionReviewProps) {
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
  const reviewKey = identity ?? lastConfirmedIdentity;
  const error = layoutSuspended ? (
    <ErrorState status={500} title="当前账号身份无法确认" />
  ) : loadError;

  if (reviewKey === null) {
    return (
      <>
        {error}
        <RefreshButton label="重试加载提交详情" />
      </>
    );
  }
  return (
    <TeacherSubmissionReviewContent
      key={reviewKey}
      submissionId={submissionId}
      context={verified}
      overview={overview}
      loadError={error}
      rubricOverview={rubricOverview}
    />
  );
}

function TeacherSubmissionReviewContent({
  submissionId,
  context,
  overview,
  loadError,
  rubricOverview,
}: TeacherSubmissionReviewProps) {
  const router = useRouter();
  const fetchJson = usePageFetch();
  const captureCurrentPage = useCurrentPage();
  const aiReview = useRef<SubmissionAiReviewHandle>(null);
  const [viewerId] = useState(() => context?.viewerId ?? "");
  const [snapshot, setSnapshot] = useState<SubmissionWithFeedback | null>(context);
  const [unavailable, setUnavailable] = useState<number | "viewer" | null>(null);
  const [retrying, startRetry] = useTransition();
  const [accessDenied, setAccessDenied] = useState<401 | 403 | 404 | null>(null);
  const [recoveries, setRecoveries] = useState<FeedbackSaveRecovery[]>([]);
  const feedbackSaveRecovery = recoveries[0];
  const [recoveringFeedbackSave, setRecoveringFeedbackSave] = useState(false);
  const [feedbackRecoveryFailed, setFeedbackRecoveryFailed] = useState(false);
  const recoveryInFlight = useRef(false);
  const [history, setHistory] = useState(() => context?.feedback.items ?? []);
  const historyRef = useRef(history);
  const active = useRef(false);
  const reviewReadScope = useRef<object | null>(null);
  const readOrder = useRef(0);
  const pageRefreshActive = useRef(false);
  const refreshQueuedAfterSave = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const suspended = context === null || unavailable !== null || !!feedbackSaveRecovery;
  useLayoutEffect(() => {
    reviewReadScope.current = suspended || accessDenied !== null ? null : {};
    return () => {
      reviewReadScope.current = null;
    };
  }, [accessDenied, suspended]);

  const captureReviewRead = useCallback(() => {
    const scope = reviewReadScope.current;
    const isOriginalPage = captureCurrentPage();
    return () => scope !== null && reviewReadScope.current === scope && isOriginalPage();
  }, [captureCurrentPage]);

  const endReview = useCallback((status: 401 | 403 | 404) => {
    if (!active.current) return;
    reviewReadScope.current = null;
    ++readOrder.current;
    setRecoveries([]);
    setAccessDenied(status);
    if (status === 401) router.replace(paths.home);
  }, [router]);
  // A row receipt or an independent list advances feedback history only.
  // The work and AI state always come from a verified paired read.
  const acceptHistory = useCallback((rows: TeacherFeedbackItem[]) => {
    const next = mergeTeacherFeedbackItems(historyRef.current, rows);
    if (next !== historyRef.current) {
      historyRef.current = next;
      setHistory(next);
    }
  }, []);
  const acceptSnapshot = useCallback((result: SubmissionWithFeedback) => {
    setSnapshot(result);
    acceptHistory(result.feedback.items);
    setUnavailable(null);
  }, [acceptHistory]);
  const acceptCheckedWork = (result: SubmissionWithFeedback) => {
    if (!aiReview.current?.acceptEditorDetail(result.detail)) return false;
    acceptSnapshot(result);
    return true;
  };
  const suspendRead = useCallback((status?: number) => {
    if (status === 401 || status === 403 || status === 404) endReview(status);
    else setUnavailable(status ?? 500);
  }, [endReview]);
  const suspendViewer = useCallback(() => {
    reviewReadScope.current = null;
    ++readOrder.current;
    setUnavailable("viewer");
  }, []);
  const captureReadOrder = useCallback(() => {
    const order = readOrder.current;
    return () => order === readOrder.current;
  }, []);

  const refreshPage = useCallback(() => {
    if (!active.current || pageRefreshActive.current) return;
    pageRefreshActive.current = true;
    ++readOrder.current;
    aiReview.current?.beginPageRecovery(captureReadOrder());
    startRetry(() => router.refresh());
  }, [captureReadOrder, router]);

  useLayoutEffect(() => {
    if (retrying) return;
    pageRefreshActive.current = false;
    if (refreshQueuedAfterSave.current) {
      refreshQueuedAfterSave.current = false;
      refreshPage();
    }
  }, [refreshPage, retrying]);

  const acceptFeedbackSave = (receipt: TeacherFeedbackItem) => {
    if (!active.current || !isTeacherFeedbackByViewer(receipt, submissionId, viewerId)) return;
    // A response issued before the write receipt cannot replace its confirmed row.
    ++readOrder.current;
    acceptHistory([receipt]);
    if (pageRefreshActive.current) refreshQueuedAfterSave.current = true;
    else refreshPage();
  };
  const pauseForFeedbackSave = (
    pending: PendingTeacherFeedbackSave,
    acceptSaved: FeedbackSaveRecovery["acceptSaved"],
  ) => {
    if (!active.current) return;
    suspendViewer();
    setRecoveries((current) => [...current, { ...pending, acceptSaved }]);
    setFeedbackRecoveryFailed(false);
  };
  const confirmFeedbackSave = async () => {
    const pending = feedbackSaveRecovery;
    if (!pending || recoveryInFlight.current || pageRefreshActive.current) return;
    recoveryInFlight.current = true;
    const isOriginalPage = captureCurrentPage();
    const isCurrentRead = captureReadOrder();
    const mayAccept = () => active.current && isOriginalPage() && isCurrentRead();
    setRecoveringFeedbackSave(true);
    setFeedbackRecoveryFailed(false);
    try {
      const work = await readSubmissionForViewer(submissionId, { id: viewerId, role: "TEACHER" }, fetchJson);
      if (!mayAccept()) return;
      const saved = pending.receipt === null ? null :
        findPersistedTeacherFeedback(work, pending.receipt, viewerId);
      if (saved === undefined || !acceptCheckedWork(work) || !pending.resume()) {
        setFeedbackRecoveryFailed(true);
        return;
      }
      // An invalid receipt cannot clear a draft even after account verification.
      if (saved) pending.acceptSaved(saved);
      setRecoveries((current) => current.filter((entry) => entry !== pending));
      refreshPage();
    } catch (error) {
      if (!mayAccept()) return;
      if (error instanceof BrowserFetchJsonError && (error.status === 401 || error.status === 403 || error.status === 404)) {
        endReview(error.status);
      } else {
        setFeedbackRecoveryFailed(true);
      }
    } finally {
      recoveryInFlight.current = false;
      setRecoveringFeedbackSave(false);
    }
  };
  if (accessDenied !== null) {
    return (
      <ErrorState
        status={accessDenied}
        description={accessDenied === 403 ? "无权限查看该提交。" : undefined}
      />
    );
  }

  const detail = snapshot?.detail;
  // Independent reads invalidate stale comparisons, but only paired reads publish AI rows.
  const visibleHistory = [
    ...history.filter((item) => item.source === "TEACHER"),
    ...(snapshot?.feedback.items.filter((item) => item.source === "AI") ?? []),
  ];

  return (
    <>
      {feedbackSaveRecovery ? (
        <>
          <ErrorState
            status={503}
            title={feedbackSaveRecovery.kind === "create"
              ? "反馈提交结果待核对"
              : "历史评语保存结果待核对"}
            description={feedbackRecoveryFailed
              ? "当前账号或已保存的反馈仍未核实，请重试。"
              : "请确认当前账号和已保存的反馈后继续。"}
          />
          <button
            type="button"
            disabled={recoveringFeedbackSave || retrying}
            onClick={context === null ? refreshPage : () => void confirmFeedbackSave()}
            className="text-sm text-blue-700 underline disabled:text-zinc-500"
          >
            {context === null ? "重试加载提交详情" :
              feedbackSaveRecovery.kind === "create" ? "核对已保存反馈" : "核对已保存的历史评语"}
          </button>
        </>
      ) : suspended ? (
        <>
          {context === null ? loadError : unavailable === "viewer" ? (
            <ErrorState status={503} title="当前账号身份无法确认" />
          ) : <ErrorState status={unavailable ?? 500} title="提交详情加载失败" />}
          <button
            type="button"
            disabled={retrying}
            onClick={refreshPage}
            className="text-sm text-blue-700 underline disabled:text-zinc-500"
          >
            重试加载提交详情
          </button>
        </>
      ) : (
        <>
          {overview}
          {detail ? (
            <>
              <SubmissionOverview detail={detail} />
              <SubmissionContent detail={detail} />
            </>
          ) : null}
          {rubricOverview}
        </>
      )}
      <FormPageAccountBoundary>
        <SubmissionAiReview
          ref={aiReview}
          submissionId={submissionId}
          contentRevision={detail?.contentRevision}
          status={detail?.aiFeedbackStatus}
          review={detail?.aiReview}
          autoRefresh={false}
          suspended={suspended}
          viewer={{ id: viewerId, role: "TEACHER" }}
          pageResult={context}
          pageRecoveryPending={retrying}
          beginDetailRead={captureReadOrder}
          onReadAccepted={acceptSnapshot}
          onReadUnavailable={suspendRead}
        />
      </FormPageAccountBoundary>
      {suspended ? null : (
        <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
          <p>
            此页用于查看作品与反馈，并新增或修改教师反馈。AI 申请后点击刷新查看最新结果。
          </p>
        </section>
      )}
      <FormPageAccountBoundary>
        <TeacherFeedbackForm
          submissionId={submissionId}
          current={snapshot}
          suspended={suspended}
          refreshing={retrying}
          viewerId={viewerId}
          history={history}
          captureRead={() => {
            const isReviewCurrent = captureReviewRead();
            const isPageReadCurrent = captureReadOrder();
            const isAiReadCurrent = aiReview.current?.capturePageRead();
            const start = historyRef.current;
            return () => isReviewCurrent() && isPageReadCurrent() &&
              isAiReadCurrent?.() === true && start === historyRef.current;
          }}
          onChecked={acceptCheckedWork}
          onSaved={acceptFeedbackSave}
          onSavePending={pauseForFeedbackSave}
          onAccessDenied={endReview}
          onViewerUnavailable={suspendViewer}
        />
      </FormPageAccountBoundary>
      <FormPageAccountBoundary>
        <TeacherFeedbackHistory
          items={suspended ? null : visibleHistory}
          submissionId={submissionId}
          viewerId={viewerId}
          captureRead={captureReviewRead}
          onAccessDenied={endReview}
          onViewerUnavailable={suspendViewer}
          onFeedbackSaved={acceptFeedbackSave}
          onFeedbackSavePending={pauseForFeedbackSave}
          onFeedbackRead={acceptHistory}
        />
      </FormPageAccountBoundary>
    </>
  );
}

function SubmissionOverview({ detail }: { detail: SubmissionDetailResponse }) {
  const lateDuration = detail.isLate ? toDisplayLateDuration(detail.lateBySeconds) : undefined;
  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="text-base font-semibold text-zinc-900">提交概览</h2>
      <div className="mt-3 grid gap-3 text-sm text-zinc-700 md:grid-cols-2">
        <div>
          <p className="text-zinc-500">任务标题</p>
          <p className="font-medium text-zinc-900">
            {toDisplayText(detail.taskTitle)}
          </p>
        </div>
        <div>
          <p className="text-zinc-500">学生</p>
          <p className="font-medium text-zinc-900">
            {toDisplayText(detail.studentName, "未知学生")}
          </p>
        </div>
        <div>
          <p className="text-zinc-500">语言</p>
          <p className="whitespace-pre-wrap font-medium text-zinc-900">
            {getSubmissionLanguageLabel(detail.language)}
          </p>
        </div>
        <div>
          <p className="text-zinc-500">首次提交时间</p>
          <p className="font-medium text-zinc-900">
            {toDisplayDate(detail.submittedAt)}
          </p>
        </div>
        <div>
          <p className="text-zinc-500">尝试次数</p>
          <p className="font-medium text-zinc-900">
            {detail.attemptNo}
          </p>
        </div>
        <div>
          <p className="text-zinc-500">首次提交是否迟交</p>
          <p className="font-medium text-zinc-900">
            {toDisplayText(detail.isLate)}
            {lateDuration ? `（${lateDuration}）` : ""}
          </p>
        </div>
        <div>
          <p className="text-zinc-500">最近修改时间</p>
          <p>
            {detail.lastEditedAt
              ? toDisplayDate(detail.lastEditedAt)
              : detail.lastEditedAt === null
                ? "尚未修改"
                : "未知"}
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
        </div>
        <p>
          {detail.reviewStartedAt || detail.editing.reason === "REVIEW_STARTED"
            ? "已进入评阅，作品已固定，学生不能修改。"
            : "教师仅查看不会锁定作品；正式提交反馈或受理 AI 申请后固定作品。"}
        </p>
      </div>
    </section>
  );
}

"use client";

import { useRouter } from "next/navigation";
import {
  type ReactNode,
  type Ref,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { useSubmissionLayoutAccount } from "@/components/layout/PageAccountBoundary";
import {
  SubmissionAiReview,
  type SubmissionAiReviewHandle,
} from "@/components/submissions/SubmissionAiReview";
import { TeacherFeedbackForm } from "@/components/teacher/TeacherFeedbackForm";
import { TeacherFeedbackHistory } from "@/components/teacher/TeacherFeedbackHistory";
import type {
  SubmissionDetailResponse,
  TeacherFeedbackItem,
} from "@/lib/api/types-teacher";
import { paths } from "@/lib/routes/paths";

export type TeacherSubmissionReviewContext = {
  viewerId: string;
  detail: SubmissionDetailResponse;
  feedback: TeacherFeedbackItem[];
};

type TeacherSubmissionReviewProps = {
  submissionId: string;
  context: TeacherSubmissionReviewContext | null;
  overview: ReactNode;
  loadError: ReactNode;
};

export function TeacherSubmissionReview({
  submissionId,
  context,
  overview,
  loadError,
}: TeacherSubmissionReviewProps) {
  const router = useRouter();
  const aiReview = useRef<SubmissionAiReviewHandle>(null);
  const [retrying, startRetry] = useTransition();
  const layout = useSubmissionLayoutAccount();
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

  return (
    <>
      {verified === null ? (
        <>
          {layoutSuspended ? (
            <ErrorState status={500} title="当前账号身份无法确认" />
          ) : loadError}
          <button
            type="button"
            disabled={retrying}
            onClick={() => {
              aiReview.current?.beginPageRecovery();
              startRetry(() => router.refresh());
            }}
            className="text-sm text-blue-700 underline disabled:text-zinc-500"
          >
            重试加载提交详情
          </button>
        </>
      ) : null}
      {reviewKey === null ? null : (
        <TeacherSubmissionReviewContent
          key={reviewKey}
          submissionId={submissionId}
          context={verified}
          overview={verified ? overview : null}
          aiReview={aiReview}
        />
      )}
    </>
  );
}

function TeacherSubmissionReviewContent({
  submissionId,
  context,
  overview,
  aiReview,
}: Omit<TeacherSubmissionReviewProps, "loadError"> & {
  aiReview: Ref<SubmissionAiReviewHandle>;
}) {
  const router = useRouter();
  const [accessDenied, setAccessDenied] = useState<401 | 403 | null>(null);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const endReview = (status: 401 | 403) => {
    if (!active.current) return;
    setAccessDenied(status);
    if (status === 401) router.replace(paths.home);
  };

  if (accessDenied !== null) {
    return (
      <ErrorState
        status={accessDenied}
        description={accessDenied === 403 ? "无权限查看该提交。" : undefined}
      />
    );
  }

  const detail = context?.detail;
  const suspended = context === null;

  return (
    <>
      {overview}
      <SubmissionAiReview
        ref={aiReview}
        submissionId={submissionId}
        contentRevision={detail?.contentRevision}
        status={detail?.aiFeedbackStatus}
        review={detail?.aiReview}
        autoRefresh={false}
        suspended={suspended}
        pageRecoveryDetail={detail}
      />
      {suspended ? null : (
        <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
          <p>
            此页用于查看作品与反馈，并新增或修改教师反馈。为保护未提交的批阅草稿，仅显式刷新；AI
            申请后点击刷新查看最新结果。
          </p>
        </section>
      )}
      <TeacherFeedbackForm
        submissionId={submissionId}
        contentRevision={detail?.contentRevision}
        suspended={suspended}
      />
      <TeacherFeedbackHistory
        items={context?.feedback ?? null}
        submissionId={submissionId}
        onAccessDenied={endReview}
      />
    </>
  );
}

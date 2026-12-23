"use client";

import { useRef, useState, useTransition } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import {
  buildErrorDescription,
  extractRawDetail,
} from "@/lib/api/error-presenter";
import { toTeacherFeedbackWriteReceipt } from "@/lib/api/types-teacher";
import { SubmissionContent } from "@/components/submissions/SubmissionContent";
import {
  readSubmissionForViewer,
  SubmissionViewerUnavailableError,
  type SubmissionWithFeedback,
} from "@/lib/learning-tasks/read-submission-with-feedback";
import {
  applyTeacherFeedbackDraftPage,
  buildTeacherFeedbackCreateRequest,
  changeTeacherFeedbackSeverity,
  type TeacherFeedbackEditValues,
  FEEDBACK_RECEIPT_UNCONFIRMED,
  getCheckedFeedbackRevision,
  getCreateTeacherFeedbackErrorSummary,
  type PendingTeacherFeedbackSave,
  type TeacherFeedbackDraftCheck,
  type TeacherFeedbackReadChanges,
} from "@/lib/learning-tasks/teacher-feedback-edit";
import {
  isDraftRevisionCurrent,
  isValidContentRevision,
} from "@/lib/learning-tasks/text-submission";
import {
  FEEDBACK_SEVERITIES,
  FEEDBACK_TYPES,
  getFeedbackSourceLabel,
  getFeedbackTypeLabel,
  getFeedbackSeverityLabel,
  type FeedbackSeverityValue,
  type FeedbackTypeValue,
} from "@/lib/ui/feedback-options";
import { TeacherFeedbackTagPicker } from "./TeacherFeedbackTagPicker";

const emptyDraft: TeacherFeedbackEditValues = {
  type: "OTHER",
  severity: "INFO",
  message: "",
  suggestion: "",
  tags: [],
};

type TeacherFeedbackFormProps = {
  submissionId: string;
  current: SubmissionWithFeedback | null;
  suspended: boolean;
  refreshing: boolean;
  viewerId: string;
  historyReads?: TeacherFeedbackReadChanges;
  captureRead: () => () => boolean;
  onRefresh: () => void;
  onSavePending: (pending: PendingTeacherFeedbackSave, acceptSaved: () => void) => void;
  onAccessDenied: (status: 401 | 403) => void;
  onViewerUnavailable: () => void;
};

type FeedbackErrorState = {
  status?: number;
  summary: string;
  detail?: string;
};

export function TeacherFeedbackForm({
  submissionId,
  current,
  suspended,
  refreshing,
  viewerId,
  historyReads,
  captureRead,
  onRefresh,
  onSavePending,
  onAccessDenied,
  onViewerUnavailable,
}: TeacherFeedbackFormProps) {
  const fetchJson = usePageFetch();
  const contentRevision = current?.detail.contentRevision;
  // New props never rebind an existing feedback draft to unseen work.
  const [baseRevision, setBaseRevision] = useState(contentRevision);
  const [needsReview, setNeedsReview] = useState(false);
  const [checked, setChecked] = useState<TeacherFeedbackDraftCheck | null>(null);
  const [checkOutdated, setCheckOutdated] = useState(false);
  const [checking, setChecking] = useState(false);
  const [refreshingAfterCheck, startTransition] = useTransition();
  const inFlight = useRef(false);
  const [draft, setDraft] = useState(emptyDraft);
  const { type, severity, message, suggestion, tags } = draft;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [successText, setSuccessText] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<FeedbackErrorState | null>(null);

  const currentCheck = applyTeacherFeedbackDraftPage(
    checked,
    current,
    historyReads,
  );
  if (currentCheck !== checked) {
    setChecked(currentCheck);
    if (!currentCheck) setCheckOutdated(true);
  }
  const checkedRevision = getCheckedFeedbackRevision(currentCheck, current);
  const isRefreshing = refreshing || refreshingAfterCheck;

  const markReceiptUnconfirmed = () => {
    setNeedsReview(true);
    setChecked(null);
    setErrorState({ summary: FEEDBACK_RECEIPT_UNCONFIRMED });
  };

  const acceptSaved = () => {
    setNeedsReview(false);
    setChecked(null);
    setCheckOutdated(false);
    setErrorState(null);
    setSuccessText("已添加教师反馈。");
    setDraft(emptyDraft);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      suspended ||
      isRefreshing ||
      inFlight.current ||
      needsReview ||
      !isDraftRevisionCurrent(baseRevision, contentRevision) ||
      !isValidContentRevision(baseRevision)
    )
      return;

    const payload = buildTeacherFeedbackCreateRequest(baseRevision, draft);
    if (!payload.message) {
      setValidationError("反馈内容不能为空。");
      return;
    }

    setValidationError(null);
    setErrorState(null);
    setSuccessText(null);
    setIsSubmitting(true);
    inFlight.current = true;

    let waitingForReceiptReview = false;
    try {
      const readReceipt = (response: unknown) =>
        toTeacherFeedbackWriteReceipt(response, submissionId, viewerId, payload);
      const response = await fetchJson<unknown>(
        `learning-tasks/submissions/${encodeURIComponent(submissionId)}/feedback`,
        {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(payload),
        },
        (response) => {
          waitingForReceiptReview = true;
          const receipt = readReceipt(response);
          markReceiptUnconfirmed();
          return (resume) => onSavePending({ receipt, request: payload, resume }, acceptSaved);
        },
      );

      if (!readReceipt(response)) {
        markReceiptUnconfirmed();
        return;
      }

      acceptSaved();
      onRefresh();
    } catch (error) {
      if (waitingForReceiptReview) return;
      if (error instanceof BrowserFetchJsonError) {
        if (error.status === 401 || error.status === 403) {
          onAccessDenied(error.status);
          return;
        }
        const detail = extractRawDetail(error.data);
        setErrorState({
          status: error.status,
          summary: getCreateTeacherFeedbackErrorSummary(error.status, error.data),
          detail,
        });
        if (error.status === 409 || error.status >= 500) {
          setNeedsReview(true);
          setChecked(null);
        }
      } else {
        setNeedsReview(true);
        setChecked(null);
        setErrorState({
          summary:
            "网络中断或超时，反馈结果待核对。评语草稿已保留，请先核对作品与反馈历史。",
        });
      }
    } finally {
      setIsSubmitting(false);
      inFlight.current = false;
    }
  };

  const checkCurrent = async () => {
    if (suspended || isRefreshing || inFlight.current) return;
    const isCurrent = captureRead();
    inFlight.current = true;
    setChecking(true);
    setNeedsReview(true);
    setChecked(null);
    setCheckOutdated(false);
    try {
      const result = await readSubmissionForViewer(
        submissionId,
        { id: viewerId, role: "TEACHER" },
        fetchJson,
      );
      if (!isCurrent()) return;
      setChecked({ result, page: current, historyReads });
      setErrorState(null);
      startTransition(onRefresh);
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
        onViewerUnavailable();
        return;
      }
      setErrorState({
        summary:
          "权威作品或反馈历史读取未完成，评语草稿已保留，请再次显式核对。",
      });
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  };

  const confirmCheck = () => {
    if (suspended || isRefreshing || inFlight.current) return;
    const revision = getCheckedFeedbackRevision(currentCheck, current);
    if (revision === null) return;
    setBaseRevision(revision);
    setNeedsReview(false);
    setChecked(null);
    setErrorState(null);
  };

  if (suspended) return null;

  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900">
      <h2 className="text-base font-semibold text-zinc-900">新增教师反馈</h2>
      <p className="mt-1 text-sm text-zinc-600">
        至少填写反馈内容，其他字段可选。
      </p>
      {needsReview || !isDraftRevisionCurrent(baseRevision, contentRevision) ? (
        <div className="mt-3 space-y-3 text-sm text-amber-900" role="status">
          <p>
            评语草稿已保留。请重新查看当前作品和反馈历史，确认评语仍适用于当前作品后继续；不会自动提交。
          </p>
          <button
            type="button"
            disabled={isSubmitting || checking || isRefreshing}
            onClick={() => void checkCurrent()}
            className="text-blue-700 underline"
          >
            {checking ? "核对中…" : "刷新查看当前作品与反馈"}
          </button>
          {checkOutdated ? <p>当前作品或反馈已变化，请重新核对。</p> : null}
          {currentCheck ? (
            <>
              <SubmissionContent detail={currentCheck.result.detail} />
              <p className="whitespace-pre-wrap break-words">
                {currentCheck.result.feedback.items.length === 0
                  ? "当前尚无反馈。"
                  : "当前反馈：\n" + currentCheck.result.feedback.items
                    .map((item) => `${getFeedbackSourceLabel(item.source)}：${item.message}`)
                    .join("\n")}
              </p>
              <button
                type="button"
                disabled={checking || isRefreshing || checkedRevision === null}
                onClick={confirmCheck}
                className="text-blue-700 underline"
              >
                已查看当前作品并核对反馈，保留评语继续
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="mt-4 space-y-4">
        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">反馈内容</span>
          <textarea
            value={message}
            disabled={isSubmitting}
            onChange={(event) => setDraft({ ...draft, message: event.target.value })}
            rows={4}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
            placeholder="请输入本次批阅反馈"
          />
        </label>

        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">建议（可选）</span>
          <textarea
            value={suggestion}
            disabled={isSubmitting}
            onChange={(event) => setDraft({ ...draft, suggestion: event.target.value })}
            rows={3}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
            placeholder="可选：给学生的改进建议"
          />
        </label>

        <div className="grid gap-4 md:grid-cols-2">
          <label className="block text-sm">
            <span className="mb-1 block text-zinc-700">类型</span>
            <select
              value={type}
              disabled={isSubmitting}
              onChange={(event) =>
                setDraft({ ...draft, type: event.target.value as FeedbackTypeValue })
              }
              className="w-full rounded-md border border-zinc-300 px-3 py-2"
            >
              {FEEDBACK_TYPES.map((option) => (
                <option key={option} value={option}>
                  {getFeedbackTypeLabel(option)}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-sm">
            <span className="mb-1 block text-zinc-700">严重级别</span>
            <select
              value={severity}
              disabled={isSubmitting}
              onChange={(event) =>
                setDraft(changeTeacherFeedbackSeverity(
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
        </div>

        {severity !== "INFO" ? (
          <TeacherFeedbackTagPicker
            tags={tags}
            disabled={isSubmitting}
            onChange={(tags) => setDraft({ ...draft, tags })}
          />
        ) : null}

        <button
          type="submit"
          disabled={
            isSubmitting ||
            checking ||
            isRefreshing ||
            needsReview ||
            !isDraftRevisionCurrent(baseRevision, contentRevision)
          }
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
        >
          {isSubmitting ? "提交中..." : "提交教师反馈"}
        </button>
      </form>

      {validationError ? (
        <p className="mt-3 text-sm text-red-700">{validationError}</p>
      ) : null}
      {successText ? (
        <p className="mt-3 text-sm text-emerald-700">{successText}</p>
      ) : null}

      {errorState ? (
        <div className="mt-4">
          <ErrorState
            status={errorState.status}
            title="提交教师反馈失败"
            description={buildErrorDescription(
              errorState.summary,
              errorState.detail,
            )}
          />
        </div>
      ) : null}
    </section>
  );
}

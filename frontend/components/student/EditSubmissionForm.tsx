"use client";

import { useCallback, useContext, useRef, useState, useTransition } from "react";
import type { FormEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { SubmissionContent } from "@/components/submissions/SubmissionContent";
import { SubmissionAiReview, type SubmissionAiReviewHandle } from "@/components/submissions/SubmissionAiReview";
import { SubmissionFeedbackHistory } from "@/components/student/SubmissionFeedbackHistory";
import { BrowserFetchJsonError, isPageAccountMismatch } from "@/lib/api/browser-client";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import type { SubmissionDetailResponse } from "@/lib/api/types-student";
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
  getSubmissionEditError,
  canAcceptSubmissionDetail,
  getSubmissionTextError,
  isSubmissionEditCurrent,
  isSubmissionReviewStarted,
  isSubmissionReviewStartedError,
  planSubmissionEdit,
  planSubmissionRestart,
  selectSubmissionDisplayDetail,
  type SubmissionEditDraft,
  type SubmissionEditingReadState,
} from "@/lib/learning-tasks/text-submission";
import {
  getSubmissionLanguageLabel,
  SUBMISSION_LANGUAGE_OPTIONS,
} from "@/lib/learning-tasks/submission-language";
import { paths } from "@/lib/routes/paths";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { toDisplayDate, toDisplayLateDuration, toDisplayText } from "@/lib/ui/format";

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
  const [accessDenied, setAccessDenied] = useState<401 | 403 | 404 | null>(null);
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
  onAccessDenied: (status: 401 | 403 | 404) => void;
}) {
  const router = useRouter();
  const captureCurrentPage = useCurrentPage();
  const fetchJson = usePageFetch();
  const account = useContext(PageAccountContext);
  const aiReview = useRef<SubmissionAiReviewHandle>(null);
  const [viewerId] = useState(() => context?.viewerId ?? "");
  const [{ snapshot, saved }, setEditingRead] =
    useState<SubmissionEditingReadState>(() => ({ snapshot: context, saved: null }));
  const [unavailable, setUnavailable] = useState<number | "viewer" | null>(null);
  const [draft, setDraft] = useState<SubmissionEditDraft | null>(null);
  const [reference, setReference] = useState<SubmissionEditDraft | null>(null);
  const [replacement, setReplacement] = useState<{
    draft: SubmissionEditDraft;
    checked: SubmissionDetailResponse;
    isCurrent: () => boolean;
  } | null>(null);
  const [protectedWrite, setProtectedWrite] = useState(false);
  const [requiresReopen, setRequiresReopen] = useState(false);
  const pendingWrite = useRef<{
    resume: () => boolean;
    receipt: SubmissionDetailResponse | null;
  } | null>(null);
  const [aiPending, setAiPending] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [checked, setChecked] = useState<SubmissionDetailResponse | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewLocked, setReviewLocked] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const inFlight = useRef(false);
  const readSequence = useRef(0);
  const onReviewChange = useCallback((state: "pending" | "locked" | "checked") => {
    setAiPending(state === "pending");
    if (state === "locked") setReviewLocked(true);
  }, []);
  const acceptRead = useCallback(
    (result: SubmissionDetailResponse, sequence: number) => {
      if (result.id !== submissionId) return;
      const latestSequence = readSequence.current;
      setEditingRead((previous) => ({
        ...previous,
        saved: acceptSubmissionEditingRead(
          previous.saved ?? previous.snapshot?.detail ?? null,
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
  const suspendRead = useCallback((status?: number) => {
    if (status === 401 || status === 403 || status === 404) onAccessDenied(status);
    else setUnavailable(status ?? 500);
    if (status === 401) router.replace(paths.home);
  }, [router, onAccessDenied]);
  const refreshPage = () => {
    if (refreshing || inFlight.current) return;
    const sequence = readSequence.current;
    const isOriginalPage = captureCurrentPage();
    aiReview.current?.beginPageRecovery(
      () => isOriginalPage() && sequence === readSequence.current,
    );
    startTransition(() => router.refresh());
  };
  const detail = context && unavailable === null ? snapshot?.detail ?? null : null;
  const current = detail && !protectedWrite ? selectSubmissionDisplayDetail(detail, saved) : null;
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
    !isSubmissionEditCurrent(draft.baseline, current);
  const recovering = blocked || revisionChanged || (draft !== null && !!current && !canEdit);
  const request = draft && planSubmissionEdit(draft.baseline, draft);
  const restart = recovering && draft && checked && current && !isReviewLocked
    ? planSubmissionRestart(draft, reference, checked, current, request)
    : null;
  if (replacement && (!restart?.requiresConfirmation ||
      replacement.draft !== draft || replacement.checked !== checked)) {
    setReplacement(null);
  }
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
    if (!startBaseline || aiPending || busy || refreshing || inFlight.current)
      return;
    setReference(null);
    setDraft({ baseline: startBaseline, ...startBaseline.content });
    setBlocked(false);
    setChecked(null);
    setMessage(null);
  };
  const checkCurrent = async () => {
    if (!detail || !recovering || aiPending || busy || refreshing || inFlight.current ||
        !aiReview.current?.beginEditorOperation()) {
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
      );
      if (!isCurrent()) return;
      const pending = pendingWrite.current;
      if (!canAcceptSubmissionDetail(saved ?? detail, result) ||
          (pending?.receipt && !canAcceptSubmissionDetail(pending.receipt, result)) ||
          !aiReview.current?.acceptEditorDetail(result) ||
          (pending && !pending.resume())) {
        setMessage("读取结果与已知状态不一致或账号尚未恢复，请重新核对。");
        return;
      }
      pendingWrite.current = null;
      setProtectedWrite(false);
      acceptRead(result, sequence);
      setChecked(result);
      if (!draft) setBlocked(false);
      setMessage(
        draft
          ? "已读取最新已保存作品。请分别核对原稿和正式记录，当前内容不能证明此前请求的结果。"
          : "已读取最新已保存作品，下方展示当前已保存作品；修改资格与可用操作以当前页面为准。",
      );
      inFlight.current = false;
      refreshPage();
    } catch (error) {
      if (!isCurrent()) return;
      if (
        error instanceof BrowserFetchJsonError &&
        (error.status === 401 || error.status === 403 || error.status === 404)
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
        pendingWrite.current
          ? "暂时无法确认最新作品，原稿仍保留。请重试核对账号与最新已保存作品。"
          : draft
          ? "最新已保存作品读取未完成，未保存的修改仍保留。请重试“查看最新已保存作品”，暂不能继续保存。"
          : "最新已保存作品读取未完成，请重试“查看最新已保存作品”，暂不能开始修改。",
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const confirmCurrent = (action: "discard" | "restart" | "replace") => {
    if (!restart || !draft || !checked || aiPending || busy || refreshing || inFlight.current)
      return;
    if (action === "restart" && restart.requiresConfirmation) {
      setReplacement({ draft, checked, isCurrent: captureCurrentPage() });
      return;
    }
    if (action === "replace") {
      setReplacement(null);
      if (!replacement?.isCurrent()) return;
    }
    const discard = action === "discard";
    setReference(discard ? null : restart.reference);
    setDraft(discard ? null : restart.draft);
    setBlocked(false);
    setChecked(null);
    setMessage(discard
      ? "已放弃原稿，采用最新正式作品。"
      : "已从最新正式作品开始重新编辑。原稿单独保留供复制，请自行重新填写需要修改的内容。");
  };
  const cancelEdit = () => {
    if (busy || refreshing || inFlight.current) return;
    // Discarding local input does not invalidate an in-flight AI detail read.
    if (recovering) setBlocked(true);
    setReference(null);
    setDraft(null);
    setMessage(null);
    setChecked(null);
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !draft || !request || !account?.canWrite() ||
      aiPending || busy ||
      refreshing ||
      inFlight.current ||
      recovering ||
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
    if (!aiReview.current?.beginEditorOperation()) return;
    inFlight.current = true;
    const sequence = ++readSequence.current;
    const isOriginalPage = captureCurrentPage();
    const active = () => isOriginalPage() && sequence === readSequence.current;
    setBusy(true);
    setMessage(null);
    setChecked(null);
    const readReceipt = (value: unknown) =>
      readSubmissionEditReceipt(value, draft.baseline, request);
    try {
      const payload = await fetchJson<unknown>(path, {
        method: "PATCH",
        expectedStatus: 200,
        signal: AbortSignal.timeout(30_000),
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(request),
      }, (value) => (resume) => {
        if (!active()) return;
        pendingWrite.current = { resume, receipt: readReceipt(value) };
        setProtectedWrite(true);
      });
      if (!active()) return;
      const result = readReceipt(payload);
      if (!result) {
        setBlocked(true);
        setMessage("保存响应不完整，结果待核对。原稿已保留，请先查看最新已保存作品。");
        return;
      }
      if (aiReview.current?.acceptEditorDetail(result)) acceptRead(result, sequence);
      setReference(null);
      setDraft(null);
      setMessage("本次提交已修改；提交编号和尝试次数保持不变。");
      inFlight.current = false;
      refreshPage();
    } catch (error) {
      if (!active() || isPageAccountMismatch(error)) return;
      if (error instanceof BrowserFetchJsonError && error.status < 500) {
        if (error.status === 401) {
          onAccessDenied(401);
          router.replace(paths.home);
          return;
        }
        setBlocked([403, 404, 409].includes(error.status));
        if (error.status === 409 && isSubmissionReviewStartedError(error.data))
          setReviewLocked(true);
        setMessage(getSubmissionEditError(error));
      } else {
        if (!pendingWrite.current && account.hasPendingWrite?.()) {
          setRequiresReopen(true);
          return;
        }
        setBlocked(true);
        setMessage(pendingWrite.current
          ? "已收到响应，原稿仍保留。请先核对当前账号和最新已保存作品。"
          : "网络中断、超时或服务异常，保存结果待核对。原稿已保留，请先查看最新已保存作品。");
      }
    } finally {
      if (active()) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  };

  if (requiresReopen) return null;
  const visibleContent = current && (
    <>
      <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
        <h2 className="text-base font-semibold text-zinc-900">修改本次提交</h2>
        <p>
          进入评阅前，可在参与资格与截止规则允许时修改同一份作品；教师仅查看不会锁定作品。
        </p>
        {aiPending && <p>AI 申请尚待确认，请先刷新下方详情核对评阅状态。</p>}
        {reference && <DraftReference draft={reference} />}
        {!draft ? (
          <button
            type="button"
            onClick={startEdit}
            disabled={!startBaseline || aiPending || busy || refreshing}
            className="rounded-md bg-zinc-900 px-4 py-2 text-white disabled:bg-zinc-400"
          >
            修改本次提交
          </button>
        ) : (
          <form onSubmit={save} className="min-w-0 space-y-3">
            {recovering && <h3 className="font-semibold">本轮草稿（起点版本 {draft.baseline.version}，保留供复制）</h3>}
            {recovering && <p className="whitespace-pre-wrap break-all">原语言值：{draft.language}</p>}
            <fieldset
              disabled={busy || refreshing}
              className="min-w-0 space-y-3"
            >
              <label className="block">
                编程语言
                <select
                  required
                  disabled={recovering}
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
                  readOnly={recovering}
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
                  readOnly={recovering}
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
                    disabled={!request || recovering || aiPending || busy || refreshing}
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
                ? "作品或课堂规则的版本已变化。当前输入仍基于开始修改时的版本，请核对最新正式记录。"
                : draft
                  ? "当前修改需要先核对最新已保存作品，确认当前版本与修改资格后再继续。"
                  : "请先查看最新已保存作品，核对当前版本与修改资格后再开始修改。"}
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={aiPending || busy || refreshing}
                onClick={() => void checkCurrent()}
                className="text-blue-700 underline disabled:text-zinc-500"
              >
                查看最新已保存作品
              </button>
              {restart && (
                <>
                  <button type="button" disabled={aiPending || busy || refreshing}
                    onClick={() => confirmCurrent("discard")}
                    className="text-blue-700 underline disabled:text-zinc-500">
                    {restart.requiresConfirmation
                      ? "放弃本轮草稿和上一份参考原稿，采用最新正式记录"
                      : "放弃原稿，采用最新正式记录"}
                  </button>
                  <button type="button" disabled={aiPending || busy || refreshing}
                    onClick={() => confirmCurrent("restart")}
                    className="rounded-md bg-zinc-900 px-3 py-2 text-white disabled:bg-zinc-400">
                    基于最新正式记录重新编辑
                  </button>
                </>
              )}
            </div>
            {replacement && restart && (
              <ConfirmDialog
                title="替换上一份参考原稿？"
                description="重新编辑后，将保留本轮草稿作为参考，并替换上一份参考原稿。若仍需上一份原稿，请先取消并复制其中的内容。"
                confirmLabel="替换并重新编辑"
                destructive
                onCancel={() => setReplacement(null)}
                onConfirm={() => confirmCurrent("replace")}
              />
            )}
            {checked && !isSubmissionEditCurrent(checked, current) ? (
              <p className="text-amber-900">已核对的版本已不是当前版本，请重新查看最新已保存作品。</p>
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
      {recovering && (
        <p className="whitespace-pre-wrap break-all text-sm">
          {checked && isSubmissionEditCurrent(checked, current) ? "最新正式作品" : "当前已读取的正式作品"}
          {" · "}作品版本 {current.version} · 课堂版本 {current.classroomTaskVersion} · 内容版本 {current.contentRevision}
          {" · "}语言原值：{current.language}
        </p>
      )}
      <SubmissionContent detail={current} />
    </>
  );

  return (
    <>
      {current ? (
        <>
          {overview}
          <SubmissionOverview detail={current} reviewLocked={isReviewLocked} />
          <button type="button" disabled={refreshing} className="text-sm text-blue-700 underline"
            onClick={() => inFlight.current ? router.refresh() : refreshPage()}>
            刷新作品及反馈
          </button>
        </>
      ) : (
        <>
          {context && protectedWrite && unavailable === null ? (
            <div role="status" className="space-y-3 rounded-lg bg-amber-50 p-4">
              <p>{message}</p>
              <button type="button" disabled={busy || refreshing}
                onClick={() => void checkCurrent()} className="text-blue-700 underline">
                核对账号与最新已保存作品
              </button>
            </div>
          ) : context === null ? loadError : unavailable === "viewer" ? (
            <ErrorState status={503} title="当前账号身份无法确认" />
          ) : (
            <ErrorState status={unavailable ?? 500} title="提交详情加载失败" />
          )}
          {!context || !protectedWrite || unavailable !== null ? (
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
        status={current?.aiFeedbackStatus}
        review={current?.aiReview}
        editorBusy={busy || refreshing}
        requestBlocked={blocked && !checked}
        onReviewChange={onReviewChange}
        hasUnsavedChanges={Boolean(request)}
        autoRefresh
        suspended={!current}
        viewer={{ id: viewerId, role: "STUDENT" }}
        pageResult={context}
        pageRecoveryPending={refreshing}
        beginDetailRead={beginDetailRead}
        onReadAccepted={acceptSnapshot}
        onReadUnavailable={suspendRead}
      />
      {current && snapshot && (
        saved && saved !== snapshot.detail ? (
          <p role="status">反馈列表待刷新，请刷新详情核对。</p>
        ) : (
          <SubmissionFeedbackHistory items={snapshot.feedback.items} />
        )
      )}
    </>
  );
}

function DraftReference({ draft }: { draft: SubmissionEditDraft }) {
  return (
    <section className="min-w-0 space-y-2 rounded-md bg-amber-50 p-3">
      <h3 className="font-medium">上一份参考原稿（起点版本 {draft.baseline.version}，不会自动写入新版本）</h3>
      <p className="whitespace-pre-wrap break-all">语言原值：{draft.language}</p>
      <pre className="max-h-64 overflow-auto whitespace-pre rounded bg-white p-2">{draft.codeText}</pre>
      <p className="whitespace-pre-wrap break-all">提交说明：{draft.submissionNote || "未填写提交说明"}</p>
    </section>
  );
}

function SubmissionOverview({
  detail, reviewLocked,
}: { detail: SubmissionDetailResponse; reviewLocked: boolean }) {
  const lateDurationText = detail.isLate ? toDisplayLateDuration(detail.lateBySeconds) : undefined;
  return (
    <section className="break-words rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
      <div className="grid gap-2 md:grid-cols-2">
        <p>任务标题：{toDisplayText(detail.taskTitle)}</p>
        <p>语言：<span className="whitespace-pre-wrap">{getSubmissionLanguageLabel(detail.language)}</span></p>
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
          {reviewLocked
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

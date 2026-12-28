"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useTransition } from "react";
import type { FormEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ErrorState } from "@/components/blocks/ErrorState";
import {
  LayoutIdentityUnavailable,
  usePageLayoutAccount,
} from "@/components/layout/PageAccountBoundary";
import { isDefiniteCreateRejection, isPageAccountMismatch } from "@/lib/api/browser-client";
import { isRecordVersionConflict } from "@/lib/api/record-version";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { readCreatedSubmissionId } from "@/lib/api/types-student";
import { SUBMISSION_LANGUAGE_OPTIONS } from "@/lib/learning-tasks/submission-language";
import {
  getSubmissionRuleCheck,
  getTaskHistoryConfirmation,
  readTaskSubmissionHistoryForViewer,
  type TaskHistoryCheck,
  type TaskHistoryReadProblem,
} from "@/lib/learning-tasks/read-task-submission-history";
import {
  buildTextSubmissionRequest,
  canCreateTextSubmission,
  getSavedSubmissionHref,
  getTextSubmissionError,
  countCodePoints,
  getSubmissionTextError,
  SUBMISSION_NOTE_MAX_CODE_POINTS,
} from "@/lib/learning-tasks/text-submission";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { toDisplayDate } from "@/lib/ui/format";

export type SubmissionFormDetail = {
  canSubmit: boolean;
  submitDisabledMessage: string;
  identity: string;
  viewerId: string;
  taskId: string;
  version: number;
  dueAt?: string;
  allowsLate: boolean;
  historyIds: string[] | null;
};

type SubmissionTarget = {
  classroomId: string;
  classroomTaskId: string;
};

type SubmissionFormProps = SubmissionTarget & {
  detail: SubmissionFormDetail | null;
  historyQuery: string;
  overview: ReactNode;
  history?: ReactNode;
};

type SubmissionErrorState = {
  status?: number;
  summary: string;
};

type AccountRecovery = {
  resume: () => boolean;
  submissionId?: string;
};

type SubmissionHistoryRecovery = {
  check: TaskHistoryCheck;
  account?: AccountRecovery;
};

type SubmissionHistoryAccess =
  | Extract<TaskHistoryReadProblem, { mode: "denied" }>
  | (Extract<TaskHistoryReadProblem, { mode: "unavailable" }> & {
      restoreFrom?: SubmissionFormDetail | null;
    });

const SubmissionHistoryRefresh = createContext<{
  refreshing: boolean;
  refresh: () => void;
} | null>(null);

export function SubmissionHistoryRefreshButton({ label }: { label: string }) {
  const historyRefresh = useContext(SubmissionHistoryRefresh);
  return (
    <button
      type="button"
      disabled={!historyRefresh || historyRefresh.refreshing}
      onClick={historyRefresh?.refresh}
      className="text-sm text-blue-700 underline disabled:text-zinc-500"
    >
      {label}
    </button>
  );
}

export function SubmissionForm({
  detail,
  historyQuery,
  overview,
  history,
  ...target
}: SubmissionFormProps) {
  const router = useRouter();
  const fetchJson = usePageFetch();
  const captureCurrentPage = useCurrentPage();
  const layout = usePageLayoutAccount();
  const suspended = layout?.suspended === true;
  const mismatched =
    !!layout && !suspended && !!detail && layout.accountId !== detail.viewerId;
  const [lastConfirmed, setLastConfirmed] = useState(suspended || mismatched ? null : detail);
  const [checkedVersion, setCheckedVersion] = useState<number | null>(null);
  const [refreshing, startRefresh] = useTransition();
  const [reading, setReading] = useState(false);
  const readLock = useRef(false);
  const [requiresReopen, setRequiresReopen] = useState(false);
  const [recovery, setRecovery] = useState<SubmissionHistoryRecovery | null>(null);
  const [historyAccess, setHistoryAccess] = useState<SubmissionHistoryAccess | null>(null);
  const recoveryRef = useRef<SubmissionHistoryRecovery | null>(null);
  // A late server render cannot undo a fresher client read or change the linked task.
  const stale = !!detail && (
    (!!lastConfirmed && (lastConfirmed.identity !== detail.identity ||
      detail.version < lastConfirmed.version)) ||
    (checkedVersion !== null && detail.version < checkedVersion)
  );
  const pageDetail = suspended || mismatched || stale ? null : detail;
  const viewer = pageDetail ?? lastConfirmed;
  const identity = viewer?.identity ?? null;
  const pageIdentity = pageDetail?.identity ?? null;
  const readablePage = useRef<object | null>(null);
  useLayoutEffect(() => {
    readablePage.current = identity && !mismatched ? {} : null;
    return () => {
      readablePage.current = null;
    };
  }, [identity, mismatched, pageIdentity, historyQuery, suspended]);
  if (pageDetail && pageDetail !== lastConfirmed) setLastConfirmed(pageDetail);
  if (mismatched && historyAccess?.mode !== "denied") {
    setHistoryAccess({ mode: "denied", status: 403 });
    setRecovery(null);
  }
  const deniedStatus = historyAccess?.mode === "denied" ? historyAccess.status : mismatched ? 403 : null;
  if (deniedStatus !== null) {
    return (
      <section className="space-y-4">
        <ErrorState
          status={deniedStatus}
          description={deniedStatus === 403 ? "无权限访问该任务详情。" : undefined}
        />
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="text-sm text-blue-700 underline"
        >
          重新打开任务详情
        </button>
      </section>
    );
  }

  // The browser read verifies access. Restore the server-rendered task and form
  // only after the subsequent refresh delivers a fresh view of that task.
  const problem = historyAccess?.mode === "unavailable" ? historyAccess : null;
  const restored =
    problem?.restoreFrom !== undefined &&
    pageDetail &&
    pageDetail !== problem.restoreFrom &&
    pageIdentity === lastConfirmed?.identity &&
    pageDetail.historyIds !== null;
  if (restored) setHistoryAccess(null);
  const unavailable = restored ? null : problem;
  const verified = unavailable ? null : pageDetail;

  const pending = recovery;
  const displayedHistory = verified?.historyIds ?? null;
  const updateRecovery = (next: SubmissionHistoryRecovery | null) => {
    recoveryRef.current = next;
    setRecovery(next);
  };
  const refreshHistory = async (checkRules = false) => {
    if (refreshing || readLock.current || suspended) return;
    const current = recoveryRef.current;
    if (!viewer || (!current && !checkRules && !unavailable)) {
      startRefresh(() => router.refresh());
      return;
    }
    readLock.current = true;
    setReading(true);
    const checking = current && { ...current, check: "reading" as const };
    const readScope = readablePage.current;
    const isOriginalPage = captureCurrentPage();
    const isOriginalRead = () => isOriginalPage() && recoveryRef.current === checking;
    updateRecovery(checking);
    const isCurrent = () =>
      isOriginalRead() && readScope !== null && readablePage.current === readScope;
    const result = await readTaskSubmissionHistoryForViewer(
      target.classroomId,
      target.classroomTaskId,
      viewer.viewerId,
      historyQuery,
      fetchJson,
      isCurrent,
    );
    if (!isOriginalPage()) return;
    readLock.current = false;
    setReading(false);
    if (!isOriginalRead()) return;
    const failed = current && { ...current, check: "failed" as const };
    if (!result || !isCurrent()) {
      updateRecovery(failed);
    } else if (result.mode === "denied") {
      updateRecovery(null);
      setHistoryAccess(result);
    } else if (result.mode === "unavailable") {
      updateRecovery(failed);
      setHistoryAccess(result);
    } else if (result.taskId !== viewer.taskId || result.version < viewer.version ||
      (checkedVersion !== null && result.version < checkedVersion)) {
      updateRecovery(failed);
      setHistoryAccess({ mode: "unavailable", status: 503 });
    } else {
      setCheckedVersion(result.version);
      updateRecovery(current && { ...current, check: result.ids });
      if (unavailable) setHistoryAccess({ ...unavailable, restoreFrom: detail });
      startRefresh(() => router.refresh());
    }
  };
  const busy = refreshing || reading;
  const confirmation = getTaskHistoryConfirmation(pending?.check, displayedHistory, busy);
  const receiptId = pending?.account?.submissionId;
  const awaitingIdentity = pending?.account && (confirmation !== "here" ||
    (receiptId && !displayedHistory?.includes(receiptId.toLowerCase())));
  const protect = suspended || requiresReopen || !!unavailable || stale || !!awaitingIdentity;

  return (
    <section className="min-w-0 space-y-4">
      <SubmissionHistoryRefresh.Provider
        value={{ refreshing: busy, refresh: () => refreshHistory() }}
      >
        {suspended ? <LayoutIdentityUnavailable /> : requiresReopen ? null : unavailable || stale ? (
          <>
            <ErrorState status={unavailable?.status ?? 503} title="暂时无法确认任务详情与提交历史" />
            <SubmissionHistoryRefreshButton label="重试加载任务详情" />
          </>
        ) : awaitingIdentity ? (
          <>
            <p role="alert">提交后需确认当前账号与提交历史。原稿已保留，请先核对。</p>
            <SubmissionHistoryRefreshButton label="核对账号与提交历史" />
          </>
        ) : overview}
        {identity !== null ? (
          <SubmissionEditor
            key={identity}
            {...target}
            eligibility={protect ? null : verified}
            refreshing={busy}
            checkedVersion={checkedVersion}
            onCheckRules={() => refreshHistory(true)}
            onBeginWrite={() => setCheckedVersion(null)}
            onUnauthorized={() => setHistoryAccess({ mode: "denied", status: 401 })}
            onRequireReopen={() => setRequiresReopen(true)}
            resultUncertain={pending !== null}
            hasPendingResult={() => !!recoveryRef.current || readLock.current}
            onResultUncertain={(account) => updateRecovery({ check: "unstarted", account })}
            receiptId={receiptId}
            canConfirmHistory={confirmation !== null}
            externalCheck={pending?.check === "unstarted"}
            historyCheckFailed={pending?.check === "failed" ||
              (!!pending && Array.isArray(pending.check) && !refreshing && confirmation !== "here")}
            onConfirmHistory={() => {
              if (recoveryRef.current !== pending || !verified || protect || !confirmation) return false;
              if (pending?.account && !pending.account.resume()) return false;
              updateRecovery(null);
              return true;
            }}
          />
        ) : null}
        {verified && !protect ? history : null}
      </SubmissionHistoryRefresh.Provider>
    </section>
  );
}

function SubmissionEditor({
  classroomId,
  classroomTaskId,
  eligibility,
  refreshing,
  checkedVersion,
  onCheckRules,
  onBeginWrite,
  onUnauthorized,
  onRequireReopen,
  resultUncertain,
  hasPendingResult,
  onResultUncertain,
  receiptId,
  canConfirmHistory,
  externalCheck,
  historyCheckFailed,
  onConfirmHistory,
}: SubmissionTarget & {
  eligibility: SubmissionFormDetail | null;
  refreshing: boolean;
  checkedVersion: number | null;
  onCheckRules: () => void;
  onBeginWrite: () => void;
  onUnauthorized: () => void;
  onRequireReopen: () => void;
  resultUncertain: boolean;
  hasPendingResult: () => boolean;
  onResultUncertain: (account?: AccountRecovery) => void;
  receiptId?: string;
  canConfirmHistory: boolean;
  externalCheck: boolean;
  historyCheckFailed: boolean;
  onConfirmHistory: () => boolean;
}) {
  const router = useRouter();
  const fetchJson = usePageFetch();
  const account = useContext(PageAccountContext);
  const captureCurrentPage = useCurrentPage();
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const [rejection, setRejection] = useState<"version" | "eligibility" | null>(null);
  const [language, setLanguage] = useState("auto");
  const [codeText, setCodeText] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<SubmissionErrorState | null>(
    null,
  );
  const [submissionNote, setSubmissionNote] = useState("");
  const inFlight = useRef(false);
  const savedSubmissionIdRef = useRef<string | null>(null);
  const [savedSubmission, setSavedSubmission] = useState<{
    id: string;
    href: string;
  } | null>(null);
  const noteLength = countCodePoints(submissionNote);
  const hasDraft =
    language !== "auto" || codeText !== "" || submissionNote !== "";
  const deadline = eligibility && !eligibility.allowsLate ? eligibility.dueAt : undefined;
  const [expired, setExpired] = useState<string | null>(null);
  useEffect(() => {
    if (!deadline) return;
    let timer: ReturnType<typeof setTimeout>;
    const end = Date.parse(deadline);
    const schedule = () => {
      timer = setTimeout(() => {
        if (Date.now() > end) setExpired(deadline);
        else schedule();
      }, Math.min(Math.max(end - Date.now() + 1, 0), 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [deadline]);

  if (!eligibility) return null;
  const { version, taskId, viewerId, dueAt, allowsLate } = eligibility;
  const canSubmit = eligibility.canSubmit && expired !== deadline;
  const submitDisabledMessage = eligibility.canSubmit && expired === deadline
    ? "该任务已截止，且教师未允许迟交，不能继续提交。"
    : eligibility.submitDisabledMessage;
  const ruleCheck = getSubmissionRuleCheck(
    draftVersion,
    version,
    rejection !== null,
    rejection === "version" && version === draftVersion ? null : checkedVersion,
  );
  const locked = refreshing || resultUncertain || ruleCheck !== "current";
  const readOnly = !canSubmit || resultUncertain || ruleCheck !== "current";
  if (!hasDraft && !resultUncertain && !rejection && draftVersion !== null) setDraftVersion(null);
  function startDraft() {
    if (draftVersion === null) setDraftVersion(version);
  }
  function openSaved(submissionId: string) {
    const href = getSavedSubmissionHref(submissionId, classroomId, classroomTaskId);
    savedSubmissionIdRef.current = submissionId;
    setSavedSubmission({ id: submissionId, href });
    router.push(href);
    // Invalidate the pre-submit task snapshot kept for browser Back.
    router.refresh();
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (
      !canSubmit || locked || draftVersion === null || !account?.canWrite() ||
      !canCreateTextSubmission(
        inFlight.current,
        hasPendingResult(),
        savedSubmissionIdRef.current,
      )
    )
      return;
    if (deadline && Date.now() > Date.parse(deadline)) {
      setExpired(deadline);
      return;
    }
    const textError = getSubmissionTextError(codeText, submissionNote);
    if (textError) {
      setErrorState({ summary: textError });
      return;
    }
    const requestBody = buildTextSubmissionRequest(
      codeText,
      language,
      submissionNote,
      draftVersion,
    );
    const target = { studentId: viewerId, classroomTaskId, taskId };
    const isOriginalPage = captureCurrentPage();
    if (!isOriginalPage()) return;
    inFlight.current = true;
    onBeginWrite();
    setIsSubmitting(true);
    setErrorState(null);

    let recovery: AccountRecovery | undefined;
    try {
      const payload = await fetchJson<unknown>(
        `classrooms/${encodeURIComponent(classroomId)}/tasks/${encodeURIComponent(classroomTaskId)}/submissions`,
        {
          method: "POST",
          expectedStatus: 201,
          signal: AbortSignal.timeout(30_000),
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(requestBody),
        },
        (receipt) => (resume) => {
          recovery = { resume, submissionId: readCreatedSubmissionId(receipt, target, requestBody) };
        },
      );

      if (!isOriginalPage()) return;
      const submissionId = readCreatedSubmissionId(payload, target, requestBody);
      if (!submissionId) {
        onResultUncertain();
        setErrorState({
          summary: "提交回执无法确认，请到任务提交历史核对。",
        });
        return;
      }
      openSaved(submissionId);
    } catch (error) {
      // A navigation failure cannot turn an already saved work into another POST.
      if (!isOriginalPage() || savedSubmissionIdRef.current || isPageAccountMismatch(error)) return;
      if (isDefiniteCreateRejection(error)) {
        if (error.status === 401) return onUnauthorized();
        const versionConflict = isRecordVersionConflict(error);
        if ([403, 404, 409].includes(error.status)) {
          setRejection(versionConflict ? "version" : "eligibility");
        }
        setErrorState({
          status: error.status,
          summary: versionConflict
            ? "课堂任务版本已变化。原稿已保留，请核对最新课堂规则。"
            : getTextSubmissionError(error.status, error.data),
        });
      } else {
        // An unexpected status can leave the account boundary with no resumable receipt.
        if (!recovery && account.hasPendingWrite?.()) return onRequireReopen();
        onResultUncertain(recovery);
        setErrorState({
          summary: "提交结果未确认，请先核对提交历史，避免重复提交。",
        });
      }
    } finally {
      if (isOriginalPage()) {
        inFlight.current = false;
        setIsSubmitting(false);
      }
    }
  };
  if (
    !canSubmit &&
    !hasDraft &&
    !isSubmitting &&
    !savedSubmission &&
    !resultUncertain
  ) {
    return (
      <section className="rounded-lg border border-zinc-200 bg-zinc-50 p-4 text-sm">
        <h2 className="text-sm font-semibold text-zinc-900">提交作业</h2>
        <p className="mt-2 text-zinc-600">{submitDisabledMessage}</p>
        <button
          type="button"
          disabled
          title={submitDisabledMessage}
          className="mt-3 rounded-md bg-zinc-300 px-4 py-2 text-sm font-medium text-zinc-600 disabled:cursor-not-allowed"
        >
          提交作业
        </button>
      </section>
    );
  }

  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900">
      <h2 className="text-sm font-semibold text-zinc-900">提交作业</h2>
      {canSubmit ? null : (
        <p className="mt-2 text-sm text-zinc-600">{submitDisabledMessage}</p>
      )}
      <form onSubmit={handleSubmit} className="mt-3">
        <fieldset
          disabled={isSubmitting || savedSubmission !== null}
          className="min-w-0 space-y-3"
        >
          <div className="space-y-1">
            <label
              className="block text-sm font-medium text-zinc-800"
              htmlFor="submission-language"
            >
              编程语言
            </label>
            <select
              id="submission-language"
              required
              disabled={readOnly}
              value={language}
              onChange={(event) => {
                startDraft();
                setLanguage(event.target.value);
              }}
              className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm outline-none focus:border-zinc-500"
            >
              {SUBMISSION_LANGUAGE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <p className="text-xs text-zinc-500">
              未指定具体语言时，将优先按代码内容自动识别。
            </p>
          </div>

          <div className="space-y-1">
            <label
              className="block text-sm font-medium text-zinc-800"
              htmlFor="submission-code-text"
            >
              代码内容
            </label>
            <textarea
              id="submission-code-text"
              required={!readOnly}
              readOnly={readOnly}
              value={codeText}
              onChange={(event) => {
                startDraft();
                setCodeText(event.target.value);
              }}
              rows={16}
              className="w-full resize-y rounded-md border border-zinc-300 px-3 py-2 text-sm outline-none focus:border-zinc-500"
              placeholder="请输入要提交的代码内容"
            />
            <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-xs text-zinc-600">
              <p>普通单文件代码可直接粘贴提交，无需添加标记。</p>
              <p className="mt-1">
                如果代码分散在多个文件中，可使用 FILE
                标记分隔不同文件。示例中的文件名可替换为自己的文件名或相对路径，例如
                main.py、Main.java、index.html。
              </p>
              <details className="mt-2">
                <summary className="cursor-pointer text-xs font-medium text-zinc-700">
                  多文件代码粘贴格式示例
                </summary>
                <pre className="mt-2 overflow-auto whitespace-pre-wrap rounded-md border border-zinc-200 bg-white p-3 text-xs text-zinc-800">
                  {
                    "===== FILE: src/file-a.ext =====\n第一个文件的代码内容\n\n===== FILE: src/file-b.ext =====\n第二个文件的代码内容"
                  }
                </pre>
              </details>
            </div>
          </div>

          <div className="space-y-1">
            <label
              className="block text-sm font-medium text-zinc-800"
              htmlFor="submission-note"
            >
              提交说明（可选）
            </label>
            <textarea
              id="submission-note"
              readOnly={readOnly}
              value={submissionNote}
              onChange={(event) => {
                startDraft();
                setSubmissionNote(event.target.value);
              }}
              rows={16}
              aria-describedby="submission-note-hint"
              aria-invalid={noteLength > SUBMISSION_NOTE_MAX_CODE_POINTS}
              className="w-full resize-y rounded-md border border-zinc-300 px-3 py-2 text-sm outline-none focus:border-zinc-500"
              placeholder="例如设计思路、实际运行核对、修订过程或 AI 协作说明；按任务要求填写即可。"
            />
            <p
              id="submission-note-hint"
              className={
                noteLength > SUBMISSION_NOTE_MAX_CODE_POINTS
                  ? "text-xs text-red-700"
                  : "text-xs text-zinc-500"
              }
            >
              {noteLength.toLocaleString()} / 20,000 个 Unicode
              码点。说明独立保存，保留原文格式。
            </p>
          </div>

          <button
            type="submit"
            disabled={
              !canSubmit || locked ||
              !canCreateTextSubmission(
                isSubmitting,
                resultUncertain,
                savedSubmission?.id ?? null,
              )
            }
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-500"
          >
            {savedSubmission
              ? "已保存"
              : isSubmitting
                ? "提交中..."
                : "提交作业"}
          </button>
        </fieldset>
      </form>

      {savedSubmission ? (
        <div role="status" className="mt-4 space-y-2 text-sm text-zinc-700">
          <p>作业已保存，正在打开详情。</p>
          <Link href={savedSubmission.href} className="text-blue-700 underline">
            打开本次已保存的提交详情
          </Link>
        </div>
      ) : null}

      {errorState && !receiptId ? (
        <div className="mt-4">
          <ErrorState
            status={errorState.status}
            title={resultUncertain ? "提交结果待核对" : "暂未完成提交"}
            description={errorState.summary}
          />
        </div>
      ) : null}

      {ruleCheck !== "current" && !isSubmitting && !savedSubmission && !receiptId ? (
        <section className="mt-4 space-y-2 rounded-md bg-amber-50 p-3 text-sm text-amber-950">
          <p role="status">
            请核对课堂规则。原稿依据的版本为 {draftVersion}，当前显示版本为 {version}。
          </p>
          <p>
            截止时间：{dueAt === undefined ? "未设置" : toDisplayDate(dueAt)}。
            {allowsLate ? "允许迟交。" : "不允许迟交。"}
            {!canSubmit ? submitDisabledMessage
              : rejection && ruleCheck === "read" ? "请重新读取以确认提交资格。" : "当前允许提交。"}
          </p>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={onCheckRules}
              disabled={refreshing}
              className="text-blue-700 underline disabled:text-zinc-500"
            >
              读取最新课堂规则
            </button>
            {canSubmit && ruleCheck === "confirm" ? (
              <button
                type="button"
                disabled={refreshing}
                className="text-blue-700 underline disabled:text-zinc-500"
                onClick={() => {
                  if (deadline && Date.now() > Date.parse(deadline)) {
                    setExpired(deadline);
                    return;
                  }
                  setDraftVersion(version);
                  setRejection(null);
                  if (!resultUncertain) setErrorState(null);
                }}
              >
                已核对最新课堂规则，保留原稿继续编辑
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      {resultUncertain ? (
        <div className="mt-3 flex flex-wrap gap-3 text-sm">
          <p className="basis-full text-zinc-700">
            {receiptId
              ? "已取得保存回执，请核对本次提交后打开详情。"
              : "核对历史后，请自行决定是否再次提交。再次提交可能新增一次尝试。"}
          </p>
          <SubmissionHistoryRefreshButton label="刷新任务提交历史" />
          <button
            type="button"
            disabled={!canConfirmHistory}
            onClick={() => {
              if (!onConfirmHistory()) return;
              setErrorState(null);
              if (receiptId) openSaved(receiptId);
            }}
            className="text-zinc-700 underline disabled:text-zinc-500"
          >
            {receiptId ? "已核对历史，打开已保存的作品"
              : externalCheck ? "已在其他标签核对，继续编辑" : "已核对历史，继续编辑"}
          </button>
          {historyCheckFailed ? (
            <p role="status" className="basis-full text-zinc-700">
              提交历史核对未完成，请刷新后重试。
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

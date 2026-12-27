"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { LayoutIdentityUnavailable, usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { isSameObjectId } from "@/lib/api/object-id";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import {
  isRemovalBlocked,
  submitMemberRemoval,
  updateMemberRemovalFeedback,
  type MemberRemovalFeedback,
  type RemovalTarget,
} from "@/lib/classroom-member-removal";

const RemovalFeedbackContext = createContext<{
  feedback: ReadonlyMap<string, MemberRemovalFeedback>;
  suspended: boolean;
  remove: (target: RemovalTarget, trigger: HTMLButtonElement | null) => void;
} | null>(null);

export function ClassroomMemberRemovalFeedback({
  children,
  heading,
  summary,
  teacherId,
  validPageHref,
}: {
  children: ReactNode;
  heading?: ReactNode;
  summary: ReactNode;
  teacherId?: string;
  validPageHref?: string;
}) {
  const router = useRouter();
  const fetchJson = usePageFetch();
  const account = useContext(PageAccountContext);
  const layoutSuspended = usePageLayoutAccount()?.suspended === true;
  const layoutUnavailable = useRef(layoutSuspended);
  const captureCurrentPage = useCurrentPage();
  const summaryRef = useRef<HTMLDivElement>(null);
  const pending = useRef(new Set<string>());
  const [refreshing, startRefresh] = useTransition();
  const [paused, setPaused] = useState(false);
  const wrongOwner = teacherId !== undefined && !isSameObjectId(teacherId, account?.expectedUserId);
  const [feedback, setFeedback] = useState<
    ReadonlyMap<string, MemberRemovalFeedback>
  >(() => new Map());

  useLayoutEffect(() => {
    layoutUnavailable.current = layoutSuspended;
  }, [layoutSuspended]);

  useEffect(() => {
    if (!layoutSuspended && !wrongOwner && validPageHref) router.replace(validPageHref, { scroll: false });
  }, [layoutSuspended, wrongOwner, router, validPageHref]);

  if (layoutSuspended) return <LayoutIdentityUnavailable />;
  if (wrongOwner) return <p role="alert">请重新打开页面核对账号。</p>;

  const refresh = () => startRefresh(() => router.refresh());
  const report = (id: string, result: MemberRemovalFeedback | null) => {
    setFeedback((current) => updateMemberRemovalFeedback(current, id, result));
  };

  // Keep in-flight operations with the summary when a row leaves the current page.
  const remove = async (target: RemovalTarget, trigger: HTMLButtonElement | null) => {
    const id = target.studentUserId.toLowerCase();
    if (paused || !account?.canWrite() || pending.current.has(id) ||
      isRemovalBlocked(feedback.get(id), target.enrollmentVersion)) return;
    const isOriginalPage = captureCurrentPage();
    const isOriginalAccount = account.capture();
    pending.current.add(id);
    report(id, { kind: "pending", studentName: target.studentName });
    try {
      const result = await submitMemberRemoval(target, account.expectedUserId, fetchJson);
      if (!isOriginalPage() || !isOriginalAccount()) return;
      // A temporary layout outage ends with the next verified render.
      if (!account.canWrite() && !layoutUnavailable.current) setPaused(true);
      report(id, result);
      if (trigger?.closest("tr")?.contains(document.activeElement)) summaryRef.current?.focus();
      if (result.kind === "success") refresh();
    } finally {
      pending.current.delete(id);
    }
  };

  return (
    <RemovalFeedbackContext.Provider value={{ feedback, remove, suspended: paused }}>
      {heading}
      <div className="space-y-4">
        <div ref={summaryRef} tabIndex={-1} className="break-words text-sm text-zinc-600">
          <p role={validPageHref ? "status" : undefined}>
            {validPageHref ? "正在加载班级成员列表…" : summary}
          </p>
          {Array.from(feedback, ([studentUserId, result]) =>
            result.kind === "success" ? (
              <p key={studentUserId} role="status" className="mt-2 text-emerald-700">
                {result.message}
              </p>
            ) : result.kind === "pending" ? (
              <p key={studentUserId} role="status" className="mt-2">
                正在移出{result.studentName}…
              </p>
            ) : result.kind === "error" ? (
              <div key={studentUserId} role="alert" className="mt-2">
                <ErrorState
                  status={result.status}
                  title={`移除成员失败：${result.studentName}`}
                  description={result.summary}
                />
                {result.status === 404 ? (
                  <button type="button" disabled={refreshing} onClick={refresh} className="mt-2 text-blue-700 underline">
                    刷新名册
                  </button>
                ) : null}
              </div>
            ) : (
              <div key={studentUserId} className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-950">
                <p role="status">{result.studentName}：{result.summary}</p>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <button type="button" disabled={refreshing} onClick={refresh} className="text-blue-700 underline">
                    {refreshing ? "正在刷新…" : "刷新名册"}
                  </button>
                  {result.kind === "unknown" && !paused ? (
                    <button
                      type="button"
                      disabled={refreshing}
                      onClick={() => report(studentUserId, null)}
                      className="rounded-md border border-amber-300 px-3 py-1.5 hover:bg-amber-100"
                    >
                      已核对，结束本次操作
                    </button>
                  ) : null}
                </div>
              </div>
            ),
          )}
        </div>
        {validPageHref ? null : children}
      </div>
    </RemovalFeedbackContext.Provider>
  );
}

export function ClassroomMemberRow({
  studentUserId,
  enrollmentVersion,
  children,
}: Pick<RemovalTarget, "studentUserId" | "enrollmentVersion"> & { children: ReactNode }) {
  const context = useContext(RemovalFeedbackContext);
  const [latest, setLatest] = useState(enrollmentVersion);
  if (enrollmentVersion > latest) setLatest(enrollmentVersion);
  const result = context?.feedback.get(studentUserId.toLowerCase());
  const stale = enrollmentVersion < latest ||
    (result?.kind === "success" && enrollmentVersion < result.removedVersion);
  return (
    <tr className="border-t border-zinc-100 align-top">
      {stale ? (
        <td colSpan={5} className="px-4 py-3">
          当前成员信息已过期，<RefreshButton label="刷新名册" />
        </td>
      ) : children}
    </tr>
  );
}

export function RemoveStudentButton({
  classroomId,
  studentUserId,
  studentName,
  enrollmentVersion,
}: RemovalTarget) {
  const context = useContext(RemovalFeedbackContext);
  const [target, setTarget] = useState<RemovalTarget | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (!context) {
    throw new Error("RemoveStudentButton requires a classroom member feedback area.");
  }

  const result = context.feedback.get(studentUserId.toLowerCase());
  const blocked = context.suspended || isRemovalBlocked(result, enrollmentVersion);

  return (
    <div className="space-y-2">
      <button
        ref={triggerRef}
        type="button"
        onClick={(event) => {
          if (blocked || target) return;
          event.currentTarget.focus();
          setTarget({ classroomId, studentUserId, studentName, enrollmentVersion });
        }}
        disabled={context.suspended}
        aria-disabled={blocked}
        aria-haspopup="dialog"
        className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white aria-disabled:cursor-not-allowed aria-disabled:bg-zinc-400"
      >
        {result?.kind === "pending" ? "移除中..." : "移除"}
      </button>

      {target ? (
        <ConfirmDialog
          title={`移出成员：${target.studentName}`}
          description="移出后，该成员将从当前班级名单中移除。已有提交等历史记录会保留。"
          confirmLabel="移出成员"
          destructive
          onCancel={() => setTarget(null)}
          onConfirm={() => {
            setTarget(null);
            if (!blocked) context.remove(target, triggerRef.current);
          }}
        />
      ) : null}
    </div>
  );
}

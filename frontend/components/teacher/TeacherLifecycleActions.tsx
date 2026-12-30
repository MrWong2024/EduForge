"use client";

import { useContext, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { FloatingMoreMenu } from "@/components/blocks/FloatingMoreMenu";
import { isSameObjectId } from "@/lib/api/object-id";
import { PageAccountContext } from "@/lib/api/use-page-fetch";
import type {
  LifecycleAction,
  LifecycleConfirmation,
  LifecycleTarget,
} from "@/lib/teacher-resource-lifecycle";
import { useTeacherLifecycleList } from "./TeacherLifecycleList";

const labels = { archive: "归档", restore: "恢复", delete: "删除" };

export function TeacherLifecycleActions({
  target,
  hasStatusFilter,
}: {
  target: LifecycleTarget;
  hasStatusFilter: boolean;
}) {
  const account = useContext(PageAccountContext);
  const router = useRouter();
  const { operations, run, dismiss } = useTeacherLifecycleList();
  const [confirmation, setConfirmation] = useState<LifecycleConfirmation | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const triggerRef = useRef<HTMLButtonElement>(null);

  const name = target.resource === "course" ? "课程" : "班级";
  const descriptions = {
    archive: `归档后，该${name}默认不再显示在进行中列表，历史数据会保留。`,
    restore: `恢复后，该${name}将重新出现在进行中列表。`,
    delete: `仅空${name}允许删除。删除后不可恢复。`,
  };
  const statusAction = target.status === "ACTIVE" ? "archive" : "restore";
  const key = target.id.toLowerCase();
  const operation = operations.get(key);
  const running = operation && !operation.problem ? operation.confirmation.action : null;
  const problem = operation && (operation.problem?.kind === "conflict" || operation.confirmation.version >= target.version)
    ? operation.problem : undefined;
  const needsReview = problem?.status === 404 || problem?.kind === "conflict";
  const accountMatches = isSameObjectId(account?.expectedUserId, target.ownerId);
  const busy = running !== null || refreshing;
  const disabled = busy || needsReview || operation?.problem?.kind === "unknown" || !accountMatches;

  const openConfirmation = (action: LifecycleAction) => {
    if (disabled || confirmation || !account?.canWrite()) return;
    triggerRef.current?.focus({ preventScroll: true });
    setMenuOpen(false);
    setConfirmation({ ...target, action });
  };

  const handleConfirm = () => {
    if (!confirmation || disabled || !isSameObjectId(confirmation.id, target.id)) return;
    setConfirmation(null);
    run(confirmation, triggerRef.current?.closest("tr") ?? null, hasStatusFilter);
  };

  return (
    <div className="space-y-2">
      <FloatingMoreMenu
        isOpen={menuOpen}
        onOpenChange={setMenuOpen}
        triggerRef={triggerRef}
        disabled={disabled}
        label={busy ? "处理中..." : "更多"}
      >
        <button
          type="button"
          role="menuitem"
          aria-haspopup="dialog"
          onClick={() => openConfirmation(statusAction)}
          disabled={disabled}
          className="block w-full px-3 py-1.5 text-left text-xs text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:text-zinc-400"
        >
          {labels[statusAction]}
        </button>
        <div className="my-1 border-t border-zinc-100" />
        <button
          type="button"
          role="menuitem"
          aria-haspopup="dialog"
          onClick={() => openConfirmation("delete")}
          disabled={disabled}
          className="block w-full px-3 py-1.5 text-left text-xs text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:text-zinc-400"
        >
          删除
        </button>
      </FloatingMoreMenu>

      {confirmation ? (
        <ConfirmDialog
          title={`${labels[confirmation.action]}${name}：${confirmation.displayName}`}
          description={descriptions[confirmation.action]}
          confirmLabel={labels[confirmation.action] + name}
          destructive={confirmation.action === "delete"}
          onCancel={() => setConfirmation(null)}
          onConfirm={handleConfirm}
        />
      ) : null}
      {running ? <p className="text-xs text-zinc-500">正在{labels[running]}{name}...</p> : null}
      {!accountMatches ? <p className="text-xs text-amber-800">请重新打开页面核对账号。</p> : null}
      {problem && problem.kind !== "unknown" ? (
        <div role="alert" className="w-52 space-y-2">
          <ErrorState
            status={problem.status}
            title={`${name}操作未完成`}
            description={problem.summary}
          />
          {needsReview ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => startRefresh(() => {
                router.refresh();
                if (problem.kind !== "conflict") dismiss(key);
              })}
              className="text-sm text-blue-700 underline"
            >
              刷新核对{name}列表
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

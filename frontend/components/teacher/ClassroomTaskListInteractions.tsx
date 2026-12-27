"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { LayoutIdentityUnavailable, usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { isSameObjectId } from "@/lib/api/object-id";

type ClassroomTaskPublishReceipt = {
  id: string;
  version: number;
  dueAt?: string;
  allowLate: boolean;
};

type TaskDeletion = { kind: "pending" } | { kind: "notice"; text: string };
type TaskDeletions = ReadonlyMap<string, TaskDeletion>;
type TaskDeletionUpdate = { classroomTaskId: string; result: TaskDeletion | null };

const NO_TASK_DELETIONS: TaskDeletions = new Map();

export function updateClassroomTaskDeletions(
  deletions: TaskDeletions,
  { classroomTaskId, result }: TaskDeletionUpdate,
): TaskDeletions {
  if (result === null && !deletions.has(classroomTaskId)) return deletions;

  const next = new Map(deletions);
  if (result === null) {
    next.delete(classroomTaskId);
  } else {
    next.set(classroomTaskId, result);
  }
  return next;
}

type ListInteractions = {
  denyAccess: (status: number) => void;
  paused: boolean;
  receipt: [
    ClassroomTaskPublishReceipt | null,
    Dispatch<SetStateAction<ClassroomTaskPublishReceipt | null>>,
  ];
  deletions: TaskDeletions;
  updateDeletion: Dispatch<TaskDeletionUpdate>;
};

const TaskListContext = createContext<ListInteractions | null>(null);

export function ClassroomTaskListInteractions({
  children,
  viewerId,
  validPageHref,
}: {
  children: ReactNode;
  viewerId?: string;
  validPageHref?: string;
}) {
  const layout = usePageLayoutAccount();
  const displayed = useRef(children);
  useLayoutEffect(() => { displayed.current = children; }, [children]);
  const [denial, setDenial] = useState<{ view: ReactNode; status: number } | null>(null);
  const denied = denial?.view === children ? denial?.status : undefined;
  const mismatch = viewerId && !layout?.suspended && !isSameObjectId(layout?.accountId, viewerId);
  const ready = viewerId && !layout?.suspended && !mismatch && !denied;
  const [retained, setRetained] = useState<ReactNode>(null);
  if (ready && retained !== children) setRetained(children);
  if ((denied || mismatch) && retained) setRetained(null);
  if (denied || mismatch) {
    return (
      <section className="space-y-4">
        <ErrorState status={denied ?? 403} title="当前账号无法管理该班级的任务" />
        <RefreshButton label="重试加载课堂任务" />
      </section>
    );
  }

  // Keep the same form and row owners through a transient SSR failure.
  return (
    <>
      {layout?.suspended ? <LayoutIdentityUnavailable /> : !viewerId ? (
        <section className="space-y-4">
          {children}
          <RefreshButton label="重试加载课堂任务" />
        </section>
      ) : null}
      <TaskListSession
        paused={!ready}
        validPageHref={ready ? validPageHref : undefined}
        denyAccess={(status) => setDenial({ view: displayed.current, status })}
      >
        {ready ? children : retained}
      </TaskListSession>
    </>
  );
}

function TaskListSession({
  children, paused, validPageHref, denyAccess,
}: Pick<ListInteractions, "paused" | "denyAccess"> & { children: ReactNode; validPageHref?: string }) {
  const router = useRouter();
  const [lastReceipt, setReceipt] = useState<ClassroomTaskPublishReceipt | null>(null);
  const [deletions, updateDeletion] = useReducer(updateClassroomTaskDeletions, NO_TASK_DELETIONS);
  // Deletion can finish while the original publish response is still in flight.
  const receipt: ListInteractions["receipt"] = [
    lastReceipt && !Array.from(deletions).some(([id, result]) =>
      result.kind === "notice" && isSameObjectId(id, lastReceipt.id)) ? lastReceipt : null,
    setReceipt,
  ];

  useEffect(() => {
    if (validPageHref) router.replace(validPageHref, { scroll: false });
  }, [router, validPageHref]);

  return (
    <TaskListContext.Provider value={{ receipt, deletions, updateDeletion, denyAccess, paused }}>
      <div hidden={paused} inert={paused} className="min-w-0">
        {children}
      </div>
    </TaskListContext.Provider>
  );
}

export function useClassroomTaskListInteractions() {
  const interactions = useContext(TaskListContext);
  if (!interactions) {
    throw new Error("The classroom task page must provide list interaction state.");
  }
  return interactions;
}

export function useClassroomTaskPublishReceipt() {
  return useClassroomTaskListInteractions().receipt;
}

export function ClassroomTaskInstanceLabel({ classroomTaskId }: { classroomTaskId: string }) {
  return <span className="break-all">{`实例 ID：${classroomTaskId}`}</span>;
}

export function ClassroomTaskDeletionNotice() {
  const { deletions } = useClassroomTaskListInteractions();
  return Array.from(deletions, ([classroomTaskId, result]) => result.kind === "notice" ? (
    <p
      key={classroomTaskId}
      role="status"
      className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
    >
      {result.text}{" "}
      <ClassroomTaskInstanceLabel classroomTaskId={classroomTaskId} />
    </p>
  ) : null);
}

"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useReducer, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

type ClassroomTaskPublishReceipt = {
  id: string;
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
  validPageHref,
}: {
  children: ReactNode;
  validPageHref?: string;
}) {
  const router = useRouter();
  const receipt = useState<ClassroomTaskPublishReceipt | null>(null);
  const [deletions, updateDeletion] = useReducer(updateClassroomTaskDeletions, NO_TASK_DELETIONS);

  useEffect(() => {
    if (validPageHref) router.replace(validPageHref, { scroll: false });
  }, [router, validPageHref]);

  return (
    <TaskListContext.Provider value={{ receipt, deletions, updateDeletion }}>
      {children}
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

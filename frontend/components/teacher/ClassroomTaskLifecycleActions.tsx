"use client";

import type { RefObject } from "react";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import type { ClassroomTaskStatus, ClassroomTaskSummary } from "@/lib/api/types-teacher";
import type { TaskAction } from "@/lib/classroom-task-version";
import { getClassroomTaskStatusLabel } from "@/lib/ui/status";

const STATUS_BADGE: Record<ClassroomTaskStatus, string> = {
  ACTIVE: "border-emerald-300 bg-emerald-50 text-emerald-700",
  CLOSED: "border-zinc-300 bg-zinc-100 text-zinc-700",
  RECALLED: "border-amber-300 bg-amber-50 text-amber-700",
};

const ACTION_DETAILS = {
  CLOSED: {
    label: "关闭任务",
    description: "关闭后停止新提交。已有作品和反馈会保留，任务仍计入过程性评价。之后可恢复提交。",
    success: "已关闭任务。",
    style: "border-zinc-300 text-zinc-700 hover:bg-zinc-100",
  },
  ACTIVE: {
    label: "恢复提交",
    description: "任务恢复开放。原截止时间和迟交设置继续生效，学生能否提交以这些规则为准。",
    success: "已恢复提交。",
    style: "border-emerald-300 text-emerald-700 hover:bg-emerald-50",
  },
  RECALLED: {
    label: "撤回任务",
    description: "撤回后停止新提交，保留作品和反馈。该任务及其贡献退出过程性评价，撤回后不可恢复。",
    success: "已撤回任务。",
    style: "border-amber-300 text-amber-800 hover:bg-amber-50",
  },
  DELETE: {
    label: "删除任务",
    description: "仅删除当前班级的发布实例，源模板保留。仅无关联作品和 AI 反馈任务的实例可删除。删除后，学生不能提交，此实例不会计入过程性评价，也无法恢复。",
    success: "已删除任务。",
    style: "border-red-300 text-red-700 hover:bg-red-50",
  },
} satisfies Record<TaskAction, {
  label: string;
  description: string;
  success: string;
  style: string;
}>;

const ARCHIVED_CLASSROOM_ACTION_DETAILS = {
  ...ACTION_DETAILS,
  CLOSED: {
    ...ACTION_DETAILS.CLOSED,
    description: "关闭后，已有作品和反馈会保留，任务仍计入过程性评价。班级归档期间学生仍不能提交。",
  },
  ACTIVE: {
    ...ACTION_DETAILS.ACTIVE,
    label: "重新开放任务",
    description: "重新开放后，班级归档期间学生仍不能提交。原截止时间和迟交设置保持不变。",
    success: "已重新开放任务。班级归档期间学生仍不能提交。",
  },
};

export function taskActionDetails(archived: boolean) {
  return archived ? ARCHIVED_CLASSROOM_ACTION_DETAILS : ACTION_DETAILS;
}

export function ClassroomTaskLifecycleActions({
  task, classroomArchived, disabled, confirmation, onRequest, onConfirm, onCancel, deleteButtonRef,
}: {
  task: ClassroomTaskSummary;
  classroomArchived: boolean;
  disabled: boolean;
  confirmation?: TaskAction;
  onRequest: (action: TaskAction) => void;
  onConfirm: () => void;
  onCancel: () => void;
  deleteButtonRef: RefObject<HTMLButtonElement | null>;
}) {
  const details = taskActionDetails(classroomArchived);
  const canRecall = task.status !== "RECALLED";
  const renderAction = (action: TaskAction) => {
    const { label, style } = details[action];
    return (
      <button
        ref={action === "DELETE" ? deleteButtonRef : undefined}
        type="button"
        aria-haspopup="dialog"
        aria-disabled={disabled}
        onClick={(event) => {
          if (disabled || confirmation) return;
          event.currentTarget.focus();
          onRequest(action);
        }}
        className={`rounded-md border px-2.5 py-1 text-xs font-medium aria-disabled:cursor-not-allowed aria-disabled:bg-zinc-100 aria-disabled:text-zinc-400 ${style}`}
      >
        {label}
      </button>
    );
  };

  return (
    <>
      <span className={`inline-flex rounded border px-2 py-0.5 text-xs font-semibold ${STATUS_BADGE[task.status]}`}>
        {getClassroomTaskStatusLabel(task.status)}
      </span>
      <div className="flex flex-wrap gap-2">
        {canRecall ? renderAction(task.status === "ACTIVE" ? "CLOSED" : "ACTIVE") : null}
        {canRecall ? renderAction("RECALLED") : null}
        {renderAction("DELETE")}
      </div>
      {confirmation ? (
        <ConfirmDialog
          title={`${details[confirmation].label}：${task.title}`}
          description={`${details[confirmation].description} 实例 ID：${task.classroomTaskId}，版本 ${task.version}。`}
          confirmLabel={details[confirmation].label}
          destructive={confirmation === "DELETE" || confirmation === "RECALLED"}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      ) : null}
    </>
  );
}

"use client";

import type { FormEvent } from "react";
import type { ClassroomTaskSummary } from "@/lib/api/types-teacher";
import {
  buildClassroomTaskSettingsRequest,
  toClassroomTaskSettingsBaseline,
  type ClassroomTaskSettingsDraft,
} from "@/lib/classroom-task-settings";

export function EditClassroomTaskForm({
  task, draft, isSubmitting, onChange, onSave, onCancel,
}: {
  task: ClassroomTaskSummary;
  draft: ClassroomTaskSettingsDraft;
  isSubmitting: boolean;
  onChange: (draft: ClassroomTaskSettingsDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const settingsRequest = buildClassroomTaskSettingsRequest(toClassroomTaskSettingsBaseline(task), draft);
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isSubmitting && settingsRequest.kind === "changed") onSave();
  };

  return (
    <form onSubmit={handleSubmit} className="min-w-56 space-y-2 rounded-md border border-zinc-200 bg-zinc-50 p-3">
      <label className="block text-xs text-zinc-700">
        <span className="mb-1 block">截止时间</span>
        <input
          type="datetime-local"
          value={draft.dueAtLocal}
          disabled={isSubmitting}
          onChange={(event) => {
            onChange({ ...draft, dueAtLocal: event.target.value });
          }}
          className="w-full rounded-md border border-zinc-300 px-2 py-1.5 text-xs"
        />
      </label>

      <label className="flex items-center gap-2 text-xs text-zinc-700">
        <input
          type="checkbox"
          checked={draft.allowLate}
          disabled={isSubmitting}
          onChange={(event) => {
            onChange({ ...draft, allowLate: event.target.checked });
          }}
        />
        允许迟交
      </label>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={isSubmitting || settingsRequest.kind !== "changed"}
          className="rounded-md bg-zinc-900 px-2.5 py-1 text-xs font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
        >
          {isSubmitting ? "保存中..." : "保存设置"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={isSubmitting}
          className="rounded-md border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:text-zinc-400"
        >
          取消
        </button>
      </div>
      {settingsRequest.kind === "invalid-date" ? <p role="alert">截止时间格式不合法，请重新选择。</p> : null}
      <p className="text-xs text-zinc-600">请先保存或取消编辑，再操作任务状态或删除。</p>
    </form>
  );
}

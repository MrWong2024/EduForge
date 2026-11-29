"use client";

import { useState } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { EditLearningTaskForm } from "@/components/teacher/EditLearningTaskForm";
import {
  describeTaskTemplateReadProblem,
  type TaskTemplateEditReadProblem,
  type TaskTemplateEditView,
} from "@/lib/learning-tasks/template-edit";

type ReadyView = Extract<TaskTemplateEditView, { mode: "ready" }>;

function editSessionKey(view: ReadyView) {
  return `${view.viewerId}:${view.task.createdById}`;
}

function pageReadProblem(
  view: TaskTemplateEditView,
  layout: ReturnType<typeof usePageLayoutAccount>,
  browserDenial?: TaskTemplateEditReadProblem,
): TaskTemplateEditReadProblem | null {
  if (view.mode === "denied") return view;
  if (browserDenial) return browserDenial;
  if (!layout || layout.suspended) return { mode: "unavailable", status: 503, identity: true };
  if (view.mode === "unavailable") return view;
  return layout.accountId === view.viewerId ? null : { mode: "denied", status: 403 };
}

export function EditLearningTaskPageContent({
  taskId,
  returnTo,
  view,
}: {
  taskId: string;
  returnTo: string;
  view: TaskTemplateEditView;
}) {
  const layout = usePageLayoutAccount();
  const [browserDenial, setBrowserDenial] = useState<{
    view: TaskTemplateEditView;
    problem: TaskTemplateEditReadProblem;
  } | null>(null);
  const problem = pageReadProblem(view, layout, browserDenial?.view === view ? browserDenial.problem : undefined);
  const current = !problem && view.mode === "ready" ? view : null;
  const [retained, setRetained] = useState(current);
  if (problem?.mode === "denied" && retained) {
    setRetained(null);
  } else if (current && (!retained || editSessionKey(current) !== editSessionKey(retained))) {
    setRetained(current);
  }
  // The form stays at the same React position through a temporary read failure.
  const editing = problem?.mode === "denied" ? null : current ?? retained;

  return (
    <div className="space-y-4">
      {problem ? (
        <div className="space-y-4">
          <ErrorState {...describeTaskTemplateReadProblem(problem)} />
          {problem.mode === "unavailable" || browserDenial?.view === view ? (
            <RefreshButton label="重试加载任务模板" />
          ) : null}
        </div>
      ) : null}
      {editing ? (
        <EditLearningTaskForm
          key={editSessionKey(editing)}
          taskId={taskId}
          initialTask={editing.task}
          observedTask={current?.task ?? null}
          currentUserId={editing.viewerId}
          returnTo={returnTo}
          onAccessDenied={(problem) => setBrowserDenial({ view, problem })}
        />
      ) : null}
    </div>
  );
}

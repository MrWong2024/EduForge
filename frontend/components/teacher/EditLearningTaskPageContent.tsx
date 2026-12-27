"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { FormPageAccountBoundary, usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { EditLearningTaskForm } from "@/components/teacher/EditLearningTaskForm";
import {
  describeTaskTemplateReadProblem,
  taskTemplatePageReadProblem,
  type TaskTemplateEditReadProblem,
  type TaskTemplateEditView,
} from "@/lib/learning-tasks/template-edit";

type ReadyView = Extract<TaskTemplateEditView, { mode: "ready" }>;

function editSessionKey(view: ReadyView) {
  return `${view.viewerId}:${view.task.createdById}`.toLowerCase();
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
  const displayedView = useRef(view);
  useLayoutEffect(() => { displayedView.current = view; }, [view]);
  const [browserDenial, setBrowserDenial] = useState<{
    view: TaskTemplateEditView;
    problem: TaskTemplateEditReadProblem;
  } | null>(null);
  const [retained, setRetained] = useState<ReadyView | null>(null);
  const problem = taskTemplatePageReadProblem(
    view,
    layout,
    retained?.viewerId,
    browserDenial?.view === view ? browserDenial.problem : undefined,
  );
  const current = !problem && view.mode === "ready" ? view : null;
  if (problem?.mode === "denied" && retained) {
    setRetained(null);
  } else if (current && (!retained || editSessionKey(current) !== editSessionKey(retained))) {
    setRetained(current);
  }
  // The form stays at the same React position through a temporary read failure.
  const editing = problem?.mode === "denied" ? null : current ?? retained;

  return (
    <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
      {problem ? (
        <div className="space-y-4">
          <ErrorState {...describeTaskTemplateReadProblem(problem)} />
          {problem.mode === "unavailable" || browserDenial?.view === view ? (
            <RefreshButton label="重试加载任务模板" />
          ) : null}
        </div>
      ) : null}
      {editing ? (
        <FormPageAccountBoundary key={editSessionKey(editing)}>
          <EditLearningTaskForm
            taskId={taskId}
            initialTask={editing.task}
            observedTask={current?.task ?? null}
            currentUserId={editing.viewerId}
            returnTo={returnTo}
            onAccessDenied={(problem) => setBrowserDenial({ view: displayedView.current, problem })}
          />
        </FormPageAccountBoundary>
      ) : null}
    </div>
  );
}

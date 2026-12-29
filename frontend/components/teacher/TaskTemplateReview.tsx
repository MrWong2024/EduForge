import { TaskAiContextRefsReadOnly } from "@/components/teacher/TaskAiContextRefs";
import type { LearningTaskDetailResponse } from "@/lib/api/types-teacher";
import { getDifficultyLabel } from "@/lib/learning-tasks/difficulty";
import { TASK_TEMPLATE_VISIBILITY_LABELS } from "@/lib/learning-tasks/template-visibility-scope";
import { toTaskTemplateEditDraft, type TaskTemplateEditSession } from "@/lib/learning-tasks/template-edit";
import { getTaskTemplateStatusLabel } from "@/lib/ui/status";

function TemplateContent({ baseline, draft, draftLabel }: TaskTemplateEditSession & { draftLabel?: string }) {
  const saved = draftLabel === undefined;
  const fields = [
    ["标题", draft.title],
    ["知识模块", draft.knowledgeModule],
    ["课程分类", draft.courseLabel || "未分类"],
    ["模板可见性", TASK_TEMPLATE_VISIBILITY_LABELS[draft.visibility]],
    ["任务难度", getDifficultyLabel(draft.difficulty)],
    ["描述", draft.description],
    ["评阅标准文字", draft.rubricNotes],
    [saved ? "完整评阅标准" : "编辑起点的完整评阅标准", JSON.stringify(baseline.raw.rubric, null, 2)],
  ];
  if (!saved) fields.push(["AI 评阅参考资料原文", draft.aiContextText]);

  return (
    <section className="min-w-0 space-y-2">
      <h4 className="font-semibold">
        {draftLabel ?? "最新正式记录"} · {getTaskTemplateStatusLabel(baseline.status)} · 版本 {baseline.version}
      </h4>
      <dl className="space-y-2">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt className="text-zinc-600">{label}</dt>
            <dd className="max-h-56 select-text overflow-auto whitespace-pre-wrap rounded border bg-white p-2">
              {value || "（空）"}
            </dd>
          </div>
        ))}
      </dl>
      {saved ? (
        baseline.aiContextRefs?.length ? (
          <div className="max-h-56 overflow-auto">
            <TaskAiContextRefsReadOnly refs={baseline.aiContextRefs} />
          </div>
        ) : <p>无 AI 评阅参考资料</p>
      ) : null}
    </section>
  );
}

export function TaskTemplateReview({ original, latest }: {
  original: TaskTemplateEditSession;
  latest?: LearningTaskDetailResponse;
}) {
  if (!latest) {
    return (
      <details className="mt-3 rounded border bg-zinc-50 p-3 text-sm">
        <summary className="cursor-pointer text-blue-700">查看并复制上一份参考原稿（未合并到当前编辑）</summary>
        <TemplateContent {...original} draftLabel="上一份参考原稿（可复制）" />
      </details>
    );
  }
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <TemplateContent {...original} draftLabel="本轮草稿（可复制）" />
      <TemplateContent baseline={latest} draft={toTaskTemplateEditDraft(latest)} />
    </div>
  );
}

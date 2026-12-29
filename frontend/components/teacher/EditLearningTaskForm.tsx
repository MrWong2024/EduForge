"use client";

import Link from "next/link";
import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { isSameObjectId } from "@/lib/api/object-id";
import { PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE } from "@/lib/api/page-account";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import type { LearningTaskDetailResponse } from "@/lib/api/types-teacher";
import { TaskTemplateReview } from "@/components/teacher/TaskTemplateReview";
import { TASK_COURSE_LABEL_FORM_OPTIONS } from "@/lib/learning-tasks/course-labels";
import {
  TASK_DIFFICULTY_HELP,
  TASK_DIFFICULTY_OPTIONS,
  getDifficultyLabel,
  toDifficultyInputValue,
} from "@/lib/learning-tasks/difficulty";
import {
  TASK_TEMPLATE_VISIBILITIES,
  TASK_TEMPLATE_VISIBILITY_LABELS,
  type TaskTemplateVisibility,
} from "@/lib/learning-tasks/template-visibility-scope";
import { toSafeTaskListReturnTo } from "@/lib/routes/task-list-return-to";
import { paths } from "@/lib/routes/paths";
import { getPublisherLabel, toDisplayText } from "@/lib/ui/format";
import { getTaskTemplateStatusLabel } from "@/lib/ui/status";
import {
  TaskAiContextRefsEditor,
  TaskAiContextRefsReadOnly,
} from "@/components/teacher/TaskAiContextRefs";
import { canEditTaskTemplate, isTaskTemplateAuthor } from "@/lib/learning-tasks/ai-context-refs";
import {
  buildTaskTemplateEditRequest,
  describeTaskTemplateReadProblem,
  isCurrentTaskTemplate,
  isCurrentTaskTemplateConfirmation,
  observeTaskTemplate,
  planTaskTemplateRestart,
  resolveTaskTemplateReviewRead,
  startTaskTemplateEditSession,
  taskTemplateWriteProblem,
  toTaskTemplateEditDraft,
  writeTaskTemplate,
  type TaskTemplateAction,
  type TaskTemplateWrite,
  type TaskTemplateEditDraft,
  type TaskTemplateEditReadProblem,
  type TaskTemplateEditSession,
} from "@/lib/learning-tasks/template-edit";

type EditLearningTaskFormProps = {
  taskId: string;
  initialTask: LearningTaskDetailResponse;
  observedTask: LearningTaskDetailResponse | null;
  currentUserId: string;
  returnTo?: string;
  onAccessDenied: (problem: TaskTemplateEditReadProblem) => void;
};

const confirmations = {
  publish: {
    label: "发布模板",
    description: "发布后，该模板将进入班级发布候选列表，可用于创建课堂任务。",
  },
  archive: {
    label: "归档模板",
    description: "归档后，模板将从班级发布候选列表移除，不能再编辑。已发布的课堂任务、学生提交和统计会保留。",
  },
  discard: {
    label: "放弃修改",
    description: "将恢复到本次编辑开始时的已保存内容，当前修改会丢失。",
  },
  adopt: {
    label: "放弃原稿",
    description: "将采用核对到的完整记录，当前原稿会丢失。",
  },
  restart: {
    label: "替换并重新编辑",
    description: "重新编辑后，将保留本轮草稿作为参考，并替换上一份参考原稿。若仍需上一份原稿，请先取消并复制其中的内容。",
  },
};

type Confirmation = {
  action: keyof typeof confirmations;
  task: LearningTaskDetailResponse;
  session: TaskTemplateEditSession;
  isCurrent: () => boolean;
};

type Review = { message: string; latest?: LearningTaskDetailResponse };

export function EditLearningTaskForm({
  taskId,
  initialTask,
  observedTask,
  currentUserId,
  returnTo,
  onAccessDenied,
}: EditLearningTaskFormProps) {
  const router = useRouter();
  const account = useContext(PageAccountContext);
  const fetchJson = usePageFetch();
  const taskListReturnTo = toSafeTaskListReturnTo(returnTo);
  const [session, setSession] = useState(() => startTaskTemplateEditSession(initialTask));
  const [reference, setReference] = useState<TaskTemplateEditSession | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [readProblem, setReadProblem] = useState<TaskTemplateEditReadProblem | null>(null);
  const [requiresReopen, setRequiresReopen] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState<TaskTemplateAction | "read" | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [aiContextError, setAiContextError] = useState<string | null>(null);
  const [showAiContextEditor, setShowAiContextEditor] = useState(false);
  const operationInProgress = useRef(false);
  const readView = useRef<symbol | null>(null);
  const resume = useRef<(() => boolean) | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    readView.current = Symbol();
    return () => { readView.current = null; };
  }, [currentUserId, taskId]);

  const { baseline, draft } = session;
  const lifecycleTask = review?.latest ?? baseline;
  const readOnly = !isTaskTemplateAuthor(currentUserId, lifecycleTask.createdById);
  const isArchived = lifecycleTask.status === "ARCHIVED";
  const effectiveReadOnly = !canEditTaskTemplate(currentUserId, lifecycleTask.createdById, lifecycleTask.status);
  const publisherLabel = getPublisherLabel(lifecycleTask.publisher, currentUserId);
  const requestPlan = useMemo(() => buildTaskTemplateEditRequest(baseline, draft), [baseline, draft]);
  const restartPlan = planTaskTemplateRestart(session, reference, requestPlan);
  const { dirty, requiresConfirmation } = restartPlan;
  const isBusy = !!busy || !!confirmation;
  const locked = isBusy || !!review;
  const { title, knowledgeModule, description, courseLabel, visibility, difficulty, rubricNotes, aiContextText } =
    effectiveReadOnly ? toTaskTemplateEditDraft(lifecycleTask) : draft;

  // Keep the newest observation across in-flight operations. A read never splices
  // fields into a draft or supplies a replacement version for an outstanding write.
  const [newest, setNewest] = useState(initialTask);
  if (observedTask && observedTask.version > newest.version && isCurrentTaskTemplate(newest, observedTask)) {
    setNewest(observedTask);
  }
  if (!observedTask && confirmation) setConfirmation(null);
  if (!showAiContextEditor && lifecycleTask.aiContextRefs?.length) setShowAiContextEditor(true);
  if (!busy && newest.version > lifecycleTask.version && isCurrentTaskTemplate(lifecycleTask, newest)) {
    setConfirmation(null);
    setSuccessMessage(null);
    setErrorMessage(null);
    const observation = observeTaskTemplate(session, newest);
    if (!review && observation.kind === "adopt") {
      setSession(observation.session);
      setAiContextError(null);
    } else {
      setReview({ message: review?.message ?? "任务模板已有更新，请核对最新内容。", latest: newest });
    }
  }

  function captureVisit() {
    const page = account?.capturePage();
    const viewer = account?.capture();
    const generation = readView.current;
    return () => !!generation && generation === readView.current && !!page?.() && !!viewer?.();
  }

  function updateDraft<Field extends keyof TaskTemplateEditDraft>(
    field: Field,
    value: TaskTemplateEditDraft[Field],
  ) {
    if (effectiveReadOnly || locked || operationInProgress.current) return;
    setSuccessMessage(null);
    setErrorMessage(null);
    setSession((current) => ({ ...current, draft: { ...current.draft, [field]: value } }));
  }

  function resetEditor(task: LearningTaskDetailResponse) {
    setSession(startTaskTemplateEditSession(task));
    setReview(null);
    setAiContextError(null);
    setSuccessMessage(null);
    setErrorMessage(null);
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || effectiveReadOnly || operationInProgress.current) return;
    if (requestPlan.kind === "changed") void write(requestPlan.payload);
    if (requestPlan.kind === "invalid") {
      if (requestPlan.field === "aiContextText") setAiContextError(requestPlan.message);
      else setErrorMessage(requestPlan.message);
    }
  }

  async function write(payload: TaskTemplateWrite) {
    const action = typeof payload === "string" ? payload : "save";
    if (operationInProgress.current || effectiveReadOnly || review || readProblem || !account?.canWrite()) return;
    if (action !== "save" && (dirty || baseline.status !== (action === "publish" ? "DRAFT" : "PUBLISHED"))) return;
    const isCurrent = captureVisit();
    if (!isCurrent()) return;
    operationInProgress.current = true;
    setBusy(action);
    setSuccessMessage(null);
    setErrorMessage(null);
    try {
      const saved = await writeTaskTemplate(
        fetchJson, baseline, payload,
        () => (release) => { resume.current = release; },
      );
      if (!isCurrent()) return;
      resetEditor(saved);
      setReference(null);
      setSuccessMessage(action === "save" ? "任务模板已保存。" : action === "publish" ? "任务模板已发布。" : "任务模板已归档。");
      if (action !== "save") headingRef.current?.focus();
      router.refresh();
    } catch (error) {
      if (!isCurrent()) return;
      const problem = taskTemplateWriteProblem(action, error);
      if (problem.kind === "account") account.onMismatch();
      else if (problem.kind === "denied") onAccessDenied({ mode: "denied", status: problem.status });
      else if (problem.kind === "rejected") setErrorMessage(problem.message);
      else {
        setReview({ message: problem.message });
        if (error instanceof Error && error.message === PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE) {
          if (resume.current) setReadProblem({ mode: "unavailable", status: 503, identity: true });
          else setRequiresReopen(true);
        }
      }
    } finally {
      operationInProgress.current = false;
      setBusy(null);
    }
  }

  async function readLatest() {
    const generation = readView.current;
    const isCurrent = captureVisit();
    if (!review || !generation || !isCurrent() || confirmation || operationInProgress.current) return;
    operationInProgress.current = true;
    setBusy("read");
    try {
      const options = { cache: "no-store", expectedStatus: 200, signal: AbortSignal.timeout(30_000) } as const;
      const [detail] = await Promise.allSettled([
        fetchJson<unknown>(`learning-tasks/tasks/${encodeURIComponent(taskId)}`, options),
      ]);
      if (!isCurrent()) return;
      // Recheck the original teacher after reading, including on a hidden resource.
      const [identity] = await Promise.allSettled([fetchJson<unknown>("users/me", options)]);
      if (!isCurrent()) return;
      const latest = resolveTaskTemplateReviewRead(
        { taskId, viewerId: currentUserId, generation }, readView.current, detail, identity,
      );
      if (!latest) return;
      if (latest.mode === "denied") return onAccessDenied(latest);
      if (latest.mode === "unavailable") return setReadProblem(latest);
      if (!isSameObjectId(latest.task.createdById, baseline.createdById)) {
        return onAccessDenied({ mode: "denied", status: 403 });
      }
      if (!isCurrentTaskTemplate(lifecycleTask, latest.task)) {
        setReadProblem({ mode: "unavailable", status: 503 });
        return;
      }
      if (resume.current && !resume.current()) {
        setReadProblem({ mode: "unavailable", status: 503, identity: true });
        return;
      }
      resume.current = null;
      setReadProblem(null);
      setReview({ ...review, latest: latest.task });
    } finally {
      operationInProgress.current = false;
      setBusy(null);
    }
  }

  function ask(action: Confirmation["action"]) {
    if (effectiveReadOnly || isBusy || operationInProgress.current || !account?.canWrite()) return;
    if (action === "adopt" || action === "restart") {
      if (!review?.latest) return;
      if (action === "restart" && !requiresConfirmation) return restart(review.latest);
    } else if (review || dirty !== (action === "discard")) return;
    setConfirmation({ action, task: lifecycleTask, session, isCurrent: captureVisit() });
  }

  function confirm() {
    setConfirmation(null);
    if (!confirmation || !confirmation.isCurrent() || operationInProgress.current || !account?.canWrite()) return;
    if (!isCurrentTaskTemplateConfirmation(confirmation, session, lifecycleTask)) return;
    const { action, task } = confirmation;
    if (action === "restart") {
      restart(task);
    } else if (action === "discard" || action === "adopt") {
      resetEditor(task);
      if (action === "adopt") setReference(null);
    } else {
      void write(action);
    }
  }

  function restart(task: LearningTaskDetailResponse) {
    setReference(restartPlan.reference);
    resetEditor(task);
    headingRef.current?.focus();
  }

  if (!observedTask || requiresReopen) return null;
  if (readProblem) {
    return (
      <div className="space-y-4">
        <ErrorState {...describeTaskTemplateReadProblem(readProblem)} />
        <button
          type="button"
          disabled={isBusy}
          onClick={readLatest}
          className="text-sm text-blue-700 underline disabled:text-zinc-500"
        >
          重试加载任务模板
        </button>
      </div>
    );
  }

  const editor = (
    <section className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 ref={headingRef} tabIndex={-1} className="text-base font-semibold text-zinc-900">
        {effectiveReadOnly ? "查看任务模板" : "编辑任务模板"}
      </h2>
      <p className="mt-1 text-sm text-zinc-600">
        修改模板不会更新已布置到班级的任务标准。
      </p>
      {readOnly ? (
        <p className="mt-2 text-xs text-zinc-600">
          当前仅有查看权限，不能编辑或发布该模板。
        </p>
      ) : null}
      {publisherLabel ? (
        <p className="mt-2 inline-flex w-fit items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700">
          {publisherLabel}
        </p>
      ) : null}
      {isArchived && !readOnly ? (
        <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          当前任务模板已归档，不能直接编辑。后续如需复用，可复制为新草稿。
        </p>
      ) : null}
      {reference ? <TaskTemplateReview original={reference} /> : null}

      <form onSubmit={handleSubmit} className="mt-4 space-y-4">
        <fieldset
          disabled={!effectiveReadOnly && locked}
          className="min-w-0 space-y-4"
        >
          <div className="grid gap-4 md:grid-cols-2">
            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">标题</span>
              <input
                readOnly={effectiveReadOnly}
                value={title}
                onChange={(event) => updateDraft("title", event.target.value)}
                placeholder="请输入任务模板标题"
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              />
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">知识模块</span>
              <input
                readOnly={effectiveReadOnly}
                value={knowledgeModule}
                onChange={(event) =>
                  updateDraft("knowledgeModule", event.target.value)
                }
                placeholder="例如：GENERAL"
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              />
            </label>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">课程分类</span>
              <select
                disabled={effectiveReadOnly}
                value={courseLabel}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  const label = value === ""
                    ? ""
                    : TASK_COURSE_LABEL_FORM_OPTIONS.find((option) => option === value);
                  if (label !== undefined) updateDraft("courseLabel", label);
                }}
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                <option value="">未分类（通用模板）</option>
                {TASK_COURSE_LABEL_FORM_OPTIONS.map((label) => (
                  <option key={label} value={label}>
                    {label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-zinc-500">
                可选字段，仅用于模板治理（筛选/分组/检索辅助），不绑定课程。
              </p>
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">模板可见性</span>
              <select
                disabled={effectiveReadOnly}
                value={visibility}
                onChange={(event) =>
                  updateDraft(
                    "visibility",
                    event.target.value as TaskTemplateVisibility,
                  )
                }
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                {TASK_TEMPLATE_VISIBILITIES.map((item) => (
                  <option key={item} value={item}>
                    {TASK_TEMPLATE_VISIBILITY_LABELS[item]}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-zinc-500">
                共享后其他教师可查看，但不能编辑或发布该模板。
              </p>
            </label>
          </div>

          <label className="block text-sm">
            <span className="mb-1 block text-zinc-700">任务难度（可选）</span>
            {effectiveReadOnly ? (
              <div className="whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-zinc-700">
                {getDifficultyLabel(difficulty)}
              </div>
            ) : (
              <select
                value={difficulty}
                onChange={(event) =>
                  updateDraft("difficulty", toDifficultyInputValue(event.target.value))
                }
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                <option value="">未设置</option>
                {TASK_DIFFICULTY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}
            <p className="mt-1 text-xs text-zinc-500">{TASK_DIFFICULTY_HELP}</p>
          </label>

          <label className="block text-sm">
            <span className="mb-1 block text-zinc-700">描述</span>
            <textarea
              readOnly={effectiveReadOnly}
              value={description}
              onChange={(event) =>
                updateDraft("description", event.target.value)
              }
              rows={10}
              placeholder={`建议按以下内容编写，让学生清楚“做什么、怎样核验、提交什么”：

1. 学习目标：本题练习哪些知识？完成后，学生应能独立解释或完成什么？

2. 任务要求：说明要实现的功能、输入输出、边界条件和必要限制。可提供简短示例，并区分必做内容与选做拓展。

3. AI 使用约定：说明学生是否可以使用 AI，以及允许用于哪些环节，例如分析需求、讨论思路、解释代码、辅助排错或生成候选代码。使用 AI 后，学生仍需理解、检查并验证最终作品。

4. 核验要求：明确需要检查的典型情况和边界情况，要求学生先写预期，再在自己的环境中运行，记录关键实际结果。未运行的内容应如实说明，不能把 AI 的预测当作运行结果。

5. 提交内容：说明需要提交的完整源码、关键核验结果和简短思路解释。若使用 AI，要求简述它参与了什么、哪些建议被采用或调整，以及本人做了哪些核对；通常不需要完整聊天记录。

6. 修订要求：说明收到反馈后怎样判断问题、修改作品并复查。若发生修订，记录主要问题、修改依据和复查结果；首次正确或有依据地不采用建议，不必为了凑次数而修改。`}
              className="w-full resize-y overflow-auto rounded-md border border-zinc-300 px-3 py-2"
            />
          </label>

          <div>
            <div className="block text-sm">
              <span className="mb-1 block text-zinc-700">当前状态</span>
              <div className="rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-zinc-700">
                {getTaskTemplateStatusLabel(lifecycleTask.status)}
              </div>
              <p className="mt-1 text-xs text-zinc-500">
                普通保存只更新内容；修改状态请使用下方按钮。
              </p>
            </div>
          </div>

          <label className="block text-sm">
            <span className="mb-1 block text-zinc-700">评阅标准（可选）</span>
            <textarea
              readOnly={effectiveReadOnly}
              value={rubricNotes}
              onChange={(event) =>
                updateDraft("rubricNotes", event.target.value)
              }
              rows={10}
              placeholder={`建议与任务描述逐项对应，写清“看什么、凭什么判断、怎样帮助学生改进”：

1. 功能与边界：根据哪些行为判断任务完成？重点检查哪些正常情况、边界情况和常见错误？接受哪些合理的等价实现？

2. 知识与理解：学生应能解释哪些关键设计、变量变化、调用过程或结果？结合本人代码和具体例子判断，不能只看程序是否给出了正确输出。

3. 核验质量：检查预期是否依据题意、实际结果是否对应提交版本，以及异常结果是否得到解释。区分源码可见事实、学生自报运行结果和仍需确认的内容；平台文本评阅不等于实际编译运行。

4. AI 协作（如使用）：关注学生是否理解候选方案，能否说明采用、调整或不采用建议的依据，并完成必要核验。不以模型品牌、聊天轮数或使用 AI 本身评价学习质量。

5. 修订效果（如发生）：关注学生是否找准问题、作出有依据的修改，并复查相关情况；不要只统计修改次数，也不要要求首次正确的学生制造修改过程。

6. 反馈要求：指出具体问题、依据、原因、修改方向和复查方法，让学生知道下一步怎样改。材料不足时明确需要补充什么；没有实质问题时不强行提出建议，不直接用完整答案替代学生完成任务。

评阅标准应与任务描述保持一致，并在学生开始任务前明确公开；评阅时不临时增加未告知学生的要求。`}
              className="w-full resize-y overflow-auto rounded-md border border-zinc-300 px-3 py-2"
            />
            <p className="mt-1 text-xs text-zinc-500">
              说明需要检查的内容、达成条件和重点。AI
              将据此给出评价依据与必要的改进建议，不自动计算成绩。留空时，依据任务描述评阅。
            </p>
          </label>
        </fieldset>

        {showAiContextEditor && !effectiveReadOnly ? (
          <TaskAiContextRefsEditor
            value={aiContextText}
            onChange={(value) => updateDraft("aiContextText", value)}
            error={aiContextError}
            onError={setAiContextError}
            disabled={locked}
            readOnly={false}
          />
        ) : effectiveReadOnly ? (
          <TaskAiContextRefsReadOnly refs={lifecycleTask.aiContextRefs ?? []} />
        ) : null}

        {!effectiveReadOnly && !review && dirty ? (
          <p className="text-sm text-amber-800">
            请先保存或放弃当前修改，再{baseline.status === "DRAFT" ? "发布" : "归档"}模板。
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          {!effectiveReadOnly && !review ? (
            <>
              <button
                type="submit"
                disabled={isBusy || !dirty}
                className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
              >
                {busy === "save" ? "保存中..." : "保存修改"}
              </button>
              {dirty ? (
                <button type="button" disabled={isBusy} onClick={() => ask("discard")} aria-haspopup="dialog"
                  className="text-sm text-red-700 underline disabled:text-zinc-500">
                  放弃修改
                </button>
              ) : null}
              {baseline.status === "DRAFT" ? (
                <button
                  type="button"
                  onClick={() => ask("publish")}
                  disabled={isBusy || dirty}
                  aria-haspopup="dialog"
                  className="rounded-md border border-emerald-300 px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy === "publish" ? "发布中..." : "发布模板"}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => ask("archive")}
                  disabled={isBusy || dirty}
                  aria-haspopup="dialog"
                  className="rounded-md border border-amber-300 px-4 py-2 text-sm font-medium text-amber-700 hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy === "archive" ? "归档中..." : "归档模板"}
                </button>
              )}
            </>
          ) : null}
          {!review ? (
            <button type="button" disabled={isBusy} onClick={() => router.refresh()}
              className="text-sm text-blue-700 underline disabled:text-zinc-500">
              刷新模板详情
            </button>
          ) : null}
          <Link href={taskListReturnTo} className="text-sm text-blue-700 hover:underline">
            返回任务模板列表
          </Link>
        </div>
      </form>

      {review ? (
        <section className="mt-4 space-y-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-zinc-900">
          <h3 role="alert" className="font-semibold">{review.message}</h3>
          {review.latest ? (
            <TaskTemplateReview original={session} latest={review.latest} />
          ) : null}
          {!isArchived ? (
            <div className="flex flex-wrap gap-3">
              <button type="button" disabled={isBusy} onClick={readLatest} className="text-blue-700 underline disabled:text-zinc-500">
                {busy === "read" ? "读取中…" : "核对最新模板"}
              </button>
              {review.latest ? (
                <>
                  <button type="button" disabled={isBusy} onClick={() => ask("adopt")} aria-haspopup="dialog"
                    className="rounded border border-red-200 bg-white px-3 py-1.5 text-red-700 disabled:text-zinc-500">
                    {requiresConfirmation ? "放弃本轮草稿和上一份参考原稿，采用最新记录" : "放弃原稿，采用最新记录"}
                  </button>
                  <button type="button" disabled={isBusy} onClick={() => ask("restart")}
                    aria-haspopup={requiresConfirmation ? "dialog" : undefined}
                    className="rounded border border-blue-300 bg-white px-3 py-1.5 text-blue-700 disabled:text-zinc-500">
                    基于最新记录重新编辑
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {confirmation ? (
        <ConfirmDialog
          title={confirmation.action === "restart" ? "替换上一份参考原稿？"
            : `${confirmations[confirmation.action].label}：${confirmation.task.title}`}
          description={confirmation.action === "adopt" && requiresConfirmation
            ? "将放弃本轮草稿和上一份参考原稿，采用核对到的完整记录。"
            : confirmations[confirmation.action].description}
          confirmLabel={confirmations[confirmation.action].label}
          destructive={confirmation.action !== "publish"}
          onCancel={() => setConfirmation(null)}
          onConfirm={confirm}
        />
      ) : null}
      {successMessage ? (
        <p role="status" className="mt-3 text-sm text-emerald-700">{successMessage}</p>
      ) : null}
      {errorMessage ? (
        <p role="alert" className="mt-3 text-sm text-red-700">{errorMessage}</p>
      ) : null}
    </section>
  );

  return (
    <>
      <PageHeader
        title={effectiveReadOnly ? "查看任务模板" : "编辑任务模板"}
        description={`模板：${toDisplayText(lifecycleTask.title, "未命名模板")} | 状态：${getTaskTemplateStatusLabel(lifecycleTask.status)}`}
        actions={
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Link href={taskListReturnTo} className="text-blue-700 hover:underline">
              返回任务模板页
            </Link>
            <Link href={paths.teacher.classrooms} className="text-blue-700 hover:underline">
              返回班级列表
            </Link>
          </div>
        }
      />
      <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
        <p>
          {!effectiveReadOnly
            ? "此页用于维护任务模板内容与评阅标准。"
            : isArchived && !readOnly
              ? "此页展示已归档模板详情；归档模板当前只读，后续如需复用应复制为新草稿。"
              : "此页只读展示模板详情；当前身份或状态不允许编辑。"}
        </p>
        <p className="mt-1">
          当前模板：{toDisplayText(lifecycleTask.title, "未命名模板")}（状态：
          {getTaskTemplateStatusLabel(lifecycleTask.status)}）
        </p>
      </section>
      {editor}
    </>
  );
}

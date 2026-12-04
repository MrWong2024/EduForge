"use client";

import Link from "next/link";
import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { BrowserFetchJsonError, createPageFetch } from "@/lib/api/browser-client";
import { PageAccountContext } from "@/lib/api/use-page-fetch";
import {
  buildErrorDescription,
  extractRawDetail,
} from "@/lib/api/error-presenter";
import type {
  LearningTaskDetailResponse,
  LearningTaskStatus,
  TaskTemplateEditExpected,
} from "@/lib/api/types-teacher";
import { TASK_COURSE_LABEL_FORM_OPTIONS } from "@/lib/learning-tasks/course-labels";
import {
  TASK_DIFFICULTY_HELP,
  TASK_DIFFICULTY_OPTIONS,
  getDifficultyLabel,
} from "@/lib/learning-tasks/difficulty";
import {
  TASK_TEMPLATE_VISIBILITIES,
  TASK_TEMPLATE_VISIBILITY_LABELS,
  type TaskTemplateVisibility,
} from "@/lib/learning-tasks/template-visibility-scope";
import { toSafeTaskListReturnTo } from "@/lib/routes/task-list-return-to";
import { paths } from "@/lib/routes/paths";
import { getPublisherLabel, safeGet, toDisplayText } from "@/lib/ui/format";
import { getTaskTemplateStatusLabel } from "@/lib/ui/status";
import {
  TaskAiContextRefsEditor,
  TaskAiContextRefsReadOnly,
} from "@/components/teacher/TaskAiContextRefs";
import { canEditTaskTemplate, isTaskTemplateAuthor } from "@/lib/learning-tasks/ai-context-refs";
import {
  advanceTaskTemplateLifecycle,
  buildConditionalTaskTemplateEditRequest,
  confirmTaskTemplateConflict,
  confirmTaskTemplateEditReceipt,
  describeTaskTemplateReadProblem,
  getTaskTemplateConflictFields,
  reconcileTaskTemplateEditSession,
  resolveTaskTemplateReviewRead,
  startTaskTemplateEditSession,
  taskTemplateConflictText,
  type TaskTemplateEditDraft,
  type TaskTemplateEditReadProblem,
  type TaskTemplateProtectedField,
} from "@/lib/learning-tasks/template-edit";

type EditLearningTaskFormProps = {
  taskId: string;
  initialTask: LearningTaskDetailResponse;
  observedTask: LearningTaskDetailResponse | null;
  currentUserId: string;
  returnTo?: string;
  onAccessDenied: (problem: TaskTemplateEditReadProblem) => void;
};

type EditLearningTaskFormErrorState = {
  status?: number;
  title?: string;
  description: string;
};

type TaskLifecycleAction = "publish" | "archive";

type ContentConflict = {
  expected: TaskTemplateEditExpected;
  reviewed?: { task: LearningTaskDetailResponse; fields: TaskTemplateProtectedField[] };
};

const CONTENT_CONFLICT_FIELDS = {
  description: "描述",
  rubric: "评阅标准",
  aiContextRefs: "AI 评阅参考资料",
};

const TASK_LIFECYCLE_CONFIRMATION = {
  publish: {
    label: "发布模板",
    description:
      "发布后，该模板将进入班级发布候选列表，可用于创建课堂任务。未保存的编辑草稿会保留。",
  },
  archive: {
    label: "归档模板",
    description:
      "归档后，模板将从班级发布候选列表移除。已发布的课堂任务、学生提交和统计会保留。当前未保存的修改将舍弃，页面会展示正式保存的内容。",
  },
};

const USED_PUBLISHED_TEMPLATE_REVERT_DETAIL =
  "Published task templates used by classrooms cannot be changed back to draft";

const USED_PUBLISHED_TEMPLATE_REVERT_MESSAGE =
  "该模板已发布到班级，不能改回草稿。若需要停止学生提交，请到对应班级任务中关闭任务。";

const isLearningTaskStatus = (value: string): value is LearningTaskStatus =>
  value === "DRAFT" || value === "PUBLISHED" || value === "ARCHIVED";

const toRawStatusUpper = (value: unknown): string =>
  typeof value === "string" ? value.trim().toUpperCase() : "";

const getUpdateErrorSummary = (status: number): string => {
  if (status === 400) {
    return "更新参数不合法，或当前模板状态不允许更新。";
  }
  if (status === 401) {
    return "登录状态已失效，请重新登录。";
  }
  if (status === 403) {
    return "无权限编辑该任务模板。";
  }
  if (status === 404) {
    return "任务模板不存在或功能未启用/不可用。";
  }
  if (status === 409) {
    return "任务模板已变化，请刷新后再操作。";
  }
  if (status >= 500) {
    return "保存结果无法确认，请刷新核对后再操作。草稿已保留。";
  }
  return "更新任务模板失败，请稍后重试。";
};

const buildUpdateErrorDescription = (
  status: number,
  detail?: string,
): string => {
  if (status === 409) {
    return getUpdateErrorSummary(status);
  }
  if (detail?.includes(USED_PUBLISHED_TEMPLATE_REVERT_DETAIL)) {
    return USED_PUBLISHED_TEMPLATE_REVERT_MESSAGE;
  }
  return buildErrorDescription(getUpdateErrorSummary(status), detail);
};

const getLifecycleActionErrorSummary = (
  action: TaskLifecycleAction,
  status: number,
): string => {
  if (status === 409) {
    return "任务模板已变化，请刷新后再操作。";
  }
  if (action === "publish") {
    if (status === 400) {
      return "当前模板状态不允许发布。";
    }
    if (status === 401) {
      return "登录状态已失效，请重新登录。";
    }
    if (status === 403) {
      return "无权限发布该任务模板。";
    }
    if (status === 404) {
      return "任务模板不存在或已不可用。";
    }
    if (status >= 500) {
      return "发布结果无法确认，请刷新核对后再操作。草稿已保留。";
    }
    return "发布任务模板失败，请稍后重试。";
  }

  if (status === 400) {
    return "当前模板状态不允许归档。";
  }
  if (status === 401) {
    return "登录状态已失效，请重新登录。";
  }
  if (status === 403) {
    return "无权限归档该任务模板。";
  }
  if (status === 404) {
    return "任务模板不存在或已不可用。";
  }
  if (status >= 500) {
    return "归档结果无法确认，请刷新核对后再操作。草稿已保留。";
  }
  return "归档任务模板失败，请稍后重试。";
};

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
  const [readProblem, setReadProblem] = useState<TaskTemplateEditReadProblem | null>(null);
  // This editor can verify an uncertain receipt in place without releasing its write guard.
  const fetchJson = useMemo(() => createPageFetch(account ? {
    ...account,
    onUnconfirmedSuccess() {
      setReadProblem({ mode: "unavailable", status: 503, identity: true });
    },
  } : undefined), [account]);
  const taskListReturnTo = toSafeTaskListReturnTo(returnTo);
  const [lastObservedTask, setLastObservedTask] = useState(observedTask);
  const [lifecycleTask, setLifecycleTask] = useState(initialTask);
  const [session, setSession] = useState(() => startTaskTemplateEditSession(initialTask));
  const [keepArchivedDraft, setKeepArchivedDraft] = useState(initialTask.status !== "ARCHIVED");
  const [conflict, setConflict] = useState<ContentConflict | null>(null);
  const [showAiContextEditor] = useState(
    () => (initialTask.aiContextRefs?.length ?? 0) > 0,
  );
  const [aiContextError, setAiContextError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);
  const [isReading, setIsReading] = useState(false);
  const [pendingLifecycleAction, setPendingLifecycleAction] =
    useState<TaskLifecycleAction | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorState, setErrorState] =
    useState<EditLearningTaskFormErrorState | null>(null);
  const operationInProgress = useRef(false);
  const readView = useRef<symbol | null>(null);
  const acceptedTask = useRef(initialTask);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const lifecycleTriggerRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    readView.current = Symbol();
    return () => { readView.current = null; };
  }, [currentUserId, observedTask, taskId]);

  useLayoutEffect(() => {
    acceptedTask.current = lifecycleTask;
  }, [lifecycleTask]);

  if (lastObservedTask !== observedTask) {
    setLastObservedTask(observedTask);
    setPendingLifecycleAction(null);
    if (observedTask) {
      const refreshed = advanceTaskTemplateLifecycle(taskId, lifecycleTask, observedTask);
      if (refreshed !== lifecycleTask) {
        setLifecycleTask(refreshed);
        setSession((current) => reconcileTaskTemplateEditSession(current, refreshed));
      }
    }
  }

  const readOnly = !isTaskTemplateAuthor(currentUserId, lifecycleTask.createdById);
  const { draft } = session;
  const {
    title,
    description,
    knowledgeModule,
    courseLabel,
    visibility,
    difficulty,
    rubricNotes,
    aiContextText,
  } = draft;
  const requestPlan = useMemo(
    () => buildConditionalTaskTemplateEditRequest(session),
    [session],
  );
  const rawStatus = toRawStatusUpper(lifecycleTask.status);
  const hasKnownStatus = isLearningTaskStatus(rawStatus);
  const currentStatus = hasKnownStatus ? rawStatus : "DRAFT";
  const publisherLabel = getPublisherLabel(
    lifecycleTask.publisher,
    currentUserId,
  );
  const isArchived = currentStatus === "ARCHIVED";
  const showArchivedDraft = isArchived && keepArchivedDraft && !readOnly;
  const ownerCanEdit = canEditTaskTemplate(
    currentUserId,
    lifecycleTask.createdById,
    hasKnownStatus ? currentStatus : undefined,
  );
  const canPublish = ownerCanEdit && currentStatus === "DRAFT";
  const canArchive = ownerCanEdit && currentStatus === "PUBLISHED";
  const isActionPending = isPublishing || isArchiving;
  const effectiveReadOnly = !ownerCanEdit;
  const isBusy = isSubmitting || isActionPending || isReading;
  const taskPath = `learning-tasks/tasks/${encodeURIComponent(taskId)}`;
  const reviewed = conflict?.reviewed;

  function updateDraft<Field extends keyof TaskTemplateEditDraft>(
    field: Field,
    value: TaskTemplateEditDraft[Field],
  ) {
    if (effectiveReadOnly || operationInProgress.current) return;
    setSession((current) => ({ ...current, draft: { ...current.draft, [field]: value } }));
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (effectiveReadOnly || readProblem || conflict || pendingLifecycleAction || operationInProgress.current) {
      return;
    }

    if (requestPlan.kind === "unchanged") return;
    if (requestPlan.kind === "invalid") {
      if (requestPlan.field === "aiContextText") {
        setAiContextError(requestPlan.message);
      } else {
        setErrorState({ description: requestPlan.message });
      }
      return;
    }
    setAiContextError(null);
    operationInProgress.current = true;
    setIsSubmitting(true);
    setSuccessMessage(null);
    setErrorState(null);

    const requestBody = requestPlan.payload;

    try {
      const payload = await fetchJson<unknown>(
        taskPath,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(30_000),
        },
      );

      const receipt = confirmTaskTemplateEditReceipt(
        taskId,
        payload,
        requestBody,
        acceptedTask.current,
      );
      if (receipt.kind === "invalid") {
        setErrorState({
          description: "保存结果无法确认，请刷新核对后再操作。草稿已保留。",
        });
        return;
      }
      setLifecycleTask(receipt.task);
      setSession(startTaskTemplateEditSession(receipt.task));
      setAiContextError(null);
      setSuccessMessage("任务模板更新成功。");
      router.refresh();
    } catch (error) {
      if (
        error instanceof BrowserFetchJsonError &&
        error.status === 409 &&
        safeGet<unknown>(error.data, "code", undefined) === "TASK_TEMPLATE_CONTENT_CONFLICT" &&
        requestBody.expected
      ) {
        setConflict({ expected: requestBody.expected });
      } else if (error instanceof BrowserFetchJsonError) {
        const detail = extractRawDetail(error);
        setErrorState({
          status: error.status,
          description: buildUpdateErrorDescription(error.status, detail),
        });
      } else {
        setErrorState({
          description: "保存结果无法确认，请刷新核对后再操作。草稿已保留。",
        });
      }
    } finally {
      operationInProgress.current = false;
      setIsSubmitting(false);
    }
  };

  const openLifecycleConfirmation = (
    action: TaskLifecycleAction,
    trigger: HTMLButtonElement,
  ) => {
    if (readProblem || pendingLifecycleAction || operationInProgress.current) return;
    if (action === "publish" ? !canPublish : !canArchive) return;

    lifecycleTriggerRef.current = trigger;
    trigger.focus();
    setPendingLifecycleAction(action);
  };

  const handleLifecycleAction = async () => {
    const action = pendingLifecycleAction;
    if (!action || readProblem || operationInProgress.current) return;

    setPendingLifecycleAction(null);
    if (action === "publish" ? !canPublish : !canArchive) return;

    operationInProgress.current = true;
    if (action === "publish") {
      setIsPublishing(true);
    } else {
      setIsArchiving(true);
    }
    setSuccessMessage(null);
    setErrorState(null);

    try {
      const payload = await fetchJson<unknown>(
        `${taskPath}/${action}`,
        {
          method: "POST",
          headers: {
            accept: "application/json",
          },
          signal: AbortSignal.timeout(30_000),
        },
      );
      const nextStatus = action === "publish" ? "PUBLISHED" : "ARCHIVED";
      const receipt = confirmTaskTemplateEditReceipt(taskId, payload, {}, acceptedTask.current);
      if (
        receipt.kind === "invalid" ||
        receipt.task.status !== nextStatus
      ) {
        setErrorState({
          title: action === "publish" ? "发布任务模板失败" : "归档任务模板失败",
          description: "操作结果无法确认，请刷新核对后再操作。草稿已保留。",
        });
        return;
      }
      if (document.activeElement === lifecycleTriggerRef.current) {
        headingRef.current?.focus();
      }
      setLifecycleTask(receipt.task);
      setSession((current) => action === "publish"
        ? reconcileTaskTemplateEditSession(current, receipt.task)
        : startTaskTemplateEditSession(receipt.task));
      if (action === "archive") {
        setKeepArchivedDraft(false);
        setConflict(null);
        setAiContextError(null);
      }
      setSuccessMessage(
        action === "publish" ? "任务模板已发布。" : "任务模板已归档。",
      );
      router.refresh();
    } catch (error) {
      if (error instanceof BrowserFetchJsonError) {
        const summary = getLifecycleActionErrorSummary(action, error.status);
        const detail = extractRawDetail(error);
        setErrorState({
          status: error.status,
          title: action === "publish" ? "发布任务模板失败" : "归档任务模板失败",
          description: buildErrorDescription(summary, detail),
        });
      } else {
        setErrorState({
          title: action === "publish" ? "发布任务模板失败" : "归档任务模板失败",
          description: "操作结果无法确认，请刷新核对后再操作。草稿已保留。",
        });
      }
    } finally {
      operationInProgress.current = false;
      if (action === "publish") {
        setIsPublishing(false);
      } else {
        setIsArchiving(false);
      }
    }
  };

  const readLatest = async () => {
    if ((!conflict && !readProblem) || operationInProgress.current) return;
    const startedFor = readView.current;
    if (!startedFor) return;
    operationInProgress.current = true;
    setIsReading(true);
    if (conflict) setConflict({ expected: conflict.expected });
    try {
      const options = { cache: "no-store", signal: AbortSignal.timeout(30_000) } as const;
      const [detail, identity] = await Promise.allSettled([
        fetchJson<unknown>(taskPath, options),
        fetchJson<unknown>("users/me", options),
      ]);
      const latest = resolveTaskTemplateReviewRead(
        { taskId, viewerId: currentUserId, generation: startedFor },
        readView.current,
        detail,
        identity,
      );
      if (!latest) return;
      if (latest.mode === "denied") {
        onAccessDenied(latest);
        return;
      }
      if (latest.mode === "unavailable") {
        setReadProblem(latest);
        return;
      }
      const current = acceptedTask.current;
      if (latest.task.createdById !== current.createdById) {
        onAccessDenied({ mode: "denied", status: 403 });
        return;
      }
      const refreshed = advanceTaskTemplateLifecycle(taskId, current, latest.task);
      if (refreshed !== latest.task) return;
      setReadProblem(null);
      setErrorState(null);
      setLifecycleTask(refreshed);
      setSession((current) => reconcileTaskTemplateEditSession(current, refreshed));
      if (conflict) {
        setConflict({
          expected: conflict.expected,
          reviewed: { task: refreshed, fields: getTaskTemplateConflictFields(conflict.expected, refreshed) },
        });
      }
    } finally {
      operationInProgress.current = false;
      setIsReading(false);
    }
  };

  const confirmLatest = () => {
    if (!conflict?.reviewed || operationInProgress.current || effectiveReadOnly) return;
    const { task, fields } = conflict.reviewed;
    if (advanceTaskTemplateLifecycle(taskId, lifecycleTask, task) !== task) {
      setConflict({ expected: conflict.expected });
      return;
    }
    setSession((current) => confirmTaskTemplateConflict(current, task, fields));
    setConflict(null);
  };

  if (!observedTask) return null;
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
          {showArchivedDraft
            ? "当前任务模板已归档。此标签页保留了你的草稿，可以选择、复制内容。"
            : "当前任务模板已归档，不能直接编辑。后续如需复用，可复制为新草稿。"}
        </p>
      ) : null}
      {!readOnly && !hasKnownStatus ? (
        <p className="mt-2 rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
          当前任务模板状态暂不可用，暂不允许编辑。
        </p>
      ) : null}

      <form onSubmit={handleSubmit} className="mt-4 space-y-4">
        <fieldset
          disabled={!effectiveReadOnly && isBusy}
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
                onChange={(event) =>
                  updateDraft("courseLabel", event.target.value)
                }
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
                  updateDraft("difficulty", event.target.value)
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
                {getTaskTemplateStatusLabel(
                  hasKnownStatus ? currentStatus : lifecycleTask.status,
                )}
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

        {showAiContextEditor && (!effectiveReadOnly || showArchivedDraft) ? (
          <TaskAiContextRefsEditor
            value={aiContextText}
            onChange={(value) => updateDraft("aiContextText", value)}
            error={effectiveReadOnly ? null : aiContextError}
            onError={setAiContextError}
            disabled={!effectiveReadOnly && isBusy}
            readOnly={effectiveReadOnly}
          />
        ) : effectiveReadOnly ? (
          <TaskAiContextRefsReadOnly refs={lifecycleTask.aiContextRefs ?? []} />
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          {!effectiveReadOnly ? (
            <button
              type="submit"
              disabled={
                isBusy ||
                Boolean(conflict) ||
                requestPlan.kind === "unchanged"
              }
              className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
            >
              {isSubmitting ? "保存中..." : "保存修改"}
            </button>
          ) : null}
          {canPublish ? (
            <button
              type="button"
              onClick={(event) => openLifecycleConfirmation("publish", event.currentTarget)}
              aria-disabled={isBusy}
              aria-haspopup="dialog"
              className="rounded-md border border-emerald-300 px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isPublishing ? "发布中..." : "发布模板"}
            </button>
          ) : null}
          {canArchive ? (
            <button
              type="button"
              onClick={(event) => openLifecycleConfirmation("archive", event.currentTarget)}
              aria-disabled={isBusy}
              aria-haspopup="dialog"
              className="rounded-md border border-amber-300 px-4 py-2 text-sm font-medium text-amber-700 hover:bg-amber-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {isArchiving ? "归档中..." : "归档模板"}
            </button>
          ) : null}
          <Link
            href={taskListReturnTo}
            className="text-sm text-blue-700 hover:underline"
          >
            返回任务模板列表
          </Link>
        </div>
      </form>

      {conflict && !effectiveReadOnly ? (
        <section className="mt-4 space-y-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-zinc-900">
          <h3 className="font-semibold">任务模板内容冲突</h3>
          <p>草稿已保留。核对当前已保存值，确认后可再次主动保存。</p>
          {reviewed?.fields.map((field) => {
            const { local, saved } = taskTemplateConflictText(field, draft, reviewed.task);
            return (
              <div key={field} className="space-y-1">
                <h4 className="font-medium">{CONTENT_CONFLICT_FIELDS[field]}</h4>
                <div className="grid gap-2 md:grid-cols-2">
                  <div className="min-w-0">
                    <p>我的草稿</p>
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border bg-white p-2">{local}</pre>
                  </div>
                  <div className="min-w-0">
                    <p>当前已保存值</p>
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border bg-white p-2">{saved}</pre>
                  </div>
                </div>
              </div>
            );
          })}
          <div className="flex flex-wrap gap-3">
            <button type="button" disabled={isBusy} onClick={readLatest} className="text-blue-700 underline disabled:text-zinc-500">
              {isReading ? "读取中…" : "核对已保存内容"}
            </button>
            {reviewed ? (
              <button type="button" disabled={isBusy} onClick={confirmLatest} className="rounded border border-blue-300 bg-white px-3 py-1.5 text-blue-700 disabled:text-zinc-500">
                已核对，保留草稿
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      {pendingLifecycleAction ? (
        <ConfirmDialog
          title={`${TASK_LIFECYCLE_CONFIRMATION[pendingLifecycleAction].label}：${toDisplayText(lifecycleTask.title, "未命名模板")}`}
          description={TASK_LIFECYCLE_CONFIRMATION[pendingLifecycleAction].description}
          confirmLabel={TASK_LIFECYCLE_CONFIRMATION[pendingLifecycleAction].label}
          destructive={pendingLifecycleAction === "archive"}
          onCancel={() => setPendingLifecycleAction(null)}
          onConfirm={handleLifecycleAction}
        />
      ) : null}

      {successMessage ? (
        <p role="status" className="mt-3 text-sm text-emerald-700">{successMessage}</p>
      ) : null}

      {errorState ? (
        <div className="mt-4">
          <ErrorState
            status={errorState.status}
            title={errorState.title ?? "更新任务模板失败"}
            description={errorState.description}
          />
        </div>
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

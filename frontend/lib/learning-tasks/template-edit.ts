import {
  LEARNING_TASK_STATUSES,
  toLearningTaskDetailResponse,
  toLearningTaskUpdateResponse,
  type LearningTaskDetailResponse,
  type UpdateLearningTaskRequest,
} from "../api/types-teacher";
import { BrowserFetchJsonError, isPageAccountMismatch, type PageFetch } from "../api/browser-client";
import { isObjectIdString, isSameObjectId } from "../api/object-id";
import { PAGE_ACCOUNT_MISMATCH_MESSAGE, readPageAccountId } from "../api/page-account";
import {
  isNextRecordVersion,
  isRecordVersion,
  isRecordVersionConflict,
  requireRecordVersion,
} from "../api/record-version";
import { hasRole, isRoleAwareMe } from "../auth/role-home";
import { getCommonErrorSummary } from "../ui/status";
import {
  toMultilineInputValue,
  toSingleLineInputValue,
} from "../form-text-values";
import {
  buildAiContextRefsPatch,
  formatAiContextRefs,
  readAiContextRefs,
} from "./ai-context-refs";
import {
  TASK_COURSE_LABEL_UNCLASSIFIED,
  type TaskCourseLabel,
} from "./course-labels";
import {
  updateDifficultyPayload,
  type TaskDifficultyInputValue,
} from "./difficulty";
import { buildUpdateTaskRubric, getRubricNotes } from "./rubric";
import type { TaskTemplateVisibility } from "./template-visibility-scope";

export type TaskTemplateEditDraft = {
  title: string;
  description: string;
  knowledgeModule: string;
  courseLabel: Exclude<TaskCourseLabel, typeof TASK_COURSE_LABEL_UNCLASSIFIED> | "";
  visibility: TaskTemplateVisibility;
  difficulty: TaskDifficultyInputValue;
  rubricNotes: string;
  aiContextText: string;
};

export type TaskTemplateEditSession = {
  baseline: LearningTaskDetailResponse;
  draft: TaskTemplateEditDraft;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export type TaskTemplateEditReadProblem = ({ mode: "unavailable" } | { mode: "denied" }) & {
  status: number;
  identity?: boolean;
};

export type TaskTemplateEditView =
  | { mode: "ready"; task: LearningTaskDetailResponse; viewerId: string }
  | (TaskTemplateEditReadProblem & { viewerId?: string });

function taskTemplateReadProblem(reason: unknown, identity = false): TaskTemplateEditReadProblem {
  const status = isRecord(reason) && typeof reason.status === "number" ? reason.status : 503;
  const denied = status === 401 || status === 403 || status === 404;
  return { mode: denied ? "denied" : "unavailable", status, identity };
}

export function resolveTaskTemplateViewer(
  identity: PromiseSettledResult<unknown>,
  expectedViewerId?: string,
): { mode: "ready"; viewerId: string } | TaskTemplateEditReadProblem {
  if (identity.status === "rejected") return taskTemplateReadProblem(identity.reason, true);
  const me = identity.value;
  const viewerId = isRecord(me) ? readPageAccountId(me.id) : null;
  if (!viewerId) return { mode: "unavailable", status: 503, identity: true };
  if (expectedViewerId && !isSameObjectId(viewerId, expectedViewerId)) return { mode: "denied", status: 403 };
  if (!isRoleAwareMe(me)) return { mode: "unavailable", status: 503, identity: true };
  if (!hasRole(me, "TEACHER")) {
    return { mode: "denied", status: 403 };
  }
  return { mode: "ready", viewerId };
}

export function resolveTaskTemplateEditRead(
  taskId: string,
  detail: PromiseSettledResult<unknown>,
  identity: PromiseSettledResult<unknown>,
  expectedViewerId?: string,
): TaskTemplateEditView {
  const detailProblem = detail.status === "rejected" ? taskTemplateReadProblem(detail.reason) : null;
  if (detailProblem?.mode === "denied") return detailProblem;
  const viewer = resolveTaskTemplateViewer(identity, expectedViewerId);
  if (viewer.mode !== "ready") return viewer;
  const { viewerId } = viewer;
  if (detail.status === "rejected") return { ...taskTemplateReadProblem(detail.reason), viewerId };
  try {
    const task = toLearningTaskDetailResponse(detail.value);
    if (isSameObjectId(task.id, taskId) && isObjectIdString(task.createdById)) {
      return { mode: "ready", task, viewerId };
    }
  } catch {
    // A successful HTTP response still needs a usable template before it can replace a draft.
  }
  return { mode: "unavailable", status: 503, viewerId };
}

export function resolveTaskTemplateReviewRead(
  scope: { taskId: string; viewerId: string; generation: symbol },
  currentGeneration: symbol | null,
  detail: PromiseSettledResult<unknown>,
  identity: PromiseSettledResult<unknown>,
): TaskTemplateEditView | null {
  if (scope.generation !== currentGeneration) return null;
  return resolveTaskTemplateEditRead(scope.taskId, detail, identity, scope.viewerId);
}

export function taskTemplatePageReadProblem(
  view: TaskTemplateEditView,
  layout: { accountId: string | null; suspended: boolean } | undefined,
  retainedViewerId: string | undefined,
  browserDenial?: TaskTemplateEditReadProblem,
): TaskTemplateEditReadProblem | null {
  if (view.mode === "denied") return view;
  if (browserDenial) return browserDenial;
  if (view.viewerId && (
    (retainedViewerId && !isSameObjectId(retainedViewerId, view.viewerId)) ||
    (layout && !layout.suspended && !isSameObjectId(layout.accountId, view.viewerId))
  )) return { mode: "denied", status: 403 };
  if (!layout || layout.suspended) return { mode: "unavailable", status: 503, identity: true };
  return view.mode === "unavailable" ? view : null;
}

export function describeTaskTemplateReadProblem(problem: TaskTemplateEditReadProblem) {
  return {
    status: problem.status,
    title: problem.mode === "unavailable" && problem.identity
      ? "当前账号暂时无法确认"
      : "任务模板加载失败",
    description: problem.status === 403 ? "无权限编辑该任务模板。"
      : problem.status === 404 ? "任务模板不存在或功能未启用/不可用。"
      : getCommonErrorSummary(problem.status, problem.identity ? "确认当前账号" : "加载任务模板"),
  };
}

export type TaskTemplateEditRequestResult =
  | { kind: "unchanged" }
  | { kind: "invalid"; field: keyof TaskTemplateEditDraft; message: string }
  | { kind: "changed"; payload: UpdateLearningTaskRequest };

export type TaskTemplateEditReceiptResult =
  | { kind: "invalid"; message: string }
  | {
      kind: "valid";
      task: LearningTaskDetailResponse;
      draft: TaskTemplateEditDraft;
    };

export function toTaskTemplateEditDraft(
  task: LearningTaskDetailResponse,
): TaskTemplateEditDraft {
  return {
    title: task.title,
    description: task.description,
    knowledgeModule: task.knowledgeModule,
    courseLabel:
      task.courseLabel === TASK_COURSE_LABEL_UNCLASSIFIED
        ? ""
        : task.courseLabel ?? "",
    visibility: task.visibility,
    difficulty: task.difficulty ?? "",
    rubricNotes: getRubricNotes(task.rubric),
    aiContextText: formatAiContextRefs(task.aiContextRefs ?? []),
  };
}

export function startTaskTemplateEditSession(task: LearningTaskDetailResponse): TaskTemplateEditSession {
  return { baseline: task, draft: toTaskTemplateEditDraft(task) };
}

export function planTaskTemplateRestart(
  session: TaskTemplateEditSession,
  reference: TaskTemplateEditSession | null,
  request: TaskTemplateEditRequestResult,
) {
  // Incomplete input needs the same protection as a valid edit. Keep the raw draft.
  const dirty = request.kind !== "unchanged";
  return {
    dirty,
    requiresConfirmation: dirty && reference !== null,
    reference: dirty ? session : reference,
  };
}

export function isCurrentTaskTemplate(
  baseline: LearningTaskDetailResponse,
  observed: LearningTaskDetailResponse,
): boolean {
  return isSameObjectId(baseline.id, observed.id) &&
    isSameObjectId(baseline.createdById, observed.createdById) &&
    isRecordVersion(observed.version) &&
    (observed.version === baseline.version
      ? observed.status === baseline.status
      : observed.version > baseline.version &&
        LEARNING_TASK_STATUSES.indexOf(observed.status) >= LEARNING_TASK_STATUSES.indexOf(baseline.status));
}

export function isCurrentTaskTemplateConfirmation(
  confirmation: { session: TaskTemplateEditSession; task: LearningTaskDetailResponse },
  session: TaskTemplateEditSession,
  task: LearningTaskDetailResponse,
) {
  return confirmation.session === session && confirmation.task.version === task.version &&
    isCurrentTaskTemplate(confirmation.task, task);
}

export function observeTaskTemplate(
  session: TaskTemplateEditSession,
  observed: LearningTaskDetailResponse,
) {
  const { baseline, draft } = session;
  if (!isCurrentTaskTemplate(baseline, observed) || observed.version === baseline.version) {
    return { kind: "keep" } as const;
  }
  return buildTaskTemplateEditRequest(baseline, draft).kind === "unchanged"
    ? { kind: "adopt", session: startTaskTemplateEditSession(observed) } as const
    : { kind: "review", latest: observed } as const;
}

export function buildTaskTemplateEditRequest(
  baseline: LearningTaskDetailResponse,
  draft: Readonly<TaskTemplateEditDraft>,
): TaskTemplateEditRequestResult {
  for (const [field, message] of [
    ["title", "请填写任务模板标题。"],
    ["description", "请填写任务模板描述。"],
    ["knowledgeModule", "请填写知识模块。"],
  ] as const) {
    if (!draft[field].trim()) return { kind: "invalid", field, message };
  }

  const original = toTaskTemplateEditDraft(baseline);
  const changes: Omit<UpdateLearningTaskRequest, "expectedVersion"> =
    updateDifficultyPayload(original.difficulty, draft.difficulty);
  try {
    Object.assign(changes, buildAiContextRefsPatch(draft.aiContextText, baseline.aiContextRefs ?? []));
  } catch (error) {
    return {
      kind: "invalid",
      field: "aiContextText",
      message: error instanceof Error ? error.message : "引用 JSON 不合法。",
    };
  }

  for (const field of ["title", "knowledgeModule"] as const) {
    if (toSingleLineInputValue(draft[field]).trim() !== toSingleLineInputValue(original[field]).trim()) {
      changes[field] = draft[field].trim();
    }
  }
  if (toMultilineInputValue(draft.description) !== toMultilineInputValue(original.description)) {
    changes.description = draft.description;
  }
  if (draft.courseLabel !== original.courseLabel) changes.courseLabel = draft.courseLabel;
  if (draft.visibility !== original.visibility) changes.visibility = draft.visibility;
  if (toMultilineInputValue(draft.rubricNotes).trim() !== toMultilineInputValue(original.rubricNotes).trim()) {
    changes.rubric = buildUpdateTaskRubric(draft.rubricNotes);
  }
  return Object.keys(changes).length
    ? { kind: "changed", payload: { ...changes, expectedVersion: requireRecordVersion(baseline.version) } }
    : { kind: "unchanged" };
}

export type TaskTemplateAction = "save" | "publish" | "archive";
export type TaskTemplateWrite = UpdateLearningTaskRequest | "publish" | "archive";

function matchesSubmittedFields(task: LearningTaskDetailResponse, sent: UpdateLearningTaskRequest) {
  if (
    (sent.title !== undefined && task.title !== sent.title.trim()) ||
    (sent.knowledgeModule !== undefined && task.knowledgeModule !== sent.knowledgeModule.trim()) ||
    (sent.description !== undefined && task.description !== sent.description) ||
    (sent.courseLabel !== undefined && task.courseLabel !== (sent.courseLabel || undefined)) ||
    (sent.visibility !== undefined && task.visibility !== sent.visibility) ||
    (sent.difficulty !== undefined && task.difficulty !== sent.difficulty)
  ) return false;

  if (sent.rubric !== undefined) {
    const returned = task.raw.rubric;
    if (!isRecord(returned)) return false;
    const keys = Object.keys(sent.rubric);
    if (Object.keys(returned).length !== keys.length) return false;
    if (keys.length !== 0 && (
      keys.length !== 1 || keys[0] !== "notes" ||
      typeof sent.rubric.notes !== "string" || returned.notes !== sent.rubric.notes
    )) return false;
  }
  return sent.aiContextRefs === undefined ||
    JSON.stringify(task.aiContextRefs) === JSON.stringify(readAiContextRefs(sent.aiContextRefs));
}

const actionLabels = { save: "保存", publish: "发布", archive: "归档" };

export function confirmTaskTemplateEditReceipt(
  current: LearningTaskDetailResponse,
  rawResponse: unknown,
  write: TaskTemplateWrite,
): TaskTemplateEditReceiptResult {
  const action = typeof write === "string" ? write : "save";
  const invalid: TaskTemplateEditReceiptResult = {
    kind: "invalid",
    message: `${actionLabels[action]}结果无法确认，请刷新核对后再操作。`,
  };
  try {
    const task = toLearningTaskUpdateResponse(rawResponse);
    if (
      !isSameObjectId(task.id, current.id) ||
      !isSameObjectId(task.createdById, current.createdById) ||
      !isNextRecordVersion(current.version, task.version)
    ) return invalid;

    if (write === "publish") {
      if (current.status !== "DRAFT" || task.status !== "PUBLISHED") return invalid;
    } else if (write === "archive") {
      if (current.status !== "PUBLISHED" || task.status !== "ARCHIVED") return invalid;
    } else if (
      current.status === "ARCHIVED" || task.status !== current.status ||
      write.expectedVersion !== current.version || !matchesSubmittedFields(task, write)
    ) return invalid;

    return { kind: "valid", task, draft: toTaskTemplateEditDraft(task) };
  } catch {
    return invalid;
  }
}

export async function writeTaskTemplate(
  fetchJson: PageFetch,
  current: LearningTaskDetailResponse,
  write: TaskTemplateWrite,
  prepareRecovery?: Parameters<PageFetch>[2],
): Promise<LearningTaskDetailResponse> {
  const lifecycle = typeof write === "string";
  const path = `learning-tasks/tasks/${encodeURIComponent(current.id)}`;
  const raw = await fetchJson(lifecycle ? `${path}/${write}` : path, {
    method: lifecycle ? "POST" : "PATCH",
    expectedStatus: lifecycle ? 201 : 200,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(lifecycle ? { expectedVersion: requireRecordVersion(current.version) } : write),
    signal: AbortSignal.timeout(30_000),
  }, prepareRecovery);
  const receipt = confirmTaskTemplateEditReceipt(current, raw, write);
  if (receipt.kind === "invalid") throw new Error(receipt.message);
  return receipt.task;
}

const stateRejections = {
  save: ["Archived tasks cannot be updated", "模板已归档，无法保存修改。请核对最新模板。"],
  publish: ["Archived task templates cannot be published", "模板已归档，无法发布。请核对最新模板。"],
  archive: ["Only published task templates can be archived", "只有已发布的模板才能归档。请核对最新模板。"],
} as const;

export type TaskTemplateWriteProblem = { message: string } & (
  | { kind: "conflict" | "state" | "rejected" | "denied" | "account"; status: number }
  | { kind: "unknown"; status?: number }
);

export function taskTemplateWriteProblem(
  action: TaskTemplateAction,
  error: unknown,
): TaskTemplateWriteProblem {
  if (isPageAccountMismatch(error)) {
    return { kind: "account", status: 409, message: PAGE_ACCOUNT_MISMATCH_MESSAGE };
  }
  if (isRecordVersionConflict(error)) {
    return { kind: "conflict", status: 409, message: "记录版本不一致，请核对最新内容后再操作。" };
  }
  const status = error instanceof BrowserFetchJsonError ? error.status : undefined;
  if (status === 401 || status === 403 || status === 404) {
    const message = describeTaskTemplateReadProblem({ mode: "denied", status }).description;
    return { kind: "denied", status, message };
  }
  if (error instanceof BrowserFetchJsonError && error.status >= 400 && error.status < 500) {
    const [reason, message] = stateRejections[action];
    if (status === 400 && isRecord(error.data) && error.data.message === reason) {
      return { kind: "state", status, message };
    }
    return {
      kind: "rejected",
      status: error.status,
      message: action === "save" && status === 400
        ? "保存失败，请检查模板内容及资料引用。"
        : `${actionLabels[action]}请求被拒绝，请核对模板后再操作。`,
    };
  }
  return { kind: "unknown", status, message: `${actionLabels[action]}结果无法确认，请核对最新模板后再操作。` };
}

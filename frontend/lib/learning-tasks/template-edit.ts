import {
  LEARNING_TASK_STATUSES,
  toLearningTaskDetailResponse,
  toLearningTaskUpdateResponse,
  type LearningTaskDetailResponse,
  type TaskTemplateEditExpected,
  type UpdateLearningTaskRequest,
} from "../api/types-teacher";
import { readPageAccountId } from "../api/page-account";
import { hasRole, type RoleAwareMe } from "../auth/role-home";
import { getCommonErrorSummary } from "../ui/status";
import {
  toMultilineInputValue,
  toSingleLineInputValue,
} from "../form-text-values";
import {
  buildAiContextRefsPatch,
  formatAiContextRefs,
  parseAiContextRefsJson,
  readAiContextRefs,
} from "./ai-context-refs";
import {
  normalizeTaskCourseLabel,
  TASK_COURSE_LABEL_UNCLASSIFIED,
} from "./course-labels";
import { toDifficultyInputValue, updateDifficultyPayload } from "./difficulty";
import { buildUpdateTaskRubric, getRubricNotes } from "./rubric";
import {
  normalizeTaskTemplateVisibility,
  TASK_TEMPLATE_VISIBILITY_SHARED,
  type TaskTemplateVisibility,
} from "./template-visibility-scope";

export type TaskTemplateEditDraft = {
  title: string;
  description: string;
  knowledgeModule: string;
  courseLabel: string;
  visibility: TaskTemplateVisibility;
  difficulty: string;
  rubricNotes: string;
  aiContextText: string;
};

export type TaskTemplateEditSession = {
  baseline: TaskTemplateEditDraft;
  draft: TaskTemplateEditDraft;
  expected: Required<TaskTemplateEditExpected>;
};

const protectedFields = ["description", "rubric", "aiContextRefs"] as const;
export type TaskTemplateProtectedField = (typeof protectedFields)[number];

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

export function resolveTaskTemplateEditRead(
  taskId: string,
  detail: PromiseSettledResult<unknown>,
  identity: PromiseSettledResult<unknown>,
  expectedViewerId?: string,
): TaskTemplateEditView {
  const detailProblem = detail.status === "rejected" ? taskTemplateReadProblem(detail.reason) : null;
  if (detailProblem?.mode === "denied") return detailProblem;
  if (identity.status === "rejected") return taskTemplateReadProblem(identity.reason, true);
  const me = identity.value;
  const viewerId = isRecord(me) ? readPageAccountId(me.id) : null;
  if (!viewerId) return { mode: "unavailable", status: 503, identity: true };
  if ((expectedViewerId && viewerId !== expectedViewerId) || !hasRole(me as RoleAwareMe, "TEACHER")) {
    return { mode: "denied", status: 403 };
  }
  if (detail.status === "rejected") return { ...taskTemplateReadProblem(detail.reason), viewerId };
  try {
    const task = toLearningTaskDetailResponse(detail.value);
    if (task.id === taskId && task.createdById) return { mode: "ready", task, viewerId };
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
    (retainedViewerId && retainedViewerId !== view.viewerId) ||
    (layout && !layout.suspended && layout.accountId !== view.viewerId)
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

function expectedValue<T>(value: T | undefined): { value?: T } {
  return value === undefined ? {} : { value };
}

function taskTemplateExpectedValues(
  task: LearningTaskDetailResponse,
): TaskTemplateEditSession["expected"] {
  const { description, rubric, aiContextRefs } = task.raw;
  return {
    description: expectedValue(
      typeof description === "string" || description === null ? description : undefined,
    ),
    rubric: expectedValue(isRecord(rubric) || rubric === null ? rubric : undefined),
    aiContextRefs: expectedValue(aiContextRefs === null ? null : task.aiContextRefs),
  };
}

export function startTaskTemplateEditSession(task: LearningTaskDetailResponse): TaskTemplateEditSession {
  const baseline = toTaskTemplateEditDraft(task);
  return { baseline, draft: baseline, expected: taskTemplateExpectedValues(task) };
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

const courseLabelInput = (value: unknown): string => {
  const label = normalizeTaskCourseLabel(value);
  return label && label !== TASK_COURSE_LABEL_UNCLASSIFIED ? label : "";
};

export function toTaskTemplateEditDraft(
  task: LearningTaskDetailResponse,
): TaskTemplateEditDraft {
  return {
    title: task.title ?? "",
    description: task.description ?? "",
    knowledgeModule: task.knowledgeModule ?? "",
    courseLabel: courseLabelInput(task.courseLabel),
    visibility:
      normalizeTaskTemplateVisibility(task.visibility) ??
      TASK_TEMPLATE_VISIBILITY_SHARED,
    difficulty: toDifficultyInputValue(task.difficulty),
    rubricNotes: getRubricNotes(task.rubric),
    aiContextText: formatAiContextRefs(task.aiContextRefs ?? []),
  };
}

export function advanceTaskTemplateLifecycle(
  taskId: string,
  current: LearningTaskDetailResponse,
  observed: LearningTaskDetailResponse,
): LearningTaskDetailResponse {
  const states: readonly string[] = LEARNING_TASK_STATUSES;
  const rank = (task: LearningTaskDetailResponse) =>
    states.indexOf(task.status?.trim().toUpperCase() ?? "");

  // An earlier lookup must not undo a confirmed lifecycle action or newer data.
  if (
    observed.id !== taskId ||
    observed.createdById !== current.createdById ||
    rank(observed) < rank(current) ||
    Date.parse(observed.updatedAt ?? "") < Date.parse(current.updatedAt ?? "")
  ) return current;
  return observed;
}

function diffTaskTemplateEditDraft(
  baseline: Readonly<TaskTemplateEditDraft>,
  draft: Readonly<TaskTemplateEditDraft>,
) {
  const difficultyPatch = updateDifficultyPayload(
    baseline.difficulty,
    draft.difficulty,
  );
  const references = (() => {
    try {
      const patch: Pick<UpdateLearningTaskRequest, "aiContextRefs"> =
        buildAiContextRefsPatch(
          draft.aiContextText,
          parseAiContextRefsJson(baseline.aiContextText),
        );
      return { kind: "valid" as const, patch };
    } catch (error) {
      return {
        kind: "invalid" as const,
        message: error instanceof Error ? error.message : "引用 JSON 不合法。",
      };
    }
  })();
  return {
    changed: {
      title:
        toSingleLineInputValue(draft.title).trim() !==
        toSingleLineInputValue(baseline.title).trim(),
      description:
        toMultilineInputValue(draft.description) !==
        toMultilineInputValue(baseline.description),
      knowledgeModule:
        toSingleLineInputValue(draft.knowledgeModule).trim() !==
        toSingleLineInputValue(baseline.knowledgeModule).trim(),
      courseLabel:
        courseLabelInput(draft.courseLabel) !==
        courseLabelInput(baseline.courseLabel),
      visibility: draft.visibility !== baseline.visibility,
      difficulty: difficultyPatch.difficulty !== undefined,
      rubricNotes:
        toMultilineInputValue(draft.rubricNotes).trim() !==
        toMultilineInputValue(baseline.rubricNotes).trim(),
      aiContextText:
        references.kind === "invalid" ||
        references.patch.aiContextRefs !== undefined,
    },
    difficultyPatch,
    references,
  };
}

export function reconcileTaskTemplatePublishedDraft(
  baseline: Readonly<TaskTemplateEditDraft>,
  draft: Readonly<TaskTemplateEditDraft>,
  published: Readonly<TaskTemplateEditDraft>,
): TaskTemplateEditDraft {
  return adoptUneditedTemplateFields(diffTaskTemplateEditDraft(baseline, draft).changed, draft, published);
}

function adoptUneditedTemplateFields(
  changed: Record<keyof TaskTemplateEditDraft, boolean>,
  draft: Readonly<TaskTemplateEditDraft>,
  saved: Readonly<TaskTemplateEditDraft>,
): TaskTemplateEditDraft {
  return {
    title: changed.title ? draft.title : saved.title,
    description: changed.description
      ? draft.description
      : saved.description,
    knowledgeModule: changed.knowledgeModule
      ? draft.knowledgeModule
      : saved.knowledgeModule,
    courseLabel: changed.courseLabel
      ? draft.courseLabel
      : saved.courseLabel,
    visibility: changed.visibility ? draft.visibility : saved.visibility,
    difficulty: changed.difficulty ? draft.difficulty : saved.difficulty,
    rubricNotes: changed.rubricNotes
      ? draft.rubricNotes
      : saved.rubricNotes,
    aiContextText: changed.aiContextText
      ? draft.aiContextText
      : saved.aiContextText,
  };
}

export function reconcileTaskTemplateEditSession(
  session: TaskTemplateEditSession,
  observed: LearningTaskDetailResponse,
): TaskTemplateEditSession {
  const saved = startTaskTemplateEditSession(observed);
  const { changed } = diffTaskTemplateEditDraft(session.baseline, session.draft);
  const keepInput = { ...changed };
  for (const field of Object.keys(changed) as (keyof TaskTemplateEditDraft)[]) {
    if (saved.baseline[field] === session.baseline[field] && session.draft[field] !== session.baseline[field]) {
      keepInput[field] = true;
    }
  }
  return {
    baseline: adoptUneditedTemplateFields(changed, session.baseline, saved.baseline),
    draft: adoptUneditedTemplateFields(keepInput, session.draft, saved.draft),
    expected: {
      description: changed.description ? session.expected.description : saved.expected.description,
      rubric: changed.rubricNotes ? session.expected.rubric : saved.expected.rubric,
      aiContextRefs: changed.aiContextText ? session.expected.aiContextRefs : saved.expected.aiContextRefs,
    },
  };
}

export function buildTaskTemplateEditRequest(
  baseline: Readonly<TaskTemplateEditDraft>,
  draft: Readonly<TaskTemplateEditDraft>,
): TaskTemplateEditRequestResult {
  for (const [field, message] of [
    ["title", "请填写任务模板标题。"],
    ["description", "请填写任务模板描述。"],
    ["knowledgeModule", "请填写知识模块。"],
  ] as const) {
    if (!draft[field].trim()) return { kind: "invalid", field, message };
  }

  const diff = diffTaskTemplateEditDraft(baseline, draft);
  if (diff.references.kind === "invalid") {
    return {
      kind: "invalid",
      field: "aiContextText",
      message: diff.references.message,
    };
  }

  const payload: UpdateLearningTaskRequest = {
    ...diff.difficultyPatch,
    ...diff.references.patch,
  };
  if (diff.changed.title) {
    payload.title = draft.title.trim();
  }
  if (diff.changed.description) {
    payload.description = draft.description;
  }
  if (diff.changed.knowledgeModule) {
    payload.knowledgeModule = draft.knowledgeModule.trim();
  }
  if (diff.changed.courseLabel) {
    payload.courseLabel = courseLabelInput(draft.courseLabel);
  }
  if (diff.changed.visibility) {
    payload.visibility = draft.visibility;
  }
  if (diff.changed.rubricNotes) {
    payload.rubric = buildUpdateTaskRubric(draft.rubricNotes);
  }
  return Object.keys(payload).length
    ? { kind: "changed", payload }
    : { kind: "unchanged" };
}

export function buildConditionalTaskTemplateEditRequest(
  session: TaskTemplateEditSession,
): TaskTemplateEditRequestResult {
  const plan = buildTaskTemplateEditRequest(session.baseline, session.draft);
  if (plan.kind !== "changed") return plan;
  const { payload } = plan;
  const expected: TaskTemplateEditExpected = {};
  if (payload.description !== undefined) expected.description = session.expected.description;
  if (payload.rubric !== undefined) expected.rubric = session.expected.rubric;
  if (payload.aiContextRefs !== undefined) expected.aiContextRefs = session.expected.aiContextRefs;
  return Object.keys(expected).length
    ? { kind: "changed", payload: { ...payload, expected } }
    : plan;
}

function comparableJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item,
  );
}

export function getTaskTemplateConflictFields(
  rejected: TaskTemplateEditExpected,
  latest: LearningTaskDetailResponse,
): TaskTemplateProtectedField[] {
  const current = taskTemplateExpectedValues(latest);
  const submittedFields = protectedFields.filter((field) => rejected[field] !== undefined);
  const different = submittedFields.filter(
    (field) => comparableJson(rejected[field]) !== comparableJson(current[field]),
  );
  // If values moved back while opening the review, the teacher can still review them.
  return different.length ? different : submittedFields;
}

export function confirmTaskTemplateConflict(
  session: TaskTemplateEditSession,
  latest: LearningTaskDetailResponse,
  fields: readonly TaskTemplateProtectedField[],
): TaskTemplateEditSession {
  const { baseline, expected } = startTaskTemplateEditSession(latest);
  const updated = { ...session, baseline: { ...session.baseline }, expected: { ...session.expected } };
  if (fields.includes("description")) {
    updated.baseline.description = baseline.description;
    updated.expected.description = expected.description;
  }
  if (fields.includes("rubric")) {
    updated.baseline.rubricNotes = baseline.rubricNotes;
    updated.expected.rubric = expected.rubric;
  }
  if (fields.includes("aiContextRefs")) {
    updated.baseline.aiContextText = baseline.aiContextText;
    updated.expected.aiContextRefs = expected.aiContextRefs;
  }
  return updated;
}

export function taskTemplateConflictText(
  field: TaskTemplateProtectedField,
  draft: TaskTemplateEditDraft,
  latest: LearningTaskDetailResponse,
): { local: string; saved: string } {
  const original = taskTemplateExpectedValues(latest)[field].value;
  return {
    local: field === "description" ? draft.description : field === "rubric"
      ? JSON.stringify(buildUpdateTaskRubric(draft.rubricNotes), null, 2)
      : draft.aiContextText,
    saved: typeof original === "string" ? original : JSON.stringify(original, null, 2) ?? "未设置",
  };
}

export function confirmTaskTemplateEditReceipt(
  taskId: string,
  rawResponse: unknown,
  submittedPayload: UpdateLearningTaskRequest,
): TaskTemplateEditReceiptResult {
  const invalid: TaskTemplateEditReceiptResult = {
    kind: "invalid",
    message: "保存结果无法确认，请刷新核对后再操作。",
  };
  try {
    const task = toLearningTaskUpdateResponse(rawResponse);
    const source = task.raw;
    // Check the source fields as well as the adapter, which intentionally has
    // display fallbacks that cannot confirm a successful write.
    if (
      source.id !== taskId ||
      !task.createdById ||
      ["title", "description", "knowledgeModule"].some(
        (field) => typeof source[field] !== "string" || !source[field].trim(),
      ) ||
      (source.status !== "DRAFT" &&
        source.status !== "PUBLISHED" &&
        source.status !== "ARCHIVED") ||
      (source.visibility !== "PRIVATE" && source.visibility !== "SHARED") ||
      (source.courseLabel !== undefined &&
        typeof source.courseLabel !== "string") ||
      (source.difficulty !== undefined &&
        typeof source.difficulty !== "string") ||
      (source.rubric !== undefined &&
        source.rubric !== null &&
        !isRecord(source.rubric))
    ) {
      return invalid;
    }
    if (submittedPayload.rubric !== undefined) {
      const submittedRubric = submittedPayload.rubric;
      const returnedRubric = source.rubric;
      if (!isRecord(submittedRubric) || !isRecord(returnedRubric)) {
        return invalid;
      }
      const submittedKeys = Object.keys(submittedRubric);
      const returnedKeys = Object.keys(returnedRubric);
      if (submittedKeys.length === 0) {
        if (returnedKeys.length !== 0) return invalid;
      } else if (
        submittedKeys.length !== 1 ||
        submittedKeys[0] !== "notes" ||
        typeof submittedRubric.notes !== "string" ||
        returnedKeys.length !== 1 ||
        returnedKeys[0] !== "notes" ||
        returnedRubric.notes !== submittedRubric.notes
      ) {
        return invalid;
      }
    }
    if (submittedPayload.aiContextRefs !== undefined) {
      const returnedRefs = readAiContextRefs(source.aiContextRefs);
      const submittedRefs = readAiContextRefs(submittedPayload.aiContextRefs);
      if (JSON.stringify(returnedRefs) !== JSON.stringify(submittedRefs)) {
        return invalid;
      }
    }
    return { kind: "valid", task, draft: toTaskTemplateEditDraft(task) };
  } catch {
    return invalid;
  }
}

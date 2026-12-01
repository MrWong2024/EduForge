export const TASK_TEMPLATE_VISIBILITY_PRIVATE = "PRIVATE";
export const TASK_TEMPLATE_VISIBILITY_SHARED = "SHARED";

export const TASK_TEMPLATE_VISIBILITIES = [
  TASK_TEMPLATE_VISIBILITY_PRIVATE,
  TASK_TEMPLATE_VISIBILITY_SHARED,
] as const;

export type TaskTemplateVisibility = (typeof TASK_TEMPLATE_VISIBILITIES)[number];

export const TASK_TEMPLATE_SCOPE_MINE = "mine";
export const TASK_TEMPLATE_SCOPE_SHARED = "shared";
export const TASK_TEMPLATE_SCOPE_ALL = "all";

export const TASK_TEMPLATE_SCOPES = [
  TASK_TEMPLATE_SCOPE_MINE,
  TASK_TEMPLATE_SCOPE_SHARED,
  TASK_TEMPLATE_SCOPE_ALL,
] as const;

export type TaskTemplateScope = (typeof TASK_TEMPLATE_SCOPES)[number];

export const DEFAULT_TASK_TEMPLATE_SCOPE: TaskTemplateScope = TASK_TEMPLATE_SCOPE_MINE;

export const TASK_TEMPLATE_VISIBILITY_LABELS: Record<TaskTemplateVisibility, string> = {
  PRIVATE: "私有",
  SHARED: "共享",
};

export const TASK_TEMPLATE_SCOPE_LABELS: Record<TaskTemplateScope, string> = {
  mine: "我的模板",
  shared: "共享模板",
  all: "全部模板",
};

export const readTaskTemplateVisibility = (
  value: unknown
): TaskTemplateVisibility | undefined => {
  return value === TASK_TEMPLATE_VISIBILITY_PRIVATE ||
    value === TASK_TEMPLATE_VISIBILITY_SHARED
    ? value
    : undefined;
};

export const normalizeTaskTemplateScope = (
  value: unknown
): TaskTemplateScope | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed === TASK_TEMPLATE_SCOPE_MINE) {
    return TASK_TEMPLATE_SCOPE_MINE;
  }
  if (trimmed === TASK_TEMPLATE_SCOPE_SHARED) {
    return TASK_TEMPLATE_SCOPE_SHARED;
  }
  if (trimmed === TASK_TEMPLATE_SCOPE_ALL) {
    return TASK_TEMPLATE_SCOPE_ALL;
  }
  return undefined;
};

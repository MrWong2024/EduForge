import {
  BrowserFetchJsonError, isPageAccountMismatch, type PageFetch,
} from "./api/browser-client";
import { deleteVersionQuery, isDeleteReceipt, isRecordVersionConflict, requireRecordVersion } from "./api/record-version";
import {
  toClassroomTaskSummary, type ClassroomTaskStatus, type ClassroomTaskSummary,
  type UpdateClassroomTaskRequest, type UpdateClassroomTaskStatusRequest,
} from "./api/types-teacher";
import {
  buildClassroomTaskSettingsRequest, canEditClassroomTaskSettings, readSavedClassroomTaskSettings,
  sameClassroomTask, toClassroomTaskSettingsBaseline, type ClassroomTaskSettingsDraft,
} from "./classroom-task-settings";

export type TaskAction = ClassroomTaskStatus | "DELETE";
export type TaskOperation =
  | { task: ClassroomTaskSummary; action: "SETTINGS"; draft: ClassroomTaskSettingsDraft }
  | { task: ClassroomTaskSummary; action: TaskAction };

export function canApplyTaskOperation(operation: TaskOperation, current: ClassroomTaskSummary) {
  const { task, action } = operation;
  if (!sameClassroomTask(task, current) || task.status !== current.status ||
    task.version !== current.version) return false;
  if (action === "DELETE") return true;
  if (!canEditClassroomTaskSettings(task.status)) return false;
  if (action === "SETTINGS") {
    return buildClassroomTaskSettingsRequest(
      toClassroomTaskSettingsBaseline(task), operation.draft,
    ).kind === "changed";
  }
  return action === "RECALLED" || (task.status === "ACTIVE" ? action === "CLOSED" : action === "ACTIVE");
}

function pathFor(task: ClassroomTaskSummary) {
  return `classrooms/${task.classroomId}/tasks/${task.classroomTaskId}`;
}

export async function writeClassroomTask(
  fetchJson: PageFetch,
  operation: TaskOperation,
  current: ClassroomTaskSummary,
  prepareRecovery: NonNullable<Parameters<PageFetch>[2]>,
) {
  if (!canApplyTaskOperation(operation, current)) throw new Error("Invalid classroom task operation");
  const { task, action } = operation;
  const expectedVersion = requireRecordVersion(task.version);
  const path = pathFor(task);
  const options = { expectedStatus: 200, signal: AbortSignal.timeout(30_000) };
  if (action === "DELETE") {
    const data = await fetchJson<unknown>(`${path}?${deleteVersionQuery(expectedVersion)}`,
      { ...options, method: "DELETE" }, prepareRecovery);
    if (!isDeleteReceipt(data, task.classroomTaskId, expectedVersion)) {
      throw new Error("Unexpected classroom task deletion response");
    }
    return null;
  }

  let body: UpdateClassroomTaskRequest | UpdateClassroomTaskStatusRequest;
  if (action === "SETTINGS") {
    const request = buildClassroomTaskSettingsRequest(toClassroomTaskSettingsBaseline(task), operation.draft);
    if (request.kind !== "changed") throw new Error("Invalid classroom task settings");
    body = { expectedVersion, ...request.payload };
  } else {
    body = { expectedVersion, status: action };
  }
  const data = await fetchJson<unknown>(action === "SETTINGS" ? path : path + "/status", {
    ...options, method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }, prepareRecovery);
  return "status" in body
    ? readSavedClassroomTaskSettings(data, task, {}, body.status)
    : readSavedClassroomTaskSettings(data, task, body);
}

export async function readClassroomTaskForReview(fetchJson: PageFetch, original: ClassroomTaskSummary) {
  const latest = toClassroomTaskSummary(await fetchJson<unknown>(pathFor(original), {
    verifyPageAccount: true, expectedStatus: 200, signal: AbortSignal.timeout(15_000),
  }));
  if (!sameClassroomTask(latest, original) || latest.version < original.version) {
    throw new Error("Unexpected classroom task detail");
  }
  return latest;
}

export function classifyTaskFailure(error: unknown, action: TaskOperation["action"]) {
  if (isPageAccountMismatch(error)) return "account";
  if (isRecordVersionConflict(error)) return "version";
  if (!(error instanceof BrowserFetchJsonError)) return "unknown";
  const { status, data } = error;
  if (status === 401 || status === 403) return "denied";
  if (status === 404) return "unavailable";
  if (status === 409 && action === "DELETE" && data && typeof data === "object" &&
      "code" in data && data.code === "CLASSROOM_TASK_NOT_EMPTY") return "notEmpty";
  if (status === 400) return "invalid";
  return status >= 400 && status < 500 && status !== 408 ? "rejected" : "unknown";
}

// A refreshed list can predate a confirmed receipt. A deleted ID cannot be
// restored by a delayed list, even if the same template is published again.
export function mergeTaskRecords(
  previous: ReadonlyMap<string, ClassroomTaskSummary | null>,
  incoming: readonly ClassroomTaskSummary[],
) {
  const next = new Map(previous);
  for (const task of incoming) {
    const id = task.classroomTaskId.toLowerCase();
    const known = previous.get(id);
    if (known === undefined || (known && known.version <= task.version)) next.set(id, task);
  }
  return next;
}

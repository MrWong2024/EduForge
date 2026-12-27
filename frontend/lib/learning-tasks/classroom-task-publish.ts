import { BrowserFetchJsonError, isPageAccountMismatch, type PageFetch } from "../api/browser-client";
import { isSameObjectId } from "../api/object-id";
import { isRecordVersionConflict, requireRecordVersion } from "../api/record-version";
import {
  readPublishedClassroomTask,
  toClassroomTasksResponse,
  toPublishableTaskTemplateListResponse,
  type PublishableTaskTemplate,
  type PublishClassroomTaskRequest,
} from "../api/types-teacher";
import { toClassroomTaskDueAtLocalValue } from "../classroom-task-settings";
import { buildQueryString } from "../ui/format";

export function matchPublicationSelection(
  selection: PublishableTaskTemplate | null,
  candidates: readonly PublishableTaskTemplate[],
) {
  const current = selection && candidates.find((task) => isSameObjectId(task.id, selection.id));
  return {
    current,
    changed: !!current && current.version !== selection?.version,
    confirmed: !!current && current.version === selection?.version,
  };
}

export function prepareClassroomTaskPublication(
  selection: PublishableTaskTemplate | null,
  candidates: readonly PublishableTaskTemplate[],
  dueAtLocal: string,
  allowLate: boolean,
): PublishClassroomTaskRequest | undefined {
  if (!selection || !matchPublicationSelection(selection, candidates).confirmed) return;
  const request: PublishClassroomTaskRequest = {
    taskId: selection.id,
    expectedTaskVersion: requireRecordVersion(selection.version),
    settings: { allowLate },
  };
  if (dueAtLocal) {
    const local = new Date(dueAtLocal);
    if (Number.isNaN(local.getTime()) || toClassroomTaskDueAtLocalValue(local.toISOString()) !== dueAtLocal) {
      return;
    }
    request.dueAt = local.toISOString();
  }
  return request;
}

export async function publishClassroomTask(
  client: PageFetch,
  classroomId: string,
  currentUserId: string,
  request: PublishClassroomTaskRequest,
  register: (resume: () => boolean) => void,
) {
  const data = await client<unknown>(`classrooms/${encodeURIComponent(classroomId)}/tasks`, {
    method: "POST",
    expectedStatus: 201,
    signal: AbortSignal.timeout(30_000),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(request),
  }, () => register);
  return readPublishedClassroomTask(data, classroomId, request, currentUserId);
}

export async function readPublicationCandidates(
  client: PageFetch,
  classroomId: string,
  page: number,
  limit: number,
  filters: { courseLabel: string; onlyMine: boolean; knowledgeModule: string; difficulty: string },
) {
  const query = buildQueryString({
    page, limit,
    courseLabel: filters.courseLabel,
    onlyMine: filters.onlyMine || undefined,
    knowledgeModule: filters.knowledgeModule,
    difficulty: filters.difficulty,
  });
  const raw = await client<unknown>(
    `classrooms/${encodeURIComponent(classroomId)}/publishable-task-templates?${query}`,
    { expectedStatus: 200, verifyPageAccount: true, signal: AbortSignal.timeout(30_000) },
  );
  return toPublishableTaskTemplateListResponse(raw);
}

export async function readPublicationList(
  client: PageFetch,
  classroomId: string,
) {
  const raw = await client<unknown>(`classrooms/${encodeURIComponent(classroomId)}/tasks?page=1&limit=100`, {
    expectedStatus: 200, verifyPageAccount: true, signal: AbortSignal.timeout(30_000),
  });
  const list = toClassroomTasksResponse(raw);
  if (list.items.some((task) => !isSameObjectId(task.classroomId, classroomId))) {
    throw new Error("Unexpected classroom in publication list");
  }
  return list;
}

export function publicationProblem(error: unknown) {
  if (isPageAccountMismatch(error)) return { kind: "mismatch" } as const;
  if (isRecordVersionConflict(error)) {
    return { kind: "conflict", message: "模板版本已变化，请核对最新候选后重新选择。" } as const;
  }
  if (error instanceof BrowserFetchJsonError && error.status >= 400 && error.status < 500 && error.status !== 408) {
    const { status, data } = error;
    if (status === 401 || status === 403) return { kind: "denied", status } as const;
    const message = data && typeof data === "object" && "message" in data ? data.message : undefined;
    if (status === 400 && message === "Archived classrooms cannot publish tasks") {
      return { kind: "archived", message: "班级已归档，不能发布新任务。" } as const;
    }
    if (status === 400 && message === "Task already published to classroom") {
      return { kind: "rejected", message: "本班已发布过该模板，请核对课堂任务列表。" } as const;
    }
    if (status === 400 && message === "Task must be published") {
      return { kind: "rejected", message: "该模板已不具备发布资格，请核对候选模板。" } as const;
    }
    return {
      kind: "rejected",
      message: status === 404 ? "班级或模板暂不可用，请核对后重新选择。" :
        "发布请求被拒绝，请核对候选模板和发布设置。",
    } as const;
  }
  return { kind: "unknown", message: "发布结果无法确认，请核对课堂任务列表和候选模板。当前记录不能单独证明上次发布成功。" } as const;
}

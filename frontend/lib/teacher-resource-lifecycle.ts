import { BrowserFetchJsonError, isPageAccountMismatch, type PageFetch } from "./api/browser-client";
import { isSameObjectId } from "./api/object-id";
import {
  deleteVersionQuery,
  isDeleteReceipt,
  isNextRecordVersion,
  isRecordVersionConflict,
  requireRecordVersion,
} from "./api/record-version";
import { getTeacherResourceDeleteError } from "./api/teacher-resource-delete-error";
import {
  toClassroomCreateResponse,
  toClassroomUpdateResponse,
  toCourseCreateResponse,
  toCourseUpdateResponse,
  type CreateClassroomRequest,
  type CreateCourseRequest,
  type CourseStatus,
} from "./api/types-teacher";
import { getCommonErrorSummary } from "./ui/status";

export type TeacherCreation =
  | { resource: "course"; body: CreateCourseRequest }
  | { resource: "classroom"; body: CreateClassroomRequest };

export async function createTeacherResource(
  fetchJson: PageFetch,
  teacherId: string,
  request: TeacherCreation,
): Promise<string> {
  const payload = await fetchJson<unknown>(`${request.resource}s`, {
    method: "POST",
    expectedStatus: 201,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(request.body),
  });

  if (request.resource === "course") {
    const course = toCourseCreateResponse(payload);
    const { code, name, term, courseLabel } = request.body;
    if (
      isSameObjectId(course.createdBy, teacherId) &&
      course.code === code && course.name === name && course.term === term &&
      course.courseLabel === courseLabel
    ) return course.id;
  } else {
    const classroom = toClassroomCreateResponse(payload);
    if (
      isSameObjectId(classroom.teacherId, teacherId) &&
      isSameObjectId(classroom.courseId, request.body.courseId) &&
      classroom.name === request.body.name
    ) return classroom.id;
  }
  throw new Error("Unconfirmed creation receipt");
}

export type LifecycleTarget = {
  resource: TeacherCreation["resource"];
  id: string;
  displayName: string;
  ownerId: string;
  version: number;
  status: CourseStatus;
};

export type LifecycleAction = "archive" | "restore" | "delete";
export type LifecycleConfirmation = LifecycleTarget & { action: LifecycleAction };
export type LifecycleRecord = Pick<LifecycleTarget, "id" | "version" | "status">;
export type LifecycleSuccess = { confirmation: LifecycleConfirmation; version: number | null };

const success = { archive: "已归档", restore: "已恢复为进行中", delete: "已删除" };

export function lifecycleSuccessMessage(
  { confirmation, version }: LifecycleSuccess,
  records: readonly LifecycleRecord[] | undefined,
): string {
  const { resource, id, displayName, action } = confirmation;
  const name = resource === "course" ? "课程" : "班级";
  const subject = `${name}「${displayName}」`;
  const current = records?.find((record) => isSameObjectId(record.id, id));
  if (version !== null && current && current.version > version &&
    current.status !== (action === "archive" ? "ARCHIVED" : "ACTIVE")) {
    const verb = action === "archive" ? "归档" : "恢复";
    const status = current.status === "ACTIVE" ? "进行中" : "已归档";
    return `${subject}本次${verb}操作已成功。该${name}随后又有更新，当前状态为“${status}”。`;
  }
  return `${subject}${success[action]}。`;
}

export async function applyLifecycleAction(
  fetchJson: PageFetch,
  confirmation: LifecycleConfirmation,
): Promise<number | null> {
  const { resource, id, version, ownerId, action } = confirmation;
  const path = `${resource}s/${encodeURIComponent(id)}`;
  if (action === "delete") {
    const result = await fetchJson<unknown>(`${path}?${deleteVersionQuery(version)}`, {
      method: "DELETE",
      expectedStatus: 200,
      headers: { accept: "application/json" },
    });
    if (!isDeleteReceipt(result, id, version)) throw new Error("Unconfirmed deletion receipt");
    return null;
  }

  const status = action === "archive" ? "ARCHIVED" : "ACTIVE";
  const payload = await fetchJson<unknown>(path, {
    method: "PATCH",
    expectedStatus: 200,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ status, expectedVersion: requireRecordVersion(version) }),
  });
  const result = resource === "course"
    ? toCourseUpdateResponse(payload, id)
    : toClassroomUpdateResponse(payload, id);
  const owner = "createdBy" in result ? result.createdBy : result.teacherId;
  if (
    result.status !== status || !isNextRecordVersion(version, result.version) ||
    !isSameObjectId(owner, ownerId)
  ) throw new Error("Unconfirmed status receipt");
  return result.version;
}

export type LifecycleProblem = {
  kind: "conflict" | "unknown" | "rejected";
  summary: string;
  status?: number;
};

export function lifecycleProblem(
  { resource, action }: LifecycleConfirmation,
  error: unknown,
): LifecycleProblem | null {
  if (isPageAccountMismatch(error)) return null;
  if (isRecordVersionConflict(error)) {
    return { kind: "conflict", summary: "记录版本不一致，请核对最新内容后再操作。" };
  }
  const name = resource === "course" ? "课程" : "班级";
  if (!(error instanceof BrowserFetchJsonError) || error.status < 400 || error.status >= 500) {
    return { kind: "unknown", summary: `无法确认操作结果，请先核对${name}列表。` };
  }
  const { status } = error;
  const verb = action === "archive" ? "归档" : "恢复";
  const summary = action === "delete"
    ? getTeacherResourceDeleteError(resource, status, error.data).summary
    : status === 400 ? `${verb}参数不合法，或当前${name}状态不允许${verb}。`
    : status === 403 ? `无权限操作该${name}。`
    : status === 404 ? `${name}不存在或功能未启用/不可用。`
    : getCommonErrorSummary(status, verb + name);
  return { kind: "rejected", status, summary };
}

import {
  type ClassroomEditDetailResponse,
  type UpdateClassroomRequest,
  toClassroomUpdateResponse,
} from "@/lib/api/types-teacher";
import { isSameObjectId } from "@/lib/api/object-id";
import { isNextRecordVersion } from "@/lib/api/record-version";
import { versionedEdit } from "./teacher-record-edit";
import { safeGet } from "@/lib/ui/format";
import { toSingleLineInputValue } from "./form-text-values";

export const toClassroomNameInputValue = toSingleLineInputValue;

export function getClassroomUpdateErrorSummary(
  status: number,
  body: unknown,
): string {
  if (status === 400) {
    return safeGet<unknown>(body, "message", undefined) ===
      "Archived classrooms cannot be updated"
      ? "班级已归档，不允许编辑班级基础信息。"
      : "更新参数不合法，或当前班级状态不允许更新。";
  }
  if (status === 401) return "登录状态已失效，请重新登录。";
  if (status === 403) return "无权限编辑该班级。";
  if (status === 404) return "班级不存在或功能未启用/不可用。";
  return "更新班级失败，请稍后重试。";
}

export function buildClassroomEditPatch(
  baselineName: string,
  name: string,
): Pick<UpdateClassroomRequest, "name"> | null {
  if (!name.trim()) {
    return null;
  }
  if (
    toClassroomNameInputValue(name) === toClassroomNameInputValue(baselineName)
  ) {
    return {};
  }
  return { name };
}

export function classroomEditRequest(baseline: ClassroomEditDetailResponse, name: string) {
  return versionedEdit(baseline.version, buildClassroomEditPatch(baseline.name, name));
}

export function acceptClassroomEdit(
  payload: unknown,
  baseline: ClassroomEditDetailResponse,
  request: UpdateClassroomRequest,
) {
  const saved = toClassroomUpdateResponse(payload, baseline.id);
  if (
    saved.status !== "ACTIVE" ||
    !isSameObjectId(saved.teacherId, baseline.teacherId) ||
    !isSameObjectId(saved.courseId, baseline.courseId) ||
    !isNextRecordVersion(baseline.version, saved.version) ||
    saved.name !== request.name
  ) {
    throw new Error("Unconfirmed classroom edit");
  }
  return saved;
}

import { isDefiniteCreateRejection, isPageAccountMismatch } from "./api/browser-client";
import { isSameObjectId } from "./api/object-id";
import { PAGE_ACCOUNT_MISMATCH_MESSAGE } from "./api/page-account";
import { isNextRecordVersion, isRecordVersionConflict } from "./api/record-version";
import { toEnrollmentResponse } from "./api/types-teacher";
import { safeGet } from "./ui/format";
import { getCommonErrorSummary } from "./ui/status";

export type RemovalTarget = {
  classroomId: string;
  studentUserId: string;
  studentName: string;
  enrollmentVersion: number;
};

export type MemberRemovalFeedback =
  | { kind: "success"; message: string; removedVersion: number }
  | { kind: "pending"; studentName: string }
  | { kind: "conflict" | "unknown"; studentName: string; enrollmentVersion: number; summary: string }
  | {
      kind: "error";
      studentName: string;
      status?: number;
      summary: string;
    };

export function isRemovalBlocked(result: MemberRemovalFeedback | undefined, rowVersion: number) {
  if (result?.kind === "success") {
    return rowVersion <= result.removedVersion;
  }
  if (result?.kind === "conflict") return rowVersion <= result.enrollmentVersion;
  return result?.kind === "pending" || result?.kind === "unknown";
}

export async function submitMemberRemoval(
  target: RemovalTarget,
  teacherId: string,
  request: (path: string, init: RequestInit & { expectedStatus: number }) => Promise<unknown>,
): Promise<MemberRemovalFeedback> {
  const { classroomId, studentUserId, studentName, enrollmentVersion } = target;
  const unknownResult: MemberRemovalFeedback = {
    kind: "unknown",
    studentName,
    enrollmentVersion,
    summary: "暂时无法确认移出结果，请核对最新名册。当前页未显示该成员不能证明移出成功。",
  };
  try {
    const payload = await request(
      `classrooms/${encodeURIComponent(classroomId)}/students/${encodeURIComponent(studentUserId)}/remove`,
      {
        method: "POST",
        expectedStatus: 201,
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: enrollmentVersion }),
      },
    );
    const classroom = toEnrollmentResponse(payload);
    const { enrollment } = classroom;
    if (
      !isSameObjectId(classroom.id, classroomId) ||
      !isSameObjectId(classroom.teacherId, teacherId) ||
      !isSameObjectId(enrollment.userId, studentUserId) ||
      enrollment.status !== "REMOVED" ||
      !isNextRecordVersion(enrollmentVersion, enrollment.version)
    ) return unknownResult;
    return {
      kind: "success",
      removedVersion: enrollment.version,
      message: `已将${studentName}移出班级。历史记录已保留。`,
    };
  } catch (error) {
    if (isPageAccountMismatch(error)) {
      return { kind: "error", studentName, summary: PAGE_ACCOUNT_MISMATCH_MESSAGE };
    }
    if (!isDefiniteCreateRejection(error)) return unknownResult;
    if (isRecordVersionConflict(error)) {
      return {
        kind: "conflict",
        studentName,
        enrollmentVersion,
        summary: "成员关系已变化，本次未移出。请核对最新名册后重新确认。",
      };
    }
    const { status } = error;
    let summary = getCommonErrorSummary(status, "移除成员");
    if (status === 403) summary = "无权限管理该班级成员。";
    if (status === 404) {
      summary = safeGet<unknown>(error.data, "message", null) === "Enrollment not found"
        ? "未找到该成员关系，请核对最新名册。"
        : "班级不存在或当前账号无法访问该班级。";
    }
    return { kind: "error", studentName, status, summary };
  }
}

export function updateMemberRemovalFeedback(
  current: ReadonlyMap<string, MemberRemovalFeedback>,
  studentUserId: string,
  feedback: MemberRemovalFeedback | null,
): ReadonlyMap<string, MemberRemovalFeedback> {
  const key = studentUserId.toLowerCase();
  if (feedback === null && !current.has(key)) return current;
  const next = new Map(current);
  if (feedback === null) next.delete(key);
  else next.set(key, feedback);
  return next;
}

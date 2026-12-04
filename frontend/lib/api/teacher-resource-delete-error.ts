import { extractRawDetail } from "./error-presenter";
import { getCommonErrorSummary } from "@/lib/ui/status";
import { safeGet } from "@/lib/ui/format";

const resources = {
  course: {
    name: "课程",
    code: "COURSE_NOT_EMPTY",
    notEmpty: "该课程下已有班级记录，不能删除，只能归档",
  },
  classroom: {
    name: "班级",
    code: "CLASSROOM_NOT_EMPTY",
    notEmpty: "该班级已有成员或任务记录，不能删除，只能归档",
  },
};

export function getTeacherResourceDeleteError(
  resource: keyof typeof resources,
  status: number,
  body: unknown,
): { status: number; summary: string; detail?: string } {
  const { name, code, notEmpty } = resources[resource];
  if (status === 409 && safeGet<unknown>(body, "code", undefined) === code) {
    return { status, summary: notEmpty };
  }

  const summary = status === 403 ? `无权限删除该${name}。` :
    status === 404 ? `${name}不存在或已删除。` :
      getCommonErrorSummary(status, `删除${name}`);
  return { status, summary, detail: extractRawDetail(body) };
}

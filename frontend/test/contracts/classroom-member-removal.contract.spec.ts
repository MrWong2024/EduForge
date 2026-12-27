import { expect, test } from "@playwright/test";
import { BrowserFetchJsonError } from "../../lib/api/browser-client";
import {
  isRemovalBlocked,
  submitMemberRemoval,
  updateMemberRemovalFeedback,
} from "../../lib/classroom-member-removal";

const target = {
  classroomId: "a00000000000000000000001",
  studentUserId: "b00000000000000000000002",
  studentName: "Student A",
  enrollmentVersion: 0,
};
const receipt = {
  id: target.classroomId.toUpperCase(),
  version: 19,
  name: "Class A",
  status: "ARCHIVED",
  courseId: "c00000000000000000000003",
  teacherId: "d00000000000000000000004",
  joinCode: "CLASSA",
  enrollment: { userId: target.studentUserId.toUpperCase(), status: "REMOVED", version: 1 },
};

async function submit(response: unknown, enrollmentVersion = 0) {
  const calls: { path: string; options: RequestInit }[] = [];
  const result = await submitMemberRemoval(
    { ...target, enrollmentVersion },
    receipt.teacherId,
    async (path, options) => {
      calls.push({ path, options });
      if (response instanceof Error) throw response;
      return response;
    },
  );
  expect(calls).toEqual([{
    path: `classrooms/${target.classroomId}/students/${target.studentUserId}/remove`,
    options: expect.objectContaining({
      method: "POST",
      expectedStatus: 201,
      body: JSON.stringify({ expectedVersion: enrollmentVersion }),
    }),
  }]);
  return result;
}

test("removal uses the ACTIVE row version and keeps the classroom version independent", async () => {
  for (const version of [0, 6]) {
    const success = await submit({
      ...receipt,
      enrollment: { ...receipt.enrollment, version: version + 1 },
    }, version);
    expect(success).toMatchObject({ kind: "success", removedVersion: version + 1 });
    expect(isRemovalBlocked(success, version)).toBe(true);
    expect(isRemovalBlocked(success, version + 2)).toBe(false);
  }
});

test("the receipt must name the classroom, teacher, student and exact REMOVED transition", async () => {
  for (const damaged of [
    { version: -1 }, { id: receipt.courseId }, { teacherId: receipt.courseId },
    { enrollment: undefined },
    { enrollment: { ...receipt.enrollment, userId: receipt.teacherId } },
    { enrollment: { ...receipt.enrollment, userId: true } },
    { enrollment: { ...receipt.enrollment, status: "ACTIVE" } },
    { enrollment: { ...receipt.enrollment, version: 0 } },
    { enrollment: { ...receipt.enrollment, version: 2 } },
    { enrollment: { ...receipt.enrollment, version: "1" } },
  ]) {
    expect(await submit({ ...receipt, ...damaged })).toMatchObject({ kind: "unknown" });
  }
});

test("a stale removal cannot target an ACTIVE relationship again until a newer row is obtained", async () => {
  const rejection = await submit(new BrowserFetchJsonError(409, { code: "RECORD_VERSION_CONFLICT" }), 4);
  expect(rejection).toMatchObject({ kind: "conflict", enrollmentVersion: 4 });
  expect(isRemovalBlocked(rejection, 3)).toBe(true);
  expect(isRemovalBlocked(rejection, 4)).toBe(true);
  expect(isRemovalBlocked(rejection, 6)).toBe(false);
  expect(await submit({ ...receipt, enrollment: { ...receipt.enrollment, version: 7 } }, 6))
    .toMatchObject({ kind: "success" });
});

test("missing relationship, invisible classroom, role rejection and account mismatch stay distinct", async () => {
  for (const [status, data, expected] of [
    [404, { message: "Enrollment not found" }, "未找到该成员关系"],
    [404, { message: "Enrollment not found " }, "班级不存在"],
    [404, { message: "Classroom not found" }, "班级不存在"],
    [403, { code: "RECORD_VERSION_CONFLICT" }, "无权限"],
    [409, { code: "PAGE_ACCOUNT_MISMATCH" }, "账号与此页面不一致"],
  ] as const) {
    expect(await submit(new BrowserFetchJsonError(status, data)))
      .toMatchObject({ kind: "error", summary: expect.stringContaining(expected) });
  }
});

test("a row with a lost receipt remains unresolved even across another row's successful removal", async () => {
  for (const failure of [new TypeError("network"), new BrowserFetchJsonError(503, {})]) {
    const unknown = await submit(failure);
    expect(unknown.kind).toBe("unknown");
    const current = updateMemberRemovalFeedback(new Map(), target.studentUserId.toUpperCase(), unknown);
    const other = updateMemberRemovalFeedback(current, "student-b", {
      kind: "success", message: "B removed", removedVersion: 1,
    });
    expect(other.get(target.studentUserId)).toEqual(unknown);
    expect(isRemovalBlocked(other.get(target.studentUserId), 2)).toBe(true);
    expect(isRemovalBlocked({ kind: "pending", studentName: target.studentName }, 0)).toBe(true);
    expect(updateMemberRemovalFeedback(other, target.studentUserId, null).has("student-b")).toBe(true);
  }
});

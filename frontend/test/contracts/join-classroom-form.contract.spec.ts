import { expect, test } from "@playwright/test";
import {
  normalizeJoinCodeInput,
  submitJoinClassroom,
} from "../../components/student/JoinClassroomForm";
import { BrowserFetchJsonError } from "../../lib/api/browser-client";

const invalidCodeSummary = "加入码无效或班级不存在，请检查后重试。";
const archivedSummary = "该班级已归档，暂时无法加入。请联系任课教师确认。";
const studentId = "a00000000000000000000001";
const classroom = {
  id: "b00000000000000000000002",
  version: 17,
  courseId: "c00000000000000000000003",
  teacherId: "d00000000000000000000004",
  name: "Course group",
  joinCode: "ABCD12",
  status: "ACTIVE",
  enrollment: { userId: studentId.toUpperCase(), status: "ACTIVE", version: 0 },
};
const rejoin = {
  code: "ENROLLMENT_REJOIN_REQUIRED",
  message: "你曾被移出该班级，请确认是否重新加入。",
  classroomId: classroom.id.toUpperCase(),
  enrollmentVersion: 5,
};

function captureJoinRequest(response: unknown = classroom) {
  const calls: {
    path: string;
    method: RequestInit["method"];
    body: RequestInit["body"];
  }[] = [];
  const request = async (path: string, init: RequestInit & { expectedStatus: number }) => {
    expect(init.expectedStatus).toBe(201);
    calls.push({ path, method: init.method, body: init.body });
    if (response instanceof Error) throw response;
    return response;
  };
  return { calls, request };
}

test("the displayed code is uppercased and submitted once with only its edges trimmed", async () => {
  for (const [input, displayed] of [
    ["abcd12", "ABCD12"],
    ["  aBcD12  ", "  ABCD12  "],
    ["ABCD12", "ABCD12"],
  ]) {
    const { request, calls } = captureJoinRequest();
    const value = normalizeJoinCodeInput(input);

    expect(value).toBe(displayed);
    expect(await submitJoinClassroom(value, studentId, request)).toBeNull();
    expect(calls).toEqual([
      { path: "classrooms/join", method: "POST", body: '{"joinCode":"ABCD12"}' },
    ]);
  }
});

test("whitespace-only input shows validation without a request", async () => {
  const { request, calls } = captureJoinRequest();

  expect(await submitJoinClassroom(" \t  ", studentId, request)).toMatchObject({
    summary: "请输入班级加入码后再提交。",
  });
  expect(calls).toHaveLength(0);
});

test("interior spaces and characters outside ASCII lowercase stay in the request", async () => {
  const { request, calls } = captureJoinRequest(
    new BrowserFetchJsonError(404, { message: "Classroom not found" }),
  );
  const value = normalizeJoinCodeInput(" aBßñｃ  d12 ");

  expect(value).toBe(" ABßñｃ  D12 ");
  expect(await submitJoinClassroom(value, studentId, request)).toMatchObject({
    status: 404,
    summary: invalidCodeSummary,
  });
  expect(calls).toEqual([
    {
      path: "classrooms/join",
      method: "POST",
      body: '{"joinCode":"ABßñｃ  D12"}',
    },
  ]);
});

test("only an exact archived message with HTTP 400 gives the archived summary", async () => {
  for (const [status, message, summary] of [
    [400, "Classroom is archived", archivedSummary],
    [400, "Classroom is archived ", invalidCodeSummary],
    [400, "Bad request", invalidCodeSummary],
    [404, "Classroom is archived", invalidCodeSummary],
  ] as const) {
    const { request, calls } = captureJoinRequest(
      new BrowserFetchJsonError(status, { message }),
    );

    expect(await submitJoinClassroom("ARCV21", studentId, request)).toMatchObject({
      status,
      summary,
    });
    expect(calls).toHaveLength(1);
  }
});

test("rejection, account mismatch and unknown join results stay distinct without replay", async () => {
  for (const [error, kind, summary] of [
    [new BrowserFetchJsonError(403, { message: "Forbidden" }), "rejected", "当前账号无权限加入该班级。"],
    [new BrowserFetchJsonError(401, {}), "rejected", "登录状态已失效"],
    [new BrowserFetchJsonError(409, { code: "PAGE_ACCOUNT_MISMATCH" }), "account", "账号与此页面不一致"],
    [new BrowserFetchJsonError(500, rejoin), "unknown", "无法确认加入结果"],
    [new TypeError("Failed to fetch"), "unknown", "无法确认加入结果"],
  ] as const) {
    const { request, calls } = captureJoinRequest(error);
    expect(await submitJoinClassroom("ABCD12", studentId, request)).toMatchObject({
      kind,
      summary: expect.stringContaining(summary),
    });
    expect(calls).toHaveLength(1);
  }
});

test("an existing active enrollment may have any legal version independent of the classroom", async () => {
  for (const version of [0, 12, Number.MAX_SAFE_INTEGER]) {
    const { request, calls } = captureJoinRequest({
      ...classroom,
      enrollment: { ...classroom.enrollment, version },
    });
    expect(await submitJoinClassroom("ABCD12", studentId, request)).toBeNull();
    expect(calls.map((call) => call.body)).toEqual(['{"joinCode":"ABCD12"}']);
  }
});

test("ordinary join validates the full classroom, join code and actual student before navigation", async () => {
  for (const damaged of [
    { id: "bad" }, { version: undefined }, { version: "17" }, { status: "ARCHIVED" },
    { joinCode: "OTHER" }, { enrollment: undefined },
    { enrollment: { ...classroom.enrollment, userId: classroom.teacherId } },
    { enrollment: { ...classroom.enrollment, status: "REMOVED" } },
    { enrollment: { ...classroom.enrollment, version: null } },
  ]) {
    const { request, calls } = captureJoinRequest({ ...classroom, ...damaged });
    expect(await submitJoinClassroom("ABCD12", studentId, request)).toMatchObject({ kind: "unknown" });
    expect(calls).toHaveLength(1);
  }
});

test("a confirmation needs an exact root code, HTTP 409, a classroom ID and a numeric enrollment version", async () => {
  for (const [status, data] of [
    [400, rejoin], [409, { data: rejoin }], [409, { ...rejoin, code: undefined }],
    [409, { ...rejoin, code: "ENROLLMENT_REJOIN_REQUIRED " }],
    [409, { ...rejoin, code: "CLASSROOM_NOT_EMPTY" }],
    [409, { ...rejoin, classroomId: undefined }], [409, { ...rejoin, classroomId: "bad" }],
    [409, { ...rejoin, enrollmentVersion: undefined }], [409, { ...rejoin, enrollmentVersion: "0" }],
    [409, { ...rejoin, enrollmentVersion: -1 }], [409, { ...rejoin, enrollmentVersion: [1] }],
  ] as const) {
    const { request, calls } = captureJoinRequest(new BrowserFetchJsonError(status, data));
    expect(await submitJoinClassroom("ABCD12", studentId, request)).toMatchObject({ kind: "rejected" });
    expect(calls).toHaveLength(1);
  }
});

test("confirmation is explicit, bound to the original student and code, and checks the actual transition", async () => {
  for (const version of [0, 5]) {
    const first = captureJoinRequest(new BrowserFetchJsonError(409, { ...rejoin, enrollmentVersion: version }));
    const result = await submitJoinClassroom(" ABCD12 ", studentId, first.request);
    if (result?.kind !== "confirm") throw new Error("Missing confirmation");
    expect(first.calls.map((call) => call.body)).toEqual(['{"joinCode":"ABCD12"}']);
    const { confirmation } = result;
    const receipt = { ...classroom, enrollment: { ...classroom.enrollment, version: version + 1 } };
    const next = captureJoinRequest(receipt);
    for (const [code, id] of [["DIFFERENT", studentId], ["ABCD12", classroom.teacherId]]) {
      expect(await submitJoinClassroom(code, id, next.request, confirmation)).toMatchObject({ kind: "rejected" });
      expect(next.calls).toHaveLength(0);
    }
    expect(await submitJoinClassroom(" ABCD12 ", studentId, next.request, confirmation)).toBeNull();
    expect(next.calls).toEqual([{
      path: "classrooms/join",
      method: "POST",
      body: JSON.stringify({ joinCode: "ABCD12", classroomId: rejoin.classroomId, expectedVersion: version }),
    }]);
    for (const damaged of [
      { ...receipt, id: classroom.courseId },
      { ...receipt, enrollment: { ...receipt.enrollment, version } },
      { ...receipt, enrollment: { ...receipt.enrollment, version: version + 2 } },
    ]) {
      const invalid = captureJoinRequest(damaged);
      expect(await submitJoinClassroom("ABCD12", studentId, invalid.request, confirmation))
        .toMatchObject({ kind: "unknown" });
      expect(invalid.calls).toHaveLength(1);
    }
    for (const body of [rejoin, { code: "RECORD_VERSION_CONFLICT" }]) {
      const rejected = captureJoinRequest(new BrowserFetchJsonError(409, body));
      expect(await submitJoinClassroom("ABCD12", studentId, rejected.request, confirmation))
        .toMatchObject({ kind: "rejected", status: 409 });
      expect(rejected.calls).toHaveLength(1);
    }
  }
});

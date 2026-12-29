import { expect, test } from "@playwright/test";
import { getTeacherResourceDeleteError } from "../../lib/api/teacher-resource-delete-error";
import { planTeacherEditRestart } from "../../lib/teacher-record-edit";

import {
  toClassroomCreateResponse,
  toClassroomDetailResponse,
  toClassroomEditDetailResponse,
  toClassroomListResponse,
  toClassroomSummary,
  toClassroomUpdateResponse,
} from "../../lib/api/types-teacher";
import {
  acceptClassroomEdit,
  buildClassroomEditPatch,
  classroomEditRequest,
  getClassroomUpdateErrorSummary,
  toClassroomNameInputValue,
} from "../../lib/classroom-edit";

test("classroom edit recognizes only the exact root archived message with status 400", () => {
  const message = "Archived classrooms cannot be updated";
  expect(getClassroomUpdateErrorSummary(400, { message, data: { message: "Other" } }))
    .toBe("班级已归档，不允许编辑班级基础信息。");
  for (const body of [
    { data: { message } },
    { code: message },
    { message: ` ${message}` },
    { message: `${message} due to status` },
    message,
  ]) {
    expect(getClassroomUpdateErrorSummary(400, body))
      .toBe("更新参数不合法，或当前班级状态不允许更新。");
  }
  expect(getClassroomUpdateErrorSummary(500, { message })).toBe("更新班级失败，请稍后重试。");
});

test("classroom deletion gives the dedicated message only for its own root code and status", () => {
  expect(getTeacherResourceDeleteError("classroom", 409, {
    code: "CLASSROOM_NOT_EMPTY", data: { code: "COURSE_NOT_EMPTY" },
  }).summary).toBe("该班级已有成员或任务记录，不能删除，只能归档");
  for (const body of [
    { data: { code: "CLASSROOM_NOT_EMPTY" } },
    { code: "CLASSROOM_NOT_EMPTY " },
    { code: "COURSE_NOT_EMPTY", data: { code: "CLASSROOM_NOT_EMPTY" } },
  ]) {
    expect(getTeacherResourceDeleteError("classroom", 409, body).summary).toBe("删除班级失败，请稍后重试。");
  }
  expect(getTeacherResourceDeleteError("classroom", 403, { code: "CLASSROOM_NOT_EMPTY" }).summary)
    .toBe("无权限删除该班级。");
});

const classroomId = "64aa0011bb22cc33dd44ce01";
const otherClassroomId = "64aa0011bb22cc33dd44ce02";
const courseId = "64aa0011bb22cc33dd44ee01";
const otherCourseId = "64aa0011bb22cc33dd44ee02";

const classroomResponse = {
  id: classroomId,
  version: 0,
  name: " 2026 秋-1 班 ",
  courseId,
  teacherId: "64aa0011bb22cc33dd44ef01",
  joinCode: "CLASSROOM-EDIT",
  status: "ACTIVE",
  createdAt: "2026-11-20T08:00:00.000Z",
  updatedAt: "2026-11-21T08:00:00.000Z",
};

const baselineName = toClassroomEditDetailResponse(classroomResponse).name;

for (const conflicting of [false, true]) {
  test(`classroom edit detail preserves legal name whitespace${conflicting ? " with a conflicting envelope" : ""}`, () => {
    const detail = toClassroomEditDetailResponse(
      conflicting ? { ...classroomResponse, data: { ...classroomResponse, id: otherClassroomId, name: "旧班名" } } : classroomResponse,
    );

    expect(detail.id).toBe(classroomId);
    expect(detail.name).toBe(" 2026 秋-1 班 ");
    expect(toClassroomNameInputValue(detail.name)).toBe(" 2026 秋-1 班 ");
  });
}

test("classroom read-only detail, summary and list retain trimmed display names", () => {
  expect(toClassroomDetailResponse(classroomResponse).name).toBe(
    "2026 秋-1 班",
  );
  expect(toClassroomSummary(classroomResponse).name).toBe("2026 秋-1 班");
  expect(
    toClassroomListResponse({ items: [classroomResponse], total: 1, page: 1, limit: 20 }).items[0]?.name,
  ).toBe("2026 秋-1 班");
});

test("classroom edit detail requires a string name in the response", () => {
  for (const name of [undefined, null, 42]) {
    expect(() => toClassroomEditDetailResponse({ ...classroomResponse, name }))
      .toThrow("Invalid classroom response");
  }
});

test("classroom details and write receipts confirm the official root identity and status", () => {
  const oldRow = { id: otherClassroomId, name: "旧班级", status: "ARCHIVED" };
  const conflicting = { ...classroomResponse, classroomId: oldRow.id, data: oldRow };
  for (const parse of [toClassroomDetailResponse, toClassroomEditDetailResponse, toClassroomCreateResponse, toClassroomUpdateResponse]) {
    expect(parse(conflicting)).toMatchObject({ id: classroomId, status: "ACTIVE" });
    expect(() => parse({ data: classroomResponse })).toThrow("Invalid classroom response");
    expect(() => parse({ ...classroomResponse, id: undefined, classroomId: oldRow.id })).toThrow("Invalid classroom response");
    expect(() => parse({ ...classroomResponse, id: "bad" })).toThrow("Invalid classroom response");
    expect(() => parse({ ...conflicting, status: undefined })).toThrow("Invalid classroom response");
  }
  expect(toClassroomDetailResponse(conflicting)).toMatchObject({ courseId, course: undefined });
  expect(toClassroomDetailResponse({ ...conflicting, course: { id: courseId, courseId: otherCourseId, name: "精简课程" } }).course)
    .toMatchObject({ id: courseId, name: "精简课程" });
});

test("classroom edit, members and update accept a case variant of the same valid ObjectId", () => {
  const routeId = "64Aa0011bB22cC33dD44cE01";
  for (const read of [toClassroomEditDetailResponse, toClassroomSummary, toClassroomUpdateResponse]) {
    expect(read(classroomResponse, routeId).id).toBe(classroomId);
    expect(() => read(classroomResponse, otherClassroomId.toUpperCase())).toThrow("Invalid classroom response");
    expect(() => read({ ...classroomResponse, id: "bad" }, "BAD")).toThrow("Invalid classroom response");
  }
});

test("classroom pages accept empty and short official pages without legacy fallbacks", () => {
  const official = { items: [classroomResponse], total: 21, page: 2, limit: 20 };
  expect(toClassroomListResponse({ ...official, data: { items: [], total: 0 } }))
    .toMatchObject({ items: [{ id: classroomId }], total: 21, page: 2, limit: 20 });
  expect(toClassroomListResponse({ items: [], total: 0, page: 5, limit: 20, data: official }))
    .toEqual({ items: [], total: 0, page: 5, limit: 20 });
  for (const value of [{ data: official }, official.items, { ...official, page: null }]) {
    expect(() => toClassroomListResponse(value)).toThrow("Invalid classroom list response");
  }
  expect(() => toClassroomListResponse({
    ...official,
    total: 22,
    items: [...official.items, { ...classroomResponse, id: undefined, classroomId: otherClassroomId }],
  }))
    .toThrow("Invalid classroom response");
});

test("an untouched classroom name has no PATCH keys", () => {
  expect(
    buildClassroomEditPatch(
      baselineName,
      toClassroomNameInputValue(baselineName),
    ),
  ).toStrictEqual({});
});

test("a changed classroom name sends only name with its exact legal spaces", () => {
  expect(buildClassroomEditPatch(baselineName, " 2027 春-2 班 ")).toStrictEqual(
    { name: " 2027 春-2 班 " },
  );
});

test("restoring the opening classroom name removes the PATCH key", () => {
  expect(buildClassroomEditPatch(baselineName, "新班名")).toStrictEqual({
    name: "新班名",
  });
  expect(buildClassroomEditPatch(baselineName, " 2026 秋-1 班 ")).toStrictEqual(
    {},
  );
});

for (const { label, name, expected } of [
  {
    label: "adding",
    name: "  2026 秋-1 班  ",
    expected: { name: "  2026 秋-1 班  " },
  },
  {
    label: "removing",
    name: "2026 秋-1 班",
    expected: { name: "2026 秋-1 班" },
  },
]) {
  test(`${label} classroom name boundary spaces is a real edit`, () => {
    expect(buildClassroomEditPatch(baselineName, name)).toStrictEqual(expected);
  });
}

for (const name of ["", " \t\r\n"]) {
  test(`${name === "" ? "empty" : "whitespace-only"} classroom names are rejected`, () => {
    expect(buildClassroomEditPatch(baselineName, name)).toBeNull();
  });
}

const namesWithNewlines = [
  { label: "CR", name: " 2026\r 秋-1 班 " },
  { label: "LF", name: " 2026\n 秋-1 班 " },
  { label: "CRLF", name: " 2026\r\n 秋-1 班 " },
  { label: "mixed CR and LF", name: " 2026\r 秋\n-1\r\n 班 " },
];

for (const { label, name } of namesWithNewlines) {
  test(`an original name containing ${label} can be restored as visible single-line text without a PATCH`, () => {
    const detail = toClassroomEditDetailResponse({
      ...classroomResponse,
      name,
    });
    const rawBaselineName = detail.name;
    const inputName = toClassroomNameInputValue(rawBaselineName);

    expect(detail.name).toBe(name);
    expect(inputName).toBe(" 2026 秋-1 班 ");
    expect(buildClassroomEditPatch(rawBaselineName, inputName)).toStrictEqual(
      {},
    );
    expect(
      buildClassroomEditPatch(rawBaselineName, " 2027 春-2 班 "),
    ).toStrictEqual({ name: " 2027 春-2 班 " });
    expect(
      buildClassroomEditPatch(rawBaselineName, " 2026 秋-1 班 "),
    ).toStrictEqual({});
  });
}

test("single-line comparison removes CR and LF without adding or collapsing spaces", () => {
  const detail = toClassroomEditDetailResponse({
    ...classroomResponse,
    name: " 一\r\n班  A\tB ",
  });
  const rawBaselineName = detail.name;

  expect(toClassroomNameInputValue(rawBaselineName)).toBe(" 一班  A\tB ");
  expect(
    buildClassroomEditPatch(rawBaselineName, " 一班  A\tB "),
  ).toStrictEqual({});
  expect(
    buildClassroomEditPatch(rawBaselineName, " 一 班  A\tB "),
  ).toStrictEqual({ name: " 一 班  A\tB " });
  expect(buildClassroomEditPatch(rawBaselineName, " 一班 A\tB ")).toStrictEqual(
    { name: " 一班 A\tB " },
  );
});

test("classroom edits include only a changed name and the opening classroom version", () => {
  const record = toClassroomEditDetailResponse(classroomResponse);
  expect(classroomEditRequest(record, record.name)).toBeUndefined();
  expect(classroomEditRequest(record, " ")).toBeNull();
  expect(classroomEditRequest(record, " 新班名 ")).toStrictEqual({ expectedVersion: 0, name: " 新班名 " });
  const newer = toClassroomEditDetailResponse({ ...classroomResponse, version: 34, name: "班\r\n级" });
  expect(classroomEditRequest(newer, "班级")).toBeUndefined();
  expect(classroomEditRequest(newer, " 新班名 ")).toStrictEqual({ expectedVersion: 34, name: " 新班名 " });
});

test("an empty classroom name is a draft and can also be the earlier reference", () => {
  const current = toClassroomEditDetailResponse(classroomResponse);
  const latest = toClassroomEditDetailResponse({ ...classroomResponse, version: 1, name: " 新班名 " });
  const plan = (draft: string, reference: string) => planTeacherEditRestart(
    { draft, reference }, latest, (row) => toClassroomNameInputValue(row.name), classroomEditRequest(current, draft),
  );
  expect(plan("", "上一份班名")).toStrictEqual({
    requiresConfirmation: true, next: { baseline: latest, draft: " 新班名 ", reference: "" },
  });
  expect(plan(baselineName, "")).toMatchObject({ requiresConfirmation: false, next: { reference: "" } });
  expect(plan(" 本轮班名 ", "")).toMatchObject({
    requiresConfirmation: true, next: { reference: " 本轮班名 " },
  });
});

test("classroom identity, owner, associated course, original text and next version must all match", () => {
  const original = toClassroomEditDetailResponse({ ...classroomResponse, version: 3 });
  const body = { expectedVersion: 3, name: " B " };
  const response = { ...classroomResponse, version: 4, name: body.name };
  expect(acceptClassroomEdit({ ...response, id: classroomId.toUpperCase() }, original, body).version).toBe(4);
  for (const mismatch of [
    { id: otherClassroomId }, { teacherId: otherCourseId }, { courseId: otherCourseId },
    { version: 3 }, { version: 5 }, { status: "ARCHIVED" }, { name: "B" },
  ]) {
    expect(() => acceptClassroomEdit({ ...response, ...mismatch }, original, body)).toThrow();
  }
});

test("full classroom targets require versions independently of summary contents", () => {
  const list = (item: unknown) => toClassroomListResponse({ items: [item], page: 1, limit: 20, total: 1 });
  for (const version of [undefined, null, "0", false, -1, 1.5, [0], {}, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = { ...classroomResponse, version, __v: 0, coordinationSeq: 7, course: { id: courseId, version: 1 } };
    for (const parse of [toClassroomDetailResponse, toClassroomEditDetailResponse, toClassroomUpdateResponse, toClassroomCreateResponse, list]) {
      expect(() => parse(invalid)).toThrow();
    }
  }
  expect(() => toClassroomCreateResponse({ ...classroomResponse, version: 1 })).toThrow();
  expect(() => toClassroomCreateResponse({ ...classroomResponse, status: "ARCHIVED" })).toThrow();
  expect(toClassroomCreateResponse(classroomResponse)).toMatchObject({
    id: classroomId, courseId, teacherId: classroomResponse.teacherId, status: "ACTIVE",
    name: classroomResponse.name, joinCode: classroomResponse.joinCode, version: 0,
  });
  expect(list({ ...classroomResponse, version: 42 }).items[0].version).toBe(42);
  expect(toClassroomSummary({ id: classroomId, status: "ACTIVE" })).toMatchObject({ id: classroomId });
});

import { expect, test } from "@playwright/test";
import { BrowserFetchJsonError } from "../../lib/api/browser-client";
import {
  deleteVersionQuery, isDeleteReceipt, isNextRecordVersion, isRecordVersion,
  isRecordVersionConflict, requireRecordVersion,
} from "../../lib/api/record-version";
import {
  toClassroomCreateResponse, toClassroomCreationCourseResponse, toClassroomDetailResponse,
  toClassroomListResponse, toClassroomStudentsResponse, toClassroomSummary, toClassroomUpdateResponse,
  toCourseCreateResponse, toCourseDetailResponse, toCourseListResponse, toCourseSummary,
  toCourseUpdateResponse, toEnrollmentResponse,
} from "../../lib/api/types-teacher";

const id = "ab".repeat(12);
const owner = "c".repeat(24);
const max = Number.MAX_SAFE_INTEGER;
const invalid = [
  undefined, null, "0", "1", false, true, -1, 1.25, {}, [], [1], NaN, Infinity, -Infinity, max + 1,
];

test("versions are numbers without fallback or coercion, including zero and the safe limit", () => {
  for (const value of [0, 1, 12345, max]) {
    expect(isRecordVersion(value)).toBe(true);
    expect(requireRecordVersion(value)).toBe(value);
    expect(deleteVersionQuery(value)).toBe(`expectedVersion=${value}`);
    expect(isDeleteReceipt({ ok: true, id: id.toUpperCase(), version: value }, id, value)).toBe(true);
  }
  for (const value of invalid) {
    expect(isRecordVersion(value)).toBe(false);
    expect(() => requireRecordVersion(value)).toThrow();
    expect(() => deleteVersionQuery(value as number)).toThrow();
    expect(isNextRecordVersion(0, value)).toBe(false);
  }
  expect(isNextRecordVersion(max - 1, max)).toBe(true);
  expect(isNextRecordVersion(max, max + 1)).toBe(false);
  expect(isNextRecordVersion(1, 1)).toBe(false);
  for (const fields of [{ ok: 1 }, { id: owner }, { id: "invalid" }, { version: 1 }, { version: "0" }]) {
    expect(isDeleteReceipt({ ok: true, id, version: 0, ...fields }, id, 0)).toBe(false);
  }
});

test("only HTTP 409 and the exact root record conflict code match", () => {
  const code = "RECORD_VERSION_CONFLICT";
  expect(isRecordVersionConflict(new BrowserFetchJsonError(409, { code }))).toBe(true);
  expect(isRecordVersionConflict(new BrowserFetchJsonError(400, { code }))).toBe(false);
  for (const data of [null, code, [{ code }], { error: { code } }, { message: code },
    { code: code + " " }, { code: "COURSE_NOT_EMPTY" }, { code: "PAGE_ACCOUNT_MISMATCH" }]) {
    expect(isRecordVersionConflict(new BrowserFetchJsonError(409, data))).toBe(false);
  }
});

const course = { id, name: " 原文 ", code: "C", term: "T", status: "ACTIVE", createdBy: owner };
const classroom = { id, name: "班", teacherId: owner, courseId: owner, joinCode: "ABC123", status: "ACTIVE" };
const page = (item: unknown) => ({ items: [item], total: 1, page: 1, limit: 20 });

test("projections remain readable while formal targets require their own versions", () => {
  expect(toCourseSummary(course).id).toBe(id);
  expect(toClassroomCreationCourseResponse(course).id).toBe(id);
  expect(toClassroomSummary({ ...classroom, course }).course?.id).toBe(id);
  for (const version of invalid) {
    const c = { ...course, version, __v: 1 };
    const room = { ...classroom, version, course: { ...course, version: 1 } };
    expect(() => toCourseListResponse(page(c))).toThrow();
    expect(() => toClassroomListResponse(page(room))).toThrow();
    expect(() => toCourseDetailResponse(c)).toThrow();
    expect(() => toClassroomDetailResponse(room)).toThrow();
  }
  const c = { ...course, version: max };
  const room = { ...classroom, version: 5 };
  expect(toCourseListResponse(page(c)).items[0].version).toBe(max);
  expect(toClassroomListResponse(page(room)).items[0].version).toBe(5);
  expect(toCourseUpdateResponse(c, id.toUpperCase()).version).toBe(max);
  expect(toClassroomUpdateResponse(room, id.toUpperCase()).version).toBe(5);
  expect(() => toClassroomDetailResponse(room, owner)).toThrow();
  expect(() => toCourseDetailResponse(c, owner)).toThrow();
  expect(() => toClassroomDetailResponse({ ...room, teacherId: "" })).toThrow();
  expect(() => toCourseDetailResponse({ ...c, createdBy: "" })).toThrow();
  expect(() => toCourseCreateResponse(c)).toThrow();
  expect(() => toClassroomCreateResponse(room)).toThrow();
  expect(toCourseCreateResponse({ ...course, version: 0 }).version).toBe(0);
  expect(toClassroomCreateResponse({ ...classroom, version: 0 }).version).toBe(0);
});

test("member rows and nested enrollment use independent required versions", () => {
  const member = { id, name: null, studentNo: null, email: "a@example.test", status: "ACTIVE",
    joinedAt: "2026-01-02T00:00:00Z", version: 7 };
  const receipt = { ...classroom, version: 9, enrollment: { userId: id, status: "ACTIVE", version: 0 } };
  expect(toEnrollmentResponse(receipt)).toMatchObject({ version: 9, enrollment: { version: 0 } });
  expect(toClassroomStudentsResponse(page({ ...member, enrollmentVersion: 4 })).items[0].enrollmentVersion).toBe(4);
  for (const version of invalid) {
    expect(() => toClassroomStudentsResponse(page({ ...member, enrollmentVersion: version }))).toThrow();
    expect(() => toEnrollmentResponse({ ...receipt, enrollment: { ...receipt.enrollment, version } })).toThrow();
  }
});

import { expect, test } from "@playwright/test";
import { toClassroomStudentsResponse } from "../../lib/api/types-teacher";
import { updateMemberRemovalFeedback } from "../../lib/classroom-member-removal";
import { findLastPageForOutOfRangeRequest } from "../../lib/routes/teacher-list-pagination";

test("teacher lists recover directly to the last page for the effective limit", () => {
  expect(findLastPageForOutOfRangeRequest(5, 2, 5)).toBe(3);
  expect(findLastPageForOutOfRangeRequest(101, 1, 2)).toBe(2);
  expect(findLastPageForOutOfRangeRequest(2, 100, 100)).toBe(1);
});

test("teacher lists keep valid high pages and the first page of an empty list", () => {
  expect(findLastPageForOutOfRangeRequest(101, 1, 101)).toBeUndefined();
  expect(findLastPageForOutOfRangeRequest(2, 100, 101)).toBeUndefined();
  expect(findLastPageForOutOfRangeRequest(1, 100, 0)).toBeUndefined();
  expect(findLastPageForOutOfRangeRequest(2, 100, 0)).toBe(1);
});

test("teacher lists cannot recover to a last page when the total is unavailable", () => {
  expect(findLastPageForOutOfRangeRequest(5, 1, undefined)).toBeUndefined();
});

test("member removals retain each student's result when another row starts or finishes", () => {
  const aFailure = { kind: "error", studentName: "学生甲", summary: "暂时失败" } as const;
  const bFailure = { kind: "error", studentName: "学生乙", summary: "权限不足" } as const;
  const bSuccess = { kind: "success", message: "已将学生乙移出班级。", removedVersion: 1 } as const;

  const afterA = updateMemberRemovalFeedback(new Map(), "student-a", aFailure);
  const afterB = updateMemberRemovalFeedback(afterA, "student-b", bFailure);
  expect([...afterB.values()]).toEqual([aFailure, bFailure]);

  const retryB = updateMemberRemovalFeedback(afterB, "student-b", null);
  expect([...retryB.values()]).toEqual([aFailure]);
  const finishB = updateMemberRemovalFeedback(retryB, "student-b", bSuccess);
  expect([...finishB.values()]).toEqual([aFailure, bSuccess]);
  expect([...afterB.values()]).toEqual([aFailure, bFailure]);

  const retryA = updateMemberRemovalFeedback(finishB, "student-a", null);
  expect([...retryA.entries()]).toEqual([["student-b", bSuccess]]);
});

const member = {
  id: "a00000000000000000000001",
  name: null,
  email: "member-a@example.test",
  studentNo: null,
  status: "ACTIVE",
  enrollmentVersion: 0,
  joinedAt: "2026-12-01T00:00:00.000Z",
};
const membersPage = { items: [member], total: 1, page: 1, limit: 100 };

test("member action identity, status and displayed fields come only from the official enrollment row", () => {
  const oldId = "b00000000000000000000002";
  const oldMember = {
    userId: oldId,
    studentId: oldId,
    studentName: "另一个成员",
    user: { id: oldId, name: "另一个成员", email: "member-b@example.test" },
    profile: { studentNo: "旧学号" },
    enrollmentStatus: "REMOVED",
    enrolledAt: "2025-01-01T00:00:00.000Z",
    createdAt: "2024-01-01T00:00:00.000Z",
  };
  const removedMember = { ...member, status: "REMOVED", enrollmentVersion: 7 };
  const conflict = { ...membersPage, items: [{ ...oldMember, ...member }], data: { items: [oldMember] } };
  expect(toClassroomStudentsResponse(conflict)).toEqual(membersPage);
  expect(toClassroomStudentsResponse({
    ...conflict,
    items: [{ ...oldMember, ...removedMember, enrollmentStatus: "ACTIVE" }],
  }).items).toEqual([removedMember]);

  for (const damaged of [
    { id: undefined }, { id: " " }, { id: "member-a" }, { id: "z00000000000000000000001" },
    { status: undefined }, { status: "active" },
    { enrollmentVersion: undefined, version: 1 }, { enrollmentVersion: null },
    { enrollmentVersion: "0" }, { enrollmentVersion: -1 }, { enrollmentVersion: [0] },
    { enrollmentVersion: Number.MAX_SAFE_INTEGER + 1 }, { enrollmentVersion: 0.5 },
    { joinedAt: undefined }, { email: undefined },
  ]) {
    expect(() => toClassroomStudentsResponse({ ...membersPage, items: [{ ...oldMember, ...member, ...damaged }] }))
      .toThrow("Invalid classroom member response");
  }
});

test("members keep official empty and short pages and refuse legacy-only pagination", () => {
  expect(toClassroomStudentsResponse({ items: [], total: 0, page: 4, limit: 100, data: membersPage }))
    .toEqual({ items: [], total: 0, page: 4, limit: 100 });
  expect(toClassroomStudentsResponse({ ...membersPage, total: 101, page: 2 })).toEqual({ ...membersPage, total: 101, page: 2 });
  for (const payload of [{ data: membersPage }, [member], { items: [member], pagination: membersPage }]) {
    expect(() => toClassroomStudentsResponse(payload)).toThrow("Invalid classroom members page");
  }
});

import { expect, test } from "@playwright/test";
import {
  toClassroomCreationCourseListResponse,
  toClassroomCreateResponse,
  toClassroomListResponse,
  toCourseListResponse,
} from "../../lib/api/types-teacher";
import {
  checkClassroomCreationCoursePage,
  classroomCourseName,
  classroomCoursePagePath,
  mergeClassroomCourseOptions,
  readClassroomCreationCourse,
  readClassroomCreationLists,
  resolveClassroomCreationCourses,
  selectClassroomCreationCourseId,
} from "../../lib/classroom-creation-courses";
import {
  BrowserFetchJsonError,
  isDefiniteCreateRejection,
} from "../../lib/api/browser-client";

const teacherA = "aaaaaaaaaaaaaaaaaaaaaaaa";
const teacherB = "bbbbbbbbbbbbbbbbbbbbbbbb";

const firstCourseId = "64aa0011bb22cc33dd44ee01";
const secondCourseId = "64aa0011bb22cc33dd44ee02";
const supplementalCourseId = "64aa0011bb22cc33dd44ee03";
const foreignCourseId = "64aa0011bb22cc33dd44ee04";
const firstClassroomId = "64aa0011bb22cc33dd44ce01";

const firstPagePayload = {
  items: [
    { id: firstCourseId, code: "C001", name: "课程一", status: "ACTIVE", createdBy: teacherA },
    { id: secondCourseId, code: "C002", name: "课程二", status: "ARCHIVED", createdBy: teacherA },
  ],
  page: 1,
  limit: 100,
  total: 2,
};
const firstPage = toClassroomCreationCourseListResponse(firstPagePayload);

for (const [listName, failedPath] of [
  ["classroom", "classrooms?page=2&limit=1&status=ARCHIVED"],
  ["course", "courses?page=1&limit=100"],
] as const) {
  test(`the creation screen requires the ${listName} list before restoring its verified options`, async () => {
    const classroomQuery = "page=2&limit=1&status=ARCHIVED";
    const failure = new BrowserFetchJsonError(503, {});
    const requests: string[] = [];
    let unavailable = true;
    const read = async (path: string) => {
      requests.push(path);
      if (unavailable && path === failedPath) throw failure;
      return path.startsWith("classrooms?") ? { items: [], page: 2, limit: 1, total: 0 } : firstPagePayload;
    };

    await expect(readClassroomCreationLists(classroomQuery, secondCourseId, read))
      .rejects.toBe(failure);
    expect(requests).toEqual([`classrooms?${classroomQuery}`, "courses?page=1&limit=100"]);

    unavailable = false;
    await expect(readClassroomCreationLists(classroomQuery, secondCourseId, read))
      .resolves.toMatchObject({
        response: { items: [], page: 2 },
        creationCourses: { accountId: teacherA, initialCourseId: secondCourseId },
      });
    expect(requests.slice(2)).toEqual([`classrooms?${classroomQuery}`, "courses?page=1&limit=100"]);
  });
}

test("a required list denial wins when the other list also failed temporarily", async () => {
  const failure = new BrowserFetchJsonError(503, {});
  const denial = new BrowserFetchJsonError(403, {});
  const read = async (path: string) => {
    throw path.startsWith("classrooms?") ? failure : denial;
  };

  await expect(readClassroomCreationLists("page=1", undefined, read)).rejects.toBe(denial);
});

test("a classroom response without an items array cannot open creation", async () => {
  const read = async (path: string) => path.startsWith("classrooms?") ? { page: 1 } : firstPagePayload;

  await expect(readClassroomCreationLists("page=1", undefined, read)).rejects.toThrow();
});

test("ordinary and first-page entry points choose the expected course without a detail request", async () => {
  const reads: string[] = [];
  const read = async (id: string) => { reads.push(id); };

  const ordinary = await resolveClassroomCreationCourses(firstPage, undefined, read);
  const contextual = await resolveClassroomCreationCourses(firstPage, "64Aa0011bB22cC33dD44eE02", read);

  expect(ordinary.initialCourseId).toBe(firstCourseId);
  expect(ordinary.accountId).toBe(teacherA);
  expect(contextual.initialCourseId).toBe(secondCourseId);
  expect(contextual.targetUnavailable).toBe(false);
  expect(reads).toEqual([]);
});

test("a supplemental course without term is selected and remains unique after the next page", async () => {
  const courseRows = [...firstPagePayload.items, ...Array.from({ length: 98 }, (_, index) => ({
    id: `64aa0011bb22cc33dd44${(index + 256).toString(16).padStart(4, "0")}`,
    code: `C${index + 3}`,
    name: `课程 ${index + 3}`,
    status: "ACTIVE",
    createdBy: teacherA,
  }))];
  const fullPage = toClassroomCreationCourseListResponse({ ...firstPagePayload, items: courseRows, total: 101 });
  const reads: string[] = [];
  const contextual = await resolveClassroomCreationCourses(fullPage, supplementalCourseId, async (id) => {
    reads.push(id);
    return { id: supplementalCourseId, code: "C101", name: " 后页课程 ", status: "ACTIVE", createdBy: teacherA };
  });

  expect(reads).toEqual([supplementalCourseId]);
  expect(contextual.initialCourseId).toBe(supplementalCourseId);
  expect(contextual.courses.at(-1)).toEqual({ id: supplementalCourseId, code: "C101", name: " 后页课程 " });
  expect(contextual.targetUnavailable).toBe(false);
  expect(contextual.nextPage).toBe(2);
  expect(classroomCoursePagePath(2)).toBe("courses?page=2&limit=100");

  const remainingPage = toClassroomCreationCourseListResponse({
    items: [{ id: supplementalCourseId, code: "C101", name: "后页课程", status: "ACTIVE", createdBy: teacherA }],
    page: 2,
    limit: 100,
    total: 101,
  });
  const next = checkClassroomCreationCoursePage(remainingPage, 2, teacherA);
  expect(next).toEqual({
    status: "ready",
    courses: [{ id: supplementalCourseId, code: "C101", name: "后页课程" }],
    nextPage: undefined,
  });
  expect(mergeClassroomCourseOptions(contextual.courses, next.status === "ready" ? next.courses : [])
    .map(({ id }) => id))
    .toEqual([...courseRows.map(({ id }) => id), supplementalCourseId]);
  expect(mergeClassroomCourseOptions(contextual.courses, [{ id: supplementalCourseId.toUpperCase() }]))
    .toEqual(contextual.courses);
});

test("a continuation applies options and paging only when every course belongs to the page account", () => {
  const own = { id: supplementalCourseId, code: "C101", name: "后页课程", status: "ACTIVE", createdBy: teacherA };
  const foreign = { id: foreignCourseId, code: "B201", name: "乙的课程", status: "ACTIVE", createdBy: teacherB };
  const ownerless = { id: "64aa0011bb22cc33dd44ee05", code: "C301", name: "归属未知", status: "ACTIVE" };
  const readPage = (items: unknown[], limit: number, total: number) => checkClassroomCreationCoursePage(
    toClassroomCreationCourseListResponse({ items, page: 2, limit, total }),
    2,
    teacherA,
  );

  expect(readPage([own], 1, 3)).toEqual({
    status: "ready",
    courses: [{ id: supplementalCourseId, code: "C101", name: "后页课程" }],
    nextPage: 3,
  });
  expect(readPage([foreign], 1, 3)).toEqual({ status: "mismatch" });
  expect(readPage([own, ownerless], 2, 4)).toEqual({ status: "unverified" });
  expect(readPage([], 1, 1)).toEqual({ status: "empty" });
  expect(() => toClassroomCreationCourseListResponse({ page: 2, limit: 100, total: 300 }))
    .toThrow("Invalid course list response");
});

test("the fixed-course entry discards an exact ID belonging to another account", async () => {
  const contextual = await resolveClassroomCreationCourses(firstPage, supplementalCourseId, async () => ({
    id: supplementalCourseId,
    code: "B101",
    name: "乙的课程",
    status: "ACTIVE",
    createdBy: teacherB,
  }));

  expect(contextual.targetUnavailable).toBe(true);
  expect(contextual.initialCourseId).toBeUndefined();
  expect(contextual.courses.map(({ id }) => id)).toEqual([firstCourseId, secondCourseId]);
});

test("an unavailable target never becomes the first available course", async () => {
  const unavailable = await resolveClassroomCreationCourses(firstPage, "64aa0011bb22cc33dd44ee06", async () => {
    throw new Error("fixture 404");
  });
  const mismatched = await resolveClassroomCreationCourses(firstPage, "64aa0011bb22cc33dd44ee06", async () => ({
    id: "64aa0011bb22cc33dd44ee07",
    name: "另一个课程",
    status: "ACTIVE",
    createdBy: teacherA,
  }));
  const reads: string[] = [];
  const empty = await resolveClassroomCreationCourses(firstPage, "", async (id) => { reads.push(id); });
  expect(reads).toEqual([]);

  for (const result of [unavailable, mismatched, empty]) {
    expect(result.targetUnavailable).toBe(true);
    expect(result.initialCourseId).toBeUndefined();
    expect(result.courses.map(({ id }) => id)).toEqual([firstCourseId, secondCourseId]);
  }
});

test("a missing selection never submits the old ID or silently picks a replacement", () => {
  const freshOptions = [{ id: secondCourseId, code: "C002", name: "课程二" }];

  expect(selectClassroomCreationCourseId(freshOptions, firstCourseId)).toBe("");
  expect(selectClassroomCreationCourseId(freshOptions, secondCourseId)).toBe(secondCourseId);
  expect(selectClassroomCreationCourseId(freshOptions)).toBe(secondCourseId);
});

test("an exact read without term restores a valid later-page selection with the latest name", async () => {
  const reads: string[] = [];
  const previousSelection = supplementalCourseId;
  const freshOptions = [{ id: firstCourseId, code: "C001", name: "课程一" }];
  expect(selectClassroomCreationCourseId(freshOptions, previousSelection)).toBe("");

  const checked = await readClassroomCreationCourse(previousSelection, teacherA, async (id) => {
    reads.push(id);
    return { id: supplementalCourseId, code: "C101", name: " 后页课程现名 ", status: "ARCHIVED", createdBy: teacherA };
  });
  expect(reads).toEqual([supplementalCourseId]);
  expect(checked).toEqual({
    status: "confirmed",
    course: { id: supplementalCourseId, code: "C101", name: " 后页课程现名 " },
  });

  const restoredOptions = mergeClassroomCourseOptions(
    freshOptions, checked.status === "confirmed" ? [checked.course] : [],
  );
  expect(selectClassroomCreationCourseId(restoredOptions, previousSelection)).toBe(supplementalCourseId);
});

test("a missing or mismatched exact read cannot restore the absent selection", async () => {
  const missingCourse = new BrowserFetchJsonError(404, {});

  await expect(readClassroomCreationCourse(supplementalCourseId, teacherA, async () => {
    throw missingCourse;
  })).rejects.toBe(missingCourse);
  await expect(readClassroomCreationCourse(supplementalCourseId, teacherA, async () => ({
    data: { id: supplementalCourseId, name: "旧包装课程", status: "ACTIVE", createdBy: teacherA },
  }))).rejects.toThrow("Invalid course response");
  await expect(readClassroomCreationCourse(supplementalCourseId, teacherA, async () => ({
    id: foreignCourseId,
    name: "另一门课程",
    status: "ACTIVE",
    createdBy: teacherA,
  }))).resolves.toEqual({ status: "unverified" });
  await expect(readClassroomCreationCourse(supplementalCourseId, teacherA, async () => ({
    id: supplementalCourseId,
    name: "乙的课程",
    status: "ACTIVE",
    createdBy: teacherB,
  }))).resolves.toEqual({ status: "mismatch" });
  await expect(readClassroomCreationCourse(supplementalCourseId, teacherA, async () => ({
    id: supplementalCourseId,
    name: "归属未知",
    status: "ACTIVE",
  }))).resolves.toEqual({ status: "unverified" });
});

test("classroom row names take precedence, then use the known-course mapping", () => {
  const fallbackCourseId = "64aa0011bb22cc33dd44ee05";
  const rows = toClassroomListResponse({ total: 4, page: 1, limit: 20, items: [
    { id: firstClassroomId, status: "ACTIVE", courseId: supplementalCourseId, course: { name: "后页课程" } },
    { id: "64aa0011bb22cc33dd44ce02", status: "ACTIVE", courseId: firstCourseId, course: { name: "行内名称" } },
    { id: "64aa0011bb22cc33dd44ce03", status: "ACTIVE", courseId: fallbackCourseId.toUpperCase() },
    { id: "64aa0011bb22cc33dd44ce04", status: "ACTIVE", courseId: secondCourseId },
  ].map((row, version) => ({ ...row, version, teacherId: teacherA })) }).items;
  const names = new Map([[firstCourseId, "课程一"], [fallbackCourseId, "回退课程名"]]);

  expect(rows.map((row) => classroomCourseName(row, names)))
    .toEqual(["后页课程", "行内名称", "回退课程名", "未知课程"]);
});

test("an explicit create rejection allows correction while transport and 5xx errors require review", () => {
  expect(isDefiniteCreateRejection(new BrowserFetchJsonError(400, {}))).toBe(true);
  expect(isDefiniteCreateRejection(new BrowserFetchJsonError(503, {}))).toBe(false);
  expect(isDefiniteCreateRejection(new TypeError("connection lost"))).toBe(false);
});

test("classroom creation requires its returned class identity before navigation", () => {
  const created = {
    id: firstClassroomId, version: 0, status: "ACTIVE", name: "班级",
    courseId: firstCourseId, teacherId: teacherA, joinCode: "ABC123",
  };
  expect(toClassroomCreateResponse(created).id).toBe(firstClassroomId);
  for (const id of [undefined, "bad"]) {
    expect(() => toClassroomCreateResponse({ ...created, id })).toThrow("Invalid classroom response");
  }
});

test("course management continues requiring recognized course statuses", () => {
  const course = { id: firstCourseId, name: "课程一", createdBy: teacherA, version: 6 };
  for (const status of [undefined, null, " active ", "CLOSED"]) {
    expect(() => toCourseListResponse({ items: [{ ...course, status }], page: 1, limit: 100, total: 1 }))
      .toThrow("Invalid course response");
  }
});

import { expect, test } from "@playwright/test";
import {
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

const firstPage = toCourseListResponse({
  items: [
    { id: "course-001", code: "C001", name: "课程一", status: "ACTIVE", createdBy: teacherA },
    { id: "course-002", code: "C002", name: "课程二", status: "ARCHIVED", createdBy: teacherA },
  ],
  page: 1,
  limit: 100,
  total: 101,
});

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
      return path.startsWith("classrooms?") ? { items: [], page: 2, limit: 1, total: 0 } : firstPage;
    };

    await expect(readClassroomCreationLists(classroomQuery, "course-002", read))
      .rejects.toBe(failure);
    expect(requests).toEqual([`classrooms?${classroomQuery}`, "courses?page=1&limit=100"]);

    unavailable = false;
    await expect(readClassroomCreationLists(classroomQuery, "course-002", read))
      .resolves.toMatchObject({
        response: { items: [], page: 2 },
        creationCourses: { accountId: teacherA, initialCourseId: "course-002" },
      });
    expect(requests).toHaveLength(4);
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
  const read = async (path: string) => path.startsWith("classrooms?") ? { page: 1 } : firstPage;

  await expect(readClassroomCreationLists("page=1", undefined, read)).rejects.toThrow();
});

test("ordinary and first-page entry points choose the expected course without a detail request", async () => {
  const reads: string[] = [];
  const read = async (id: string) => { reads.push(id); };

  const ordinary = await resolveClassroomCreationCourses(firstPage, undefined, read);
  const contextual = await resolveClassroomCreationCourses(firstPage, "course-002", read);

  expect(ordinary.initialCourseId).toBe("course-001");
  expect(ordinary.accountId).toBe(teacherA);
  expect(contextual.initialCourseId).toBe("course-002");
  expect(contextual.targetUnavailable).toBe(false);
  expect(reads).toEqual([]);
});

test("the matching supplemental course is selected and remains unique after the next page", async () => {
  const reads: string[] = [];
  const contextual = await resolveClassroomCreationCourses(firstPage, "course-101", async (id) => {
    reads.push(id);
    return { id: "course-101", code: "C101", name: "后页课程", status: "ACTIVE", createdBy: teacherA };
  });

  expect(reads).toEqual(["course-101"]);
  expect(contextual.initialCourseId).toBe("course-101");
  expect(contextual.targetUnavailable).toBe(false);
  expect(contextual.nextPage).toBe(2);
  expect(classroomCoursePagePath(2)).toBe("courses?page=2&limit=100");

  const remainingPage = toCourseListResponse({
    items: [{ id: "course-101", code: "C101", name: "后页课程", status: "ACTIVE", createdBy: teacherA }],
    page: 2,
    limit: 100,
    total: 101,
  });
  const next = checkClassroomCreationCoursePage(remainingPage, 2, teacherA);
  expect(next).toEqual({
    status: "ready",
    courses: [{ id: "course-101", code: "C101", name: "后页课程" }],
    nextPage: undefined,
  });
  expect(mergeClassroomCourseOptions(contextual.courses, next.status === "ready" ? next.courses : [])
    .map(({ id }) => id))
    .toEqual(["course-001", "course-002", "course-101"]);
});

test("a continuation applies options and paging only when every course belongs to the page account", () => {
  const own = { id: "course-101", code: "C101", name: "后页课程", status: "ACTIVE", createdBy: teacherA };
  const foreign = { id: "course-201", code: "B201", name: "乙的课程", status: "ACTIVE", createdBy: teacherB };
  const ownerless = { id: "course-301", code: "C301", name: "归属未知", status: "ACTIVE" };
  const readPage = (items: unknown[]) => checkClassroomCreationCoursePage(
    toCourseListResponse({ items, page: 2, limit: 100, total: 300 }),
    2,
    teacherA,
  );

  expect(readPage([own])).toEqual({
    status: "ready",
    courses: [{ id: "course-101", code: "C101", name: "后页课程" }],
    nextPage: 3,
  });
  expect(readPage([foreign])).toEqual({ status: "mismatch" });
  expect(readPage([own, ownerless, foreign])).toEqual({ status: "mismatch" });
  expect(readPage([own, ownerless])).toEqual({ status: "unverified" });
  expect(readPage([])).toEqual({ status: "empty" });
  expect(() => toCourseListResponse({ page: 2, limit: 100, total: 300 }))
    .toThrow("Invalid course list response");
});

test("the fixed-course entry discards an exact ID belonging to another account", async () => {
  const contextual = await resolveClassroomCreationCourses(firstPage, "course-101", async () => ({
    id: "course-101",
    code: "B101",
    name: "乙的课程",
    status: "ACTIVE",
    createdBy: teacherB,
  }));

  expect(contextual.targetUnavailable).toBe(true);
  expect(contextual.initialCourseId).toBeUndefined();
  expect(contextual.courses.map(({ id }) => id)).toEqual(["course-001", "course-002"]);
});

test("an unavailable target never becomes the first available course", async () => {
  const unavailable = await resolveClassroomCreationCourses(firstPage, "missing-course", async () => {
    throw new Error("fixture 404");
  });
  const mismatched = await resolveClassroomCreationCourses(firstPage, "missing-course", async () => ({
    id: "wrong-course",
    name: "另一个课程",
  }));
  const empty = await resolveClassroomCreationCourses(firstPage, "", async () => ({ id: "" }));

  for (const result of [unavailable, mismatched, empty]) {
    expect(result.targetUnavailable).toBe(true);
    expect(result.initialCourseId).toBeUndefined();
    expect(result.courses.map(({ id }) => id)).toEqual(["course-001", "course-002"]);
  }
});

test("a missing selection never submits the old ID or silently picks a replacement", () => {
  const freshOptions = [{ id: "course-002", code: "C002", name: "课程二" }];

  expect(selectClassroomCreationCourseId(freshOptions, "course-001")).toBe("");
  expect(selectClassroomCreationCourseId(freshOptions, "course-002")).toBe("course-002");
  expect(selectClassroomCreationCourseId(freshOptions)).toBe("course-002");
});

test("an exact read restores a valid later-page selection and uses the latest course label", async () => {
  const reads: string[] = [];
  const previousSelection = "course-101";
  const freshOptions = [{ id: "course-001", code: "C001", name: "课程一" }];
  expect(selectClassroomCreationCourseId(freshOptions, previousSelection)).toBe("");

  const checked = await readClassroomCreationCourse(previousSelection, teacherA, async (id) => {
    reads.push(id);
    return { id: "course-101", code: "C101", name: "后页课程现名", status: "ARCHIVED", createdBy: teacherA };
  });
  expect(reads).toEqual(["course-101"]);
  expect(checked).toEqual({
    status: "confirmed",
    course: { id: "course-101", code: "C101", name: "后页课程现名" },
  });

  const restoredOptions = mergeClassroomCourseOptions(
    freshOptions, checked.status === "confirmed" ? [checked.course] : [],
  );
  expect(selectClassroomCreationCourseId(restoredOptions, previousSelection)).toBe("course-101");
});

test("a missing or mismatched exact read cannot restore the absent selection", async () => {
  const missingCourse = new BrowserFetchJsonError(404, {});

  await expect(readClassroomCreationCourse("course-101", teacherA, async () => {
    throw missingCourse;
  })).rejects.toBe(missingCourse);
  await expect(readClassroomCreationCourse("course-101", teacherA, async () => ({
    data: { id: "course-101", name: "旧包装课程", status: "ACTIVE", createdBy: teacherA },
  }))).rejects.toThrow("Invalid course response");
  await expect(readClassroomCreationCourse("course-101", teacherA, async () => ({
    id: "course-201",
    name: "另一门课程",
    status: "ACTIVE",
    createdBy: teacherA,
  }))).resolves.toEqual({ status: "unverified" });
  await expect(readClassroomCreationCourse("course-101", teacherA, async () => ({
    id: "course-101",
    name: "乙的课程",
    status: "ACTIVE",
    createdBy: teacherB,
  }))).resolves.toEqual({ status: "mismatch" });
  await expect(readClassroomCreationCourse("course-101", teacherA, async () => ({
    id: "course-101",
    name: "归属未知",
    status: "ACTIVE",
  }))).resolves.toEqual({ status: "unverified" });
});

test("classroom row names take precedence, then use the known-course mapping", () => {
  const rows = toClassroomListResponse({ total: 4, page: 1, limit: 20, items: [
    { id: "class-1", status: "ACTIVE", courseId: "course-101", course: { name: "后页课程" } },
    { id: "class-2", status: "ACTIVE", courseId: "course-001", course: { name: "行内名称" } },
    { id: "class-3", status: "ACTIVE", courseId: "course-001", course: { name: " " } },
    { id: "class-4", status: "ACTIVE", courseId: "course-002" },
  ] }).items;
  const names = new Map([["course-001", "课程一"], ["course-002", " "]]);

  expect(rows.map((row) => classroomCourseName(row, names)))
    .toEqual(["后页课程", "行内名称", "课程一", "未知课程"]);
});

test("an explicit create rejection allows correction while transport and 5xx errors require review", () => {
  expect(isDefiniteCreateRejection(new BrowserFetchJsonError(400, {}))).toBe(true);
  expect(isDefiniteCreateRejection(new BrowserFetchJsonError(503, {}))).toBe(false);
  expect(isDefiniteCreateRejection(new TypeError("connection lost"))).toBe(false);
});

test("classroom creation requires its returned class identity before navigation", () => {
  expect(toClassroomCreateResponse({ id: "class-1", status: "ACTIVE", name: "班级" }).id).toBe("class-1");
  expect(() => toClassroomCreateResponse({ status: "ACTIVE" })).toThrow("Invalid classroom response");
});

test("course statuses must be recognized before presenting classroom creation options", () => {
  const course = { id: "course-1", name: "课程一", createdBy: teacherA };
  for (const status of [undefined, null, " active ", "CLOSED"]) {
    expect(() => toCourseListResponse({ items: [{ ...course, status }], page: 1, limit: 100, total: 1 }))
      .toThrow("Invalid course response");
  }
});

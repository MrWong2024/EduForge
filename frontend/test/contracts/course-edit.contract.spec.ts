import { expect, test } from "@playwright/test";
import { getTeacherResourceDeleteError } from "../../lib/api/teacher-resource-delete-error";
import {
  toCourseCreateResponse,
  toCourseDetailResponse,
  toCourseListResponse,
  toCourseOverviewResponse,
  toCourseSummary,
  toCourseUpdateResponse,
  toClassroomDetailResponse,
} from "../../lib/api/types-teacher";
import {
  buildCourseEditPatch,
  toCourseEditFields,
} from "../../lib/course-edit";

const courseId = "64aa0011bb22cc33dd44ee01";
const otherCourseId = "64aa0011bb22cc33dd44ee02";

const courseResponse = {
  id: courseId,
  code: "CS101",
  name: " 程序设计基础 ",
  term: " 2026 秋 ",
  courseLabel: "程序设计基础",
  status: "ACTIVE",
  createdBy: "teacher-course-edit-contract",
  createdAt: "2026-11-20T08:00:00.000Z",
  updatedAt: "2026-11-21T08:00:00.000Z",
};

const baseline = toCourseEditFields(toCourseDetailResponse(courseResponse));

test("course deletion uses the exact root code only for a 409", () => {
  expect(getTeacherResourceDeleteError("course", 409, {
    code: "COURSE_NOT_EMPTY", data: { code: "CLASSROOM_NOT_EMPTY" },
  })).toEqual({ status: 409, summary: "该课程下已有班级记录，不能删除，只能归档" });
  for (const body of [
    { data: { code: "COURSE_NOT_EMPTY" } },
    { code: " COURSE_NOT_EMPTY " },
    { code: "CLASSROOM_NOT_EMPTY", data: { code: "COURSE_NOT_EMPTY" } },
    { message: "正式错误详情" },
  ]) {
    expect(getTeacherResourceDeleteError("course", 409, body).summary).toBe("删除课程失败，请稍后重试。");
  }
  expect(getTeacherResourceDeleteError("course", 503, { code: "COURSE_NOT_EMPTY", message: "正式错误详情" }))
    .toMatchObject({ summary: "删除课程失败，请稍后重试。", detail: "正式错误详情 (code: COURSE_NOT_EMPTY)" });
});

for (const conflicting of [false, true]) {
  test(`course detail preserves legal name and term whitespace${conflicting ? " with a conflicting envelope" : ""}`, () => {
    const detail = toCourseDetailResponse(
      conflicting ? { ...courseResponse, data: { ...courseResponse, id: "old-id", name: "旧名称" } } : courseResponse,
    );

    expect(detail.id).toBe(courseId);
    expect(detail.code).toBe("CS101");
    expect(detail.name).toBe(" 程序设计基础 ");
    expect(detail.term).toBe(" 2026 秋 ");
    expect(toCourseEditFields(detail)).toStrictEqual({
      code: "CS101",
      name: " 程序设计基础 ",
      term: " 2026 秋 ",
      courseLabel: "程序设计基础",
    });
  });
}

test("course summary and list keep their existing trimmed display values", () => {
  const summary = toCourseSummary(courseResponse);
  const list = toCourseListResponse({ items: [courseResponse], total: 1, page: 1, limit: 100 });

  expect(summary.name).toBe("程序设计基础");
  expect(summary.term).toBe("2026 秋");
  expect(list.items[0]?.name).toBe("程序设计基础");
  expect(list.items[0]?.term).toBe("2026 秋");
});

test("course projections preserve the formal optional label and identity-only receipts", () => {
  const page = { page: 1, limit: 10, total: 1 };
  const classroom = { id: "64aa0011bb22cc33dd44ee02", status: "ACTIVE" };
  const readListLabel = (course: unknown) => toCourseListResponse({ ...page, items: [course] }).items[0]?.courseLabel;
  const readOverviewLabel = (course: unknown) => toCourseOverviewResponse({ ...page, total: 0, items: [], course }).course.courseLabel;
  const readClassroomLabel = (course: unknown) => toClassroomDetailResponse({ ...classroom, course }).course?.courseLabel;
  for (const read of [
    (course: unknown) => toCourseDetailResponse(course).courseLabel,
    readListLabel, readOverviewLabel, readClassroomLabel,
  ]) {
    for (const courseLabel of [undefined, "未分类", "程序设计基础"]) {
      expect(read({ ...courseResponse, courseLabel })).toBe(courseLabel);
    }
  }
  for (const read of [toCourseDetailResponse, readOverviewLabel]) {
    for (const courseLabel of [null, " 程序设计基础 ", "", "无效", ["程序设计基础"]]) {
      expect(() => read({ ...courseResponse, courseLabel })).toThrow("Invalid course response");
    }
  }
  expect(toCourseCreateResponse({ id: courseId, status: "ACTIVE" })).toEqual({ id: courseId, status: "ACTIVE" });
  expect(toCourseUpdateResponse({ id: courseId, status: "ARCHIVED" })).toEqual({ id: courseId, status: "ARCHIVED" });
});

test("course detail and write receipts require the official root ID and status", () => {
  const { id, status, name, term } = courseResponse;
  const root = { id, status, name, term };
  const onlyAlias = { courseId: otherCourseId, status, name, term };
  for (const parse of [toCourseDetailResponse, toCourseCreateResponse, toCourseUpdateResponse]) {
    expect(parse({ ...root, ...onlyAlias, data: { id: otherCourseId, status: "ARCHIVED" } }))
      .toMatchObject({ id, status });
    expect(() => parse({ data: root })).toThrow("Invalid course response");
    expect(() => parse(onlyAlias)).toThrow("Invalid course response");
    expect(() => parse({ ...root, id: [], data: root })).toThrow("Invalid course response");
    expect(() => parse({ ...root, id: "bad" })).toThrow("Invalid course response");
    expect(() => parse({ id, name, term, data: root })).toThrow("Invalid course response");
  }
});

test("course edit detail requires string name and term in the response", () => {
  for (const field of ["name", "term"] as const) {
    for (const value of [undefined, null, 42]) {
      expect(() => toCourseDetailResponse({ ...courseResponse, [field]: value }))
        .toThrow("Invalid course response");
    }
  }
});

test("course detail and update compare only valid ObjectIds and preserve the returned ID", () => {
  const mixedCaseRoute = "64Aa0011bB22cC33dD44eE01";
  for (const read of [toCourseDetailResponse, toCourseUpdateResponse]) {
    expect(read(courseResponse, mixedCaseRoute).id).toBe(courseId);
    expect(() => read(courseResponse, "64Aa0011bB22cC33dD44eE02")).toThrow("Invalid course response");
    expect(() => read({ ...courseResponse, id: "bad" }, "bad")).toThrow("Invalid course response");
  }
});

test("course list reads only official root pagination and never replaces or drops a broken row", () => {
  const official = { items: [{ ...courseResponse, courseId: otherCourseId }], page: 2, total: 101, limit: 100 };
  const pagination = { page: 75, total: 999, limit: 80 };
  expect(toCourseListResponse({ ...official, data: { items: [], ...pagination }, pagination }))
    .toMatchObject({ items: [{ id: courseId }], page: 2, total: 101, limit: 100 });
  expect(toCourseListResponse({ items: [], page: 5, limit: 100, total: 0, data: official }))
    .toEqual({ items: [], page: 5, limit: 100, total: 0 });
  for (const value of [official.items, { data: official }, { items: official.items, pagination }, { ...official, total: null }]) {
    expect(() => toCourseListResponse(value)).toThrow("Invalid course list response");
  }
  expect(() => toCourseListResponse({
    ...official,
    total: 102,
    items: [...official.items, { courseId: otherCourseId, status: "ACTIVE" }],
  }))
    .toThrow("Invalid course response");
});

test("an untouched draft has no PATCH keys", () => {
  expect(buildCourseEditPatch(baseline, { ...baseline })).toStrictEqual({});
});

test("course CRLF name restored in a single-line input leaves only a term PATCH", () => {
  const loaded = toCourseEditFields(
    toCourseDetailResponse({
      ...courseResponse,
      name: " 程序\r\n设计基础 ",
    }),
  );

  expect(loaded.name).toBe(" 程序\r\n设计基础 ");
  expect(
    buildCourseEditPatch(loaded, {
      ...loaded,
      name: " 程序设计基础 ",
      term: " 2027 春 ",
    }),
  ).toStrictEqual({ term: " 2027 春 " });
  expect(
    buildCourseEditPatch(loaded, { ...loaded, name: " 程序设计基础 " }),
  ).toStrictEqual({});
  expect(loaded.name).toBe(" 程序\r\n设计基础 ");
});

for (const { field, original, restored } of [
  {
    field: "code",
    original: "C\rS\n1\r\n01",
    restored: "  CS101 \t",
  },
  {
    field: "term",
    original: " 2026\r春\n第\r\n一学期 ",
    restored: " 2026春第一学期 ",
  },
] as const) {
  test(`restored single-line course ${field} removes internal CR and LF without adding spaces`, () => {
    const loaded = toCourseEditFields(
      toCourseDetailResponse({ ...courseResponse, [field]: original }),
    );

    expect(
      buildCourseEditPatch(loaded, { ...loaded, [field]: restored }),
    ).toStrictEqual({});
  });
}

test("course name and term boundary-space edits remain significant after removing display newlines", () => {
  const loaded = toCourseEditFields(
    toCourseDetailResponse({
      ...courseResponse,
      name: " 程序\r\n设计基础 ",
      term: " 2026\r春 ",
    }),
  );

  expect(
    buildCourseEditPatch(loaded, {
      ...loaded,
      name: "程序设计基础",
      term: "2026春",
    }),
  ).toStrictEqual({ name: "程序设计基础", term: "2026春" });
});

const singleFieldEdits = [
  {
    field: "code",
    value: " CS102 \t",
    expected: { code: "CS102" },
  },
  {
    field: "name",
    value: " 新课程名称 ",
    expected: { name: " 新课程名称 " },
  },
  {
    field: "term",
    value: " 2027 春 ",
    expected: { term: " 2027 春 " },
  },
  {
    field: "courseLabel",
    value: "数据结构",
    expected: { courseLabel: "数据结构" },
  },
] as const;

for (const { field, value, expected } of singleFieldEdits) {
  test(`editing only ${field} sends exactly that field`, () => {
    expect(
      buildCourseEditPatch(baseline, { ...baseline, [field]: value }),
    ).toStrictEqual(expected);
  });

  test(`restoring ${field} to its opening value removes its PATCH key`, () => {
    const edited = { ...baseline, [field]: value };
    expect(buildCourseEditPatch(baseline, edited)).toStrictEqual(expected);

    expect(
      buildCourseEditPatch(baseline, {
        ...edited,
        [field]: baseline[field],
      }),
    ).toStrictEqual({});
  });
}

test("editing multiple fields sends only their literal values without response metadata", () => {
  expect(
    buildCourseEditPatch(baseline, {
      code: " CS202 ",
      name: " 高级程序设计 ",
      term: " 2027 秋 ",
      courseLabel: "数据结构",
    }),
  ).toStrictEqual({
    code: "CS202",
    name: " 高级程序设计 ",
    term: " 2027 秋 ",
    courseLabel: "数据结构",
  });
});

test("restoring other edited fields leaves a term-only PATCH", () => {
  const edited = {
    code: "CS202",
    name: "新课程名称",
    term: " 2027 春 ",
    courseLabel: "数据结构",
  };

  expect(
    buildCourseEditPatch(baseline, {
      ...edited,
      code: baseline.code,
      name: baseline.name,
      courseLabel: baseline.courseLabel,
    }),
  ).toStrictEqual({ term: " 2027 春 " });
});

test("code whitespace alone is trim-equivalent to the opening value", () => {
  expect(
    buildCourseEditPatch(baseline, { ...baseline, code: " \tCS101  " }),
  ).toStrictEqual({});
  expect(
    buildCourseEditPatch(baseline, {
      ...baseline,
      code: " \tCS101  ",
      term: "2027 春",
    }),
  ).toStrictEqual({ term: "2027 春" });
});

const whitespaceEdits = [
  {
    label: "adding name whitespace",
    draft: { name: "  程序设计基础  " },
    expected: { name: "  程序设计基础  " },
  },
  {
    label: "removing name whitespace",
    draft: { name: "程序设计基础" },
    expected: { name: "程序设计基础" },
  },
  {
    label: "adding term whitespace",
    draft: { term: "  2026 秋  " },
    expected: { term: "  2026 秋  " },
  },
  {
    label: "removing term whitespace",
    draft: { term: "2026 秋" },
    expected: { term: "2026 秋" },
  },
] as const;

for (const { label, draft, expected } of whitespaceEdits) {
  test(`${label} is a real edit and preserves the exact text`, () => {
    expect(
      buildCourseEditPatch(baseline, { ...baseline, ...draft }),
    ).toStrictEqual(expected);
  });
}

for (const field of ["code", "name", "term"] as const) {
  for (const blank of ["", " \t\r\n"]) {
    test(`${field} rejects ${blank === "" ? "empty text" : "whitespace-only text"} instead of sending a partial request`, () => {
      expect(
        buildCourseEditPatch(baseline, {
          ...baseline,
          courseLabel: "数据结构",
          [field]: blank,
        }),
      ).toBeNull();
    });
  }
}

test("clearing a concrete classification sends only an empty courseLabel", () => {
  expect(
    buildCourseEditPatch(baseline, { ...baseline, courseLabel: "" }),
  ).toStrictEqual({ courseLabel: "" });
});

const unclassifiedResponses = [
  { label: "omitted courseLabel", courseLabel: undefined },
  { label: "explicit 未分类", courseLabel: "未分类" },
] as const;

for (const { label, courseLabel } of unclassifiedResponses) {
  test(`${label} uses the empty form option without sending an incidental clear`, () => {
    const detail = toCourseDetailResponse({
      id: "64aa0011bb22cc33dd44ee02",
      status: "ACTIVE",
      code: "CS101",
      name: " 程序设计基础 ",
      term: " 2026 秋 ",
      ...(courseLabel === undefined ? {} : { courseLabel }),
    });
    const unclassifiedBaseline = toCourseEditFields(detail);

    expect(unclassifiedBaseline).toStrictEqual({
      code: "CS101",
      name: " 程序设计基础 ",
      term: " 2026 秋 ",
      courseLabel: "",
    });
    expect(
      buildCourseEditPatch(unclassifiedBaseline, { ...unclassifiedBaseline }),
    ).toStrictEqual({});
    expect(
      buildCourseEditPatch(unclassifiedBaseline, {
        ...unclassifiedBaseline,
        term: " 2027 春 ",
      }),
    ).toStrictEqual({ term: " 2027 春 " });
    expect(
      buildCourseEditPatch(unclassifiedBaseline, {
        ...unclassifiedBaseline,
        courseLabel: "数据结构",
      }),
    ).toStrictEqual({ courseLabel: "数据结构" });
  });
}

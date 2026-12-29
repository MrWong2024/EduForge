import { expect, test } from "@playwright/test";
import { createPageFetch, type PageAccountScope } from "../../lib/api/browser-client";
import { beginTeacherEdit, planTeacherEditRestart, readTeacherEdit } from "../../lib/teacher-record-edit";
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
  acceptCourseEdit,
  buildCourseEditPatch,
  courseEditRequest,
  toCourseEditFields,
} from "../../lib/course-edit";

const courseId = "64aa0011bb22cc33dd44ee01";
const otherCourseId = "64aa0011bb22cc33dd44ee02";

const courseResponse = {
  id: courseId,
  version: 0,
  code: "CS101",
  name: " 程序设计基础 ",
  term: " 2026 秋 ",
  courseLabel: "程序设计基础",
  status: "ACTIVE",
  createdBy: "64aa0011bb22cc33dd44ef01",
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

test("course projections preserve the formal optional label and write receipts require the full record", () => {
  const page = { page: 1, limit: 10, total: 1 };
  const classroom = {
    id: "64aa0011bb22cc33dd44ce02", status: "ACTIVE", version: 7, teacherId: courseResponse.createdBy,
    courseId, name: "A", joinCode: "ABC123",
  };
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
  expect(() => toCourseCreateResponse({ id: courseId, status: "ACTIVE" })).toThrow();
  expect(() => toCourseUpdateResponse({ id: courseId, status: "ARCHIVED" })).toThrow();
  expect(toCourseCreateResponse(courseResponse)).toMatchObject(courseResponse);
  expect(toCourseUpdateResponse({ ...courseResponse, status: "ARCHIVED", version: 5 }))
    .toMatchObject({ id: courseId, status: "ARCHIVED", version: 5 });
});

test("course detail and write receipts require the official root ID and status", () => {
  const { id, status, ...other } = courseResponse;
  const root = courseResponse;
  const onlyAlias = { ...other, courseId: otherCourseId, status };
  for (const parse of [toCourseDetailResponse, toCourseCreateResponse, toCourseUpdateResponse]) {
    expect(parse({ ...root, ...onlyAlias, data: { id: otherCourseId, status: "ARCHIVED" } }))
      .toMatchObject({ id, status });
    expect(() => parse({ data: root })).toThrow("Invalid course response");
    expect(() => parse(onlyAlias)).toThrow("Invalid course response");
    expect(() => parse({ ...root, id: [], data: root })).toThrow("Invalid course response");
    expect(() => parse({ ...root, id: "bad" })).toThrow("Invalid course response");
    expect(() => parse({ id, ...other, data: root })).toThrow("Invalid course response");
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
    items: [...official.items, { ...courseResponse, id: undefined, courseId: otherCourseId }],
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
      createdBy: courseResponse.createdBy,
      version: 9,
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

test("versioned course requests keep the opening basis separate from the editable fields", () => {
  const record = toCourseDetailResponse(courseResponse);
  expect(courseEditRequest(record, baseline)).toBeUndefined();
  expect(courseEditRequest(record, { ...baseline, code: " CS101 " })).toBeUndefined();
  expect(courseEditRequest(record, { ...baseline, term: " " })).toBeNull();
  expect(courseEditRequest(record, { ...baseline, courseLabel: "" })).toStrictEqual({
    expectedVersion: 0, courseLabel: "",
  });
  const older = toCourseDetailResponse({ ...courseResponse, version: 31 });
  expect(courseEditRequest(older, { ...baseline, code: " CS102 ", name: " A ", term: " T " }))
    .toStrictEqual({ code: "CS102", name: " A ", term: " T ", expectedVersion: 31 });
  expect(courseEditRequest(older, { ...baseline, courseLabel: "数据结构" }))
    .toStrictEqual({ courseLabel: "数据结构", expectedVersion: 31 });
});

test("the full course requires a business version even when its overview omits one", () => {
  const list = (row: unknown) => toCourseListResponse({ items: [row], page: 1, limit: 20, total: 1 });
  for (const version of [undefined, null, "0", false, -1, 0.25, [1], {}, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = { ...courseResponse, version, __v: 0, coordinationSeq: 5 };
    for (const parse of [toCourseCreateResponse, toCourseDetailResponse, toCourseUpdateResponse, list]) {
      expect(() => parse(invalid)).toThrow();
    }
  }
  expect(() => toCourseCreateResponse({ ...courseResponse, version: 1 })).toThrow();
  expect(() => toCourseCreateResponse({ ...courseResponse, status: "ARCHIVED" })).toThrow();
  expect(list({ ...courseResponse, version: 21 }).items[0].version).toBe(21);
  const { version, ...summary } = courseResponse;
  expect(version).toBe(0);
  expect(toCourseOverviewResponse({ course: summary, items: [], page: 1, limit: 20, total: 0 }).course)
    .toMatchObject({ id: courseId, code: "CS101" });
});

test("course edit requires the actual next version, name, code, term and label removal", () => {
  const original = toCourseDetailResponse(courseResponse);
  const body = { expectedVersion: 0, name: " A ", term: " T ", code: "CS102", courseLabel: "" } as const;
  const response = { ...courseResponse, version: 1, name: " A ", term: " T ", code: "CS102", courseLabel: undefined };
  expect(acceptCourseEdit({ ...response, id: courseId.toUpperCase() }, original, body).version).toBe(1);
  for (const mismatch of [
    { id: otherCourseId }, { createdBy: otherCourseId }, { version: 0 }, { version: 2 },
    { status: "ARCHIVED" }, { name: "A" }, { code: "CS101" }, { term: "T" }, { courseLabel: "未分类" },
  ]) {
    expect(() => acceptCourseEdit({ ...response, ...mismatch }, original, body)).toThrow();
  }
});

test("restart uses the entire new course, keeps the draft for reference only and never infers success", () => {
  const original = toCourseDetailResponse(courseResponse);
  const draft = { ...baseline, term: "较早的输入" };
  const current = toCourseDetailResponse({ ...courseResponse, version: 1, name: "另一页面的名称" });
  const plan = planTeacherEditRestart({ draft }, current, toCourseEditFields, courseEditRequest(original, draft));
  if (!plan) throw new Error("Expected a reviewed active course");
  expect(plan.requiresConfirmation).toBe(false);
  const restarted = plan.next;
  expect(restarted.reference).toEqual(draft);
  expect(restarted.draft).toMatchObject({ name: "另一页面的名称", term: courseResponse.term });
  expect(courseEditRequest(restarted.baseline, restarted.draft)).toBeUndefined();
  expect(courseEditRequest(original, draft)).toEqual({ expectedVersion: 0, term: draft.term });
  expect(courseEditRequest(current, { ...restarted.draft, term: "用户重新输入" }))
    .toEqual({ expectedVersion: 1, term: "用户重新输入" });
  expect(beginTeacherEdit(current, toCourseEditFields).reference).toBeUndefined();
  expect(() => beginTeacherEdit({ ...current, status: "ARCHIVED" }, toCourseEditFields)).toThrow();
});

test("a later course review keeps the reference unless a changed or incomplete draft replaces it explicitly", () => {
  const current = toCourseDetailResponse({ ...courseResponse, version: 1 });
  const latest = toCourseDetailResponse({
    ...courseResponse, version: 2, name: "最新名称", term: "新学期", courseLabel: "数据结构",
  });
  const reference = { ...baseline, name: "第一份原稿" };
  const session = beginTeacherEdit(current, toCourseEditFields, reference);
  const changed = { ...session.draft, code: "  CS202  ", term: " 第二份原稿 ", courseLabel: "" };
  const plan = (draft: typeof baseline, compared = latest) =>
    planTeacherEditRestart({ ...session, draft }, compared, toCourseEditFields, courseEditRequest(current, draft));
  const restored = { ...changed, term: baseline.term, courseLabel: baseline.courseLabel, code: " CS101 " };
  for (const draft of [session.draft, restored]) {
    const restart = plan(draft);
    expect(restart?.requiresConfirmation).toBe(false);
    expect(restart?.next.reference).toBe(reference);
  }
  for (const draft of [changed, { ...changed, term: "" }]) {
    const restart = plan(draft);
    if (!restart) throw new Error("Expected a reviewed active course");
    expect(restart.requiresConfirmation).toBe(true);
    expect(session.reference).toBe(reference);
    expect(restart.next.reference).toStrictEqual(draft);
    expect(restart.next.baseline).toBe(latest);
    expect(restart.next.draft).toStrictEqual({
      code: "CS101", name: "最新名称", term: "新学期", courseLabel: "数据结构",
    });
    expect(courseEditRequest(latest, restart.next.draft)).toBeUndefined();
  }
  expect(plan(changed, { ...latest, version: 3, status: "ARCHIVED" })).toBeNull();
});

test("a delayed read from an earlier visit cannot replace a later confirmed course save", async () => {
  const savedFetch = globalThis.fetch;
  const original = toCourseDetailResponse(courseResponse);
  const path = "courses/" + courseId;
  let visit = 1;
  const scope: PageAccountScope = {
    expectedUserId: original.createdBy,
    canWrite: () => true,
    capture: () => () => true,
    capturePage: () => {
      const start = visit;
      return () => start === visit;
    },
    onMismatch: () => { throw new Error("unexpected account switch"); },
    onUnconfirmedSuccess: () => { throw new Error("unexpected suspension"); },
  };
  const client = createPageFetch(scope);
  const methods: string[] = [];
  let release!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => { release = resolve; });
  globalThis.fetch = async (url, options) => {
    methods.push(options?.method ?? "GET");
    if (String(url).endsWith("/users/me")) {
      return Response.json({ id: original.createdBy, roles: ["teacher"] });
    }
    if (options?.method === "PATCH") return Response.json({ ...courseResponse, name: "新名称", version: 1 });
    return delayed;
  };
  try {
    const first = readTeacherEdit(client, path, toCourseDetailResponse, original, scope.capturePage());
    visit++;
    const body = { expectedVersion: 0, name: "新名称" };
    const reply = await client(path, { method: "PATCH", body: JSON.stringify(body), expectedStatus: 200 });
    const saved = acceptCourseEdit(reply, original, body);
    expect(saved).toMatchObject({ name: "新名称", version: 1 });
    release(Response.json(courseResponse));
    await expect(first).rejects.toThrow();
    expect(methods).toEqual(["GET", "PATCH", "GET", "GET"]);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("a review read cannot replace a newer basis, cross accounts or replay a write", async () => {
  const scope: PageAccountScope = {
    expectedUserId: courseResponse.createdBy,
    canWrite: () => false,
    capture: () => () => true,
    capturePage: () => () => true,
    onMismatch: () => { throw new Error("unexpected account switch"); },
    onUnconfirmedSuccess: () => { throw new Error("unexpected write"); },
  };
  const savedFetch = globalThis.fetch;
  const methods: string[] = [];
  const fetchJson = createPageFetch(scope);
  const pending: ((response: Response) => void)[] = [];
  globalThis.fetch = async (path, options) => {
    methods.push(options?.method ?? "GET");
    if (String(path).endsWith("/users/me")) {
      return Response.json({ id: courseResponse.createdBy, roles: ["teacher"] });
    }
    return new Promise<Response>((resolve) => pending.push(resolve));
  };
  const original = toCourseDetailResponse(courseResponse);
  const read = (record = original, active = () => true) =>
    readTeacherEdit(fetchJson, "courses/" + courseId, toCourseDetailResponse, record, active);
  try {
    const first = read();
    pending[0](Response.json({}, { status: 503 }));
    await expect(first).rejects.toThrow();
    let stillCurrent = true;
    const old = read(original, () => stillCurrent);
    const latest = read();
    pending[2](Response.json({ ...courseResponse, version: 2 }));
    const next = await latest;
    expect(next?.version).toBe(2);
    stillCurrent = false;
    pending[1](Response.json({ ...courseResponse, version: 1 }));
    expect(await old).toBeUndefined();
    const stale = read(next);
    pending[3](Response.json({ ...courseResponse, version: 1 }));
    await expect(stale).rejects.toThrow();
    const wrongOwner = read();
    pending[4](Response.json({ ...courseResponse, createdBy: otherCourseId }));
    await expect(wrongOwner).rejects.toThrow();
    // Each of the five reads checks identity, including the failed read.
    expect(pending).toHaveLength(5);
    expect(methods).toEqual(Array(10).fill("GET"));
  } finally {
    globalThis.fetch = savedFetch;
  }
});

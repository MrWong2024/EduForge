import { expect, test } from "@playwright/test";
import { BrowserFetchJsonError } from "../../lib/api/browser-client";
import {
  isConfirmedLearningTaskCreateResponse,
  toLearningTaskCreateResponse,
  toLearningTaskDetailResponse,
  toLearningTaskListResponse,
  toLearningTaskUpdateResponse,
  toPublishableTaskTemplateListResponse,
  type UpdateLearningTaskRequest,
} from "../../lib/api/types-teacher";
import {
  buildTaskTemplateEditRequest,
  confirmTaskTemplateEditReceipt,
  isCurrentTaskTemplate,
  isCurrentTaskTemplateConfirmation,
  observeTaskTemplate,
  planTaskTemplateRestart,
  resolveTaskTemplateEditRead,
  resolveTaskTemplateReviewRead,
  startTaskTemplateEditSession,
  taskTemplatePageReadProblem,
  taskTemplateWriteProblem,
  toTaskTemplateEditDraft,
  type TaskTemplateEditDraft,
} from "../../lib/learning-tasks/template-edit";
import { sortTaskTemplatesByScope } from "../../lib/learning-tasks/template-list-sorting";

const description = "  原文第一行\n    内部缩进\n末行\n\n";
const refs = [
  {
    archivePath: "book/teacher.zip",
    entryPaths: ["teacher/guide.md", "teacher/alternate.md"],
  },
  { archivePath: "book/student.zip", entryPaths: ["src/C++.cpp"] },
];
const latestRefs = [
  { archivePath: "book/teacher.zip", entryPaths: ["teacher/alternate.md"] },
];
const templateOwnerId = "000000000000000000000001";
const receipt = {
  id: "65cc0011bb22cc33dd44ee50",
  version: 0,
  title: "原标题",
  description,
  knowledgeModule: "原知识模块",
  courseLabel: "数据结构",
  visibility: "PRIVATE",
  difficulty: "easy",
  rubric: {
    notes: "  旧评阅文字\n ",
    scoring: { correctness: 70 },
    other: "保留",
  },
  aiContextRefs: refs,
  status: "DRAFT",
  createdBy: templateOwnerId,
  createdAt: "2026-11-28T02:50:05.000Z",
  updatedAt: "2026-11-29T02:50:05.100Z",
};
const creationActorId = "65cc0011bb22cc33dd44ee51";
const createReceipt = {
  ...receipt,
  id: "65cc0011bb22cc33dd44ee53",
  createdBy: creationActorId,
};
const templatePage = (item: unknown) => ({ items: [item], page: 1, limit: 20, total: 1 });
const candidate = { ...receipt, createdById: receipt.createdBy, status: "PUBLISHED" };
const baseline: TaskTemplateEditDraft = {
  title: "原标题",
  description,
  knowledgeModule: "原知识模块",
  courseLabel: "数据结构",
  visibility: "PRIVATE",
  difficulty: "easy",
  rubricNotes: "  旧评阅文字\n ",
  aiContextText: JSON.stringify(refs),
};
const current = toLearningTaskDetailResponse(receipt);
const next = { ...receipt, version: 1 };
const titleUpdate = { expectedVersion: 0, title: "新标题" };

test("both create actions confirm the complete receipt, the acting author and the requested status", () => {
  expect(() => toLearningTaskCreateResponse({ ...createReceipt, status: "ARCHIVED" })).toThrow();
  for (const status of ["DRAFT", "PUBLISHED"] as const) {
    const expectedReceipt = {
      ...createReceipt,
      status,
      publishedAt: status === "PUBLISHED" ? createReceipt.createdAt : undefined,
    };
    const confirm = (payload: unknown) =>
      isConfirmedLearningTaskCreateResponse(payload, status, creationActorId);
    expect(confirm(expectedReceipt)).toBe(true);
    expect(confirm({
      ...expectedReceipt,
      id: createReceipt.id.toUpperCase(),
      createdBy: creationActorId.toUpperCase(),
      data: { id: "legacy", status: "ARCHIVED" },
    })).toBe(true);
    for (const payload of [
      null,
      { ...expectedReceipt, version: 1 },
      { ...expectedReceipt, version: undefined },
      { ...expectedReceipt, aiContextRefs: null },
      { id: createReceipt.id, status, createdBy: creationActorId },
      { ...expectedReceipt, id: "invalid" },
      { ...expectedReceipt, id: ` ${createReceipt.id}` },
      { ...expectedReceipt, createdBy: undefined },
      { ...expectedReceipt, createdBy: "invalid" },
      { ...expectedReceipt, createdBy: `${creationActorId} ` },
      { ...expectedReceipt, createdBy: "65cc0011bb22cc33dd44ee52" },
      { ...expectedReceipt, status: status === "DRAFT" ? "PUBLISHED" : "DRAFT" },
      { data: expectedReceipt },
    ]) {
      expect(confirm(payload)).toBe(false);
    }
  }
});

test("templates and publishable candidates require their own safe version and creation starts at zero", () => {
  const versions = [0, 27, Number.MAX_SAFE_INTEGER];
  const items = versions.map((version, i) => ({ ...receipt, id: (i + 1).toString().padStart(24, "0"), version }));
  expect(toLearningTaskListResponse({ items, page: 1, limit: 20, total: 3 }).items.map(t => t.version))
    .toEqual(versions);
  for (const item of items) {
    expect(toPublishableTaskTemplateListResponse(templatePage({ ...candidate, version: item.version })).items[0].version)
      .toBe(item.version);
    expect(toLearningTaskDetailResponse(item).version).toBe(item.version);
    expect(toLearningTaskUpdateResponse(item).version).toBe(item.version);
    if (item.version === 0) expect(toLearningTaskCreateResponse(item).version).toBe(0);
    else expect(() => toLearningTaskCreateResponse(item)).toThrow();
  }
  for (const version of [undefined, null, "0", -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, true, {}, []]) {
    const invalid = { ...receipt, version, __v: 0, data: receipt };
    expect(() => toLearningTaskListResponse({ items: [items[0], invalid], page: 1, limit: 20, total: 2 })).toThrow();
    expect(() => toLearningTaskDetailResponse(invalid)).toThrow();
    expect(() => toLearningTaskUpdateResponse(invalid)).toThrow();
    expect(() => toLearningTaskCreateResponse(invalid)).toThrow();
    expect(() => toPublishableTaskTemplateListResponse(templatePage({
      ...candidate, version, __v: 0, raw: receipt, task: { version: 1 },
    }))).toThrow("Invalid task template response");
  }
});

test("template content errors use status even when the body contains the retired text", () => {
  const message = "Published task templates used by classrooms cannot be changed back to draft";
  for (const body of [{ message }, { data: { message } }, { message: `Legacy: ${message}` }]) {
    expect(taskTemplateWriteProblem("save", new BrowserFetchJsonError(500, body)).kind).toBe("unknown");
    expect(taskTemplateWriteProblem("save", new BrowserFetchJsonError(409, body)).kind).toBe("rejected");
    expect(taskTemplateWriteProblem("save", new BrowserFetchJsonError(400, body)).kind).toBe("rejected");
  }
});

test("template lists project visibility and edit entry points require the exact value", () => {
  const identity = { status: "fulfilled", value: { id: "000000000000000000000001", roles: ["teacher"] } } as const;
  for (const visibility of ["PRIVATE", "SHARED"]) {
    const value = { ...receipt, visibility };
    const view = resolveTaskTemplateEditRead(receipt.id, { status: "fulfilled", value }, identity);
    expect(view.mode).toBe("ready");
    if (view.mode !== "ready") throw new Error("Missing editable template");
    expect(toTaskTemplateEditDraft(view.task).visibility).toBe(visibility);
    expect(toLearningTaskListResponse(templatePage(value)).items[0].visibility).toBe(visibility);
    expect(toPublishableTaskTemplateListResponse(templatePage({ ...candidate, visibility })).items[0].visibility).toBe(visibility);
  }
  for (const visibility of [undefined, null, "", "PUBLIC", " shared "]) {
    const value = { ...receipt, visibility };
    expect(() => toPublishableTaskTemplateListResponse(templatePage({ ...candidate, visibility }))).toThrow();
    expect(resolveTaskTemplateEditRead(receipt.id, { status: "fulfilled", value }, identity))
      .toMatchObject({ mode: "unavailable" });
    expect(isConfirmedLearningTaskCreateResponse({ ...createReceipt, visibility }, "DRAFT", creationActorId)).toBe(false);
    expect(confirmTaskTemplateEditReceipt(current, { ...next, title: "新标题", visibility }, titleUpdate)).toMatchObject({ kind: "invalid" });
  }
});

test("template list preserves its formal update time and uses creation time only for a tie", () => {
  const newest = { ...receipt, id: "65cc0011bb22cc33dd44ee54", updatedAt: "2026-11-29T10:50:05.103+08:00" };
  const tied = { ...receipt, id: "65cc0011bb22cc33dd44ee55", createdAt: "2026-11-28T02:50:05.101Z" };
  const payload = { ...templatePage(receipt), items: [receipt, tied, newest], total: 3 };
  const list = toLearningTaskListResponse(payload);
  expect(sortTaskTemplatesByScope(list.items, { scope: "mine" }).map(({ id }) => id))
    .toEqual([newest.id, tied.id, receipt.id]);
  expect(list.items[2].updatedAt).toBe(newest.updatedAt);
  for (const updatedAt of [undefined, null, "bad", "2026-11-29", 0]) {
    expect(() => toLearningTaskListResponse(templatePage({ ...receipt, updatedAt }))).toThrow();
  }
});

test("all templates sort a case-equivalent owner before a newer shared template", () => {
  const shared = { ...receipt, visibility: "SHARED", status: "PUBLISHED", updatedAt: "2026-11-30T02:50:05.103Z" };
  const items = toLearningTaskListResponse({ items: [shared, createReceipt], page: 1, limit: 20, total: 2 }).items;
  expect(sortTaskTemplatesByScope(items, { scope: "all", currentUserId: creationActorId.toUpperCase() })
    .map(task => task.id)).toEqual([createReceipt.id, shared.id]);
});

test("template times must be valid but do not order versions", () => {
  const confirmed = toLearningTaskDetailResponse({
    ...receipt,
    title: "已接受的标题",
    updatedAt: "2026-11-29T02:50:05.103Z",
  });
  const identity = { status: "fulfilled", value: { id: "000000000000000000000001", roles: ["teacher"] } } as const;
  const generation = Symbol();
  const scope = { taskId: receipt.id, viewerId: identity.value.id, generation };
  const draft = { title: "仍保留的草稿" };

  for (const updatedAt of [undefined, null, "bad", "2026-11-29"]) {
    const value = { ...next, ...draft, updatedAt };
    expect(resolveTaskTemplateEditRead(receipt.id, { status: "fulfilled", value }, identity).mode)
      .toBe("unavailable");
    expect(resolveTaskTemplateReviewRead(scope, generation, { status: "fulfilled", value }, identity)?.mode)
      .toBe("unavailable");
    expect(confirmTaskTemplateEditReceipt(confirmed, value, { ...draft, expectedVersion: 0 }).kind).toBe("invalid");
  }

  const olderTime = { ...next, ...draft };
  const latest = toLearningTaskDetailResponse(olderTime);
  expect(isCurrentTaskTemplate(confirmed, latest)).toBe(true);
  expect(isCurrentTaskTemplate(latest, confirmed)).toBe(false);
  expect(confirmTaskTemplateEditReceipt(confirmed, olderTime, { ...draft, expectedVersion: 0 }))
    .toMatchObject({ kind: "valid", task: { title: draft.title, version: 1 } });
});

test("definitive access loss ends the edit session even during a simultaneous identity outage", () => {
  const outage = { status: "rejected", reason: { status: 503 } } as const;
  const detail = { status: "fulfilled", value: receipt } as const;
  expect(resolveTaskTemplateEditRead(receipt.id, detail, outage)).toMatchObject({
    mode: "unavailable", status: 503, identity: true,
  });
  expect(resolveTaskTemplateEditRead(receipt.id, { status: "rejected", reason: { status: 404 } }, outage))
    .toMatchObject({ mode: "denied", status: 404 });
  expect(resolveTaskTemplateEditRead(receipt.id, detail, {
    status: "fulfilled", value: { id: "000000000000000000000001", roles: ["teacher"] },
  })).toMatchObject({ mode: "ready", viewerId: "000000000000000000000001", task: { id: receipt.id } });
});

test("confirmed role loss or a different teacher ends a current review despite a detail outage", () => {
  const owner = "000000000000000000000001";
  const otherTeacher = "000000000000000000000002";
  const detailOutage = { status: "rejected", reason: { status: 503 } } as const;
  const student = { status: "fulfilled", value: { id: owner, roles: ["student"] } } as const;
  const teacher = { status: "fulfilled", value: { id: otherTeacher, roles: ["teacher"] } } as const;
  const generation = Symbol();
  const scope = { taskId: receipt.id, viewerId: owner, generation };

  expect(resolveTaskTemplateEditRead(receipt.id, detailOutage, student))
    .toMatchObject({ mode: "denied", status: 403 });
  expect(resolveTaskTemplateReviewRead(scope, generation, detailOutage, teacher))
    .toMatchObject({ mode: "denied", status: 403 });
  const serverView = resolveTaskTemplateEditRead(receipt.id, detailOutage, teacher);
  expect(serverView).toMatchObject({ mode: "unavailable", status: 503, viewerId: otherTeacher });
  expect(taskTemplatePageReadProblem(serverView, { accountId: null, suspended: true }, owner))
    .toEqual({ mode: "denied", status: 403 });
});

test("a current review retains the session during genuine read outages", () => {
  const viewerId = "000000000000000000000001";
  const generation = Symbol();
  const scope = { taskId: receipt.id, viewerId, generation };
  const outage = { status: "rejected", reason: { status: 503 } } as const;
  const teacher = { status: "fulfilled", value: { id: viewerId, roles: ["teacher"] } } as const;
  const detail = { status: "fulfilled", value: receipt } as const;

  expect(resolveTaskTemplateReviewRead(scope, generation, outage, teacher))
    .toMatchObject({ mode: "unavailable", status: 503, viewerId });
  expect(resolveTaskTemplateReviewRead(scope, generation, detail, outage))
    .toEqual({ mode: "unavailable", status: 503, identity: true });
  for (const roles of [{ role: "teacher" }, { roles: ["teacher", "unknown"] }]) {
    expect(resolveTaskTemplateReviewRead(scope, generation, detail, {
      status: "fulfilled", value: { id: viewerId, ...roles },
    })).toEqual({ mode: "unavailable", status: 503, identity: true });
  }
  expect(resolveTaskTemplateReviewRead(scope, generation, outage, { status: "rejected", reason: { status: 401 } }))
    .toMatchObject({ mode: "denied", status: 401 });
});

test("a late lookup from an older view cannot deny the new edit session", () => {
  const viewerId = "000000000000000000000001";
  const oldScope = { taskId: receipt.id, viewerId, generation: Symbol() };
  const current = Symbol();
  const outage = { status: "rejected", reason: { status: 503 } } as const;
  const intruder = { status: "fulfilled", value: { id: viewerId, roles: ["student"] } } as const;

  expect(resolveTaskTemplateReviewRead(oldScope, current, outage, intruder)).toBeNull();
  expect(resolveTaskTemplateReviewRead(oldScope, null, outage, intruder)).toBeNull();
  expect(resolveTaskTemplateReviewRead({ ...oldScope, generation: current }, current, outage, intruder))
    .toMatchObject({ mode: "denied", status: 403 });
});

const published: TaskTemplateEditDraft = {
  title: "发布时的远端标题",
  description: "  发布时的描述\n    保留缩进\n",
  knowledgeModule: "发布时的知识模块",
  courseLabel: "软件工程",
  visibility: "SHARED",
  difficulty: "hard",
  rubricNotes: "发布时的评阅文字",
  aiContextText: JSON.stringify(latestRefs, null, 2),
};
const publishedTask = toLearningTaskUpdateResponse({
  ...receipt,
  version: 2,
  title: published.title,
  description: published.description,
  knowledgeModule: published.knowledgeModule,
  courseLabel: published.courseLabel,
  visibility: published.visibility,
  difficulty: published.difficulty,
  rubric: { notes: published.rubricNotes },
  aiContextRefs: latestRefs,
  status: "PUBLISHED",
  publishedAt: "2026-11-29T02:50:05.102Z",
  updatedAt: "2026-11-29T02:50:05.102Z",
});

const newlineReceipt = {
  ...receipt,
  title: " 原\r\n标\r题\n ",
  description: "  原文第一行\r\n    内部缩进\r末行\n\n",
  knowledgeModule: " 原\r知\n识\r\n模块 ",
  rubric: {
    notes: "  旧评阅文字\r\n    内部说明\r末行\n\n",
    criterion: { correctness: 70 },
  },
};
const newlineBaseline = Object.freeze(
  toTaskTemplateEditDraft(toLearningTaskDetailResponse(newlineReceipt)),
);
const openedNewlineDraft = startTaskTemplateEditSession(toLearningTaskDetailResponse(newlineReceipt));

test("template CRLF description and notes restored in textareas leave only knowledgeModule", () => {
  expect(newlineBaseline.description).toBe(
    "  原文第一行\r\n    内部缩进\r末行\n\n",
  );
  expect(newlineBaseline.rubricNotes).toBe(
    "  旧评阅文字\r\n    内部说明\r末行\n\n",
  );
  expect(
    buildTaskTemplateEditRequest(openedNewlineDraft.baseline, {
      ...newlineBaseline,
      description: "  原文第一行\n    内部缩进\n末行\n\n",
      rubricNotes: "  旧评阅文字\n    内部说明\n末行\n\n",
      knowledgeModule: "  新知识模块  ",
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { expectedVersion: 0, knowledgeModule: "新知识模块" },
  });
});

test("restored template multiline text omits the complete rubric and produces no PATCH", () => {
  expect(
    buildTaskTemplateEditRequest(openedNewlineDraft.baseline, {
      ...newlineBaseline,
      description: "  原文第一行\n    内部缩进\n末行\n\n",
      rubricNotes: "  旧评阅文字\n    内部说明\n末行\n\n",
    }),
  ).toStrictEqual({ kind: "unchanged" });
});

for (const { field, restored } of [
  { field: "title", restored: "  原标题  " },
  { field: "knowledgeModule", restored: " 原知识模块 " },
] as const) {
  test(`restored single-line template ${field} removes CR and LF before its existing trim comparison`, () => {
    expect(
      buildTaskTemplateEditRequest(openedNewlineDraft.baseline, {
        ...newlineBaseline,
        [field]: restored,
      }),
    ).toStrictEqual({ kind: "unchanged" });
  });
}

for (const { label, value, expected } of [
  {
    label: "adding an internal line",
    value: "  原文第一行\n    内部缩进\n新增一行\n末行\n\n",
    expected: {
      description: "  原文第一行\n    内部缩进\n新增一行\n末行\n\n",
    },
  },
  {
    label: "removing an internal line",
    value: "  原文第一行\n末行\n\n",
    expected: { description: "  原文第一行\n末行\n\n" },
  },
  {
    label: "changing indentation",
    value: "  原文第一行\n  内部缩进\n末行\n\n",
    expected: { description: "  原文第一行\n  内部缩进\n末行\n\n" },
  },
  {
    label: "adding a trailing blank line",
    value: "  原文第一行\n    内部缩进\n末行\n\n\n",
    expected: { description: "  原文第一行\n    内部缩进\n末行\n\n\n" },
  },
  {
    label: "removing a trailing blank line",
    value: "  原文第一行\n    内部缩进\n末行\n",
    expected: { description: "  原文第一行\n    内部缩进\n末行\n" },
  },
  {
    label: "editing raw text with mixed line endings",
    value: "  新首行\r\n    原样缩进\r末行\n\n",
    expected: { description: "  新首行\r\n    原样缩进\r末行\n\n" },
  },
]) {
  test(`${label} remains a verbatim description-only PATCH`, () => {
    expect(
      buildTaskTemplateEditRequest(openedNewlineDraft.baseline, {
        ...newlineBaseline,
        description: value,
      }),
    ).toStrictEqual({ kind: "changed", payload: { expectedVersion: 0, ...expected } });
  });
}

test("a real multiline rubric edit keeps its existing trim-only serialization", () => {
  expect(
    buildTaskTemplateEditRequest(openedNewlineDraft.baseline, {
      ...newlineBaseline,
      rubricNotes: "  新\r\n评阅\r文字\n保留  ",
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { expectedVersion: 0, rubric: { notes: "新\r\n评阅\r文字\n保留" } },
  });
});

test("clearing newline-containing rubric notes still sends the empty object", () => {
  expect(
    buildTaskTemplateEditRequest(openedNewlineDraft.baseline, {
      ...newlineBaseline,
      rubricNotes: " \r\n \r \n\t ",
    }),
  ).toStrictEqual({ kind: "changed", payload: { expectedVersion: 0, rubric: {} } });
});

test("detail, create and update adapters preserve description text through the edit draft", () => {
  for (const adapt of [
    toLearningTaskDetailResponse,
    toLearningTaskCreateResponse,
    toLearningTaskUpdateResponse,
  ]) {
    for (const payload of [receipt, { ...receipt, taskId: "legacy-id", data: { ...receipt, description: "旧说明" } }]) {
      const task = adapt(payload);
      expect(task.id).toBe(receipt.id);
      expect(task.description).toBe("  原文第一行\n    内部缩进\n末行\n\n");
      expect(toTaskTemplateEditDraft(task).description).toBe(
        "  原文第一行\n    内部缩进\n末行\n\n",
      );
    }
    expect(() => adapt({ data: receipt })).toThrow();
    expect(() => adapt({ ...receipt, id: undefined, taskId: receipt.id })).toThrow();
    expect(() => adapt({ ...receipt, createdBy: { id: receipt.createdBy } })).toThrow();
  }
});

test("template and candidate pages require their root pagination and author projections", () => {
  const publisher = { id: "publisher-1" };
  const templateRow = { ...receipt, createdById: "legacy-author", publisher };
  const candidateRow = { ...candidate, createdBy: "other-author", publisher };
  expect(toLearningTaskListResponse({ ...templatePage(templateRow), data: [candidateRow] }).items[0])
    .toMatchObject({ createdById: receipt.createdBy, publisher, rubric: receipt.rubric });
  const projected = toPublishableTaskTemplateListResponse({ ...templatePage(candidateRow), data: templatePage(templateRow) });
  expect(projected.items[0]).toMatchObject({ id: candidate.id, status: "PUBLISHED", publisher });
  expect(projected.items[0]).not.toHaveProperty("createdById");
  expect(projected.items[0]).not.toHaveProperty("updatedAt");
  expect(projected.items[0]).not.toHaveProperty("rubric");

  for (const [read, row] of [
    [toLearningTaskListResponse, templateRow],
    [toPublishableTaskTemplateListResponse, candidateRow],
  ] as const) {
    for (const payload of [
      [row],
      { data: templatePage(row) },
      { items: [row], pagination: { page: 1, limit: 20, total: 1 } },
      { ...templatePage(row), items: [row, { ...row, id: undefined, taskId: receipt.id }], total: 2 },
      { ...templatePage(row), total: "1" },
    ]) {
      expect(() => read(payload)).toThrow();
    }
    const lastPage = read({ ...templatePage(row), page: 2, total: 21 });
    expect(lastPage).toMatchObject({ page: 2, limit: 20, total: 21 });
    expect(lastPage.items).toHaveLength(1);
    expect(read({ items: [], total: 0, page: 3, limit: 20, data: [row] }).items).toEqual([]);
  }
});

test("an old-only template update receipt cannot confirm a save", () => {
  const saved = { ...next, title: "新标题" };
  expect(confirmTaskTemplateEditReceipt(current, { data: saved }, titleUpdate).kind).toBe("invalid");
  expect(confirmTaskTemplateEditReceipt(current, { ...saved, data: {} }, titleUpdate).kind).toBe("valid");
});

test("template projections preserve descriptions and classifications and reject unusable teaching content", () => {
  const detailReads = [
    toLearningTaskDetailResponse,
    toLearningTaskCreateResponse,
    toLearningTaskUpdateResponse,
  ];
  const reads = [
    ...detailReads,
    (value: unknown) => toLearningTaskListResponse(templatePage(value)).items[0],
    (value: unknown) =>
      toPublishableTaskTemplateListResponse(templatePage(value)).items[0],
  ];
  for (const read of reads) {
    for (const invalid of [
      { description: undefined },
      { description: null },
      { description: ["任务说明"] },
    ]) {
      expect(() => read({ ...candidate, ...invalid })).toThrow();
    }
    for (const courseLabel of [undefined, "未分类", receipt.courseLabel]) {
      expect(read({ ...newlineReceipt, createdById: candidate.createdById, status: candidate.status, courseLabel })).toMatchObject({
        description: newlineReceipt.description,
        courseLabel,
      });
    }
  }
  for (const read of detailReads) {
    expect(() => read({ ...candidate, description: " \n\t" })).toThrow();
    for (const courseLabel of [null, "", " 数据结构 ", "非枚举分类", ["数据结构"]]) {
      expect(() => read({ ...candidate, courseLabel })).toThrow();
    }
  }
});

test("candidate projections omit references and complete template reads enter the existing failure state", () => {
  const malformed = { ...receipt, aiContextRefs: null };
  const projected = toPublishableTaskTemplateListResponse(templatePage({
    id: receipt.id,
    version: receipt.version,
    title: receipt.title,
    description: receipt.description,
    knowledgeModule: receipt.knowledgeModule,
    visibility: receipt.visibility,
    status: "PUBLISHED",
    courseLabel: receipt.courseLabel,
    createdById: { id: receipt.createdBy },
    publisher: null,
    rubric: { notes: "未消费" },
    aiContextRefs: null,
    updatedAt: "不读取",
  }));
  expect(projected.items[0]).toMatchObject({
    description: receipt.description,
    courseLabel: receipt.courseLabel,
    publisher: null,
  });
  expect(projected.items[0]).not.toHaveProperty("aiContextRefs");
  expect(projected.items[0]).not.toHaveProperty("rubric");
  expect(projected.items[0]).not.toHaveProperty("createdAt");
  expect(projected.items[0]).not.toHaveProperty("updatedAt");
  const identity = {
    status: "fulfilled",
    value: { id: "000000000000000000000001", roles: ["teacher"] },
  } as const;
  expect(
    resolveTaskTemplateEditRead(receipt.id, { status: "fulfilled", value: malformed }, identity),
  ).toMatchObject({ mode: "unavailable" });
  expect(confirmTaskTemplateEditReceipt(current, { ...next, title: "新标题", aiContextRefs: null }, titleUpdate))
    .toMatchObject({ kind: "invalid" });
});

test("a title-only edit omits all other fields including the complete existing rubric", () => {
  const { baseline: source, draft: loaded } = startTaskTemplateEditSession(toLearningTaskDetailResponse(receipt));
  expect(
    buildTaskTemplateEditRequest(source, { ...loaded, title: "  新标题  " }),
  ).toStrictEqual({
    kind: "changed",
    payload: { expectedVersion: 0, title: "新标题" },
  });
});

test("missing and explicitly unset difficulty stay unchanged on a title edit", () => {
  for (const difficulty of [undefined, ""]) {
    const { baseline: source, draft: loaded } = startTaskTemplateEditSession(toLearningTaskDetailResponse({ ...receipt, difficulty }));
    expect(loaded.difficulty).toBe("");
    expect(
      buildTaskTemplateEditRequest(source, { ...loaded, title: "新标题" }),
    ).toStrictEqual({ kind: "changed", payload: { expectedVersion: 0, title: "新标题" } });
    expect(
      buildTaskTemplateEditRequest(source, { ...loaded, difficulty: "medium" }),
    ).toStrictEqual({ kind: "changed", payload: { expectedVersion: 0, difficulty: "medium" } });
  }
});

const changedFields: {
  field: keyof TaskTemplateEditDraft;
  value: string;
  expected: Omit<UpdateLearningTaskRequest, "expectedVersion">;
}[] = [
  {
    field: "description",
    value: "  新描述\n    新缩进\n\n",
    expected: { description: "  新描述\n    新缩进\n\n" },
  },
  {
    field: "knowledgeModule",
    value: "  新知识模块  ",
    expected: { knowledgeModule: "新知识模块" },
  },
  {
    field: "courseLabel",
    value: "软件工程",
    expected: { courseLabel: "软件工程" },
  },
  { field: "visibility", value: "SHARED", expected: { visibility: "SHARED" } },
  { field: "difficulty", value: "hard", expected: { difficulty: "hard" } },
  {
    field: "rubricNotes",
    value: "  新评阅文字\n内部保留  ",
    expected: { rubric: { notes: "新评阅文字\n内部保留" } },
  },
  {
    field: "aiContextText",
    value: JSON.stringify(latestRefs),
    expected: { aiContextRefs: latestRefs },
  },
];
for (const { field, value, expected } of changedFields) {
  test(`editing only ${field} sends exactly that field`, () => {
    expect(
      buildTaskTemplateEditRequest(current, { ...baseline, [field]: value }),
    ).toStrictEqual({
      kind: "changed",
      payload: { expectedVersion: 0, ...expected },
    });
  });
}

for (const { field, value, expected } of [
  { field: "courseLabel", value: "", expected: { courseLabel: "" } },
  { field: "difficulty", value: "", expected: { difficulty: "" } },
  { field: "rubricNotes", value: " \n ", expected: { rubric: {} } },
  { field: "aiContextText", value: "[]", expected: { aiContextRefs: [] } },
] as const) {
  test(`explicitly clearing ${field} sends its existing clear representation`, () => {
    expect(
      buildTaskTemplateEditRequest(current, { ...baseline, [field]: value }),
    ).toStrictEqual({
      kind: "changed",
      payload: { expectedVersion: 0, ...expected },
    });
  });
}

test("missing and literal unclassified course labels remain omitted during an unrelated edit", () => {
  for (const courseLabel of [undefined, "未分类"]) {
    const { baseline: source, draft: loaded } = startTaskTemplateEditSession(
      toLearningTaskDetailResponse({ ...receipt, courseLabel }),
    );
    expect(loaded.courseLabel).toBe("");
    expect(
      buildTaskTemplateEditRequest(source, { ...loaded, title: "新标题" }),
    ).toStrictEqual({
      kind: "changed",
      payload: { expectedVersion: 0, title: "新标题" },
    });
  }
});

test("no net change, trimmed-only changes and restored edits produce no PATCH", () => {
  expect(buildTaskTemplateEditRequest(current, { ...baseline })).toStrictEqual(
    { kind: "unchanged" },
  );
  expect(
    buildTaskTemplateEditRequest(current, {
      ...baseline,
      title: " 原标题 ",
      knowledgeModule: "\n原知识模块  ",
      rubricNotes: "旧评阅文字",
      aiContextText: JSON.stringify(refs, null, 4),
    }),
  ).toStrictEqual({ kind: "unchanged" });
  const changed = {
    ...baseline,
    title: "暂时修改",
    description: "临时描述",
    aiContextText: "[]",
  };
  expect(buildTaskTemplateEditRequest(current, changed).kind).toBe("changed");
  expect(
    buildTaskTemplateEditRequest(current, { ...changed, ...baseline }),
  ).toStrictEqual({ kind: "unchanged" });
});

test("a description-only added newline is a real verbatim edit", () => {
  expect(
    buildTaskTemplateEditRequest(current, {
      ...baseline,
      description: description + "\n",
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { expectedVersion: 0, description: "  原文第一行\n    内部缩进\n末行\n\n\n" },
  });
});

for (const field of ["title", "description", "knowledgeModule"] as const) {
  test(`whitespace-only ${field} blocks the entire edit`, () => {
    const result = buildTaskTemplateEditRequest(current, {
      ...baseline,
      title: "另一个修改",
      [field]: " \n\t ",
    });
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.field).toBe(field);
    expect(result).not.toHaveProperty("payload");
  });
}

test("invalid references block other edits while array and entry order remain significant", () => {
  for (const aiContextText of [
    "",
    "[{]",
    "null",
    '[{"archivePath":"a.zip","entryPaths":[]}]',
  ]) {
    const result = buildTaskTemplateEditRequest(current, {
      ...baseline,
      title: "不应部分保存",
      aiContextText,
    });
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.field).toBe("aiContextText");
    expect(result).not.toHaveProperty("payload");
  }
  const reordered = [
    refs[1],
    { ...refs[0], entryPaths: ["teacher/alternate.md", "teacher/guide.md"] },
  ];
  expect(
    buildTaskTemplateEditRequest(current, {
      ...baseline,
      aiContextText: JSON.stringify(reordered),
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { expectedVersion: 0, aiContextRefs: reordered },
  });
});

test("an omitted-reference save adopts the complete receipt and the next save uses its version", () => {
  const saved = confirmTaskTemplateEditReceipt(
    publishedTask,
    { ...publishedTask.raw, version: 3, title: "新标题", data: receipt },
    { expectedVersion: 2, title: "新标题" },
  );
  expect(saved.kind).toBe("valid");
  if (saved.kind !== "valid") throw new Error("Expected a confirmed receipt");
  expect(saved.task).toMatchObject({ status: "PUBLISHED", version: 3, createdById: templateOwnerId });
  expect(saved.task.aiContextRefs).toStrictEqual(latestRefs);
  expect(saved.draft).toStrictEqual({ ...published, title: "新标题" });
  expect(buildTaskTemplateEditRequest(saved.task, saved.draft)).toStrictEqual({ kind: "unchanged" });
  const result = buildTaskTemplateEditRequest(saved.task, { ...saved.draft, title: "再次改标题" });
  expect(result).toStrictEqual({ kind: "changed", payload: { expectedVersion: 3, title: "再次改标题" } });
  if (result.kind !== "changed") throw new Error("Expected a second save");
  expect(confirmTaskTemplateEditReceipt(
    saved.task, { ...saved.task.raw, title: "再次改标题", version: 4 }, result.payload,
  )).toMatchObject({ kind: "valid", task: { version: 4 }, draft: { title: "再次改标题" } });
});

test("explicit references require a matching returned array including an explicit clear", () => {
  expect(
    confirmTaskTemplateEditReceipt(
      current,
      { ...next, aiContextRefs: latestRefs },
      { expectedVersion: 0, aiContextRefs: latestRefs },
    ).kind,
  ).toBe("valid");
  expect(
    confirmTaskTemplateEditReceipt(
      current,
      { ...next, aiContextRefs: [] },
      { expectedVersion: 0, aiContextRefs: [] },
    ).kind,
  ).toBe("valid");
  for (const aiContextRefs of [refs, [], undefined]) {
    expect(
      confirmTaskTemplateEditReceipt(
        current,
        { ...next, aiContextRefs },
        { expectedVersion: 0, aiContextRefs: latestRefs },
      ).kind,
    ).toBe("invalid");
  }
  expect(
    confirmTaskTemplateEditReceipt(
      current,
      { ...next, aiContextRefs: undefined },
      { expectedVersion: 0, aiContextRefs: [] },
    ).kind,
  ).toBe("invalid");
  expect(
    confirmTaskTemplateEditReceipt(
      toLearningTaskDetailResponse({ ...receipt, aiContextRefs: undefined }),
      { ...next, title: "新标题", aiContextRefs: undefined },
      titleUpdate,
    ).kind,
  ).toBe("valid");
  for (const aiContextRefs of [
    [refs[1], refs[0]],
    [{ ...refs[0], entryPaths: [...refs[0].entryPaths].reverse() }, refs[1]],
  ]) {
    const body = { expectedVersion: 0, aiContextRefs };
    expect(confirmTaskTemplateEditReceipt(current, { ...next, aiContextRefs }, body).kind).toBe("valid");
    expect(confirmTaskTemplateEditReceipt(current, next, body).kind).toBe("invalid");
  }
});

test("description and classification edits require matching persisted values in the receipt", () => {
  const submitted = {
    expectedVersion: 0,
    description: "  新说明\r\n  保留缩进。\n",
    courseLabel: "",
  } satisfies Parameters<typeof confirmTaskTemplateEditReceipt>[2];
  const cleared = { ...next, description: submitted.description, courseLabel: undefined };
  expect(confirmTaskTemplateEditReceipt(current, cleared, submitted).kind).toBe("valid");
  for (const invalid of [
    { ...cleared, description: submitted.description.trim() },
    { ...cleared, courseLabel: "未分类" },
    { ...cleared, courseLabel: null },
  ]) {
    expect(confirmTaskTemplateEditReceipt(current, invalid, submitted).kind).toBe("invalid");
  }
  expect(confirmTaskTemplateEditReceipt(
    current,
    { ...next, courseLabel: "软件工程" },
    { expectedVersion: 0, courseLabel: "软件工程" },
  ).kind).toBe("valid");
  expect(confirmTaskTemplateEditReceipt(
    current,
    next,
    { expectedVersion: 0, courseLabel: "软件工程" },
  ).kind).toBe("invalid");
});

test("wrong targets and incomplete receipts cannot confirm a save", () => {
  const submitted = titleUpdate;
  const saved = { ...next, title: "新标题" };
  expect(confirmTaskTemplateEditReceipt(current, saved, submitted).kind).toBe("valid");
  expect(
    confirmTaskTemplateEditReceipt(current, { ...saved, id: "65cc0011bb22cc33dd44ee54" }, submitted)
      .kind,
  ).toBe("invalid");
  for (const field of [
    "version",
    "id",
    "title",
    "description",
    "knowledgeModule",
    "status",
    "visibility",
    "createdBy",
  ]) {
    const incomplete: Record<string, unknown> = { ...saved };
    delete incomplete[field];
    expect(
      confirmTaskTemplateEditReceipt(current, incomplete, submitted)
        .kind,
    ).toBe("invalid");
  }
});

test("an explicit difficulty change or clear must match the saved value", () => {
  for (const difficulty of ["hard", ""] as const) {
    expect(confirmTaskTemplateEditReceipt(
      current, { ...next, difficulty }, { expectedVersion: 0, difficulty },
    )).toMatchObject({ kind: "valid", task: { difficulty } });
    expect(confirmTaskTemplateEditReceipt(
      current, { ...next, difficulty: "easy" }, { expectedVersion: 0, difficulty },
    )).toMatchObject({ kind: "invalid" });
  }
});

test("unsubmitted rubric values do not invalidate content or lifecycle receipts", () => {
  for (const rubric of [
    undefined,
    null,
    {},
    { notes: 7, scoring: { correctness: 70 } },
    { notes: null },
    { notes: false },
    { notes: ["文字"] },
    { notes: { text: "文字" }, arbitrary: [1, null, true] },
  ]) {
    for (const [status, target, write] of [
      ["DRAFT", "DRAFT", titleUpdate],
      ["DRAFT", "PUBLISHED", "publish"],
      ["PUBLISHED", "ARCHIVED", "archive"],
    ] as const) {
      const source = toLearningTaskDetailResponse({ ...receipt, rubric, status });
      const result = confirmTaskTemplateEditReceipt(source, {
        ...next,
        title: typeof write === "string" ? receipt.title : "新标题",
        status: target,
        rubric,
      }, write);
      expect(result.kind).toBe("valid");
      if (result.kind !== "valid") throw new Error("Expected a confirmed receipt");
      expect(result.task.raw.rubric).toStrictEqual(rubric);
      expect(result.draft.rubricNotes).toBe("");
      expect(buildTaskTemplateEditRequest(source, { ...toTaskTemplateEditDraft(source), title: "新标题" }))
        .toStrictEqual({ kind: "changed", payload: titleUpdate });
    }
  }
});

test("explicit notes replacement confirms only the exact raw notes-only receipt", () => {
  const submitted = { expectedVersion: 0, rubric: { notes: "新评阅文字\n保留换行" } };
  const result = confirmTaskTemplateEditReceipt(
    current,
    { ...next, rubric: { notes: "新评阅文字\n保留换行" } },
    submitted,
  );
  expect(result.kind).toBe("valid");
  if (result.kind !== "valid") throw new Error("Expected a confirmed receipt");
  expect(result.draft.rubricNotes).toBe("新评阅文字\n保留换行");
  for (const rubric of [
    undefined,
    null,
    {},
    [],
    { notes: 7 },
    { notes: "另一页的文字" },
    { notes: "  新评阅文字\n保留换行  " },
    { notes: "新评阅文字\n保留换行", scoring: { correctness: 70 } },
  ]) {
    expect(
      confirmTaskTemplateEditReceipt(
        current,
        { ...next, rubric },
        submitted,
      ).kind,
    ).toBe("invalid");
  }
});

test("explicit rubric clear requires the formal empty object", () => {
  const result = confirmTaskTemplateEditReceipt(
    current,
    { ...next, rubric: {} },
    { expectedVersion: 0, rubric: {} },
  );
  expect(result.kind).toBe("valid");
  if (result.kind !== "valid") throw new Error("Expected a confirmed receipt");
  expect(result.task.rubric).toStrictEqual({});
  expect(result.task.raw.rubric).toStrictEqual({});
  expect(result.draft.rubricNotes).toBe("");
  for (const rubric of [
    undefined,
    null,
    [],
    { notes: "" },
    { notes: 7 },
    { scoring: { correctness: 70 } },
  ]) {
    expect(
      confirmTaskTemplateEditReceipt(
        current,
        { ...next, rubric },
        { expectedVersion: 0, rubric: {} },
      ).kind,
    ).toBe("invalid");
  }
});

test("invalid source fields cannot become a successful receipt through adapter fallbacks", () => {
  for (const invalid of [
    { title: 3 },
    { description: ["文字"] },
    { description: " \n " },
    { knowledgeModule: {} },
    { status: ["PUBLISHED"] },
    { status: "UNKNOWN" },
    { visibility: false },
    { courseLabel: {} },
    { rubric: [] },
    { aiContextRefs: {} },
    { aiContextRefs: [{ ...refs[0], entryPaths: [] }] },
  ]) {
    const result = confirmTaskTemplateEditReceipt(
      current,
      { ...next, title: "新标题", ...invalid },
      titleUpdate,
    );
    expect(result.kind).toBe("invalid");
    expect(result).not.toHaveProperty("draft");
    expect(result).not.toHaveProperty("task");
  }
});

test("a multi-field save carries only net edits and the original whole-record version", () => {
  const opened = startTaskTemplateEditSession(toLearningTaskDetailResponse({ ...newlineReceipt, version: 17 }));
  const nextRefs = [refs[1], refs[0]];
  const draft = {
    ...opened.draft,
    description: "  新说明\n\n",
    rubricNotes: " ",
    aiContextText: JSON.stringify(nextRefs),
    title: "新标题",
  };
  expect(buildTaskTemplateEditRequest(opened.baseline, draft)).toStrictEqual({
    kind: "changed",
    payload: {
      expectedVersion: 17,
      title: "新标题",
      description: "  新说明\n\n",
      rubric: {},
      aiContextRefs: nextRefs,
    },
  });
});

test("absence, null and empty rubric or references never introduce original-value conditions", () => {
  for (const rubric of [undefined, null, {}]) {
    for (const aiContextRefs of [undefined, []]) {
      const task = toLearningTaskDetailResponse({ ...receipt, rubric, aiContextRefs });
      const opened = startTaskTemplateEditSession(task);
      expect(buildTaskTemplateEditRequest(task, opened.draft)).toStrictEqual({ kind: "unchanged" });
      expect(buildTaskTemplateEditRequest(task, {
        ...opened.draft, rubricNotes: "新评阅", aiContextText: JSON.stringify(refs),
      })).toStrictEqual({
        kind: "changed",
        payload: { expectedVersion: 0, rubric: { notes: "新评阅" }, aiContextRefs: refs },
      });
    }
  }
});

test("a clean session adopts the complete newer snapshot after restored edits or equivalent formatting", () => {
  const opened = startTaskTemplateEditSession(current);
  for (const draft of [
    opened.draft,
    { ...baseline, title: " 原标题  ", knowledgeModule: "  原知识模块 ", rubricNotes: "旧评阅文字" },
    { ...baseline, aiContextText: JSON.stringify(refs, null, 6) + "\n\n" },
  ]) {
    expect(observeTaskTemplate({ ...opened, draft }, current)).toStrictEqual({ kind: "keep" });
    expect(observeTaskTemplate({ ...opened, draft }, publishedTask)).toStrictEqual({
      kind: "adopt", session: { baseline: publishedTask, draft: published },
    });
  }
});

test("a second template review preserves the previous reference until raw new input replaces it by choice", () => {
  const first = { baseline: current, draft: { ...baseline, title: "  第一份草稿  " } };
  const original = planTaskTemplateRestart(first, null, buildTaskTemplateEditRequest(current, first.draft));
  expect(original.requiresConfirmation).toBe(false);
  expect(original.reference).toBe(first);
  const saved = toLearningTaskDetailResponse({ ...next, title: "第一轮正式标题" });
  const opened = startTaskTemplateEditSession(saved);
  for (const draft of [opened.draft, { ...opened.draft, title: " 第一轮正式标题 ", rubricNotes: "旧评阅文字" }]) {
    const plan = planTaskTemplateRestart({ baseline: saved, draft }, first, buildTaskTemplateEditRequest(saved, draft));
    expect(plan.requiresConfirmation).toBe(false);
    expect(plan.reference).toBe(first);
  }
  const latest = toLearningTaskDetailResponse({
    ...next, version: 2, title: "最新正式标题", aiContextRefs: [refs[1], refs[0]],
  });
  for (const [aiContextText, kind] of [
    [JSON.stringify(latestRefs), "changed"],
    ['[\n  {"archivePath":  ', "invalid"],
  ]) {
    const draft: TaskTemplateEditDraft = {
      ...opened.draft, description: "  第二份\n    未提交  \n", rubricNotes: "  本轮评阅\n\n  保留缩进  ",
      visibility: "SHARED", courseLabel: "软件工程", difficulty: "hard", aiContextText,
    };
    const session = { baseline: saved, draft: { ...draft } };
    const request = buildTaskTemplateEditRequest(saved, session.draft);
    expect(request.kind).toBe(kind);
    expect(observeTaskTemplate(session, latest)).toStrictEqual({ kind: "review", latest });
    const plan = planTaskTemplateRestart(session, first, request);
    expect(plan.requiresConfirmation).toBe(true);
    expect(first.draft.title).toBe("  第一份草稿  ");
    expect(plan.reference).toBe(session);
    expect(plan.reference).toStrictEqual({ baseline: saved, draft });
  }
  const restarted = startTaskTemplateEditSession(latest);
  expect(restarted).toStrictEqual({
    baseline: latest,
    draft: { ...baseline, title: "最新正式标题", aiContextText: JSON.stringify([refs[1], refs[0]], null, 2) },
  });
  expect(buildTaskTemplateEditRequest(restarted.baseline, restarted.draft)).toEqual({ kind: "unchanged" });
});

test("template confirmation belongs to its session and reviewed version, including a same-version reread", () => {
  const session = { baseline: current, draft: { ...baseline, title: "本轮草稿" } };
  const confirmation = { session, task: publishedTask };
  expect(isCurrentTaskTemplateConfirmation(confirmation, session, { ...publishedTask })).toBe(true);
  expect(isCurrentTaskTemplateConfirmation(confirmation, { ...session }, publishedTask)).toBe(false);
  expect(isCurrentTaskTemplateConfirmation(confirmation, session, { ...publishedTask, version: 3 })).toBe(false);
  expect(isCurrentTaskTemplateConfirmation(confirmation, session, {
    ...publishedTask, version: 3, status: "ARCHIVED",
  })).toBe(false);
});

const unsavedFields: {
  field: keyof TaskTemplateEditDraft;
  value: string;
}[] = [
  { field: "title", value: "  本地未保存标题 " },
  { field: "description", value: "  本地未保存描述\n    保留缩进\n\n" },
  { field: "knowledgeModule", value: " 本地知识模块  " },
  { field: "courseLabel", value: "" },
  { field: "visibility", value: "SHARED" },
  { field: "difficulty", value: "" },
  { field: "rubricNotes", value: "  本地评阅文字\n内部保留  " },
  { field: "aiContextText", value: " [ ]\n" },
  { field: "title", value: "  " },
  { field: "knowledgeModule", value: "  " },
  { field: "description", value: " \n\t " },
  { field: "description", value: description + "\n" },
  { field: "aiContextText", value: '[\n {"archivePath":' },
  { field: "aiContextText", value: JSON.stringify([refs[1], refs[0]], null, 4) },
  { field: "rubricNotes", value: " \n发布时的评阅文字  " },
  { field: "aiContextText", value: JSON.stringify(latestRefs) },
];

test("a newer publication requires review of every dirty or invalid input without merging any field", () => {
  for (const { field, value } of unsavedFields) {
    const draft = { ...baseline, [field]: value };
    const original = { baseline: current, draft: { ...draft } };
    const session = { baseline: current, draft };
    expect(observeTaskTemplate(session, publishedTask)).toStrictEqual({ kind: "review", latest: publishedTask });
    expect(session).toStrictEqual(original);
  }
});

test("review preserves unfinished JSON, local multiline input and hidden server changes separately", () => {
  const draft = {
    ...newlineBaseline,
    title: "原标题",
    description: "  原文第一行\n  本地缩进\n末行\n\n\n",
    rubricNotes: "  本地评阅\r\n    保留缩进\n ",
    aiContextText: '[\n\n  {"archivePath":',
  };
  const session = { ...openedNewlineDraft, draft: { ...draft } };
  const latest = toLearningTaskDetailResponse({
    ...newlineReceipt,
    version: 1,
    rubric: { ...newlineReceipt.rubric, criterion: { correctness: 80 } },
    aiContextRefs: [refs[1], refs[0]],
  });
  expect(observeTaskTemplate(session, latest)).toStrictEqual({ kind: "review", latest });
  expect(session).toStrictEqual({ ...openedNewlineDraft, draft });
  expect(buildTaskTemplateEditRequest(session.baseline, session.draft))
    .toMatchObject({ kind: "invalid", field: "aiContextText" });
  expect(buildTaskTemplateEditRequest(session.baseline, { ...draft, aiContextText: JSON.stringify(refs) }))
    .toStrictEqual({
      kind: "changed",
      payload: {
        expectedVersion: 0,
        description: "  原文第一行\n  本地缩进\n末行\n\n\n",
        rubric: { notes: "本地评阅\r\n    保留缩进" },
      },
    });
});

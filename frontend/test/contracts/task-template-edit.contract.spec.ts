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
  advanceTaskTemplateLifecycle,
  buildConditionalTaskTemplateEditRequest,
  buildTaskTemplateEditRequest,
  confirmTaskTemplateConflict,
  confirmTaskTemplateEditReceipt,
  getTaskTemplateConflictFields,
  getTaskTemplateUpdateErrorSummary,
  reconcileTaskTemplateEditSession,
  resolveTaskTemplateEditRead,
  resolveTaskTemplateReviewRead,
  startTaskTemplateEditSession,
  taskTemplatePageReadProblem,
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
  id: "task-1",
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
const openedDraft = startTaskTemplateEditSession(toLearningTaskDetailResponse(receipt));

test("both create actions confirm the complete receipt, the acting author and the requested status", () => {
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

test("template content errors use status even when the body contains the retired text", () => {
  const message = "Published task templates used by classrooms cannot be changed back to draft";
  for (const body of [{ message }, { data: { message } }, { message: `Legacy: ${message}` }]) {
    expect(getTaskTemplateUpdateErrorSummary(new BrowserFetchJsonError(500, body)))
      .toBe("保存结果无法确认，请刷新核对后再操作。草稿已保留。");
    expect(getTaskTemplateUpdateErrorSummary(new BrowserFetchJsonError(409, body)))
      .toBe("任务模板已变化，请刷新后再操作。");
    expect(getTaskTemplateUpdateErrorSummary(new BrowserFetchJsonError(400, body)))
      .toBe("更新参数不合法，或当前模板状态不允许更新。");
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
    expect(resolveTaskTemplateEditRead(receipt.id, { status: "fulfilled", value }, identity))
      .toMatchObject({ mode: "unavailable" });
    expect(isConfirmedLearningTaskCreateResponse({ ...createReceipt, visibility }, "DRAFT", creationActorId)).toBe(false);
    expect(confirmTaskTemplateEditReceipt(receipt.id, value, {})).toMatchObject({ kind: "invalid" });
  }
});

test("an archived snapshot advances the edit session and stale props cannot reopen it", () => {
  const publishedTask = toLearningTaskDetailResponse({
    ...receipt,
    status: "PUBLISHED",
  });
  const archivedTask = toLearningTaskDetailResponse({
    ...receipt,
    status: "ARCHIVED",
  });
  expect(advanceTaskTemplateLifecycle(publishedTask, archivedTask))
    .toBe(archivedTask);
  expect(advanceTaskTemplateLifecycle(archivedTask, publishedTask))
    .toBe(archivedTask);
});

test("a late task snapshot cannot downgrade a confirmed publication or replace newer data", async () => {
  const publishedAt = "2026-11-29T02:50:05.102Z";
  const draftBeforePublication = toLearningTaskDetailResponse({
    ...receipt,
    updatedAt: publishedAt,
  });
  let current = draftBeforePublication;
  const { promise, resolve } = Promise.withResolvers<typeof draftBeforePublication>();
  const applyingRead = promise.then((observed) => {
    current = advanceTaskTemplateLifecycle(current, observed);
  });
  const confirmed = toLearningTaskDetailResponse({
    ...draftBeforePublication.raw,
    status: "PUBLISHED",
    publishedAt,
  });
  current = confirmed;
  resolve(draftBeforePublication);
  await applyingRead;
  expect(current).toBe(confirmed);

  const older = toLearningTaskDetailResponse({
    ...confirmed.raw,
    title: "迟到的标题",
    updatedAt: "2026-11-29T02:50:05.101Z",
  });
  expect(advanceTaskTemplateLifecycle(confirmed, older)).toBe(confirmed);
  const latest = toLearningTaskDetailResponse({
    ...confirmed.raw,
    title: "新查询标题",
    updatedAt: "2026-11-29T02:50:05.104Z",
  });
  expect(advanceTaskTemplateLifecycle(confirmed, latest)).toBe(latest);
});

test("template list preserves its formal update time and uses creation time only for a tie", () => {
  const newest = { ...receipt, id: "newest", updatedAt: "2026-11-29T10:50:05.103+08:00" };
  const tied = { ...receipt, id: "tied", createdAt: "2026-11-28T02:50:05.101Z" };
  const payload = { ...templatePage(receipt), items: [receipt, tied, newest], total: 3 };
  const list = toLearningTaskListResponse(payload);
  expect(sortTaskTemplatesByScope(list.items, { scope: "mine" }).map(({ id }) => id))
    .toEqual(["newest", "tied", receipt.id]);
  expect(list.items[2].updatedAt).toBe(newest.updatedAt);
  for (const updatedAt of [undefined, null, "bad", "2026-11-29", 0]) {
    expect(() => toLearningTaskListResponse(templatePage({ ...receipt, updatedAt }))).toThrow();
  }
});

test("missing, invalid and older template times cannot replace a confirmed edit baseline", () => {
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
    const value = { ...receipt, ...draft, updatedAt };
    expect(resolveTaskTemplateEditRead(receipt.id, { status: "fulfilled", value }, identity).mode)
      .toBe("unavailable");
    expect(resolveTaskTemplateReviewRead(scope, generation, { status: "fulfilled", value }, identity)?.mode)
      .toBe("unavailable");
    expect(confirmTaskTemplateEditReceipt(receipt.id, value, draft, confirmed).kind).toBe("invalid");
  }

  const older = { ...receipt, ...draft };
  expect(advanceTaskTemplateLifecycle(confirmed, toLearningTaskDetailResponse(older)))
    .toBe(confirmed);
  expect(confirmTaskTemplateEditReceipt(receipt.id, older, draft, confirmed).kind).toBe("invalid");
  const next = { ...older, updatedAt: "2026-11-29T02:50:05.104Z" };
  const latest = toLearningTaskDetailResponse(next);
  expect(advanceTaskTemplateLifecycle(confirmed, latest)).toBe(latest);
  expect(confirmTaskTemplateEditReceipt(receipt.id, next, draft, confirmed)).toMatchObject({
    kind: "valid", task: { title: draft.title, updatedAt: next.updatedAt },
  });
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
    buildTaskTemplateEditRequest(newlineBaseline, {
      ...newlineBaseline,
      description: "  原文第一行\n    内部缩进\n末行\n\n",
      rubricNotes: "  旧评阅文字\n    内部说明\n末行\n\n",
      knowledgeModule: "  新知识模块  ",
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { knowledgeModule: "新知识模块" },
  });
});

test("restored template multiline text omits the complete rubric and produces no PATCH", () => {
  expect(
    buildTaskTemplateEditRequest(newlineBaseline, {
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
      buildTaskTemplateEditRequest(newlineBaseline, {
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
      buildTaskTemplateEditRequest(newlineBaseline, {
        ...newlineBaseline,
        description: value,
      }),
    ).toStrictEqual({ kind: "changed", payload: expected });
  });
}

test("a real multiline rubric edit keeps its existing trim-only serialization", () => {
  expect(
    buildTaskTemplateEditRequest(newlineBaseline, {
      ...newlineBaseline,
      rubricNotes: "  新\r\n评阅\r文字\n保留  ",
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { rubric: { notes: "新\r\n评阅\r文字\n保留" } },
  });
});

test("clearing newline-containing rubric notes still sends the empty object", () => {
  expect(
    buildTaskTemplateEditRequest(newlineBaseline, {
      ...newlineBaseline,
      rubricNotes: " \r\n \r \n\t ",
    }),
  ).toStrictEqual({ kind: "changed", payload: { rubric: {} } });
});

test("publishing adopts receipt description and notes after newline-only restoration while keeping a real local title draft", () => {
  const saved = toLearningTaskUpdateResponse({
    ...publishedTask.raw,
    title: "发布回执新标题",
    description: "  发布回执描述\r\n    新缩进\r\n",
    rubric: {
      notes: " 发布回执\r\n新评阅 ",
      criterion: { correctness: 90 },
    },
  });
  const reconciled = reconcileTaskTemplateEditSession({
    ...openedNewlineDraft,
    draft: {
      ...newlineBaseline,
      title: "  本地未保存标题  ",
      description: "  原文第一行\n    内部缩进\n末行\n\n",
      rubricNotes: "  旧评阅文字\n    内部说明\n末行\n\n",
    },
  }, saved);

  expect(reconciled.draft.title).toBe("  本地未保存标题  ");
  expect(reconciled.draft.description).toBe("  发布回执描述\r\n    新缩进\r\n");
  expect(reconciled.draft.rubricNotes).toBe(" 发布回执\r\n新评阅 ");
  expect(buildConditionalTaskTemplateEditRequest(reconciled)).toStrictEqual({
    kind: "changed",
    payload: { title: "本地未保存标题" },
  });
});

test("publishing keeps real local description and rubric drafts verbatim while adopting a restored title", () => {
  const reconciled = reconcileTaskTemplateEditSession({
    ...openedNewlineDraft,
    draft: {
      ...newlineBaseline,
      title: "原标题",
      description: "  原文第一行\n  本地缩进\n末行\n\n\n",
      rubricNotes: "  本地评阅\r\n    保留缩进\n ",
    },
  }, publishedTask);

  expect(reconciled.draft.title).toBe("发布时的远端标题");
  expect(reconciled.draft.description).toBe("  原文第一行\n  本地缩进\n末行\n\n\n");
  expect(reconciled.draft.rubricNotes).toBe("  本地评阅\r\n    保留缩进\n ");
  expect(buildConditionalTaskTemplateEditRequest(reconciled)).toStrictEqual({
    kind: "changed",
    payload: {
      description: "  原文第一行\n  本地缩进\n末行\n\n\n",
      rubric: { notes: "本地评阅\r\n    保留缩进" },
      expected: {
        description: { value: newlineReceipt.description },
        rubric: { value: newlineReceipt.rubric },
      },
    },
  });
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
  expect(confirmTaskTemplateEditReceipt(receipt.id, { data: receipt }, {})).toEqual({
    kind: "invalid",
    message: "保存结果无法确认，请刷新核对后再操作。",
  });
  expect(confirmTaskTemplateEditReceipt(receipt.id, { ...receipt, data: {} }, {}).kind).toBe("valid");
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
  expect(confirmTaskTemplateEditReceipt(receipt.id, malformed, {})).toEqual({
    kind: "invalid",
    message: "保存结果无法确认，请刷新核对后再操作。",
  });
});

test("a title-only edit omits all other fields including the complete existing rubric", () => {
  const loaded = toTaskTemplateEditDraft(toLearningTaskDetailResponse(receipt));
  expect(
    buildTaskTemplateEditRequest(loaded, { ...loaded, title: "  新标题  " }),
  ).toStrictEqual({
    kind: "changed",
    payload: { title: "新标题" },
  });
});

test("legacy difficulty enters the edit form as unset and does not change on a title edit", () => {
  for (const difficulty of ["综合", "Easy", " easy ", "  综合\n设计  "]) {
    const loaded = toTaskTemplateEditDraft(toLearningTaskDetailResponse({ ...receipt, difficulty }));
    expect(loaded.difficulty).toBe("");
    expect(
      buildTaskTemplateEditRequest(loaded, { ...loaded, title: "新标题" }),
    ).toStrictEqual({ kind: "changed", payload: { title: "新标题" } });
    expect(
      buildTaskTemplateEditRequest(loaded, { ...loaded, difficulty: "medium" }),
    ).toStrictEqual({ kind: "changed", payload: { difficulty: "medium" } });
  }
});

const changedFields: {
  field: keyof TaskTemplateEditDraft;
  value: string;
  expected: UpdateLearningTaskRequest;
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
      buildTaskTemplateEditRequest(baseline, { ...baseline, [field]: value }),
    ).toStrictEqual({
      kind: "changed",
      payload: expected,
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
      buildTaskTemplateEditRequest(baseline, { ...baseline, [field]: value }),
    ).toStrictEqual({
      kind: "changed",
      payload: expected,
    });
  });
}

test("missing and literal unclassified course labels remain omitted during an unrelated edit", () => {
  for (const courseLabel of [undefined, "未分类"]) {
    const loaded = toTaskTemplateEditDraft(
      toLearningTaskDetailResponse({ ...receipt, courseLabel }),
    );
    expect(loaded.courseLabel).toBe("");
    expect(
      buildTaskTemplateEditRequest(loaded, { ...loaded, title: "新标题" }),
    ).toStrictEqual({
      kind: "changed",
      payload: { title: "新标题" },
    });
  }
});

test("no net change, trimmed-only changes and restored edits produce no PATCH", () => {
  expect(buildTaskTemplateEditRequest(baseline, { ...baseline })).toStrictEqual(
    { kind: "unchanged" },
  );
  expect(
    buildTaskTemplateEditRequest(baseline, {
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
  expect(buildTaskTemplateEditRequest(baseline, changed).kind).toBe("changed");
  expect(
    buildTaskTemplateEditRequest(baseline, { ...changed, ...baseline }),
  ).toStrictEqual({ kind: "unchanged" });
});

test("a description-only added newline is a real verbatim edit", () => {
  expect(
    buildTaskTemplateEditRequest(baseline, {
      ...baseline,
      description: description + "\n",
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { description: "  原文第一行\n    内部缩进\n末行\n\n\n" },
  });
});

for (const field of ["title", "description", "knowledgeModule"] as const) {
  test(`whitespace-only ${field} blocks the entire edit`, () => {
    const result = buildTaskTemplateEditRequest(baseline, {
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
    const result = buildTaskTemplateEditRequest(baseline, {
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
    buildTaskTemplateEditRequest(baseline, {
      ...baseline,
      aiContextText: JSON.stringify(reordered),
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { aiContextRefs: reordered },
  });
});

test("an omitted-reference save accepts and adopts the latest complete official response", () => {
  const saved = confirmTaskTemplateEditReceipt(
    "task-1",
    {
      ...receipt,
      title: "新标题",
      description: "  另一页的描述\n    保留缩进\n",
      knowledgeModule: "新模块",
      courseLabel: "软件工程",
      visibility: "SHARED",
      difficulty: "hard",
      rubric: { notes: "新评阅文字", scoring: { correctness: 80 } },
      aiContextRefs: latestRefs,
      status: "PUBLISHED",
      data: receipt,
    },
    { title: "新标题" },
  );
  expect(saved.kind).toBe("valid");
  if (saved.kind !== "valid") throw new Error("Expected a confirmed receipt");
  expect(saved.task.status).toBe("PUBLISHED");
  expect(saved.task.createdById).toBe("000000000000000000000001");
  expect(saved.task.aiContextRefs).toStrictEqual(latestRefs);
  expect(saved.draft).toStrictEqual({
    title: "新标题",
    description: "  另一页的描述\n    保留缩进\n",
    knowledgeModule: "新模块",
    courseLabel: "软件工程",
    visibility: "SHARED",
    difficulty: "hard",
    rubricNotes: "新评阅文字",
    aiContextText: JSON.stringify(latestRefs, null, 2),
  });
  expect(
    buildTaskTemplateEditRequest(saved.draft, { ...saved.draft }),
  ).toStrictEqual({ kind: "unchanged" });
  expect(
    buildTaskTemplateEditRequest(saved.draft, {
      ...saved.draft,
      title: "再次改标题",
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { title: "再次改标题" },
  });
});

test("explicit references require a matching returned array including an explicit clear", () => {
  expect(
    confirmTaskTemplateEditReceipt(
      "task-1",
      { ...receipt, aiContextRefs: latestRefs },
      { aiContextRefs: latestRefs },
    ).kind,
  ).toBe("valid");
  expect(
    confirmTaskTemplateEditReceipt(
      "task-1",
      { ...receipt, aiContextRefs: [] },
      { aiContextRefs: [] },
    ).kind,
  ).toBe("valid");
  for (const aiContextRefs of [refs, [], undefined]) {
    expect(
      confirmTaskTemplateEditReceipt(
        "task-1",
        { ...receipt, aiContextRefs },
        { aiContextRefs: latestRefs },
      ).kind,
    ).toBe("invalid");
  }
  expect(
    confirmTaskTemplateEditReceipt(
      "task-1",
      { ...receipt, aiContextRefs: undefined },
      { aiContextRefs: [] },
    ).kind,
  ).toBe("invalid");
  expect(
    confirmTaskTemplateEditReceipt(
      "task-1",
      { ...receipt, title: "新标题", aiContextRefs: undefined },
      { title: "新标题" },
    ).kind,
  ).toBe("valid");
});

test("description and classification edits require matching persisted values in the receipt", () => {
  const submitted = {
    description: "  新说明\r\n  保留缩进。\n",
    courseLabel: "",
  } satisfies Parameters<typeof confirmTaskTemplateEditReceipt>[2];
  const cleared = { ...receipt, description: submitted.description, courseLabel: undefined };
  expect(confirmTaskTemplateEditReceipt(receipt.id, cleared, submitted).kind).toBe("valid");
  for (const invalid of [
    { ...cleared, description: submitted.description.trim() },
    { ...cleared, courseLabel: "未分类" },
    { ...cleared, courseLabel: null },
  ]) {
    expect(confirmTaskTemplateEditReceipt(receipt.id, invalid, submitted).kind).toBe("invalid");
  }
  expect(confirmTaskTemplateEditReceipt(
    receipt.id,
    receipt,
    { courseLabel: "数据结构" },
  ).kind).toBe("valid");
  expect(confirmTaskTemplateEditReceipt(
    receipt.id,
    { ...receipt, courseLabel: "软件工程" },
    { courseLabel: "数据结构" },
  ).kind).toBe("invalid");
});

test("wrong targets and incomplete receipts cannot confirm a save", () => {
  const submitted = { title: "新标题" };
  const saved = { ...createReceipt, title: "新标题" };
  expect(confirmTaskTemplateEditReceipt(saved.id, saved, submitted).kind).toBe("valid");
  expect(
    confirmTaskTemplateEditReceipt(saved.id, { ...saved, id: "65cc0011bb22cc33dd44ee54" }, submitted)
      .kind,
  ).toBe("invalid");
  for (const field of [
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
      confirmTaskTemplateEditReceipt(saved.id, incomplete, submitted)
        .kind,
    ).toBe("invalid");
  }
});

test("an explicit difficulty change or clear must match the saved value", () => {
  for (const difficulty of ["hard", ""]) {
    expect(confirmTaskTemplateEditReceipt(
      receipt.id, { ...receipt, difficulty }, { difficulty },
    )).toMatchObject({ kind: "valid", task: { difficulty } });
    expect(confirmTaskTemplateEditReceipt(
      receipt.id, { ...receipt, difficulty: "easy" }, { difficulty },
    )).toMatchObject({ kind: "invalid" });
  }
});

test("unsubmitted numeric rubric notes do not invalidate content or lifecycle receipts", () => {
  for (const { status, submitted } of [
    { status: "DRAFT", submitted: { title: "新标题" } },
    { status: "PUBLISHED", submitted: {} },
    { status: "ARCHIVED", submitted: {} },
  ]) {
    const result = confirmTaskTemplateEditReceipt(
      "task-1",
      {
        ...receipt,
        title: "新标题",
        status,
        rubric: { notes: 7, scoring: { correctness: 70 } },
      },
      submitted,
    );
    expect(result.kind).toBe("valid");
    if (result.kind !== "valid")
      throw new Error("Expected a confirmed receipt");
    expect(result.task.raw.rubric).toStrictEqual({
      notes: 7,
      scoring: { correctness: 70 },
    });
    expect(result.draft.rubricNotes).toBe("");
  }
});

test("unsubmitted rubric internal values and outer null retain the existing notes display semantics", () => {
  for (const rubric of [
    null,
    { notes: null },
    { notes: false },
    { notes: ["文字"] },
    { notes: { text: "文字" }, arbitrary: [1, null, true] },
  ]) {
    for (const submitted of [{ title: "新标题" }, {}]) {
      const result = confirmTaskTemplateEditReceipt(
        "task-1",
        { ...receipt, title: "新标题", rubric },
        submitted,
      );
      expect(result.kind).toBe("valid");
      if (result.kind !== "valid")
        throw new Error("Expected a confirmed receipt");
      expect(result.task.raw.rubric).toStrictEqual(rubric);
      expect(result.draft.rubricNotes).toBe("");
    }
  }
});

test("explicit notes replacement confirms only the exact raw notes-only receipt", () => {
  const submitted = { rubric: { notes: "新评阅文字\n保留换行" } };
  const result = confirmTaskTemplateEditReceipt(
    "task-1",
    { ...receipt, rubric: { notes: "新评阅文字\n保留换行" } },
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
        "task-1",
        { ...receipt, rubric },
        submitted,
      ).kind,
    ).toBe("invalid");
  }
});

test("explicit rubric clear requires the formal empty object", () => {
  const result = confirmTaskTemplateEditReceipt(
    "task-1",
    { ...receipt, rubric: {} },
    { rubric: {} },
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
        "task-1",
        { ...receipt, rubric },
        { rubric: {} },
      ).kind,
    ).toBe("invalid");
  }
});

test("publishing a clean draft adopts every server field as the new comparison baseline", () => {
  const reconciled = reconcileTaskTemplateEditSession(openedDraft, publishedTask);
  expect(reconciled.draft).toStrictEqual(published);
  expect(reconciled.baseline).toStrictEqual(published);
  expect(buildConditionalTaskTemplateEditRequest(reconciled)).toStrictEqual({
    kind: "unchanged",
  });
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
];
for (const { field, value } of unsavedFields) {
  test(`publishing preserves the unsaved ${field} input and synchronizes other fields`, () => {
    const saved = field === "visibility"
      ? toLearningTaskUpdateResponse({ ...publishedTask.raw, visibility: "PRIVATE" })
      : publishedTask;
    expect(
      reconcileTaskTemplateEditSession({
        ...openedDraft,
        draft: { ...openedDraft.draft, [field]: value },
      }, saved).draft,
    ).toStrictEqual({ ...published, [field]: value });
  });
}

test("publishing preserves a local description draft while adopting another page's new title", () => {
  const reconciled = reconcileTaskTemplateEditSession({
    ...openedDraft,
    draft: { ...openedDraft.draft, description: "  尚未保存第一行\n    第二行\n\n" },
  }, publishedTask);
  expect(reconciled.draft.title).toBe("发布时的远端标题");
  expect(reconciled.draft.description).toBe("  尚未保存第一行\n    第二行\n\n");
  expect(buildConditionalTaskTemplateEditRequest(reconciled)).toStrictEqual({
    kind: "changed",
    payload: {
      description: "  尚未保存第一行\n    第二行\n\n",
      expected: { description: { value: description } },
    },
  });
});

test("publishing adopts server values after restored edits and equivalent formatting", () => {
  const original = startTaskTemplateEditSession(
    toLearningTaskDetailResponse({ ...receipt, courseLabel: undefined }),
  );
  const equivalent: TaskTemplateEditDraft = {
    ...original.draft,
    title: " 原标题  ",
    knowledgeModule: "  原知识模块 ",
    courseLabel: "",
    rubricNotes: "旧评阅文字",
    aiContextText: JSON.stringify(refs, null, 4),
  };
  expect(
    reconcileTaskTemplateEditSession({ ...original, draft: equivalent }, publishedTask).draft,
  ).toStrictEqual(published);
  const edited = {
    ...baseline,
    title: "曾经修改的标题",
    description: "曾经修改的描述",
    rubricNotes: "曾经修改的评阅文字",
    aiContextText: "[]",
  };
  const restored = { ...edited, ...baseline };
  expect(
    reconcileTaskTemplateEditSession({ ...openedDraft, draft: restored }, publishedTask).draft,
  ).toStrictEqual(published);
});

test("publication keeps the original rubric and reference conditions when a local edit matches the receipt", () => {
  const local = {
    ...openedDraft.draft,
    rubricNotes: " \n发布时的评阅文字  ",
    aiContextText: JSON.stringify(latestRefs),
  };
  const reconciled = reconcileTaskTemplateEditSession({ ...openedDraft, draft: local }, publishedTask);
  expect(reconciled.draft).toStrictEqual({
    ...published,
    rubricNotes: " \n发布时的评阅文字  ",
    aiContextText: JSON.stringify(latestRefs),
  });
  expect(buildConditionalTaskTemplateEditRequest(reconciled)).toStrictEqual({
    kind: "changed",
    payload: {
      rubric: { notes: "发布时的评阅文字" },
      aiContextRefs: latestRefs,
      expected: { rubric: { value: receipt.rubric }, aiContextRefs: { value: refs } },
    },
  });
});

test("publishing preserves description whitespace changes and significant reference ordering", () => {
  const reordered = [
    refs[1],
    { ...refs[0], entryPaths: ["teacher/alternate.md", "teacher/guide.md"] },
  ];
  const local = {
    ...baseline,
    description: description + "\n",
    aiContextText: JSON.stringify(reordered, null, 4),
  };
  const reconciled = reconcileTaskTemplateEditSession({ ...openedDraft, draft: local }, publishedTask);
  expect(reconciled.draft).toStrictEqual({
    ...published,
    description: "  原文第一行\n    内部缩进\n末行\n\n\n",
    aiContextText: JSON.stringify(reordered, null, 4),
  });
  expect(buildConditionalTaskTemplateEditRequest(reconciled)).toStrictEqual({
    kind: "changed",
    payload: {
      description: "  原文第一行\n    内部缩进\n末行\n\n\n",
      aiContextRefs: reordered,
      expected: { description: { value: description }, aiContextRefs: { value: refs } },
    },
  });
});

for (const field of ["title", "description", "knowledgeModule"] as const) {
  test(`publishing preserves temporarily blank ${field} without blocking other field synchronization`, () => {
    const blank = field === "description" ? " \n\t " : "  ";
    const reconciled = reconcileTaskTemplateEditSession({
      ...openedDraft,
      draft: { ...openedDraft.draft, [field]: blank },
    }, publishedTask);
    expect(reconciled.draft).toStrictEqual({ ...published, [field]: blank });
    const request = buildConditionalTaskTemplateEditRequest(reconciled);
    expect(request.kind).toBe("invalid");
    if (request.kind === "invalid") expect(request.field).toBe(field);
  });
}

test("publishing preserves unfinished reference JSON and other invalid inputs independently", () => {
  for (const title of [baseline.title, "   "]) {
    const reconciled = reconcileTaskTemplateEditSession({
      ...openedDraft,
      draft: { ...openedDraft.draft, title, aiContextText: '[\n {"archivePath":' },
    }, publishedTask);
    expect(reconciled.draft).toStrictEqual({
      ...published,
      title: title === baseline.title ? "发布时的远端标题" : "   ",
      aiContextText: '[\n {"archivePath":',
    });
    expect(buildConditionalTaskTemplateEditRequest(reconciled)).toMatchObject({
      kind: "invalid", field: title === baseline.title ? "aiContextText" : "title",
    });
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
      "task-1",
      { ...receipt, title: "新标题", ...invalid },
      { title: "新标题" },
    );
    expect(result.kind).toBe("invalid");
    expect(result).not.toHaveProperty("draft");
    expect(result).not.toHaveProperty("task");
  }
});

test("protected conditions use saved literal values and are scoped to the fields being edited", () => {
  const opened = startTaskTemplateEditSession(
    toLearningTaskDetailResponse({ ...newlineReceipt, aiContextRefs: refs }),
  );
  const nextRefs = [refs[1], refs[0]];
  const draft = {
    ...opened.draft,
    description: "  新说明\n\n",
    rubricNotes: " ",
    aiContextText: JSON.stringify(nextRefs),
    title: "新标题",
  };
  expect(buildConditionalTaskTemplateEditRequest({ ...opened, draft })).toStrictEqual({
    kind: "changed",
    payload: {
      title: "新标题",
      description: "  新说明\n\n",
      rubric: {},
      aiContextRefs: nextRefs,
      expected: {
        description: { value: newlineReceipt.description },
        rubric: { value: newlineReceipt.rubric },
        aiContextRefs: { value: refs },
      },
    },
  });
  expect(buildConditionalTaskTemplateEditRequest({
    ...opened,
    draft: { ...opened.draft, title: draft.title },
  })).toStrictEqual({ kind: "changed", payload: { title: "新标题" } });
});

test("expected distinguishes absent references from an explicit empty array and retains normal rubric values", () => {
  for (const { rubric, aiContextRefs, expected } of [
    { rubric: undefined, aiContextRefs: undefined, expected: { rubric: {}, aiContextRefs: {} } },
    { rubric: null, aiContextRefs: undefined, expected: { rubric: { value: null }, aiContextRefs: {} } },
    { rubric: {}, aiContextRefs: [], expected: { rubric: { value: {} }, aiContextRefs: { value: [] } } },
  ]) {
    const task = toLearningTaskDetailResponse({ ...receipt, rubric, aiContextRefs });
    const opened = startTaskTemplateEditSession(task);
    expect(buildConditionalTaskTemplateEditRequest({
      ...opened,
      draft: { ...opened.draft, rubricNotes: "新评阅", aiContextText: JSON.stringify(refs) },
    })).toStrictEqual({
      kind: "changed",
      payload: { rubric: { notes: "新评阅" }, aiContextRefs: refs, expected },
    });
  }
});

test("publication, refresh and field confirmation preserve independent edit origins", () => {
  const opened = startTaskTemplateEditSession(toLearningTaskDetailResponse(newlineReceipt));
  const localDescription = "  甲的第一行\n    按原样保留\n\n";
  const localRefs = '[\n\n  {"archivePath":';
  const publishedTask = toLearningTaskDetailResponse({
    ...newlineReceipt,
    status: "PUBLISHED",
    description: "乙已保存的描述",
    title: "乙已保存的标题",
    aiContextRefs: latestRefs,
  });
  const preserved = reconcileTaskTemplateEditSession({
    ...opened,
    draft: { ...opened.draft, description: localDescription, aiContextText: localRefs },
  }, publishedTask);
  expect(preserved.draft.title).toBe("乙已保存的标题");
  expect(preserved.draft.description).toBe(localDescription);
  expect(preserved.draft.aiContextText).toBe(localRefs);
  expect(preserved.expected.aiContextRefs).toStrictEqual({ value: refs });
  expect(buildConditionalTaskTemplateEditRequest(preserved)).toMatchObject({
    kind: "invalid", field: "aiContextText",
  });

  const changed = { ...preserved, draft: { ...preserved.draft, aiContextText: JSON.stringify(refs) } };
  expect(buildConditionalTaskTemplateEditRequest(changed)).toStrictEqual({
    kind: "changed",
    payload: { description: localDescription, expected: { description: { value: newlineReceipt.description } } },
  });
  const fields = getTaskTemplateConflictFields(
    { description: changed.expected.description }, publishedTask,
  );
  expect(fields).toStrictEqual(["description"]);
  expect(buildConditionalTaskTemplateEditRequest(changed)).toMatchObject({
    payload: { expected: { description: { value: newlineReceipt.description } } },
  });
  const confirmed = confirmTaskTemplateConflict(changed, publishedTask, fields);
  const laterTask = toLearningTaskDetailResponse({ ...publishedTask.raw, description: "丙后来保存的值" });
  expect(buildConditionalTaskTemplateEditRequest(reconcileTaskTemplateEditSession(confirmed, laterTask)))
    .toStrictEqual({
      kind: "changed",
      payload: { description: localDescription, expected: { description: { value: "乙已保存的描述" } } },
    });
});

test("recovery restores equivalent JSON text exactly while the saved reference value is unchanged", () => {
  const task = toLearningTaskDetailResponse(receipt);
  const opened = startTaskTemplateEditSession(task);
  const aiContextText = `${JSON.stringify(refs, null, 6)}\n\n`;
  const draft = { ...opened.draft, aiContextText };
  const recovered = reconcileTaskTemplateEditSession({ ...opened, draft }, task);
  expect(recovered.draft.aiContextText).toBe(aiContextText);
  expect(buildConditionalTaskTemplateEditRequest(recovered)).toStrictEqual({ kind: "unchanged" });
  const changed = toLearningTaskDetailResponse({ ...receipt, aiContextRefs: latestRefs });
  expect(reconcileTaskTemplateEditSession(recovered, changed).draft.aiContextText)
    .toBe(JSON.stringify(latestRefs, null, 2));
});

test("conflict review detects a hidden rubric member and ordered references", () => {
  const task = toLearningTaskDetailResponse(receipt);
  const opened = startTaskTemplateEditSession(task);
  const latest = toLearningTaskDetailResponse({
    ...receipt,
    rubric: { ...receipt.rubric, scoring: { correctness: 80 } },
    aiContextRefs: [refs[1], refs[0]],
  });
  expect(getTaskTemplateConflictFields(opened.expected, latest)).toStrictEqual([
    "rubric", "aiContextRefs",
  ]);
  expect(getTaskTemplateConflictFields({ description: opened.expected.description }, latest))
    .toStrictEqual(["description"]);
});

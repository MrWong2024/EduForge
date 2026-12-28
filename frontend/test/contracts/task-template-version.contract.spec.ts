import { expect, test } from "@playwright/test";
import { BrowserFetchJsonError, createPageFetch, type PageAccountScope } from "../../lib/api/browser-client";
import { PAGE_ACCOUNT_HEADER, PAGE_ACCOUNT_MISMATCH_CODE } from "../../lib/api/page-account";
import { toLearningTaskDetailResponse } from "../../lib/api/types-teacher";
import {
  buildTaskTemplateEditRequest,
  confirmTaskTemplateEditReceipt,
  isCurrentTaskTemplate,
  observeTaskTemplate,
  resolveTaskTemplateReviewRead,
  resolveTaskTemplateViewer,
  startTaskTemplateEditSession,
  taskTemplateWriteProblem,
  writeTaskTemplate,
  type TaskTemplateAction,
  type TaskTemplateWrite,
} from "../../lib/learning-tasks/template-edit";

const owner = "65cc0011bb22cc33dd44ee51";
const id = "65cc0011bb22cc33dd44ee53";
const other = "65cc0011bb22cc33dd44ee54";
const raw = {
  id,
  createdBy: owner,
  version: 5,
  status: "DRAFT",
  title: "原题",
  knowledgeModule: "排序",
  description: "排序说明",
  visibility: "PRIVATE",
  createdAt: "2026-11-28T02:50:05.000Z",
  updatedAt: "2026-11-29T02:50:05.100Z",
};
const draft = toLearningTaskDetailResponse(raw);
const published = toLearningTaskDetailResponse({ ...raw, status: "PUBLISHED" });
const edited = { ...raw, version: 6, title: "新题" };
const patch = { expectedVersion: 5, title: "新题" };
const cases = [
  { source: draft, write: patch, receipt: edited },
  { source: draft, write: "publish", receipt: { ...raw, version: 6, status: "PUBLISHED" } },
  { source: published, write: "archive", receipt: { ...raw, version: 6, status: "ARCHIVED" } },
] as const;
const scope: PageAccountScope = {
  expectedUserId: owner,
  capture: () => () => true,
  capturePage: () => () => true,
  canWrite: () => true,
  onMismatch: () => { throw new Error("unexpected account change"); },
  onUnconfirmedSuccess: () => { throw new Error("unexpected suspension"); },
};
const detailPath = "/api/proxy/learning-tasks/tasks/" + id;
const probePath = "/api/proxy/users/me";
const me = { id: owner, roles: ["teacher"] };

test("template viewer keeps a confirmed teacher distinct from a temporary identity failure or denial", () => {
  const read = (value: unknown) => resolveTaskTemplateViewer({ status: "fulfilled", value });
  expect(read({ ...me, id: owner.toUpperCase() })).toEqual({ mode: "ready", viewerId: owner });
  expect(read({ ...me, id: other })).toEqual({ mode: "ready", viewerId: other });
  expect(read({ ...me, roles: ["student"] })).toMatchObject({ mode: "denied", status: 403 });
  expect(read({ ...me, id: "invalid" }).mode).toBe("unavailable");
  expect(read({ id: owner }).mode).toBe("unavailable");
  for (const status of [401, 403, 503]) {
    expect(resolveTaskTemplateViewer({ status: "rejected", reason: { status } })).toMatchObject({
      mode: status === 503 ? "unavailable" : "denied", status,
    });
  }
});

test("template writes send one page-bound operation and confirm exact status before accepting the receipt", async () => {
  const original = globalThis.fetch;
  const client = createPageFetch(scope);
  try {
    for (const { source, write, receipt } of cases) {
      const lifecycle = typeof write === "string";
      const sent: unknown[] = [];
      let status = lifecycle ? 201 : 200;
      globalThis.fetch = async (path, init) => {
        const headers = new Headers(init?.headers);
        if (path === probePath) {
          sent.push(path);
          return Response.json(me);
        }
        sent.push({
          path, method: init?.method, account: headers.get(PAGE_ACCOUNT_HEADER),
          type: headers.get("content-type"), body: JSON.parse(String(init?.body)),
        });
        return Response.json(receipt, { status });
      };
      await expect(writeTaskTemplate(client, source, write)).resolves.toMatchObject({
        id, createdById: owner, version: 6, status: receipt.status,
      });
      const expected = [
        {
          path: lifecycle ? detailPath + "/" + write : detailPath,
          method: lifecycle ? "POST" : "PATCH",
          account: owner, type: "application/json",
          body: lifecycle ? { expectedVersion: 5 } : { expectedVersion: 5, title: "新题" },
        },
        probePath,
      ];
      expect(sent).toStrictEqual(expected);
      status = lifecycle ? 200 : 201;
      await expect(writeTaskTemplate(client, source, write)).rejects.toThrow();
      expect(sent).toStrictEqual([...expected, ...expected]);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("save, publish and archive confirm the target, author, transition and exact successor version", () => {
  for (const { source, write, receipt } of cases) {
    expect(confirmTaskTemplateEditReceipt(source, {
      ...receipt, id: id.toUpperCase(), createdBy: owner.toUpperCase(),
    }, write).kind).toBe("valid");
    for (const invalid of [
      { id: other }, { createdBy: other }, { id: "bad" }, { createdBy: null },
      { version: undefined }, { version: 4 }, { version: 5 }, { version: 7 }, { version: "6" },
      { status: receipt.status === "PUBLISHED" ? "ARCHIVED" : "PUBLISHED" },
    ]) {
      const result = confirmTaskTemplateEditReceipt(source, { ...receipt, ...invalid }, write);
      expect(result.kind).toBe("invalid");
      expect(result).not.toHaveProperty("task");
      expect(result).not.toHaveProperty("draft");
    }
  }
  for (const change of [{ title: "新题" }, { knowledgeModule: "递归" }, { visibility: "SHARED" }] as const) {
    const write = { expectedVersion: 5, ...change };
    const unchanged = { ...raw, version: 6 };
    expect(confirmTaskTemplateEditReceipt(draft, { ...unchanged, ...change }, write).kind).toBe("valid");
    expect(confirmTaskTemplateEditReceipt(draft, unchanged, write).kind).toBe("invalid");
  }
});

const stateMessages = {
  save: "Archived tasks cannot be updated",
  publish: "Archived task templates cannot be published",
  archive: "Only published task templates can be archived",
};
const conflict = { code: "RECORD_VERSION_CONFLICT", message: "记录版本不一致，请核对最新内容后再操作。" };

test("only exact root code and status confirm version conflict, state restrictions are operation-specific", () => {
  for (const action of ["save", "publish", "archive"] as const) {
    const problem = (status: number, body: unknown) =>
      taskTemplateWriteProblem(action, new BrowserFetchJsonError(status, body));
    expect(problem(409, conflict)).toMatchObject({ kind: "conflict", message: conflict.message });
    expect(problem(409, { code: PAGE_ACCOUNT_MISMATCH_CODE }).kind).toBe("account");
    for (const body of [
      {}, { message: conflict.message }, { code: "TASK_TEMPLATE_CONTENT_CONFLICT" },
      { code: "RECORD_VERSION_CONFLICT " }, { data: conflict }, [conflict],
    ]) expect(problem(409, body).kind).toBe("rejected");
    const message = stateMessages[action];
    expect(problem(400, { message }).kind).toBe("state");
    expect(problem(409, { message }).kind).toBe("rejected");
    for (const body of [
      conflict, { data: { message } }, { message: message + " " },
      { message: stateMessages[action === "save" ? "publish" : "save"] },
      { message: "invalid archive path" },
    ]) expect(problem(400, body).kind).toBe("rejected");
    for (const status of [401, 403, 404]) expect(problem(status, conflict).kind).toBe("denied");
    expect(problem(503, conflict).kind).toBe("unknown");
    expect(taskTemplateWriteProblem(action, new TypeError("fetch failed")).kind).toBe("unknown");
  }
});

test("stale writers keep the original version across content and lifecycle races without replay", async () => {
  const original = globalThis.fetch;
  const client = createPageFetch(scope);
  const sent: unknown[] = [];
  let response: Response;
  globalThis.fetch = async (path, init) => {
    if (path === probePath) return Response.json(me);
    sent.push(JSON.parse(String(init?.body)));
    return response;
  };
  // Each fixture supplies the public outcome independently, without implementing API conflict detection here.
  const stale = async (
    source: typeof draft,
    write: TaskTemplateWrite,
    after: typeof draft,
  ) => {
    const action: TaskTemplateAction = typeof write === "string" ? write : "save";
    const archived = after.status === "ARCHIVED";
    response = archived
      ? Response.json({ message: stateMessages[action] }, { status: 400 })
      : Response.json(conflict, { status: 409 });
    sent.length = 0;
    const result = await writeTaskTemplate(client, source, write)
      .then(() => null, error => taskTemplateWriteProblem(action, error));
    expect(result?.kind).toBe(archived ? "state" : "conflict");
    expect(sent).toStrictEqual([typeof write === "string" ? { expectedVersion: 5 } : write]);
    expect(isCurrentTaskTemplate(after, source)).toBe(false);
  };
  try {
    for (const source of [draft, published]) {
      const saved = toLearningTaskDetailResponse({ ...edited, status: source.status });
      for (const fields of [{ title: "另一标题" }, { description: "另一说明" }, { title: "新题" }]) {
        const session = startTaskTemplateEditSession(source);
        session.draft = { ...session.draft, ...fields };
        const request = buildTaskTemplateEditRequest(source, session.draft);
        expect(request).toStrictEqual({ kind: "changed", payload: { expectedVersion: 5, ...fields } });
        if (request.kind !== "changed") throw new Error("Missing net change");
        await stale(source, request.payload, saved);
        expect(observeTaskTemplate(session, saved)).toEqual({ kind: "review", latest: saved });
        expect(session.baseline).toBe(source);
      }
      await stale(source, source === draft ? "publish" : "archive", saved);
    }
    const restored = toLearningTaskDetailResponse({ ...raw, version: 7 });
    await stale(draft, patch, restored);
    const publication = toLearningTaskDetailResponse({ ...raw, version: 6, status: "PUBLISHED" });
    await stale(draft, "publish", publication);
    await stale(draft, patch, publication);
    const archived = toLearningTaskDetailResponse({ ...raw, version: 7, status: "ARCHIVED" });
    await stale(published, patch, archived);
    await stale(draft, "publish", archived);
    await stale(published, "archive", archived);
  } finally {
    globalThis.fetch = original;
  }
});

test("a late read cannot replace the save receipt or a new draft, nor undo publication or archival", async () => {
  const late = Promise.withResolvers<typeof draft>();
  const result = confirmTaskTemplateEditReceipt(draft, edited, patch);
  if (result.kind !== "valid") throw new Error("Missing confirmed save");
  const session = startTaskTemplateEditSession(result.task);
  session.draft.description = "下一笔编辑";
  late.resolve(draft);
  expect(observeTaskTemplate(session, await late.promise)).toEqual({ kind: "keep" });
  expect(buildTaskTemplateEditRequest(session.baseline, session.draft))
    .toEqual({ kind: "changed", payload: { expectedVersion: 6, description: "下一笔编辑" } });
  const publication = toLearningTaskDetailResponse({ ...edited, version: 7, status: "PUBLISHED" });
  const archived = toLearningTaskDetailResponse({ ...edited, version: 8, status: "ARCHIVED" });
  expect(observeTaskTemplate(session, publication)).toEqual({ kind: "review", latest: publication });
  expect(observeTaskTemplate(session, archived)).toEqual({ kind: "review", latest: archived });
  expect(observeTaskTemplate(startTaskTemplateEditSession(publication), archived))
    .toEqual({ kind: "adopt", session: startTaskTemplateEditSession(archived) });
  expect(isCurrentTaskTemplate(archived, publication)).toBe(false);
  expect(isCurrentTaskTemplate(publication, result.task)).toBe(false);
  for (const invalid of [{ id: other }, { createdBy: other }, { status: "DRAFT" }]) {
    expect(isCurrentTaskTemplate(publication, toLearningTaskDetailResponse({
      ...publication.raw, version: 8, ...invalid,
    }))).toBe(false);
  }
});

test("a failed review leaves the original draft intact, re-edit starts from the complete latest record", () => {
  const session = startTaskTemplateEditSession(draft);
  session.draft.description = "  本地正文\n\n";
  session.draft.rubricNotes = " 老师建议 ";
  session.draft.aiContextText = "[{";
  const original = structuredClone(session);
  const generation = Symbol();
  const view = { generation, taskId: id, viewerId: owner };
  const identity = { status: "fulfilled", value: me } as const;
  const review = (detail: PromiseSettledResult<unknown>) =>
    resolveTaskTemplateReviewRead(view, generation, detail, identity);
  expect(review({ status: "rejected", reason: { status: 503 } })?.mode).toBe("unavailable");
  const latest = review({ status: "fulfilled", value: {
    ...edited, version: 7, aiContextRefs: [{ archivePath: "ref/book.zip", entryPaths: ["guide.md"] }],
  } });
  if (latest?.mode !== "ready") throw new Error("Expected a successful lookup");
  expect(observeTaskTemplate(session, latest.task)).toStrictEqual({ kind: "review", latest: latest.task });
  expect(isCurrentTaskTemplate(latest.task, toLearningTaskDetailResponse(edited))).toBe(false);
  const reopened = startTaskTemplateEditSession(latest.task);
  expect(reopened.draft).toMatchObject({ title: "新题", description: "排序说明", rubricNotes: "" });
  expect(reopened.draft.aiContextText).toContain("guide.md");
  expect(buildTaskTemplateEditRequest(latest.task, reopened.draft)).toEqual({ kind: "unchanged" });
  expect(buildTaskTemplateEditRequest(latest.task, { ...reopened.draft, title: "核对后重写" }))
    .toStrictEqual({ kind: "changed", payload: { expectedVersion: 7, title: "核对后重写" } });
  expect(session).toStrictEqual(original);
});

test("a wrong account, unconfirmed identity, late response or malformed success cannot accept a save", async () => {
  const original = globalThis.fetch;
  let probe: Response;
  let result: unknown = edited;
  let mismatch = 0;
  let current = true;
  let leave = false;
  let writes = 0;
  const suspended: boolean[] = [];
  const client = createPageFetch({
    ...scope,
    capturePage: () => () => current,
    onMismatch: () => { mismatch++; },
    onUnconfirmedSuccess: (valid) => { suspended.push(valid === true); },
  });
  globalThis.fetch = async (path) => {
    if (path === probePath) {
      if (leave) current = false;
      return probe;
    }
    writes++;
    return Response.json(result);
  };
  const save = () => writeTaskTemplate(client, draft, patch, raw =>
    confirmTaskTemplateEditReceipt(draft, raw, patch).kind === "valid" ? () => {} : undefined);
  try {
    probe = Response.json({ ...me, id: other });
    await expect(save()).rejects.toMatchObject({ status: 409, data: { code: PAGE_ACCOUNT_MISMATCH_CODE } });
    expect(mismatch).toBe(1);
    probe = new Response(null, { status: 503 });
    await expect(save()).rejects.toThrow();
    result = { ...edited, version: 5 };
    probe = new Response(null, { status: 503 });
    await expect(save()).rejects.toThrow();
    expect(suspended).toEqual([true, false]);
    probe = Response.json(me);
    await expect(save()).rejects.toThrow();
    result = edited;
    probe = Response.json(me);
    leave = true;
    await expect(save()).rejects.toThrow();
    expect(writes).toBe(5);
  } finally {
    globalThis.fetch = original;
  }
});

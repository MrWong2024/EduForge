import { expect, test } from "@playwright/test";
import {
  BrowserFetchJsonError, createPageFetch, createPageWriteBoundary, type PageAccountScope,
} from "../../lib/api/browser-client";
import {
  PAGE_ACCOUNT_HEADER, PAGE_ACCOUNT_MISMATCH_MESSAGE, PAGE_ACCOUNT_UNAVAILABLE_MESSAGE,
  PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE,
} from "../../lib/api/page-account";
import { toClassroomTaskSummary, type ClassroomTaskStatus } from "../../lib/api/types-teacher";
import {
  canApplyTaskOperation, classifyTaskFailure, mergeTaskRecords, readClassroomTaskForReview,
  writeClassroomTask, type TaskOperation,
} from "../../lib/classroom-task-version";
import { toClassroomTaskSettingsBaseline } from "../../lib/classroom-task-settings";

const teacher = "a".repeat(24);
const id = "b".repeat(24);
const classroomId = "c".repeat(24);
const taskId = "d".repeat(24);
const other = "e".repeat(24);
const timestamp = "2026-06-15T12:00:00.000Z";
const dueAt = "2031-01-14T01:02:33.456Z";
const resource = `/api/proxy/classrooms/${classroomId}/tasks/${id}`;
const base = {
  id, classroomId, taskId, createdBy: teacher, version: 4, status: "ACTIVE", settings: { allowLate: true },
  dueAt, publishedAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
  taskPublisher: { id: other },
  task: { title: "相同标题", description: " 冻结内容 ", status: "ARCHIVED", knowledgeModule: "栈" },
};
const task = toClassroomTaskSummary(base);
const draft = { ...toClassroomTaskSettingsBaseline(task), allowLate: false };
const edit: TaskOperation = { task, action: "SETTINGS", draft };
const saved = { ...base, settings: { allowLate: false }, version: 5 };
const deleted = { ok: true, id: id.toUpperCase(), version: 4 };
const scope: PageAccountScope = {
  expectedUserId: teacher,
  canWrite: () => true,
  capture: () => () => true,
  capturePage: () => () => true,
  onMismatch: () => { throw new Error("Unexpected mismatch"); },
  onUnconfirmedSuccess: () => { throw new Error("Unexpected suspension"); },
};
const client = createPageFetch(scope);
const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });

function respond(data: unknown, status = 200) {
  const requests: unknown[] = [];
  globalThis.fetch = async (url, init) => {
    const header = new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER);
    if (url === "/api/proxy/users/me") {
      expect(header).toBeNull();
      return Response.json({ id: teacher, roles: ["teacher"] });
    }
    requests.push({ url, header, method: init?.method, body: init?.body && JSON.parse(String(init.body)) });
    return Response.json(data, { status });
  };
  return requests;
}

function write(operation: TaskOperation, current = operation.task) {
  return writeClassroomTask(client, operation, current, () => undefined);
}

test("settings use only instance version and net changes, preserve omitted late option and exact instant", async () => {
  const calls = respond({ ...saved, dueAt: "2031-01-14T09:02:33.456+08:00" });
  await expect(write(edit)).resolves.toMatchObject({ version: 5, allowLate: false, status: "ACTIVE" });
  expect(calls).toEqual([{ url: resource, header: teacher, method: "PATCH", body: { expectedVersion: 4, allowLate: false } }]);
  const omitted = toClassroomTaskSummary({ ...base, version: 0, settings: {} });
  const clear = respond({ ...base, settings: {}, dueAt: undefined, version: 1 });
  await expect(write({ task: omitted, action: "SETTINGS", draft: { dueAtLocal: "", allowLate: true } }))
    .resolves.toMatchObject({ version: 1, dueAt: undefined, allowLate: undefined });
  expect(clear).toEqual([{ url: resource, header: teacher, method: "PATCH", body: { expectedVersion: 0, dueAt: null } }]);
  for (const input of [toClassroomTaskSettingsBaseline(task), { ...draft, dueAtLocal: "invalid" }]) {
    await expect(write({ task, action: "SETTINGS", draft: input })).rejects.toThrow();
  }
  expect(clear).toHaveLength(1);
});

test("status requests bind source, target and original version, deletion uses exactly one canonical query", async () => {
  const states: ClassroomTaskStatus[] = ["ACTIVE", "CLOSED", "RECALLED"];
  for (const status of states) {
    const original = toClassroomTaskSummary({ ...base, status });
    for (const action of states) {
      const calls = respond({ ...base, status: action, version: 5 });
      if (status === "RECALLED" || status === action) {
        await expect(write({ task: original, action })).rejects.toThrow();
        expect(calls).toEqual([]);
      } else {
        await expect(write({ task: original, action })).resolves.toMatchObject({ status: action, version: 5 });
        expect(calls).toEqual([{ url: resource + "/status", method: "PATCH", header: teacher, body: { expectedVersion: 4, status: action } }]);
      }
    }
    const calls = respond(deleted);
    await expect(write({ task: original, action: "DELETE" })).resolves.toBeNull();
    expect(calls).toEqual([{ url: resource + "?expectedVersion=4", method: "DELETE", header: teacher, body: undefined }]);
  }
});

test("wrong status, malformed receipts, unrelated records and inconsistent next facts cannot complete a write", async () => {
  for (const operation of [edit, { task, action: "CLOSED" } satisfies TaskOperation]) {
    const valid = operation.action === "SETTINGS" ? saved : { ...base, status: "CLOSED", version: 5 };
    respond({ ...valid, id: id.toUpperCase(), taskId: taskId.toUpperCase(), classroomId: classroomId.toUpperCase() });
    await expect(write(operation)).resolves.toMatchObject({ version: 5 });
    for (const change of [
      { id: other }, { taskId: other }, { classroomId: other }, { createdBy: other },
      { version: 4 }, { version: 6 }, { version: undefined }, { status: "RECALLED" },
      { dueAt: "2031-01-14T01:02:33.457Z" }, { settings: { allowLate: !valid.settings.allowLate } },
      { publishedAt: undefined }, { task: undefined }, { settings: undefined },
    ]) {
      const sent = respond({ ...valid, ...change });
      await expect(write(operation)).rejects.toThrow();
      expect(sent).toHaveLength(1);
    }
    respond(valid, 201);
    await expect(write(operation)).rejects.toThrow("Unexpected response status");
  }
  for (const invalid of [{ ok: true }, { ...deleted, id: other }, { ...deleted, version: 5 },
    { ...deleted, version: "4" }, { ...deleted, version: undefined }, { ...deleted, ok: false }]) {
    respond(invalid);
    await expect(write({ task, action: "DELETE" })).rejects.toThrow("deletion response");
  }
  respond(deleted, 201);
  await expect(write({ task, action: "DELETE" })).rejects.toThrow("Unexpected response status");
});

test("exact errors distinguish stale versions, nonempty instances, identity, denial and uncertain writes", async () => {
  for (const [status, data, expected] of [
    [409, { code: "RECORD_VERSION_CONFLICT" }, "version"], [409, { code: "CLASSROOM_TASK_NOT_EMPTY" }, "notEmpty"],
    [409, { code: "PAGE_ACCOUNT_MISMATCH" }, "account"], [409, { code: "CLASSROOM_TASK_NOT_EMPTY " }, "rejected"],
    [409, { error: { code: "RECORD_VERSION_CONFLICT" } }, "rejected"], [409, {}, "rejected"],
    [400, { code: "RECORD_VERSION_CONFLICT" }, "invalid"], [401, {}, "denied"], [403, {}, "denied"],
    [404, {}, "unavailable"], [408, {}, "unknown"], [503, { code: "CLASSROOM_TASK_NOT_EMPTY" }, "unknown"],
  ] as const) {
    const requests = respond(data, status);
    let mismatch = false;
    const request = createPageFetch({ ...scope, onMismatch: () => { mismatch = true; } });
    const result = await writeClassroomTask(request, { task, action: "DELETE" }, task, () => undefined)
      .catch((error: unknown) => classifyTaskFailure(error, "DELETE"));
    expect(result).toBe(expected);
    expect(mismatch).toBe(expected === "account");
    expect(requests).toHaveLength(1);
  }
  expect(classifyTaskFailure(new BrowserFetchJsonError(409, { code: "CLASSROOM_TASK_NOT_EMPTY" }), "CLOSED")).toBe("rejected");
});

test("observed new versions invalidate the entire draft or confirmation, including same values and reversions", async () => {
  const changed = [
    saved, { ...base, version: 5, dueAt: timestamp }, { ...base, version: 6 },
    { ...base, version: 5, status: "CLOSED" }, { ...base, version: 5, status: "RECALLED" },
    { ...base, id: other, version: 0 },
  ];
  const operations: TaskOperation[] = [edit, { task, action: "CLOSED" }, { task, action: "RECALLED" }, { task, action: "DELETE" }];
  const requests = respond(saved);
  for (const operation of operations) {
    for (const latest of changed) {
      await expect(write(operation, toClassroomTaskSummary(latest))).rejects.toThrow();
    }
  }
  expect(requests).toEqual([]);
  expect(draft.allowLate).toBe(false);
  expect(edit.task.version).toBe(4);
});

test("unseen races send the starting version once and preserve the server's precedence", async () => {
  const closed = { ...base, version: 5, status: "CLOSED" };
  const recalled = { ...base, version: 5, status: "RECALLED" };
  for (const [operation, remote, status] of [
    [edit, saved, 409], [edit, { ...base, version: 5, dueAt: timestamp }, 409],
    [edit, { ...base, version: 6 }, 409], [edit, closed, 409], [edit, recalled, 400],
    [{ task, action: "CLOSED" }, saved, 409], [{ task, action: "CLOSED" }, recalled, 400],
    [{ task, action: "RECALLED" }, saved, 409], [{ task, action: "DELETE" }, saved, 409],
    [edit, null, 404], [{ task, action: "DELETE" }, null, 404],
  ] as const) {
    const request = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = async (url, init) => {
      if (init?.method) {
        calls.push(init.method === "DELETE" ? String(url).split("?")[1] : String(init.body));
        return request.promise;
      }
      if (url === "/api/proxy/users/me") return Response.json({ id: teacher, roles: ["teacher"] });
      return Response.json(remote ?? {}, { status: remote ? 200 : 404 });
    };
    const pending = write(operation);
    expect(calls).toHaveLength(1);
    if (operation.action === "DELETE") expect(calls[0]).toBe("expectedVersion=4");
    else expect(JSON.parse(calls[0]).expectedVersion).toBe(4);
    request.resolve(Response.json(status === 409 ? { code: "RECORD_VERSION_CONFLICT" } : {}, { status }));
    await expect(pending).rejects.toMatchObject({ status });
    const check = readClassroomTaskForReview(client, task);
    if (remote) await expect(check).resolves.toMatchObject({ version: remote.version, status: remote.status });
    else await expect(check).rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(1);
  }
});

test("an older list, late receipt or delayed detail cannot roll back a newer record or resurrect a deletion", async () => {
  const late = Promise.withResolvers<Response>();
  const arrival = Promise.withResolvers<Response>();
  globalThis.fetch = async (url, init) => {
    if (url === "/api/proxy/users/me") return Response.json({ id: teacher, roles: ["teacher"] });
    return init?.method ? late.promise : arrival.promise;
  };
  const pending = write(edit);
  const otherTask = toClassroomTaskSummary({ ...base, id: other, taskId: teacher, version: 0 });
  let records = mergeTaskRecords(new Map(), [task, otherTask]);
  const next = toClassroomTaskSummary({ ...saved, version: 6, status: "CLOSED" });
  records = mergeTaskRecords(records, [next]);
  late.resolve(Response.json(saved));
  const receipt = await pending;
  if (!receipt) throw new Error("missing settings receipt");
  records = mergeTaskRecords(records, [receipt]);
  expect(records.get(id)).toEqual(next);
  expect(canApplyTaskOperation({ task: otherTask, action: "DELETE" }, otherTask)).toBe(true);
  const check = readClassroomTaskForReview(client, next);
  arrival.resolve(Response.json(saved));
  await expect(check).rejects.toThrow();
  records.set(id, null);
  records = mergeTaskRecords(records, [task, toClassroomTaskSummary({ ...base, id: "f".repeat(24), version: 0 })]);
  expect(records.get(id)).toBeNull();
  expect(records.get("f".repeat(24))?.version).toBe(0);
  expect(records.get(other)).toEqual(otherTask);
});

test("losing the response never confirms the write, even when a later verified GET matches or returns 404", async () => {
  for (const operation of [edit, { task, action: "DELETE" } satisfies TaskOperation]) {
    let writes = 0;
    let reads = 0;
    globalThis.fetch = async (url, init) => {
      if (url === "/api/proxy/users/me") return Response.json({ id: teacher, roles: ["teacher"] });
      if (init?.method) {
        writes++;
        throw new TypeError("connection closed");
      }
      if (++reads === 1) return new Response(null, { status: 503 });
      return operation.action === "DELETE" ? new Response(null, { status: 404 }) : Response.json(saved);
    };
    const outcome = await write(operation).catch((error: unknown) => classifyTaskFailure(error, operation.action));
    await expect(readClassroomTaskForReview(client, task)).rejects.toMatchObject({ status: 503 });
    const check = readClassroomTaskForReview(client, task);
    if (operation.action === "DELETE") await expect(check).rejects.toMatchObject({ status: 404 });
    else await expect(check).resolves.toMatchObject({ version: 5, allowLate: false });
    expect([outcome, reads, writes]).toEqual(["unknown", 2, 1]);
  }
});

test("layout pause during the write probe requires a verified, retryable classroom detail and a live release", async () => {
  const started = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<Response>();
  const releases: Array<() => boolean> = [];
  let ready = true;
  let attempts = 0;
  const bind = createPageWriteBoundary(() => {});
  const boundary = bind({ ...scope, canWrite: () => ready }, scope.capturePage);
  const page = createPageFetch(boundary);
  const headers: (string | null)[] = [];
  globalThis.fetch = async (url, init) => {
    headers.push(new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER));
    if (init?.method) return Response.json(saved);
    if (url === "/api/proxy/users/me") {
      started.resolve();
      return attempts ? Response.json({ id: teacher, roles: ["teacher"] }) : probe.promise;
    }
    return ++attempts === 1 ? new Response(null, { status: 503 }) : Response.json(saved);
  };
  const pending = writeClassroomTask(page, edit, task, () => (resume) => { releases.push(resume); });
  await started.promise;
  ready = false;
  probe.resolve(Response.json({ id: teacher, roles: ["teacher"] }));
  await expect(pending).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
  expect(releases).toHaveLength(1);
  expect(releases[0]()).toBe(false);
  ready = true;
  await expect(readClassroomTaskForReview(page, task)).rejects.toMatchObject({ status: 503 });
  expect(boundary.canWrite()).toBe(false);
  await expect(readClassroomTaskForReview(page, task)).resolves.toMatchObject({ version: 5 });
  expect(releases[0]()).toBe(true);
  expect(releases[0]()).toBe(false);
  expect(headers).toEqual([teacher, null, null, null, null, null]);
});

const second = {
  ...base, id: "1".repeat(24), taskId: "2".repeat(24), version: 12, dueAt: undefined, settings: { allowLate: false },
};
const secondResource = `/api/proxy/classrooms/${classroomId}/tasks/${second.id}`;
const secondSaved = { ...second, version: 13, settings: { allowLate: true } };
const firstPatch = [resource, "PATCH", teacher, { expectedVersion: 4, allowLate: false }];
const secondPatch = [secondResource, "PATCH", teacher, { expectedVersion: 12, allowLate: true }];
const probeRequest = ["/api/proxy/users/me", "GET", null, undefined];
const verified = () => Response.json({ id: teacher, roles: ["teacher"] });
const unavailable = () => new Response(null, { status: 503 });

function recordRequests(...replies: Array<Response | Promise<Response>>) {
  const calls: unknown[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push([url, init?.method ?? "GET", new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER),
      init?.body && JSON.parse(String(init.body))]);
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected request");
    return reply;
  };
  return calls;
}

function classroomRows(account = scope) {
  const parent = createPageWriteBoundary(() => { throw new Error("Unexpected page suspension"); })(account, account.capturePage);
  function row(operation: TaskOperation) {
    const releases: Array<() => boolean> = [];
    const registrations: Array<boolean | null> = [];
    const boundary = createPageWriteBoundary((entry) => registrations.push(entry?.recoverable ?? null))(
      parent, account.capturePage,
    );
    const request = createPageFetch(boundary);
    return {
      releases, registrations, canWrite: boundary.canWrite,
      send: (next = operation) => writeClassroomTask(request, next, next.task, () => (resume) => releases.push(resume)),
      read: () => readClassroomTaskForReview(request, operation.task),
    };
  }
  return {
    a: row(edit),
    b: row({ action: "SETTINGS", task: toClassroomTaskSummary(second), draft: { dueAtLocal: "", allowLate: true } }),
  };
}

test("one pending instance and a failed check do not block another instance's save, check or close", async () => {
  const { a, b } = classroomRows();
  const calls = recordRequests(
    Response.json(saved), unavailable(),
    Response.json(secondSaved), verified(),
    unavailable(), verified(),
    Response.json({ ...second, version: 13, settings: { allowLate: true } }), verified(),
    Response.json({ ...secondSaved, status: "CLOSED", version: 14 }), verified(),
    Response.json({ ...base, version: 5, settings: { allowLate: false } }), verified(),
    Response.json({ ...saved, status: "CLOSED", version: 6 }), verified(),
  );
  await expect(a.send()).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
  await expect(a.send()).rejects.toThrow(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
  expect(calls).toEqual([firstPatch, probeRequest]);
  expect([a.canWrite(), b.canWrite()]).toEqual([false, true]);
  await expect(b.send()).resolves.toMatchObject({ classroomTaskId: second.id, version: 13, allowLate: true });
  await expect(a.read()).rejects.toMatchObject({ status: 503 });
  const checkedB = await b.read();
  expect(checkedB).toMatchObject({ classroomTaskId: second.id, version: 13, allowLate: true });
  await expect(b.send({ action: "CLOSED", task: checkedB })).resolves.toMatchObject({ version: 14, status: "CLOSED" });
  expect(a.canWrite()).toBe(false);
  expect(b.registrations).toEqual([]);
  const checkedA = await a.read();
  expect(checkedA).toMatchObject({ classroomTaskId: id, version: 5, allowLate: false });
  expect(a.canWrite()).toBe(false);
  expect(a.releases[0]()).toBe(true);
  await expect(a.send({ action: "CLOSED", task: checkedA })).resolves.toMatchObject({ version: 6, status: "CLOSED" });
  expect(a.registrations).toEqual([true, null]);
  expect(calls).toEqual([
    firstPatch, probeRequest, secondPatch, probeRequest,
    [resource, "GET", null, undefined], probeRequest, [secondResource, "GET", null, undefined], probeRequest,
    [secondResource + "/status", "PATCH", teacher, { expectedVersion: 13, status: "CLOSED" }], probeRequest,
    [resource, "GET", null, undefined], probeRequest,
    [resource + "/status", "PATCH", teacher, { expectedVersion: 5, status: "CLOSED" }], probeRequest,
  ]);
});

for (const first of ["A", "B"]) {
  test(`both instances dispatch and only A needs recovery when ${first} finishes first`, async () => {
    const { a, b } = classroomRows();
    const receiptA = Promise.withResolvers<Response>();
    const receiptB = Promise.withResolvers<Response>();
    const calls = recordRequests(receiptA.promise, receiptB.promise,
      first === "A" ? unavailable() : verified(), first === "A" ? verified() : unavailable());
    const pendingA = a.send();
    const pendingB = b.send();
    expect(calls).toEqual([firstPatch, secondPatch]);
    for (const row of first === "A" ? [a, b] : [b, a]) {
      if (row === a) {
        receiptA.resolve(Response.json(saved));
        await expect(pendingA).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
        expect(a.registrations).toEqual([true]);
      } else {
        receiptB.resolve(Response.json(secondSaved));
        await expect(pendingB).resolves.toMatchObject({ classroomTaskId: second.id, version: 13, allowLate: true });
      }
      expect(b.canWrite()).toBe(true);
      expect(b.registrations).toEqual([]);
    }
    expect(calls).toEqual([firstPatch, secondPatch, probeRequest, probeRequest]);
    expect(a.canWrite()).toBe(false);
  });
}

test("both local recoveries require parent permission and each releases only its own instance", async () => {
  let ready = false;
  const { a, b } = classroomRows({ ...scope, canWrite: () => ready });
  const receiptA = Promise.withResolvers<Response>();
  const receiptB = Promise.withResolvers<Response>();
  const calls = recordRequests(
    receiptA.promise, receiptB.promise, unavailable(), unavailable(),
    Response.json({ ...base, version: 5, settings: { allowLate: false } }), verified(),
    Response.json({ ...second, version: 13, settings: { allowLate: true } }), verified(),
  );
  await expect(a.send()).rejects.toThrow(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
  await expect(b.send()).rejects.toThrow(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
  expect([calls, a.registrations, b.registrations]).toEqual([[], [], []]);
  ready = true;
  const pendingA = a.send();
  const pendingB = b.send();
  expect(calls).toEqual([firstPatch, secondPatch]);
  receiptA.resolve(Response.json(saved));
  await expect(pendingA).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
  receiptB.resolve(Response.json(secondSaved));
  await expect(pendingB).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
  expect([a.registrations, b.registrations]).toEqual([[true], [true]]);
  ready = false;
  expect([a.releases[0](), b.releases[0]()]).toEqual([false, false]);
  ready = true;
  await expect(a.read()).resolves.toMatchObject({ classroomTaskId: id, version: 5, allowLate: false });
  expect(a.releases[0]()).toBe(true);
  expect(a.releases[0]()).toBe(false);
  expect([a.canWrite(), b.canWrite()]).toEqual([true, false]);
  await expect(b.read()).resolves.toMatchObject({ classroomTaskId: second.id, version: 13, allowLate: true });
  expect(b.releases[0]()).toBe(true);
  expect([a.canWrite(), b.canWrite()]).toEqual([true, true]);
  expect([a.registrations, b.registrations]).toEqual([[true, null], [true, null]]);
  expect(calls).toEqual([firstPatch, secondPatch, probeRequest, probeRequest,
    [resource, "GET", null, undefined], probeRequest, [secondResource, "GET", null, undefined], probeRequest]);
});

test("a new account or visit invalidates one instance's release and its sibling's late receipt", async () => {
  for (const change of ["account", "visit"]) {
    let active = true;
    let current = true;
    const { a, b } = classroomRows({
      ...scope, capture: () => () => active, onMismatch: () => { active = false; }, capturePage: () => () => current,
    });
    const receipt = Promise.withResolvers<Response>();
    const calls = recordRequests(Response.json(saved), unavailable(), receipt.promise,
      change === "account" ? Response.json({ id: other, roles: ["teacher"] }) : verified());
    await expect(a.send()).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    const pending = b.send();
    expect(calls).toEqual([firstPatch, probeRequest, secondPatch]);
    if (change === "visit") current = false;
    receipt.resolve(Response.json(secondSaved));
    await expect(pending).rejects.toThrow(PAGE_ACCOUNT_MISMATCH_MESSAGE);
    expect(active).toBe(change === "visit");
    expect(a.releases[0]()).toBe(false);
    expect(b.registrations).toEqual([]);
    expect(calls).toEqual([firstPatch, probeRequest, secondPatch, probeRequest]);
  }
});

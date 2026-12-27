import { expect, test } from "@playwright/test";
import {
  BrowserFetchJsonError, createPageFetch, createPageWriteBoundary,
} from "../../lib/api/browser-client";
import {
  PAGE_ACCOUNT_HEADER, PAGE_ACCOUNT_MISMATCH_CODE, PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE,
} from "../../lib/api/page-account";
import { toPublishableTaskTemplateListResponse } from "../../lib/api/types-teacher";
import {
  matchPublicationSelection,
  prepareClassroomTaskPublication,
  publicationProblem,
  publishClassroomTask,
  readPublicationCandidates,
  readPublicationList,
} from "../../lib/learning-tasks/classroom-task-publish";
import {
  acceptCandidatePage,
  createCandidateReads,
  rejectCandidateVersion,
} from "../../lib/learning-tasks/publishable-template-pagination";

const teacher = "a".repeat(24);
const classroomId = "b".repeat(24);
const instanceId = "c".repeat(24);
const taskId = "d".repeat(24);
const other = "e".repeat(24);
const stamp = "2030-01-01T00:00:00.000Z";
const base = "/api/proxy/classrooms/" + classroomId;
const probe = "/api/proxy/users/me";
const filters = { courseLabel: "", onlyMine: false, knowledgeModule: "", difficulty: "" };
const own = {
  id: taskId, version: 0, title: "模板", description: "  输入\n  输出 ", knowledgeModule: "循环",
  status: "PUBLISHED", visibility: "PRIVATE", publisher: { id: teacher },
  createdBy: teacher, createdById: teacher, createdAt: stamp, updatedAt: stamp, publishedAt: stamp,
};
const shared = {
  ...own, id: "f".repeat(24), version: 17, visibility: "SHARED", difficulty: "easy",
  publisher: { id: other }, createdBy: other, createdById: other,
};
const instance = {
  id: instanceId, classroomId, taskId: shared.id, version: 0, createdBy: teacher,
  status: "ACTIVE", settings: { allowLate: false }, publishedAt: stamp, createdAt: stamp, updatedAt: stamp,
  taskPublisher: { id: other },
  task: { title: "模板", description: "  输入\n  输出 ", knowledgeModule: "循环", status: "PUBLISHED", difficulty: "easy" },
};
const candidates = (items: object[], page = 1, total = items.length) =>
  toPublishableTaskTemplateListResponse({ items, page, limit: 2, total });
const request = { taskId: shared.id, expectedTaskVersion: 17, settings: { allowLate: false } };
const account = {
  expectedUserId: teacher,
  canWrite: () => true,
  capture: () => () => true,
  onMismatch() { throw new Error("unexpected mismatch"); },
};

test("publication uses only the original candidate, local deadline and explicit late choice", () => {
  const [mine, chosen] = candidates([own, shared]).items;
  const fresh = candidates([{ ...shared, id: shared.id.toUpperCase() }, own]);
  expect(prepareClassroomTaskPublication(mine, fresh.items, "", true)).toEqual({
    taskId, expectedTaskVersion: 0, settings: { allowLate: true },
  });
  expect(prepareClassroomTaskPublication(chosen, fresh.items, "", false)).toEqual(request);
  expect(prepareClassroomTaskPublication(chosen, fresh.items, "2030-06-03T08:45", false)).toEqual({
    ...request, dueAt: new Date(2030, 5, 3, 8, 45).toISOString(),
  });
  expect(prepareClassroomTaskPublication(chosen, fresh.items, "2030-02-30T08:45", false)).toBeUndefined();
  expect(prepareClassroomTaskPublication(chosen, [mine], "", false)).toBeUndefined();
  expect(prepareClassroomTaskPublication(null, fresh.items, "", true)).toBeUndefined();
});

test("candidate paging preserves the selected projection, detects an ABA and blocks stale versions", () => {
  const original = acceptCandidatePage(candidates([own, shared], 1, 6));
  const chosen = original.items[1];
  const changed = { ...shared, version: 18, description: "改后" };
  const second = acceptCandidatePage(candidates([changed, own], 2, 6), original, true);
  expect(second.cursor).toEqual({ page: 2, limit: 2, total: 6, hasMore: true });
  expect(second.items.map(({ id, version }) => [id, version])).toEqual([[taskId, 0], [shared.id, 18]]);
  expect(chosen).toMatchObject({ description: "  输入\n  输出 ", version: 17 });
  expect(matchPublicationSelection(chosen, second.items)).toMatchObject({
    confirmed: false, changed: true, current: { version: 18, description: "改后" },
  });
  const restored = acceptCandidatePage(candidates([{ ...shared, version: 19 }], 3, 6), second, true);
  expect(restored.cursor.hasMore).toBe(false);
  expect(prepareClassroomTaskPublication(chosen, restored.items, "", true)).toBeUndefined();
  expect(prepareClassroomTaskPublication(restored.items[1], restored.items, "", false))
    .toEqual({ ...request, expectedTaskVersion: 19 });
  const stale = acceptCandidatePage(candidates([shared]), restored);
  expect(prepareClassroomTaskPublication(chosen, stale.items, "", false)).toBeUndefined();

  const rejected = rejectCandidateVersion(original, chosen);
  const staleAfterConflict = acceptCandidatePage(candidates([shared, own]), rejected);
  expect(staleAfterConflict.items.map(({ id }) => id)).toEqual([taskId]);
  const recent = acceptCandidatePage(candidates([changed]), staleAfterConflict);
  expect(prepareClassroomTaskPublication(recent.items[0], recent.items, "", true))
    .toEqual({ taskId: shared.id, expectedTaskVersion: 18, settings: { allowLate: true } });
});

test("a filtered candidate must be loaded before its original selection can be used", () => {
  const chosen = candidates([shared]).items[0];
  const first = acceptCandidatePage(candidates([own, { ...own, id: other }], 1, 3));
  expect(first.cursor.hasMore).toBe(true);
  expect(matchPublicationSelection(chosen, first.items).current).toBeUndefined();
  expect(prepareClassroomTaskPublication(chosen, first.items, "", false)).toBeUndefined();
  const next = acceptCandidatePage(candidates([shared], 2, 3), first, true);
  expect(prepareClassroomTaskPublication(chosen, next.items, "", false)).toEqual(request);
  const gone = acceptCandidatePage(candidates([], 2, 2), first, true);
  expect(gone.cursor.hasMore).toBe(false);
  expect(prepareClassroomTaskPublication(chosen, gone.items, "", false)).toBeUndefined();
});

test("fresh filters invalidate both late candidate outcomes and their cleanup", async () => {
  const original = globalThis.fetch;
  const reads = createCandidateReads();
  const client = createPageFetch(createPageWriteBoundary(() => {})(account, account.capture));
  const sent: string[] = [];
  const responses: Array<Promise<Response>> = [];
  globalThis.fetch = async (input) => {
    if (input === probe) return Response.json({ id: teacher, roles: ["teacher"] });
    sent.push(String(input));
    const response = responses.shift();
    if (!response) throw new Error("unexpected GET");
    return response;
  };
  try {
    for (const failed of [false, true]) {
      const barrier = Promise.withResolvers<Response>();
      responses.push(barrier.promise);
      const old = reads.begin();
      const pending = readPublicationCandidates(client, classroomId, 2, 50, {
        ...filters, onlyMine: true, difficulty: "easy", knowledgeModule: "循环",
      });
      reads.invalidate();
      const fresh = reads.begin();
      barrier.resolve(failed
        ? new Response(null, { status: 503 })
        : Response.json({ items: [shared], page: 2, limit: 50, total: 51 }));
      if (failed) await expect(pending).rejects.toMatchObject({ status: 503 });
      else await expect(pending).resolves.toMatchObject({ page: 2 });
      expect(old?.current()).toBe(false);
      expect(old?.finish()).toBe(false);
      expect(fresh?.current()).toBe(true);
      expect(reads.begin()).toBeUndefined();
      expect(fresh?.finish()).toBe(true);
    }
    expect(sent).toEqual(Array(2).fill(base + "/publishable-task-templates?page=2&limit=50&onlyMine=true&knowledgeModule=%E5%BE%AA%E7%8E%AF&difficulty=easy"));
  } finally {
    globalThis.fetch = original;
  }
});

test("publication requires 201 and a valid linked receipt, independently of later candidate changes", async () => {
  const original = globalThis.fetch;
  const client = createPageFetch(createPageWriteBoundary(() => {})(account, account.capture));
  const sent: unknown[] = [];
  let status = 201;
  let receipt: unknown = { ...instance, classroomId: classroomId.toUpperCase(), createdBy: teacher.toUpperCase() };
  globalThis.fetch = async (path, init) => {
    if (path === probe) return Response.json({ id: teacher, roles: ["teacher"] });
    sent.push([path, init?.method, new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER), init?.body]);
    return Response.json(receipt, { status });
  };
  const publish = () => publishClassroomTask(client, classroomId, teacher, request, () => {
    throw new Error("unexpected recovery");
  });
  try {
    await expect(publish()).resolves.toEqual({ id: instanceId, version: 0, allowLate: false });
    status = 200;
    await expect(publish()).rejects.toThrow("Unexpected response status");
    status = 201;
    receipt = { ...instance, taskId };
    await expect(publish()).rejects.toThrow("Unexpected classroom task publish response");
    expect(sent).toEqual(Array(3).fill([
      base + "/tasks", "POST", teacher,
      JSON.stringify({ taskId: shared.id, expectedTaskVersion: 17, settings: { allowLate: false } }),
    ]));
  } finally {
    globalThis.fetch = original;
  }
});

test("publication distinguishes permission, duplicate, status, hidden resource, conflict and uncertainty", () => {
  const classify = (status: number, data: unknown) => publicationProblem(new BrowserFetchJsonError(status, data));
  const code = "RECORD_VERSION_CONFLICT";
  expect(classify(409, { code }).kind).toBe("conflict");
  expect(classify(409, { code: PAGE_ACCOUNT_MISMATCH_CODE }).kind).toBe("mismatch");
  for (const status of [401, 403]) expect(classify(status, { code })).toEqual({ kind: "denied", status });
  for (const data of [{}, { code: code + " " }, { data: { code } }, { message: code }]) {
    expect(classify(409, data).kind).toBe("rejected");
  }
  expect(classify(400, { message: "Task already published to classroom" })).toEqual({
    kind: "rejected", message: "本班已发布过该模板，请核对课堂任务列表。",
  });
  expect(classify(400, { message: "Task must be published" })).toEqual({
    kind: "rejected", message: "该模板已不具备发布资格，请核对候选模板。",
  });
  expect(classify(400, { message: "Archived classrooms cannot publish tasks" }).kind).toBe("archived");
  expect(classify(404, { message: "Task must be published" })).toEqual({
    kind: "rejected", message: "班级或模板暂不可用，请核对后重新选择。",
  });
  expect(classify(400, { code }).kind).toBe("rejected");
  expect(classify(408, { code }).kind).toBe("unknown");
  expect(classify(503, { code }).kind).toBe("unknown");
  expect(publicationProblem(new TypeError("network")).kind).toBe("unknown");
});

test("a suspended layout requires explicit publication review even after a matching write probe", async () => {
  const original = globalThis.fetch;
  const barrier = Promise.withResolvers<Response>();
  const sent: [string, string | null][] = [];
  const releases: Array<() => boolean> = [];
  let ready = true;
  let fail = true;
  const scope = createPageWriteBoundary(() => {})({ ...account, canWrite: () => ready }, account.capture);
  const client = createPageFetch(scope);
  const options = base + "/publishable-task-templates?page=1&limit=50";
  const list = base + "/tasks?page=1&limit=100";
  globalThis.fetch = async (path, init) => {
    sent.push([String(path), new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER)]);
    if (path === probe) return Response.json({ id: teacher, roles: ["teacher"] });
    if (path === base + "/tasks") return barrier.promise;
    if (path === options) {
      if (fail) return new Response(null, { status: 503 });
      return Response.json({ items: [], total: 0, limit: 50, page: 1 });
    }
    if (path === list) {
      return Response.json({
        items: [{ ...instance, version: 2, status: "CLOSED" }], total: 1, limit: 100, page: 1,
      });
    }
    throw new Error("unexpected read");
  };
  try {
    const pending = publishClassroomTask(client, classroomId, teacher, request, (resume) => releases.push(resume));
    expect(sent).toEqual([[base + "/tasks", teacher]]);
    ready = false;
    barrier.resolve(Response.json(instance, { status: 201 }));
    await expect(pending).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(releases).toHaveLength(1);
    expect(releases[0]()).toBe(false);
    ready = true;
    const read = () => readPublicationCandidates(client, classroomId, 1, 50, filters);
    await expect(read()).rejects.toMatchObject({ status: 503 });
    expect(scope.canWrite()).toBe(false);
    fail = false;
    await expect(read()).resolves.toMatchObject({ items: [] });
    const latest = await readPublicationList(client, classroomId);
    expect(latest.items).toMatchObject([{ classroomTaskId: instanceId, version: 2, status: "CLOSED" }]);
    expect(scope.canWrite()).toBe(false);
    expect(releases[0]()).toBe(true);
    expect(releases[0]()).toBe(false);
    expect(sent).toEqual([
      [base + "/tasks", teacher], [probe, null],
      [options, null], [probe, null], [options, null], [probe, null], [list, null], [probe, null],
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

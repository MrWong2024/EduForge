import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import { DELETE, PATCH, POST } from "../../app/api/proxy/[...path]/route";
import {
  createPageFetch, createPageWriteBoundary, type PageAccountScope, type PendingPageWrite,
} from "../../lib/api/browser-client";
import {
  PAGE_ACCOUNT_HEADER, PAGE_ACCOUNT_MISMATCH_CODE, PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE,
  PAGE_ACCOUNT_UNAVAILABLE_MESSAGE,
} from "../../lib/api/page-account";

const id = "a".repeat(24);
const room = "b".repeat(24);
const scope: PageAccountScope = {
  expectedUserId: id,
  capture: () => () => true,
  capturePage: () => () => true,
  canWrite: () => true,
  onMismatch: () => { throw new Error("unexpected mismatch"); },
  onUnconfirmedSuccess: () => { throw new Error("unexpected suspension"); },
};

test("page writes through the Route Handler preserve versions, raw query, identity, status and body", async () => {
  const origin = "http://127.0.0.1:4000";
  const before = process.env.FRONTEND_BACKEND_ORIGIN;
  const original = globalThis.fetch;
  const handlers = { PATCH, POST, DELETE };
  const sent: unknown[] = [];
  const expected: unknown[] = [];
  const client = createPageFetch(scope);
  let result: { status: number; data: unknown };
  process.env.FRONTEND_BACKEND_ORIGIN = origin;
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url === "/api/proxy/users/me") return Response.json({ id, roles: ["student"] });
    if (url.startsWith("/api/proxy/")) {
      const request = new NextRequest("http://localhost:3000" + url, {
        method: options?.method, headers: options?.headers, body: options?.body,
      });
      const path = request.nextUrl.pathname.slice("/api/proxy/".length).split("/");
      return handlers[request.method as keyof typeof handlers](request, { params: Promise.resolve({ path }) });
    }
    sent.push({
      url, method: options?.method, user: new Headers(options?.headers).get(PAGE_ACCOUNT_HEADER),
      body: await new Response(options?.body).text(),
    });
    return Response.json(result.data, { status: result.status });
  };
  const check = async (method: keyof typeof handlers, path: string, status: number, data: unknown, fields?: object) => {
    result = { status, data };
    const body = fields && JSON.stringify(fields);
    expected.push({ url: origin + "/api/" + path, method, user: id, body: body ?? "" });
    const request = client(path, { method, body, headers: { "content-type": "application/json" }, expectedStatus: status });
    if (status >= 400) await expect(request).rejects.toMatchObject(result);
    else await expect(request).resolves.toEqual(data);
  };
  try {
    await check("PATCH", "courses/" + room, 200, { version: 1 }, { expectedVersion: 0, name: "课程" });
    const joinCode = "ABC123";
    await check("POST", "classrooms/join", 409, {
      code: "ENROLLMENT_REJOIN_REQUIRED", classroomId: room, enrollmentVersion: 7,
    }, { joinCode });
    await check("POST", "classrooms/join", 201, { enrollment: { version: 8 } },
      { joinCode, classroomId: room, expectedVersion: 7 });
    const path = "classrooms/" + room + "?expectedVersion=";
    await check("DELETE", path + "0", 200, { ok: true, id: room, version: 0 });
    for (const value of ["", "0&expectedVersion=1", "%200", "+1", "01"]) {
      await check("DELETE", path + value, 400, { message: "invalid version" });
    }
    for (const status of [401, 403, 404]) await check("DELETE", path + "1", status, { statusCode: status });
    await check("DELETE", path + "2", 409, { code: "RECORD_VERSION_CONFLICT" });
    expect(sent).toEqual(expected);
  } finally {
    globalThis.fetch = original;
    if (before === undefined) delete process.env.FRONTEND_BACKEND_ORIGIN;
    else process.env.FRONTEND_BACKEND_ORIGIN = before;
  }
});

test("explicit reconciliation reads recheck the original page account even while writes are paused", async () => {
  const original = globalThis.fetch;
  let current = true;
  let probe = id;
  let status = 200;
  let mismatch = 0;
  const headers: (string | null)[] = [];
  const client = createPageFetch({
    ...scope, canWrite: () => false, capturePage: () => () => current, onMismatch: () => { mismatch++; },
  });
  globalThis.fetch = async (path, init) => {
    headers.push(new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER));
    if (path === "/api/proxy/users/me") {
      if (probe === "leave") current = false;
      return probe ? Response.json({ id: probe === "leave" ? id : probe, roles: ["teacher"] }) : new Response(null, { status: 503 });
    }
    return Response.json({ version: 3 }, { status });
  };
  const read = () => client("courses/" + room, { verifyPageAccount: true, expectedStatus: 200 });
  try {
    await expect(read()).resolves.toEqual({ version: 3 });
    status = 404;
    await expect(read()).rejects.toMatchObject({ status: 404 });
    probe = room;
    await expect(read()).rejects.toMatchObject({ status: 409, data: { code: PAGE_ACCOUNT_MISMATCH_CODE } });
    status = 200;
    probe = "";
    await expect(read()).rejects.toThrow();
    probe = room;
    await expect(read()).rejects.toMatchObject({ status: 409, data: { code: PAGE_ACCOUNT_MISMATCH_CODE } });
    probe = "leave";
    await expect(read()).rejects.toThrow();
    expect(mismatch).toBe(2);
    expect(headers).toEqual(Array(12).fill(null));
  } finally {
    globalThis.fetch = original;
  }
});

test("a successful write whose probe matches a still suspended layout offers recovery exactly once", async () => {
  const original = globalThis.fetch;
  const started = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<Response>();
  const receipt = { id: room, version: 1 };
  const calls: string[] = [];
  const offers: unknown[] = [];
  const registrations: (boolean | null)[] = [];
  const callbacks: Array<() => boolean> = [];
  let layoutReady = true;
  const bindPage = createPageWriteBoundary((pending) => registrations.push(pending?.recoverable ?? null));
  const boundary = bindPage({ ...scope, canWrite: () => layoutReady }, scope.capturePage);
  const client = createPageFetch(boundary);
  globalThis.fetch = async (path) => {
    calls.push(String(path));
    if (path === "/api/proxy/users/me") {
      started.resolve();
      return probe.promise;
    }
    return Response.json(receipt);
  };
  try {
    const save = client("learning-tasks/tasks/" + room, {
      method: "PATCH", expectedStatus: 200, body: JSON.stringify({ expectedVersion: 0, title: "修订" }),
    }, (body) => {
      offers.push(body);
      return (release) => { callbacks.push(release); };
    });
    await started.promise;
    layoutReady = false;
    probe.resolve(Response.json({ id, roles: ["teacher"] }));
    await expect(save).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(calls).toEqual(["/api/proxy/learning-tasks/tasks/" + room, "/api/proxy/users/me"]);
    expect(registrations).toEqual([true]);
    expect(offers).toEqual([receipt]);
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]()).toBe(false);
    layoutReady = true;
    expect(boundary.canWrite()).toBe(false);
    expect(callbacks[0]()).toBe(true);
    expect(callbacks[0]()).toBe(false);
    expect(registrations).toEqual([true, null]);
    expect(boundary.canWrite()).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("blocked dispatch, verified reads and retries preserve the original pending operation", async () => {
  const original = globalThis.fetch;
  const requests: [string, string | null][] = [];
  const pending: (PendingPageWrite | null)[] = [];
  const releases: Array<() => boolean> = [];
  let ready = false;
  let visit = 1;
  let accountActive = true;
  let probeStatus = 503;
  const bindPage = createPageWriteBoundary((write) => pending.push(write));
  const boundary = bindPage(
    { ...scope, canWrite: () => ready, capture: () => () => accountActive },
    () => {
      const origin = visit;
      return () => origin === visit;
    },
  );
  const client = createPageFetch(boundary);
  const path = "courses/" + room;
  const save = () => client(path, { method: "PATCH", expectedStatus: 200 },
    () => (resume) => { releases.push(resume); });
  const read = () => client(path, { verifyPageAccount: true, expectedStatus: 200 });
  globalThis.fetch = async (url, init) => {
    requests.push([init?.method ?? "GET", new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER)]);
    return url === "/api/proxy/users/me"
      ? Response.json({ id, roles: ["teacher"] }, { status: probeStatus })
      : Response.json({ version: 1 });
  };
  try {
    await expect(save()).rejects.toThrow(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
    expect([requests, pending, releases]).toEqual([[], [], []]);
    ready = true;
    await expect(save()).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    await expect(save()).rejects.toThrow(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
    await expect(read()).rejects.toThrow(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
    expect(boundary.canWrite()).toBe(false);
    probeStatus = 200;
    await expect(read()).resolves.toEqual({ version: 1 });
    expect(requests).toEqual([["PATCH", id], ...Array(5).fill(["GET", null])]);
    expect(pending).toHaveLength(1);
    expect(releases).toHaveLength(1);
    expect(releases[0]()).toBe(true);
    await expect(save()).resolves.toEqual({ version: 1 });
    expect(pending).toHaveLength(2);
    expect(pending[1]).toBeNull();

    probeStatus = 503;
    await expect(save()).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(releases[0]()).toBe(false);
    accountActive = false;
    expect(releases[1]()).toBe(false);
    accountActive = true;
    visit++;
    expect(releases[1]()).toBe(false);
    expect(pending).toHaveLength(3);
  } finally {
    globalThis.fetch = original;
  }
});

test("two in-flight receipts cannot share a single local recovery", async () => {
  const original = globalThis.fetch;
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const releases: Array<() => boolean> = [];
  const registrations: (boolean | undefined)[] = [];
  const bindPage = createPageWriteBoundary((write) => registrations.push(write?.recoverable));
  const boundary = bindPage(scope, scope.capturePage);
  const client = createPageFetch(boundary);
  let probes = 0;
  let writes = 0;
  globalThis.fetch = async (url) => {
    if (url !== "/api/proxy/users/me") return ++writes === 1 ? first.promise : second.promise;
    return Response.json({ id, roles: ["teacher"] }, { status: ++probes === 1 ? 503 : 200 });
  };
  try {
    const send = () => client("learning-tasks/submissions/" + room + "/feedback",
      { method: "POST", expectedStatus: 201 }, () => (resume) => { releases.push(resume); });
    const a = send();
    const b = send();
    expect(writes).toBe(2);
    first.resolve(Response.json({ version: 1 }, { status: 201 }));
    await expect(a).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(registrations).toEqual([true]);
    second.resolve(Response.json({ version: 2 }, { status: 201 }));
    await expect(b).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(probes).toBe(2);
    expect(registrations).toEqual([true, false]);
    expect(releases).toHaveLength(1);
    expect(releases[0]()).toBe(false);
    expect(boundary.canWrite()).toBe(false);
  } finally {
    globalThis.fetch = original;
  }
});

test("layout alone preserves independent review, invalid receipts and unavailable identity require reopening", async () => {
  const original = globalThis.fetch;
  let ready = true;
  let status = 200;
  let probeStatus = 200;
  const registrations: (boolean | undefined)[] = [];
  const client = createPageFetch({
    ...scope, canWrite: () => ready, onUnconfirmedSuccess: (value) => { registrations.push(value); },
  });
  globalThis.fetch = async (url) => {
    if (url === "/api/proxy/users/me") {
      ready = false;
      return Response.json({ id, roles: ["teacher"] }, { status: probeStatus });
    }
    if (!status) throw new Error("offline");
    return Response.json({ version: 1 }, { status });
  };
  const options = { method: "PATCH", expectedStatus: 200 };
  const path = "courses/" + room;
  const neverPrepare = () => { throw new Error("unexpected receipt"); };
  try {
    for (status of [409, 503]) {
      await expect(client(path, options, neverPrepare)).rejects.toMatchObject({ status });
    }
    status = 0;
    await expect(client(path, options, neverPrepare)).rejects.toThrow("offline");
    status = 200;
    await expect(client("auth/login", { method: "POST" }, neverPrepare)).resolves.toEqual({ version: 1 });
    await expect(client(path, options)).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(registrations).toEqual([]);
    ready = true;
    status = 201;
    await expect(client(path, options, neverPrepare)).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(registrations).toEqual([false]);
    ready = true;
    status = 200;
    await expect(client(path, options, () => undefined)).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    ready = true;
    probeStatus = 503;
    await expect(client(path, options)).rejects.toThrow(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    expect(registrations).toEqual([false, false, false]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a wrong 2xx status cannot confirm or register a recoverable receipt", async () => {
  const original = globalThis.fetch;
  let available = true;
  const suspended: (boolean | undefined)[] = [];
  const client = createPageFetch({ ...scope, onUnconfirmedSuccess: (valid) => { suspended.push(valid); } });
  globalThis.fetch = async (path) => path === "/api/proxy/users/me"
    ? Response.json({ id, roles: ["teacher"] }, { status: available ? 200 : 503 })
    : Response.json({ id: room, version: 1 }, { status: 201 });
  const save = () => client("courses/" + room, { method: "PATCH", expectedStatus: 200 }, () => () => {});
  try {
    await expect(save()).rejects.toThrow();
    available = false;
    await expect(save()).rejects.toThrow();
    expect(suspended).toEqual([false]);
  } finally {
    globalThis.fetch = original;
  }
});

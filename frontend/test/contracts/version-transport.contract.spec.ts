import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import { DELETE, PATCH, POST } from "../../app/api/proxy/[...path]/route";
import { createPageFetch, type PageAccountScope } from "../../lib/api/browser-client";
import { PAGE_ACCOUNT_HEADER, PAGE_ACCOUNT_MISMATCH_CODE } from "../../lib/api/page-account";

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

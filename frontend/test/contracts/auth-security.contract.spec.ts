import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET as proxyGet, POST as proxyPost } from "../../app/api/proxy/[...path]/route";
import { getRoleLabels } from "../../components/account/account-types";
import {
  BrowserFetchJsonError,
  createPageFetch,
  fetchJson,
  isDefiniteCreateRejection,
  isPageAccountMismatch,
  logoutFromPage,
} from "../../lib/api/browser-client";
import { getAuthError } from "../../lib/auth/auth-errors";
import {
  validateNewPassword,
  validatePassword,
} from "../../lib/auth/password-policy";
import { getSafeNextPath } from "../../lib/auth/safe-next";
import {
  getLoginDestination,
  hasRole,
  isRoleAwareMe,
  UnconfirmedRoleIdentityError,
} from "../../lib/auth/role-home";
import { getFrontendOrigin } from "../../lib/http/frontend-origin";

const pageAccountA = "000000000000000000000001";
const pageAccountB = "000000000000000000000002";
const pageAccountHeader = "x-expected-user-id";

test("the public role array is exact, ordered, nonempty, and unique", () => {
  const stored = { roles: ["student", "teacher", "user"] as const, role: "admin" };
  expect(isRoleAwareMe(stored)).toBe(true);
  expect(getRoleLabels(stored)).toEqual(["学生", "教师", "用户"]);
  expect(hasRole({ roles: ["student"] }, "TEACHER")).toBe(false);
  expect(isRoleAwareMe({ roles: ["admin"] })).toBe(true);
  for (const invalid of [
    null,
    { role: "teacher" },
    { roles: "teacher" },
    { roles: null },
    { roles: [] },
    { roles: ["teacher", "teacher"] },
    { roles: ["teacher", "stranger"] },
    { roles: ["teacher", null] },
    { roles: [["teacher"]] },
    { roles: ["TEACHER"] },
    { roles: [" student "] },
  ]) {
    expect(isRoleAwareMe(invalid)).toBe(false);
  }
});

test("login confirms roles before using safe next or selecting a role home", () => {
  const next = "/teacher/account";
  for (const malformed of [{ role: "teacher" }, { roles: ["teacher", "unknown"] }]) {
    expect(() => getLoginDestination(malformed, next)).toThrow(UnconfirmedRoleIdentityError);
  }
  const both = { roles: ["student", "teacher"], role: "admin" };
  expect(getLoginDestination(both, next)).toBe(next);
  expect(getLoginDestination(both, null)).toBe("/teacher/classrooms");
  expect(getLoginDestination(both, "//foreign.example/")).toBe("/teacher/classrooms");
  expect(getLoginDestination({ roles: ["student"] }, null)).toBe("/student");
  expect(getLoginDestination({ roles: ["user"] }, null)).toBeNull();
  expect(getLoginDestination({ roles: ["admin"] }, null)).toBeNull();
  expect(getLoginDestination({ roles: ["admin"] }, next)).toBe(next);
});

test("protected writes take their expected identity from the page scope", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<{ path: string; method?: string; userId: string | null }> = [];
  let currentUserId = pageAccountA;
  globalThis.fetch = async (path, options) => {
    sent.push({
      path: String(path),
      method: options?.method,
      userId: new Headers(options?.headers).get(pageAccountHeader),
    });
    return Response.json({ ok: true, id: currentUserId, roles: ["teacher"] });
  };
  try {
    const scope = {
      expectedUserId: pageAccountA,
      capture: () => () => true,
      capturePage: () => () => true,
      canWrite: () => true,
      onMismatch: () => { throw new Error("unexpected mismatch"); },
      onUnconfirmedSuccess: () => { throw new Error("unexpected unconfirmed success"); },
    };
    const samePage = createPageFetch(scope);
    const nextAccountPage = createPageFetch({ ...scope, expectedUserId: pageAccountB });
    await samePage("courses", {
      method: "POST",
      headers: { [pageAccountHeader]: pageAccountB },
    });
    await samePage("learning-tasks/submissions/fixture", { method: "PATCH" });
    currentUserId = pageAccountB;
    await nextAccountPage("classrooms/join", { method: "POST" });
    await samePage("users/me");
    for (const entry of ["login", "forgot-password", "reset-password"]) {
      await fetchJson(`auth/${entry}`, { method: "POST" });
    }
    await expect(fetchJson("courses", { method: "POST" })).rejects.toThrow(
      "无法确认此页面的账号",
    );
    await expect(
      createPageFetch({ ...scope, expectedUserId: "" })("users/me/change-password", {
        method: "POST",
      }),
    ).rejects.toThrow("无法确认此页面的账号");
    expect(sent).toEqual([
      { path: "/api/proxy/courses", method: "POST", userId: pageAccountA },
      { path: "/api/proxy/users/me", userId: null },
      { path: "/api/proxy/learning-tasks/submissions/fixture", method: "PATCH", userId: pageAccountA },
      { path: "/api/proxy/users/me", userId: null },
      { path: "/api/proxy/classrooms/join", method: "POST", userId: pageAccountB },
      { path: "/api/proxy/users/me", userId: null },
      { path: "/api/proxy/users/me", userId: null },
      ...["login", "forgot-password", "reset-password"].map((entry) => ({
        path: `/api/proxy/auth/${entry}`, method: "POST", userId: null,
      })),
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("logout binds its request to the shell account and accepts success without a session probe", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<{ path: string; method?: string; userId: string | null }> = [];
  let status = 201;
  globalThis.fetch = async (path, options) => {
    sent.push({
      path: String(path),
      method: options?.method,
      userId: new Headers(options?.headers).get(pageAccountHeader),
    });
    expect(options?.credentials).toBe("include");
    expect(options?.cache).toBe("no-store");
    const body = status === 201 ? { ok: true } : { code: "PAGE_ACCOUNT_MISMATCH" };
    return Response.json(body, { status });
  };
  try {
    await expect(logoutFromPage(undefined)).rejects.toThrow("无法确认此页面的账号");
    await expect(logoutFromPage("malformed")).rejects.toThrow("无法确认此页面的账号");
    await expect(fetchJson("auth/logout", { method: "POST" })).rejects.toThrow(
      "无法确认此页面的账号",
    );
    expect(sent).toEqual([]);
    await expect(logoutFromPage(pageAccountA)).resolves.toEqual({ ok: true });
    status = 409;
    await expect(logoutFromPage(pageAccountB).catch(isPageAccountMismatch)).resolves.toBe(true);
    status = 401;
    await expect(logoutFromPage(pageAccountB)).rejects.toMatchObject({ status: 401 });
    expect(sent).toEqual([pageAccountA, pageAccountB, pageAccountB].map((userId) => ({
      path: "/api/proxy/auth/logout",
      method: "POST",
      userId,
    })));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("only a confirmed account mismatch closes the page scope", async () => {
  const originalFetch = globalThis.fetch;
  let mismatches = 0;
  const client = createPageFetch({
    expectedUserId: pageAccountA,
    capture: () => () => true,
    capturePage: () => () => true,
    canWrite: () => true,
    onMismatch: () => { mismatches += 1; },
    onUnconfirmedSuccess: () => { throw new Error("unexpected unconfirmed success"); },
  });
  const write = () => client(
    "learning-tasks/submissions/000000000000000000000003/feedback/000000000000000000000004",
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "编辑后的反馈", expectedVersion: 4 }),
    },
  );
  try {
    globalThis.fetch = async () => { throw new Error("network unavailable"); };
    await expect(write()).rejects.toThrow("network unavailable");

    globalThis.fetch = async () =>
      Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
    await expect(write()).rejects.toMatchObject({ status: 401 });
    globalThis.fetch = async () =>
      Response.json({ code: "RECORD_VERSION_CONFLICT" }, { status: 409 });
    await expect(write()).rejects.toMatchObject({
      status: 409,
      data: { code: "RECORD_VERSION_CONFLICT" },
    });
    globalThis.fetch = async () =>
      Response.json({ code: "PAGE_ACCOUNT_MISMATCH" }, { status: 403 });
    await expect(write()).rejects.toMatchObject({ status: 403 });
    expect(mismatches).toBe(0);

    globalThis.fetch = async () =>
      Response.json({ code: "PAGE_ACCOUNT_MISMATCH" }, { status: 409 });
    await expect(write()).rejects.toMatchObject({
      status: 409,
      data: { code: "PAGE_ACCOUNT_MISMATCH" },
    });
    expect(mismatches).toBe(1);
    expect(
      isDefiniteCreateRejection(
        new BrowserFetchJsonError(409, { code: "PAGE_ACCOUNT_MISMATCH" }),
      ),
    ).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a response cannot complete UI work after its page scope ends", async () => {
  const originalFetch = globalThis.fetch;
  const response = Promise.withResolvers<Response>();
  let live = true;
  let writes = 0;
  globalThis.fetch = () => {
    writes += 1;
    return response.promise;
  };
  try {
    const client = createPageFetch({
      expectedUserId: pageAccountA,
      capture: () => () => live,
      capturePage: () => () => true,
      canWrite: () => true,
      onMismatch: () => { throw new Error("unexpected mismatch"); },
      onUnconfirmedSuccess: () => { throw new Error("unexpected unconfirmed success"); },
    });
    const started = client("courses", { method: "POST" });
    expect(writes).toBe(1);
    live = false;
    response.resolve(Response.json({ id: "created-for-original-account" }));
    await expect(started).rejects.toThrow("请重新打开页面");
    await expect(client("courses", { method: "POST" })).rejects.toThrow(
      "请重新打开页面",
    );
    expect(writes).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a delayed success requires the same account with valid roles", async () => {
  const originalFetch = globalThis.fetch;
  const receipt = { id: "already-created" };
  const cases = [
    ["same account with valid roles", Response.json({ id: pageAccountA, roles: ["teacher"] }), "deliver"],
    ["same account with missing roles", Response.json({ id: pageAccountA, role: "teacher" }), "unconfirmed"],
    ["same account with mixed roles", Response.json({ id: pageAccountA, roles: ["teacher", "unknown"] }), "unconfirmed"],
    ["changed account with valid roles", Response.json({ id: pageAccountB, roles: ["teacher"] }), "mismatch", true],
    ["changed account with missing roles", Response.json({ id: pageAccountB }), "mismatch"],
    ["changed account with mixed roles", Response.json({ id: pageAccountB, roles: ["teacher", "unknown"] }), "mismatch"],
    ["invalid account ID", Response.json({ id: "malformed", roles: ["teacher"] }), "unconfirmed"],
    ["unsuccessful identity request", Response.json({}, { status: 503 }), "unconfirmed"],
  ] as const;
  try {
    for (const [name, probe, outcome, leavePage] of cases) {
      await test.step(name, async () => {
        const response = Promise.withResolvers<Response>();
        const identity = Promise.withResolvers<Response>();
        const identityStarted = Promise.withResolvers<void>();
        let live = true;
        let pageCurrent = true;
        let canWrite = true;
        let mismatches = 0;
        let unconfirmed = 0;
        const requested: string[] = [];
        const delivered: unknown[] = [];
        globalThis.fetch = (path, options) => {
          requested.push(String(path));
          if (path === "/api/proxy/users/me") {
            expect(options?.cache).toBe("no-store");
            expect(options?.signal).toBeInstanceOf(AbortSignal);
            identityStarted.resolve();
            return identity.promise;
          }
          return response.promise;
        };
        const client = createPageFetch({
          expectedUserId: pageAccountA,
          capture: () => () => live,
          capturePage: () => () => pageCurrent,
          canWrite: () => canWrite,
          onMismatch: () => { mismatches += 1; live = false; },
          onUnconfirmedSuccess: () => { unconfirmed += 1; canWrite = false; },
        });
        const write = () => client("courses", { method: "POST" });
        const delayed = write().then((value) => { delivered.push(value); });
        try {
          expect(requested).toEqual(["/api/proxy/courses"]);
          response.resolve(Response.json(receipt, { status: 201 }));
          await identityStarted.promise;
          pageCurrent = !leavePage;
          identity.resolve(probe);
          if (outcome === "mismatch") {
            await expect(delayed).rejects.toMatchObject({
              status: 409,
              data: { code: "PAGE_ACCOUNT_MISMATCH" },
            });
          } else if (outcome === "unconfirmed") {
            await expect(delayed).rejects.toThrow(
              "操作已收到成功回执，暂时无法确认当前账号，请先核对结果。",
            );
          } else {
            await delayed;
          }
          expect(delivered).toEqual(outcome === "deliver" ? [receipt] : []);
          expect(mismatches).toBe(outcome === "mismatch" ? 1 : 0);
          expect(unconfirmed).toBe(outcome === "unconfirmed" ? 1 : 0);
          expect(live).toBe(outcome !== "mismatch");
          expect(canWrite).toBe(outcome !== "unconfirmed");
          if (outcome !== "deliver") await expect(write()).rejects.toThrow();
          expect(requested).toEqual(["/api/proxy/courses", "/api/proxy/users/me"]);
        } finally {
          response.resolve(Response.json(receipt, { status: 201 }));
          identity.resolve(probe);
          await delayed.catch(() => undefined);
        }
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("only the current PATCH can register a recovery for an unconfirmed success", async () => {
  const originalFetch = globalThis.fetch;
  const receipt = { id: "history-feedback" };
  const resume = () => true;
  try {
    for (const changeVisit of [false, true]) {
      const identity = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      let current = true;
      let writable = true;
      const requests: Array<string | URL | Request> = [];
      let offeredReceipt: unknown;
      let recovery: (() => boolean) | undefined;
      globalThis.fetch = async (path) => {
        requests.push(path);
        if (path === "/api/proxy/users/me") {
          started.resolve();
          return identity.promise;
        }
        return Response.json(receipt);
      };
      const client = createPageFetch({
        expectedUserId: pageAccountA,
        capture: () => () => true,
        capturePage: () => () => current,
        canWrite: () => writable,
        onMismatch: () => { throw new Error("unexpected mismatch"); },
        onUnconfirmedSuccess: (recoverable) => {
          expect(recoverable).toBe(true);
          writable = false;
          return resume;
        },
      });
      const patchPath = `learning-tasks/submissions/${pageAccountA}/feedback/${pageAccountB}`;
      const save = client(patchPath, { method: "PATCH" }, (response) => {
        offeredReceipt = response;
        return (resumeWrite) => { recovery = resumeWrite; };
      });
      try {
        await started.promise;
        if (changeVisit) current = false;
        identity.resolve(new Response(null, { status: 503 }));
        await expect(save).rejects.toThrow();
        expect(offeredReceipt).toEqual(changeVisit ? undefined : receipt);
        expect(recovery).toBe(changeVisit ? undefined : resume);
        if (!changeVisit) {
          await expect(client(`learning-tasks/submissions/${pageAccountA}/feedback`, {
            method: "POST",
          })).rejects.toThrow();
        }
        expect(requests).toEqual([`/api/proxy/${patchPath}`, "/api/proxy/users/me"]);
      } finally {
        identity.resolve(new Response(null, { status: 503 }));
        await save.catch(() => undefined);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an earlier visit's unconfirmed receipt does not block the current visit", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const nextPath of ["classrooms", "courses"] as const) {
      const delayedIdentity = Promise.withResolvers<Response>();
      const identityStarted = Promise.withResolvers<void>();
      const requested: string[] = [];
      const originalVisit = Symbol("courses");
      let currentVisit = originalVisit;
      let nextWriteAllowed = true;
      globalThis.fetch = (path) => {
        const url = String(path);
        requested.push(url);
        if (url === "/api/proxy/users/me" && requested.length === 2) {
          identityStarted.resolve();
          return delayedIdentity.promise;
        }
        return Promise.resolve(
          url === "/api/proxy/users/me"
            ? Response.json({ id: pageAccountA, roles: ["teacher"] })
            : Response.json({ id: "created" }, { status: 201 }),
        );
      };
      const scopeAt = (visit: symbol) => ({
        expectedUserId: pageAccountA,
        capture: () => () => true,
        capturePage: () => () => currentVisit === visit,
        canWrite: () => nextWriteAllowed,
        onMismatch: () => { throw new Error("unexpected mismatch"); },
        onUnconfirmedSuccess: () => { nextWriteAllowed = false; },
      });
      const oldPage = createPageFetch(scopeAt(originalVisit));
      const oldWrite = oldPage("courses", { method: "POST" });
      await identityStarted.promise;
      currentVisit = Symbol("classrooms");
      if (nextPath === "courses") currentVisit = Symbol("courses");
      const newPage = createPageFetch(scopeAt(currentVisit));

      delayedIdentity.resolve(Response.json({}, { status: 503 }));

      await expect(oldWrite).rejects.toThrow("请重新打开页面");
      await expect(oldPage("courses", { method: "POST" })).rejects.toThrow();
      await expect(newPage(nextPath, { method: "POST" })).resolves.toEqual({ id: "created" });
      expect(requested).toEqual([
        "/api/proxy/courses",
        "/api/proxy/users/me",
        `/api/proxy/${nextPath}`,
        "/api/proxy/users/me",
      ]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("BFF forwards only the expected account on protected writes and preserves authentication results", async () => {
  const originalFetch = globalThis.fetch;
  const originalOrigin = process.env.FRONTEND_BACKEND_ORIGIN;
  const sent: Array<{ userId: string | null; unrelated: string | null }> = [];
  process.env.FRONTEND_BACKEND_ORIGIN = "http://127.0.0.1:4000";
  globalThis.fetch = async (_path, options) => {
    const headers = new Headers(options?.headers);
    sent.push({
      userId: headers.get(pageAccountHeader),
      unrelated: headers.get("x-unrelated"),
    });
    return Response.json({ statusCode: 401 }, { status: 401 });
  };
  const dispatch = (path: string, requestMethod: "POST" | "GET", account?: string) => {
    const headers = new Headers({ "x-unrelated": "discard" });
    if (account) headers.set(pageAccountHeader, account);
    const handler = requestMethod === "POST" ? proxyPost : proxyGet;
    return handler(
      new NextRequest(`http://localhost:3000/api/proxy/${path}`, {
        method: requestMethod,
        headers,
      }),
      { params: Promise.resolve({ path: path.split("/") }) },
    );
  };
  try {
    expect((await dispatch("courses", "POST", pageAccountA)).status).toBe(401);
    expect((await dispatch("courses", "POST")).status).toBe(401);
    expect((await dispatch("users/me", "GET", pageAccountA)).status).toBe(401);
    expect(sent).toEqual([
      { userId: pageAccountA, unrelated: null },
      { userId: "", unrelated: null },
      { userId: null, unrelated: null },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalOrigin === undefined) delete process.env.FRONTEND_BACKEND_ORIGIN;
    else process.env.FRONTEND_BACKEND_ORIGIN = originalOrigin;
  }
});

test("BFF forwards logout identity and preserves the upstream cookie clearing response", async () => {
  const originalFetch = globalThis.fetch;
  const originalOrigin = process.env.FRONTEND_BACKEND_ORIGIN;
  const forwarded: Array<string | null> = [];
  const clearedCookie = "ef_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax";
  let authenticated = true;
  process.env.FRONTEND_BACKEND_ORIGIN = "http://127.0.0.1:4000";
  globalThis.fetch = async (url, options) => {
    expect(String(url)).toBe("http://127.0.0.1:4000/api/auth/logout");
    const account = new Headers(options?.headers).get(pageAccountHeader);
    forwarded.push(account);
    if (!authenticated) return Response.json({}, { status: 401 });
    if (account !== pageAccountA) {
      return Response.json({ code: "PAGE_ACCOUNT_MISMATCH" }, { status: 409 });
    }
    return Response.json({ ok: true }, { status: 201, headers: { "set-cookie": clearedCookie } });
  };
  const logout = (account?: string) => proxyPost(
    new NextRequest("http://localhost:3000/api/proxy/auth/logout", {
      method: "POST",
      headers: account ? { [pageAccountHeader]: account } : undefined,
    }),
    { params: Promise.resolve({ path: ["auth", "logout"] }) },
  );
  try {
    const mismatch = await logout(pageAccountB);
    expect(mismatch.status).toBe(409);
    await expect(mismatch.json()).resolves.toEqual({ code: "PAGE_ACCOUNT_MISMATCH" });
    expect(mismatch.headers.has("set-cookie")).toBe(false);
    const missing = await logout();
    expect(missing.status).toBe(409);
    expect(missing.headers.has("set-cookie")).toBe(false);
    const success = await logout(pageAccountA);
    expect(success.status).toBe(201);
    expect(success.headers.get("set-cookie")).toBe(clearedCookie);
    authenticated = false;
    const unauthorized = await logout(pageAccountA);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.has("set-cookie")).toBe(false);
    expect(forwarded).toEqual([pageAccountB, "", pageAccountA, pageAccountA]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalOrigin === undefined) delete process.env.FRONTEND_BACKEND_ORIGIN;
    else process.env.FRONTEND_BACKEND_ORIGIN = originalOrigin;
  }
});

// Expected boundaries come from this batch's locked security contract and the
// Backend DTO Cheatsheet, not from parsing production source or its outputs.
test("FRONTEND_URL defaults only when absent and accepts HTTP(S) origins", () => {
  expect(getFrontendOrigin(undefined)).toBe("http://localhost:3000");
  expect(getFrontendOrigin("http://127.0.0.1:3100")).toBe(
    "http://127.0.0.1:3100",
  );
  expect(getFrontendOrigin("https://school.example/")).toBe(
    "https://school.example",
  );
  expect(getFrontendOrigin("HTTPS://SCHOOL.EXAMPLE:443/")).toBe(
    "https://school.example",
  );
  expect(getFrontendOrigin("http://[::1]:3100/")).toBe("http://[::1]:3100");
});

test("FRONTEND_URL rejects empty or non-origin configuration without echoing it", () => {
  for (const value of [
    "",
    "   ",
    "school.example",
    "//school.example",
    "ftp://school.example",
    "https://private-user:private-password@school.example",
    "https://school.example/teacher",
    "https://school.example?private-query=1",
    "https://school.example?",
    "https://school.example#private-fragment",
    "https://school.example#",
    "https://@school.example",
    "https://school.example\\teacher",
    "https://school.example\n",
    "http://[invalid",
  ]) {
    let error: unknown;
    try {
      getFrontendOrigin(value);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    if (value.trim()) {
      expect((error as Error).message).not.toContain(value);
    }
    expect((error as Error).message).not.toMatch(/private-(?:user|password|query|fragment)/);
  }
});

test("safe next retains local query/hash and returns an idempotent normalized path", () => {
  for (const [input, expected] of [
    ["/", "/"],
    [
      "/teacher/account?tab=password#form",
      "/teacher/account?tab=password#form",
    ],
    [
      "/student/../student/account?q=a%2Fb#saved",
      "/student/account?q=a%2Fb#saved",
    ],
    [
      "/teacher/account?next=https://example.org#https://example.org",
      "/teacher/account?next=https://example.org#https://example.org",
    ],
    ["/%252e%252e/teacher", "/%252e%252e/teacher"],
  ]) {
    const result = getSafeNextPath(input);
    expect(result).toBe(expected);
    expect(getSafeNextPath(result)).toBe(expected);
  }
});

test("safe next rejects external, ambiguous and control-character destinations", () => {
  for (const value of [
    null,
    "",
    " ",
    "teacher/account",
    "https://evil.example/path",
    "http://evil.example",
    "javascript:alert(1)",
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "/teacher\\account",
    "/teacher\u0000account",
    "/teacher\taccount",
    "/teacher\naccount",
    "/teacher\raccount",
    "/teacher\u001faccount",
    "/teacher\u007faccount",
    "/a/..//evil.example",
    "/a/%2e%2e//evil.example",
    "/a/.%2e//evil.example",
    "/a/%2e.//evil.example",
  ]) {
    expect(getSafeNextPath(value)).toBeNull();
  }
});

test("password minimums use Unicode code points for each operation", () => {
  expect(validatePassword("abcde", "login").error).not.toBeNull();
  expect(validatePassword("abcdef", "login").error).toBeNull();
  expect(validatePassword("", "current").error).not.toBeNull();
  expect(validatePassword("😀", "current").error).toBeNull();
  for (const unit of ["a", "汉", "😀"]) {
    expect(validatePassword(unit.repeat(7), "new").error).not.toBeNull();
    expect(validatePassword(unit.repeat(8), "new").error).toBeNull();
  }
  expect(validatePassword("😀".repeat(5), "login").error).not.toBeNull();
  expect(validatePassword("😀".repeat(6), "login").error).toBeNull();
});

test("all password kinds enforce 72 UTF-8 bytes without truncation", () => {
  for (const kind of ["login", "current", "new"] as const) {
    for (const valid of ["a".repeat(72), "汉".repeat(24), "😀".repeat(18)]) {
      expect(validatePassword(valid, kind)).toEqual({
        value: valid,
        error: null,
      });
    }
    for (const invalid of ["a".repeat(73), "汉".repeat(25), "😀".repeat(19)]) {
      const result = validatePassword(invalid, kind);
      expect(result.value).toBe(invalid);
      expect(result.error).not.toBeNull();
    }
  }
});

test("login/current preserve source text while new password and confirmation trim", () => {
  expect(validatePassword(" abcde", "login")).toEqual({
    value: " abcde",
    error: null,
  });
  expect(validatePassword(" ", "current")).toEqual({ value: " ", error: null });
  expect(validatePassword("  abcdefgh  ", "new")).toEqual({
    value: "abcdefgh",
    error: null,
  });
  expect(validatePassword(` ${"a".repeat(72)} `, "new")).toEqual({
    value: "a".repeat(72),
    error: null,
  });
  for (const kind of ["login", "current"] as const) {
    const source = ` ${"a".repeat(72)}`;
    expect(validatePassword(source, kind).value).toBe(source);
    expect(validatePassword(source, kind).error).not.toBeNull();
  }
  expect(validateNewPassword("  abcdefgh  ", "\tabcdefgh\n")).toEqual({
    value: "abcdefgh",
    error: null,
  });
  expect(validateNewPassword("abcdefgh", "abcdefgX").error).not.toBeNull();
  expect(
    validateNewPassword("abcdefgh", "abcdefgh", "abcdefgh").error,
  ).not.toBeNull();
  expect(
    validateNewPassword("abcdefgh", "abcdefgh", " abcdefgh ").error,
  ).toBeNull();
});

test("only status 400 plus a root stable code selects password or reset-token errors", () => {
  for (const operation of ["login", "reset", "change"] as const) {
    const policy = getAuthError(
      new BrowserFetchJsonError(400, { code: "PASSWORD_POLICY_VIOLATION" }),
      operation,
    );
    expect(policy.summary).toMatch(/密码/);
    expect(policy.summary).toContain("72");
    expect(policy.summary).toContain(operation === "login" ? "6" : "8");
    expect(policy.summary).not.toContain("PASSWORD_POLICY_VIOLATION");
  }
  const reset = getAuthError(
    new BrowserFetchJsonError(400, { code: "RESET_TOKEN_INVALID" }),
    "reset",
  );
  expect(reset.summary).toMatch(/链接/);
  expect(reset.summary).toMatch(/无效|过期/);
  expect(reset.recovery).toBe("reset");

  const ordinary = { status: 400, summary: "输入有误，请检查填写内容后重新提交。" };
  expect(getAuthError(new BrowserFetchJsonError(400, {}), "reset")).toEqual(ordinary);
  for (const data of [
    { error: { code: "RESET_TOKEN_INVALID" } },
    { data: { code: "RESET_TOKEN_INVALID" } },
    { data: { code: "PASSWORD_POLICY_VIOLATION" } },
    { errorCode: "RESET_TOKEN_INVALID" },
    { message: "Reset token is invalid" },
    "RESET_TOKEN_INVALID",
  ]) {
    expect(getAuthError(new BrowserFetchJsonError(400, data), "reset")).toEqual(
      ordinary,
    );
  }
  for (const code of ["RESET_TOKEN_INVALID", "PASSWORD_POLICY_VIOLATION"]) {
    expect(getAuthError(new BrowserFetchJsonError(403, { code }), "reset"))
      .toEqual({ status: 403, summary: "无权限执行该操作。" });
  }
});

test("only a password change with a root record conflict at 409 requires account review", () => {
  const code = "RECORD_VERSION_CONFLICT";
  const conflict = new BrowserFetchJsonError(409, { code, message: "private-backend-message" });
  expect(getAuthError(conflict, "change")).toEqual({
    status: 409,
    summary: "账户信息已更新，本次密码修改未生效。请先核对最新账户信息，再决定是否重新提交。",
    recovery: "review-account",
  });

  const ordinary = { status: 409, summary: "请求未能完成，请检查后重新提交。" };
  for (const data of [
    { code: "PAGE_ACCOUNT_MISMATCH" },
    { code: "OTHER_CONFLICT" },
    { code: code + " " },
    { message: code },
    { error: { code } },
  ]) {
    expect(getAuthError(new BrowserFetchJsonError(409, data), "change")).toEqual(ordinary);
  }
  for (const operation of ["login", "forgot", "reset"] as const) {
    expect(getAuthError(conflict, operation)).toEqual(ordinary);
  }
  expect(getAuthError(conflict, "login-probe").recovery).toBe("check-login");
  expect(getAuthError(new BrowserFetchJsonError(400, { code }), "change")).toEqual({
    status: 400,
    summary: "输入有误，请检查填写内容后重新提交。",
  });
});

test("401 preserves safe login and changed-credential recovery boundaries", () => {
  const login = getAuthError(new BrowserFetchJsonError(401, {}), "login");
  expect(login.summary).toMatch(/账号.*密码|邮箱.*密码/);
  expect(login.summary).not.toMatch(/停用|不存在|禁用/);
  const change = getAuthError(new BrowserFetchJsonError(401, {}), "change");
  expect(change.summary).toMatch(/当前密码/);
  expect(change.summary).toMatch(/会话|凭据/);
  expect(change.recovery).toBe("login");
  expect(change.summary).not.toMatch(/未修改|没有修改|没有改变|未生效/);
});

test("network/server failures and a post-login probe preserve uncertain outcomes", () => {
  for (const error of [
    new TypeError("private-network-detail"),
    new BrowserFetchJsonError(503, {}),
  ]) {
    for (const operation of ["reset", "change"] as const) {
      const result = getAuthError(error, operation);
      expect(result.summary).toMatch(/确认/);
      expect(result.summary).toMatch(/新密码登录/);
      expect(result.summary).not.toMatch(/未修改|没有修改|没有改变|未生效/);
      expect(result.recovery).toBe("reset");
    }
    const login = getAuthError(error, "login");
    expect(login.summary).toMatch(/确认|核对/);
    expect(login.recovery).toBe("check-login");
  }
  const probe = getAuthError(new BrowserFetchJsonError(401, {}), "login-probe");
  expect(probe.summary).toMatch(/登录状态/);
  expect(probe.summary).toMatch(/确认/);
  expect(probe.summary).not.toMatch(/账号或密码错误/);
  expect(probe.recovery).toBe("check-login");
});

test("all public auth errors hide raw payloads, messages, codes and stack details", () => {
  for (const operation of [
    "login",
    "forgot",
    "reset",
    "change",
    "login-probe",
  ] as const) {
    for (const status of [400, 401, 403, 404, 409, 500]) {
      const result = getAuthError(
        new BrowserFetchJsonError(
          status,
          {
            message: "private-backend-message",
            body: "private-body",
            code: "private-code",
            stack: "private-stack",
          },
          "private-error-message",
        ),
        operation,
      );
      expect(result.summary).toBeTruthy();
      expect(result.summary).not.toMatch(/private-/);
    }
    expect(
      getAuthError(new Error("private-plain-error"), operation).summary,
    ).not.toContain("private-");
  }
});

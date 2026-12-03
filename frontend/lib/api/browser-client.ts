import { isRoleAwareMe } from "../auth/role-home";
import {
  PAGE_ACCOUNT_HEADER,
  PAGE_ACCOUNT_MISMATCH_CODE,
  PAGE_ACCOUNT_MISMATCH_MESSAGE,
  PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE,
  PAGE_ACCOUNT_UNAVAILABLE_MESSAGE,
  readPageAccountId,
  requiresPageAccount,
} from "./page-account";

const PROXY_PREFIX = "/api/proxy";

const trimSlashes = (value: string) => value.replace(/^\/+|\/+$/g, "");

const parseResponseBody = async (response: Response): Promise<unknown> => {
  if (response.status === 204) {
    return null;
  }

  const rawBody = await response.text();
  if (!rawBody) {
    return null;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(rawBody);
    } catch {
      return rawBody;
    }
  }

  return rawBody;
};

export class BrowserFetchJsonError extends Error {
  constructor(
    public readonly status: number,
    public readonly data: unknown,
    message?: string
  ) {
    super(message ?? `HTTP ${status}`);
    this.name = "BrowserFetchJsonError";
  }
}

export function isDefiniteCreateRejection(
  error: unknown,
): error is BrowserFetchJsonError {
  return (
    error instanceof BrowserFetchJsonError &&
    !isPageAccountMismatch(error) &&
    error.status >= 400 &&
    error.status < 500
  );
}

export function isPageAccountMismatch(error: unknown): boolean {
  return (
    error instanceof BrowserFetchJsonError &&
    error.status === 409 &&
    typeof error.data === "object" &&
    error.data !== null &&
    "code" in error.data &&
    error.data.code === PAGE_ACCOUNT_MISMATCH_CODE
  );
}

type PreparePageWriteRecovery = (
  receipt: unknown,
) => ((resume: () => boolean) => void) | undefined;

export type PageFetch = <T>(
  path: string,
  options?: RequestInit,
  prepareRecovery?: PreparePageWriteRecovery,
) => Promise<T>;

export type PageAccountScope = {
  expectedUserId: string;
  capture: () => () => boolean;
  capturePage: () => () => boolean;
  canWrite: () => boolean;
  onMismatch: () => void;
  onUnconfirmedSuccess: (recoverable?: boolean) => (() => boolean) | void;
};

export const buildProxyPath = (path: string): string => {
  const cleanPath = trimSlashes(path);
  return `${PROXY_PREFIX}/${cleanPath}`;
};

export async function readCurrentPageAccount(
  expectedUserId: string,
): Promise<"match" | "mismatch" | "unavailable"> {
  const expectedId = readPageAccountId(expectedUserId);
  if (!expectedId) return "unavailable";

  try {
    const response = await fetch(buildProxyPath("users/me"), {
      cache: "no-store",
      credentials: "include",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return "unavailable";
    const me: unknown = await response.json();
    const currentUserId = typeof me === "object" && me !== null && "id" in me
      ? readPageAccountId(me.id)
      : null;
    if (!currentUserId) return "unavailable";
    if (currentUserId !== expectedId) return "mismatch";
    return isRoleAwareMe(me) ? "match" : "unavailable";
  } catch {
    return "unavailable";
  }
}

async function requestJson<T>(
  path: string,
  options: RequestInit = {},
  scope?: PageAccountScope,
  pageUserId: unknown = scope?.expectedUserId,
  prepareRecovery?: PreparePageWriteRecovery,
): Promise<T> {
  const { cache, headers: suppliedHeaders, ...requestInit } = options;
  const headers = new Headers(suppliedHeaders);
  headers.delete(PAGE_ACCOUNT_HEADER);
  const needsPageAccount = requiresPageAccount(path, requestInit.method);
  const expectedUserId = needsPageAccount
    ? readPageAccountId(pageUserId)
    : null;
  if (needsPageAccount && !expectedUserId) {
    throw new Error(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
  }

  const isAccountCurrent = scope?.capture() ?? (() => true);
  const isOriginalPage = expectedUserId && scope ? scope.capturePage() : isAccountCurrent;
  if (!isAccountCurrent() || !isOriginalPage()) {
    throw new Error(PAGE_ACCOUNT_MISMATCH_MESSAGE);
  }
  if (expectedUserId) {
    if (scope && !scope.canWrite()) {
      throw new Error(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    }
    headers.set(PAGE_ACCOUNT_HEADER, expectedUserId);
  }

  let body: unknown;
  try {
    const response = await fetch(buildProxyPath(path), {
      ...requestInit,
      headers,
      cache: cache ?? "no-store",
      credentials: "include",
    });
    body = await parseResponseBody(response);
    if (!response.ok) {
      throw new BrowserFetchJsonError(response.status, body);
    }
  } catch (error) {
    if (!isAccountCurrent()) {
      throw new Error(PAGE_ACCOUNT_MISMATCH_MESSAGE, { cause: error });
    }
    if (isPageAccountMismatch(error)) {
      scope?.onMismatch();
    } else if (!isOriginalPage()) {
      throw new Error(PAGE_ACCOUNT_MISMATCH_MESSAGE, { cause: error });
    }
    throw error;
  }
  if (!isAccountCurrent()) throw new Error(PAGE_ACCOUNT_MISMATCH_MESSAGE);
  if (expectedUserId && scope) {
    // The completed write was admitted with its own session. Before letting
    // its reply drive navigation, check whether the browser still uses it.
    const account = await readCurrentPageAccount(expectedUserId);
    if (!isAccountCurrent()) throw new Error(PAGE_ACCOUNT_MISMATCH_MESSAGE);
    if (account === "mismatch") {
      scope.onMismatch();
      throw new BrowserFetchJsonError(
        409,
        { code: PAGE_ACCOUNT_MISMATCH_CODE },
        PAGE_ACCOUNT_MISMATCH_MESSAGE,
      );
    }
    if (!isOriginalPage()) throw new Error(PAGE_ACCOUNT_MISMATCH_MESSAGE);
    if (account === "unavailable") {
      const registerRecovery = prepareRecovery?.(body);
      const resume = scope.onUnconfirmedSuccess(registerRecovery !== undefined);
      if (resume) registerRecovery?.(resume);
      throw new Error(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    }
    if (!scope.canWrite()) {
      throw new Error(PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
    }
  }
  return body as T;
}

export function createPageFetch(scope?: PageAccountScope): PageFetch {
  return <T>(path: string, options?: RequestInit, prepareRecovery?: PreparePageWriteRecovery) =>
    requestJson<T>(path, options, scope, scope?.expectedUserId, prepareRecovery);
}

export const fetchJson = createPageFetch();

export function logoutFromPage(pageUserId: unknown): Promise<{ ok: true }> {
  // A successful logout has revoked its own session and cannot confirm it.
  return requestJson(
    "auth/logout",
    { method: "POST", headers: { accept: "application/json" } },
    undefined,
    pageUserId,
  );
}

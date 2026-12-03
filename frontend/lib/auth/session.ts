import "server-only";

import { redirect, unstable_rethrow } from "next/navigation";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import {
  getRoleHomePath,
  hasRole,
  isRoleAwareMe,
  UnconfirmedRoleIdentityError,
  type RoleAwareMe,
} from "@/lib/auth/role-home";
import { paths, type UserRole } from "@/lib/routes/paths";

export type MeResponse = RoleAwareMe & {
  id?: string;
  email?: string | null;
  name?: string | null;
  status?: string | null;
  studentNo?: string | null;
  employeeNo?: string | null;
};

export type RoleGateResult =
  | { allowed: true; me: MeResponse }
  | { allowed: false; me: MeResponse };

type RoleLayoutIdentity =
  | { mode: "ready"; me: MeResponse }
  | { mode: "denied"; me?: MeResponse }
  | { mode: "unavailable" };

export { hasRole, getRoleHomePath };

export async function getMe(signal?: AbortSignal): Promise<MeResponse> {
  const me = await fetchJson<MeResponse>("users/me", {
    headers: { accept: "application/json" },
    cache: "no-store",
    signal,
  });
  if (!isRoleAwareMe(me)) throw new UnconfirmedRoleIdentityError();
  return me;
}

export async function requireRole(
  role: UserRole,
  signal?: AbortSignal,
): Promise<RoleGateResult> {
  try {
    const me = await getMe(signal);
    if (!hasRole(me, role)) {
      return { allowed: false, me };
    }
    return { allowed: true, me };
  } catch (error) {
    if (error instanceof FetchJsonError && error.status === 401) {
      redirect(paths.home);
    }
    throw error;
  }
}

export async function readRoleLayoutIdentity(
  role: UserRole,
): Promise<RoleLayoutIdentity> {
  try {
    const gate = await requireRole(role);
    return { mode: gate.allowed ? "ready" : "denied", me: gate.me };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof FetchJsonError && error.status === 403) {
      return { mode: "denied" };
    }
    if (
      error instanceof UnconfirmedRoleIdentityError ||
      (error instanceof FetchJsonError && error.status >= 500 && error.status < 600) ||
      (error instanceof TypeError && error.cause instanceof Error) ||
      (error instanceof DOMException &&
        (error.name === "AbortError" || error.name === "TimeoutError"))
    ) {
      return { mode: "unavailable" };
    }
    throw error;
  }
}

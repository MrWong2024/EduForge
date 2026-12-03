import { paths, type UserRole } from "@/lib/routes/paths";
import { getSafeNextPath } from "./safe-next";

const ACCOUNT_ROLES = ["user", "student", "teacher", "admin"] as const;

export type AccountRole = (typeof ACCOUNT_ROLES)[number];
export type RoleAwareMe = {
  roles: readonly [AccountRole, ...AccountRole[]];
};

export function isRoleAwareMe(value: unknown): value is RoleAwareMe {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("roles" in value)) return false;
  const { roles } = value;
  if (!Array.isArray(roles) || roles.length === 0 || new Set(roles).size !== roles.length) return false;
  for (const role of roles) {
    if (!ACCOUNT_ROLES.some((allowed) => allowed === role)) return false;
  }
  return true;
}

export class UnconfirmedRoleIdentityError extends Error {
  constructor() {
    super("Unconfirmed role identity");
  }
}

const ACCOUNT_ROLE_BY_PAGE: Record<UserRole, AccountRole> = {
  TEACHER: "teacher",
  STUDENT: "student",
};

export const hasRole = (me: RoleAwareMe, role: UserRole): boolean =>
  me.roles.includes(ACCOUNT_ROLE_BY_PAGE[role]);

export const getRoleHomePath = (me: RoleAwareMe): string | null => {
  if (hasRole(me, "TEACHER")) {
    return paths.teacher.classrooms;
  }

  if (hasRole(me, "STUDENT")) {
    return paths.student.home;
  }

  return null;
};

export function getLoginDestination(probe: unknown, next: string | null): string | null {
  if (!isRoleAwareMe(probe)) throw new UnconfirmedRoleIdentityError();
  return getSafeNextPath(next) ?? getRoleHomePath(probe);
}

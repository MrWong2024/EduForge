import type { AccountRole, RoleAwareMe } from "@/lib/auth/role-home";

export type AccountUser = RoleAwareMe & {
  id?: string;
  name?: string | null;
  email?: string | null;
  status?: string | null;
  studentNo?: string | null;
  employeeNo?: string | null;
};

const ROLE_LABELS: Record<AccountRole, string> = {
  teacher: "教师",
  student: "学生",
  admin: "管理员",
  user: "用户",
};

export const getRoleLabels = (user: AccountUser): string[] =>
  user.roles.map((role) => ROLE_LABELS[role]);

export const getPrimaryAccountName = (user: AccountUser): string => {
  const name = typeof user.name === "string" ? user.name.trim() : "";
  if (name) {
    return name;
  }

  const email = typeof user.email === "string" ? user.email.trim() : "";
  if (email) {
    return email;
  }

  return "当前用户";
};

import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageAccountBoundary } from "@/components/layout/PageAccountBoundary";
import { TeacherShell } from "@/components/layout/TeacherShell";
import { readRoleLayoutIdentity } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: {
    default: "EduForge 教师端",
    template: "%s | EduForge 教师端",
  },
};

export default async function TeacherLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const identity = await readRoleLayoutIdentity("TEACHER");

  return (
    <TeacherShell
      currentUser={identity.mode === "unavailable" ? null : identity.me ?? null}
    >
      {identity.mode === "denied" ? (
        <ErrorState
          status={403}
          title="403 Forbidden"
          description="Current account is not a teacher role and cannot access teacher pages."
        />
      ) : (
        <PageAccountBoundary
          userId={identity.mode === "ready" ? identity.me.id : null}
          suspended={identity.mode === "unavailable"}
        >
          {children}
        </PageAccountBoundary>
      )}
    </TeacherShell>
  );
}

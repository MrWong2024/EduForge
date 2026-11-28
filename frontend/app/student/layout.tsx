import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageAccountBoundary } from "@/components/layout/PageAccountBoundary";
import { StudentShell } from "@/components/layout/StudentShell";
import { readRoleLayoutIdentity } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: {
    default: "EduForge 学生端",
    template: "%s | EduForge 学生端",
  },
};

export default async function StudentLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const identity = await readRoleLayoutIdentity("STUDENT");

  return (
    <StudentShell
      currentUser={identity.mode === "unavailable" ? null : identity.me ?? null}
    >
      {identity.mode === "denied" ? (
        <ErrorState
          status={403}
          title="403 Forbidden"
          description="Current account is not a student role and cannot access student pages."
        />
      ) : (
        <PageAccountBoundary
          userId={identity.mode === "ready" ? identity.me.id : null}
          suspended={identity.mode === "unavailable"}
        >
          {children}
        </PageAccountBoundary>
      )}
    </StudentShell>
  );
}

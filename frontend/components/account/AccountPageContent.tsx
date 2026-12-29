"use client";

import Link from "next/link";
import { useContext, useState } from "react";
import { AccountProfileCard } from "@/components/account/AccountProfileCard";
import { ChangePasswordForm } from "@/components/account/ChangePasswordForm";
import { type AccountUser } from "@/components/account/account-types";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { isObjectIdString, isSameObjectId } from "@/lib/api/object-id";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { hasRole, isRoleAwareMe } from "@/lib/auth/role-home";
import { type UserRole } from "@/lib/routes/paths";

type AccountPageContentProps = {
  role: UserRole;
  user: AccountUser;
  backHref: string;
  backLabel: string;
};

export function AccountPageContent({ role, user, backHref, backLabel }: AccountPageContentProps) {
  const account = useContext(PageAccountContext);
  const fetchJson = usePageFetch();
  const [reviewed, setReviewed] = useState<{ initial: AccountUser; latest: AccountUser }>();
  const [unavailable, setUnavailable] = useState(false);
  const [denied, setDenied] = useState<number>();

  if (denied || !isSameObjectId(user.id, account?.expectedUserId) || !hasRole(user, role)) {
    return <ErrorState status={denied ?? 403} />;
  }

  const reviewAccount = async () => {
    if (!account) return false;
    const current = account.capturePage();
    const readProfile = async () => {
      const me = await fetchJson<AccountUser>("users/me", {
        expectedStatus: 200,
        signal: AbortSignal.timeout(5000),
      });
      if (!current()) return;
      if (!isRoleAwareMe(me) || !isObjectIdString(me.id) || typeof me.email !== "string") {
        setUnavailable(true);
        return;
      }
      if (!isSameObjectId(me.id, account.expectedUserId)) {
        account.onMismatch();
        return;
      }
      if (!hasRole(me, role) || me.status !== "active") {
        setDenied(403);
        return;
      }
      return me;
    };

    try {
      // A delayed profile may predate a session or role change. The final
      // identity read must also confirm the page role and expose 401/403.
      if (!(await readProfile())) return false;
      const latest = await readProfile();
      if (!latest) return false;
      setReviewed({ initial: user, latest });
      setUnavailable(false);
      return true;
    } catch (error) {
      if (!current()) return false;
      if (error instanceof BrowserFetchJsonError && [401, 403, 404].includes(error.status)) {
        setDenied(error.status);
      } else {
        setUnavailable(true);
      }
      return false;
    }
  };

  return (
    <section className="space-y-4">
      <PageHeader
        title="账户设置"
        description="查看当前登录人信息并修改密码。"
        actions={
          <Link href={backHref} className="text-sm text-blue-700 hover:underline">
            {backLabel}
          </Link>
        }
      />

      {!unavailable && <AccountProfileCard user={reviewed?.initial === user ? reviewed.latest : user} />}
      <ChangePasswordForm reviewAccount={reviewAccount} unavailable={unavailable} />
    </section>
  );
}

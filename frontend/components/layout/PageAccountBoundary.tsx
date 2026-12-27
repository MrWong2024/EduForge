"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname } from "next/navigation";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import {
  type AccountWriteScope,
  createPageWriteBoundary,
  type PendingPageWrite,
} from "@/lib/api/browser-client";
import {
  PAGE_ACCOUNT_MISMATCH_MESSAGE,
  PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE,
  PAGE_ACCOUNT_UNAVAILABLE_MESSAGE,
  readPageAccountId,
} from "@/lib/api/page-account";
import { PageAccountContext } from "@/lib/api/use-page-fetch";
import { useCurrentPage } from "@/lib/routes/use-current-page";

type PageLayoutAccount = {
  accountId: string | null;
  suspended: boolean;
};

const PageLayoutAccountContext = createContext<
  PageLayoutAccount | undefined
>(undefined);
const suspendedLayoutAccount: PageLayoutAccount = {
  accountId: null,
  suspended: true,
};

export function usePageLayoutAccount() {
  return useContext(PageLayoutAccountContext);
}

export function LayoutIdentityUnavailable() {
  return (
    <div className="space-y-4">
      <ErrorState status={503} title="当前账号暂时无法确认" />
      <RefreshButton label="重试确认当前账号" />
    </div>
  );
}

function ReopenPage({ message }: { message: string }) {
  return (
    <section
      role="alert"
      className="rounded-lg border border-amber-200 bg-amber-50 p-6 text-sm text-amber-950"
    >
      <p>{message}</p>
      <button
        type="button"
        className="mt-3 rounded-md border border-amber-400 bg-white px-3 py-1.5"
        onClick={() => window.location.reload()}
      >
        重新打开页面
      </button>
    </section>
  );
}

function PageWriteBoundary({
  account,
  suspended = false,
  reopenColSpan,
  children,
}: {
  account: AccountWriteScope;
  suspended?: boolean;
  reopenColSpan?: number;
  children: ReactNode;
}) {
  const capturePage = useCurrentPage();
  const [unconfirmedWrite, setUnconfirmedWrite] = useState<PendingPageWrite | null>(null);
  const [bindPage] = useState(() => createPageWriteBoundary(setUnconfirmedWrite));
  const scope = useMemo(
    () => bindPage(account, capturePage),
    [account, capturePage, bindPage],
  );

  const needsReopen = unconfirmedWrite?.page === capturePage && !unconfirmedWrite.recoverable;
  const notice = needsReopen && !suspended
    ? <ReopenPage message={PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE} />
    : null;
  if (needsReopen && reopenColSpan !== undefined) {
    return notice && <tr><td colSpan={reopenColSpan}>{notice}</td></tr>;
  }

  return (
    <PageAccountContext.Provider value={scope}>
      {notice}
      {children}
    </PageAccountContext.Provider>
  );
}

export function FormPageAccountBoundary({
  children, reopenColSpan,
}: { children: ReactNode; reopenColSpan?: number }) {
  const account = useContext(PageAccountContext);
  const layout = usePageLayoutAccount();
  return account ? (
    <PageWriteBoundary account={account} suspended={layout?.suspended} reopenColSpan={reopenColSpan}>
      {children}
    </PageWriteBoundary>
  ) : children;
}

function VerifiedPageAccount({
  accountId,
  suspended,
  children,
}: {
  accountId: string;
  suspended: boolean;
  children: ReactNode;
}) {
  const active = useRef<symbol | null>(null);
  const writesSuspended = useRef(suspended);
  const [mismatch, setMismatch] = useState(false);
  useLayoutEffect(() => {
    active.current = Symbol();
    return () => {
      active.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    writesSuspended.current = suspended;
  }, [suspended]);
  const account = useMemo<AccountWriteScope>(
    () => ({
      expectedUserId: accountId,
      capture() {
        const lifetime = active.current;
        return () => lifetime !== null && active.current === lifetime;
      },
      canWrite: () => !writesSuspended.current,
      onMismatch() {
        active.current = null;
        setMismatch(true);
      },
    }),
    [accountId],
  );
  const layoutAccount = useMemo<PageLayoutAccount>(
    () => ({ accountId: suspended ? null : accountId, suspended }),
    [accountId, suspended],
  );

  if (mismatch) return <ReopenPage message={PAGE_ACCOUNT_MISMATCH_MESSAGE} />;
  return (
    <PageLayoutAccountContext.Provider value={layoutAccount}>
      <PageWriteBoundary account={account} suspended={suspended}>
        {children}
      </PageWriteBoundary>
    </PageLayoutAccountContext.Provider>
  );
}

export function PageAccountBoundary({
  userId,
  suspended = false,
  children,
}: {
  userId: unknown;
  suspended?: boolean;
  children: ReactNode;
}) {
  const accountId = readPageAccountId(userId);
  const pathname = usePathname();
  const recoveryPath =
    pathname && (
      /^\/(student|teacher)\/submissions\/[\da-f]{24}$/i.test(pathname) ||
      /^\/student\/classrooms\/[\da-f]{24}\/tasks\/[\da-f]{24}$/i.test(pathname) ||
      /^\/teacher\/tasks\/[\da-f]{24}\/edit$/i.test(pathname) ||
      /^\/teacher\/(courses|classrooms)\/[\da-f]{24}\/edit$/i.test(pathname) ||
      /^\/teacher\/classrooms\/[\da-f]{24}\/(members|tasks)$/i.test(pathname) ||
      pathname === "/teacher/tasks"
    )
      ? pathname
      : null;
  const [previous, setPrevious] = useState(
    accountId && recoveryPath ? { accountId, pathname: recoveryPath } : null,
  );
  const previousOnThisPage = previous?.pathname === recoveryPath ? previous : null;
  if (accountId && recoveryPath) {
    if (previousOnThisPage?.accountId !== accountId) {
      setPrevious({ accountId, pathname: recoveryPath });
    }
  } else if (previous && (!suspended || !previousOnThisPage)) {
    setPrevious(null);
  }

  // A temporarily unavailable layout can preserve only the mounted recovery page.
  const boundaryAccount = suspended ? previousOnThisPage?.accountId : accountId;
  if (!boundaryAccount) {
    if (!suspended) {
      return <ReopenPage message={PAGE_ACCOUNT_UNAVAILABLE_MESSAGE} />;
    }
    if (!recoveryPath) return <LayoutIdentityUnavailable />;
    return (
      <PageLayoutAccountContext.Provider value={suspendedLayoutAccount}>
        {children}
      </PageLayoutAccountContext.Provider>
    );
  }
  return (
    <VerifiedPageAccount
      key={boundaryAccount}
      accountId={boundaryAccount}
      suspended={suspended}
    >
      {children}
    </VerifiedPageAccount>
  );
}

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
import { type PageAccountScope } from "@/lib/api/browser-client";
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

type AccountWriteScope = Omit<PageAccountScope, "capturePage" | "onUnconfirmedSuccess">;

type PendingPageWrite = {
  page: ReturnType<typeof useCurrentPage>;
  recoverable: boolean;
};

function PageWriteBoundary({
  account,
  suspended = false,
  children,
}: {
  account: AccountWriteScope;
  suspended?: boolean;
  children: ReactNode;
}) {
  const capturePage = useCurrentPage();
  const waitingForConfirmation = useRef<PendingPageWrite | null>(null);
  const [unconfirmedWrite, setUnconfirmedWrite] = useState<PendingPageWrite | null>(null);
  const scope = useMemo<PageAccountScope>(
    () => ({
      ...account,
      capturePage,
      canWrite: () => account.canWrite() && waitingForConfirmation.current?.page !== capturePage,
      onUnconfirmedSuccess(recoverable) {
        const pending = {
          page: capturePage,
          // A second unconfirmed write requires full reopening. One receipt
          // cannot resolve two writes, even when both have a local recovery.
          recoverable: recoverable === true && waitingForConfirmation.current?.page !== capturePage,
        };
        waitingForConfirmation.current = pending;
        setUnconfirmedWrite(pending);
        if (!pending.recoverable) return;

        const isOriginalPage = capturePage();
        const isOriginalAccount = account.capture();
        return () => {
          if (
            waitingForConfirmation.current !== pending ||
            !isOriginalPage() || !isOriginalAccount() || !account.canWrite()
          ) return false;
          waitingForConfirmation.current = null;
          setUnconfirmedWrite(null);
          return true;
        };
      },
    }),
    [account, capturePage],
  );

  return (
    <PageAccountContext.Provider value={scope}>
      {!suspended && unconfirmedWrite?.page === capturePage && !unconfirmedWrite.recoverable ? (
        <ReopenPage message={PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE} />
      ) : null}
      {children}
    </PageAccountContext.Provider>
  );
}

export function FormPageAccountBoundary({ children }: { children: ReactNode }) {
  const account = useContext(PageAccountContext);
  return account ? <PageWriteBoundary account={account}>{children}</PageWriteBoundary> : children;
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
      /^\/teacher\/classrooms\/[\da-f]{24}\/members$/i.test(pathname) ||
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

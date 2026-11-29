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

type SubmissionLayoutAccount = {
  accountId: string | null;
  suspended: boolean;
};

const SubmissionLayoutAccountContext = createContext<
  SubmissionLayoutAccount | undefined
>(undefined);
const suspendedSubmissionLayoutAccount: SubmissionLayoutAccount = {
  accountId: null,
  suspended: true,
};

export function useSubmissionLayoutAccount() {
  return useContext(SubmissionLayoutAccountContext);
}

function LayoutIdentityUnavailable() {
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
  const capturePage = useCurrentPage();
  const waitingForConfirmation = useRef<typeof capturePage | null>(null);
  const writesSuspended = useRef(suspended);
  const [mismatch, setMismatch] = useState(false);
  const [unconfirmedPage, setUnconfirmedPage] = useState<typeof capturePage | null>(null);
  useLayoutEffect(() => {
    active.current = Symbol();
    return () => {
      active.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    writesSuspended.current = suspended;
  }, [suspended]);
  const scope = useMemo<PageAccountScope>(
    () => ({
      expectedUserId: accountId,
      capture() {
        const lifetime = active.current;
        return () => lifetime !== null && active.current === lifetime;
      },
      capturePage,
      canWrite: () => !writesSuspended.current && waitingForConfirmation.current !== capturePage,
      onMismatch() {
        active.current = null;
        setMismatch(true);
      },
      onUnconfirmedSuccess() {
        waitingForConfirmation.current = capturePage;
        setUnconfirmedPage(() => capturePage);
      },
    }),
    [accountId, capturePage],
  );
  const layoutAccount = useMemo<SubmissionLayoutAccount>(
    () => ({ accountId: suspended ? null : accountId, suspended }),
    [accountId, suspended],
  );

  if (mismatch) return <ReopenPage message={PAGE_ACCOUNT_MISMATCH_MESSAGE} />;
  return (
    <PageAccountContext.Provider value={scope}>
      <SubmissionLayoutAccountContext.Provider value={layoutAccount}>
        {!suspended && unconfirmedPage === capturePage ? (
          <ReopenPage message={PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE} />
        ) : null}
        {children}
      </SubmissionLayoutAccountContext.Provider>
    </PageAccountContext.Provider>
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
  const submissionPath =
    pathname && /^\/(student|teacher)\/submissions\/[\da-f]{24}$/i.test(pathname)
      ? pathname
      : null;
  const [previous, setPrevious] = useState(
    accountId && submissionPath ? { accountId, pathname: submissionPath } : null,
  );
  const previousOnThisSubmission =
    previous?.pathname === submissionPath ? previous : null;
  if (accountId && submissionPath) {
    if (previousOnThisSubmission?.accountId !== accountId) {
      setPrevious({ accountId, pathname: submissionPath });
    }
  } else if (previous && (!suspended || !previousOnThisSubmission)) {
    setPrevious(null);
  }

  // A temporarily unavailable layout can preserve only this mounted detail.
  const boundaryAccount = suspended ? previousOnThisSubmission?.accountId : accountId;
  if (!boundaryAccount) {
    if (!suspended) {
      return <ReopenPage message={PAGE_ACCOUNT_UNAVAILABLE_MESSAGE} />;
    }
    if (!submissionPath) return <LayoutIdentityUnavailable />;
    return (
      <SubmissionLayoutAccountContext.Provider value={suspendedSubmissionLayoutAccount}>
        {children}
      </SubmissionLayoutAccountContext.Provider>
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

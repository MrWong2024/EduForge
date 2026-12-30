"use client";

import { useRouter } from "next/navigation";
import {
  Children, createContext, startTransition, useContext, useEffect, useLayoutEffect, useRef,
  useState, useTransition, type ReactNode, type RefObject,
} from "react";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { isSameObjectId } from "@/lib/api/object-id";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import {
  applyLifecycleAction,
  lifecycleProblem,
  lifecycleSuccessMessage,
  type LifecycleConfirmation,
  type LifecycleProblem,
  type LifecycleRecord,
  type LifecycleSuccess,
} from "@/lib/teacher-resource-lifecycle";

const actions = { archive: "归档", restore: "恢复", delete: "删除" };

type ListOperation = {
  confirmation: LifecycleConfirmation;
  problem?: LifecycleProblem;
};

type LifecycleListFeedback = {
  message: string | null;
  records: readonly LifecycleRecord[] | undefined;
  summaryRef: RefObject<HTMLDivElement | null>;
  confirmed: ReadonlyMap<string, number | null>;
  operations: ReadonlyMap<string, ListOperation>;
  run: (confirmation: LifecycleConfirmation, row: HTMLTableRowElement | null, hasStatusFilter: boolean) => void;
  dismiss: (key: string) => void;
};

const LifecycleListContext = createContext<LifecycleListFeedback | null>(null);

export function TeacherLifecycleList({
  children,
  viewHref,
  validPageHref,
  records,
}: {
  children: ReactNode;
  viewHref: string;
  validPageHref?: string;
  records: readonly LifecycleRecord[] | undefined;
}) {
  const router = useRouter();
  const fetchJson = usePageFetch();
  const account = useContext(PageAccountContext);
  const capturePage = useCurrentPage();
  const inFlight = useRef(new Set<string>());
  const [operations, setOperations] = useState<ReadonlyMap<string, ListOperation>>(() => new Map());
  const [success, setSuccess] = useState<LifecycleSuccess | null>(null);
  const message = success && lifecycleSuccessMessage(success, records);
  const [confirmed, setConfirmed] = useState<ReadonlyMap<string, number | null>>(() => new Map());
  const summaryRef = useRef<HTMLDivElement>(null);
  const [lastList, setLastList] = useState({ viewHref, validPageHref, records });
  const visit = useRef(0);

  // A filter or page change can keep the same pathname and mounted list.
  useLayoutEffect(() => {
    visit.current += 1;
  }, [viewHref]);

  if (lastList.records !== records || lastList.viewHref !== viewHref) {
    setLastList({ viewHref, validPageHref, records });
    const changedView = lastList.viewHref !== viewHref && lastList.validPageHref !== viewHref;
    if (changedView) setSuccess(null);
    // Only a subsequent successful read can resolve an existing conflict.
    const next = new Map(operations);
    for (const [key, { confirmation, problem }] of operations) {
      if (!problem || problem.kind === "unknown") continue;
      const reviewed = problem.kind === "conflict" && records?.some(
        (record) => isSameObjectId(record.id, key) && record.version > confirmation.version,
      );
      if (changedView || reviewed) next.delete(key);
    }
    if (next.size !== operations.size) setOperations(next);
  }

  useEffect(() => {
    if (validPageHref) router.replace(validPageHref, { scroll: false });
  }, [router, validPageHref]);

  const dismiss = (key: string) => {
    setOperations((previous) => {
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
  };

  // A different row's refresh can remove this row before its receipt arrives.
  const run: LifecycleListFeedback["run"] = async (confirmation, row, hasStatusFilter) => {
    const { id, ownerId, action } = confirmation;
    const key = id.toLowerCase();
    if (!account?.canWrite() || !isSameObjectId(account.expectedUserId, ownerId) ||
      inFlight.current.has(key) || operations.get(key)?.problem?.kind === "unknown") return;
    const isOriginalPage = capturePage();
    const isOriginalAccount = account.capture();
    const origin = visit.current;
    const isCurrent = () => origin === visit.current && isOriginalPage() && isOriginalAccount();
    inFlight.current.add(key);
    setOperations((previous) => new Map(previous).set(key, { confirmation }));
    setSuccess(null);
    try {
      const version = await applyLifecycleAction(fetchJson, confirmation);
      if (!isCurrent()) return;
      if ((action === "delete" || hasStatusFilter) && row?.contains(document.activeElement)) {
        summaryRef.current?.focus();
      }
      startTransition(() => {
        dismiss(key);
        setSuccess({ confirmation, version });
        setConfirmed((previous) => new Map(previous).set(key, version));
        router.refresh();
      });
    } catch (error) {
      if (!isCurrent()) return;
      const problem = lifecycleProblem(confirmation, error);
      if (!problem) return;
      setOperations((previous) => new Map(previous).set(key, { confirmation, problem }));
      if (problem.kind === "unknown" && row?.contains(document.activeElement)) summaryRef.current?.focus();
    } finally {
      inFlight.current.delete(key);
      if (origin !== visit.current) dismiss(key);
    }
  };

  return (
    <LifecycleListContext.Provider
      value={{ message, records, summaryRef, confirmed, operations, run, dismiss }}
    >
      <section className="space-y-4">{children}</section>
    </LifecycleListContext.Provider>
  );
}

// An older server render cannot put a confirmed deletion or stale action back on the page.
export function TeacherLifecycleRow({
  id,
  version,
  children,
}: {
  id: string;
  version: number;
  children: ReactNode;
}) {
  const { confirmed } = useTeacherLifecycleList();
  const [latest, setLatest] = useState(version);
  if (version > latest) setLatest(version);
  const written = confirmed.get(id.toLowerCase());
  const stale = written === null || version < latest || (written !== undefined && version < written);
  return (
    <tr className="border-t border-zinc-100">
      {stale ? (
        <td colSpan={Children.count(children)} className="px-4 py-3">
          当前行已过期，<RefreshButton label="刷新列表" />
        </td>
      ) : children}
    </tr>
  );
}

export function useTeacherLifecycleList() {
  const feedback = useContext(LifecycleListContext);
  if (!feedback) {
    throw new Error("Course and classroom actions require TeacherLifecycleList.");
  }
  return feedback;
}

export function TeacherLifecycleListSummary({ children }: { children: ReactNode }) {
  const { message, records, summaryRef, operations, dismiss } = useTeacherLifecycleList();
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();

  return (
    <div ref={summaryRef} tabIndex={-1} className="text-sm text-zinc-600">
      {children}
      <p role="status" className={message ? "mt-2 break-words text-emerald-700" : undefined}>
        {message}
      </p>
      {Array.from(operations, ([key, { confirmation, problem }]) => {
        if (!problem || problem.kind === "rejected") return null;
        const conflict = problem.kind === "conflict";
        if (conflict && records?.some((record) => isSameObjectId(record.id, key))) return null;
        const name = confirmation.resource === "course" ? "课程" : "班级";
        return (
          <div key={key} className="mt-2 break-words rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-950">
            <p role={conflict ? "alert" : "status"}>
              {actions[confirmation.action]}{name}「{confirmation.displayName}」{conflict ? "未完成。" : "："}{problem.summary}
              {conflict
                ? "当前页未显示该记录，请在“全部”中查找，必要时翻页核对。"
                : "当前列表未显示该记录不能证明操作成功。"}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={refreshing}
                onClick={() => startRefresh(() => router.refresh())}
                className="text-blue-700 underline"
              >
                刷新核对{name}列表
              </button>
              {!conflict ? (
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={() => dismiss(key)}
                  className="rounded-md border border-amber-300 px-3 py-1.5 hover:bg-amber-100"
                >
                  已核对，结束本次操作
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}

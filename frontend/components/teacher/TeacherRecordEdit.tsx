"use client";

import { useContext, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { LayoutIdentityUnavailable, usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { BrowserFetchJsonError, isPageAccountMismatch } from "@/lib/api/browser-client";
import { isSameObjectId } from "@/lib/api/object-id";
import { PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE } from "@/lib/api/page-account";
import { isRecordVersionConflict } from "@/lib/api/record-version";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { safeGet } from "@/lib/ui/format";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import {
  beginTeacherEdit,
  editOwner,
  planTeacherEditRestart,
  readTeacherEdit,
  type TeacherEditRecord,
} from "@/lib/teacher-record-edit";

type RecordEditProps<T extends TeacherEditRecord, D, P extends { expectedVersion: number }> = {
  initial?: T;
  loadError?: string;
  resource: "课程" | "班级";
  destination: (id: string) => string;
  toDraft: (record: T) => D;
  request: (record: T, draft: D) => P | null | undefined;
  read: (data: unknown, id: string) => T;
  receipt: (data: unknown, record: T, request: P) => void;
  describe: (draft: D) => string;
  invalidInput: string;
  rejection: (status: number, body: unknown) => string;
  children: (state: { baseline: T; draft: D; change: (draft: D) => void; locked: boolean }) => ReactNode;
  links: ReactNode;
};

const secondary = "rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 disabled:opacity-50";
const primary = "rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400";

export function TeacherRecordEdit<T extends TeacherEditRecord, D, P extends { expectedVersion: number }>(
  { initial, loadError, resource, destination, toDraft, request, read, receipt, describe, invalidInput, rejection, children, links }: RecordEditProps<T, D, P>,
) {
  const layout = usePageLayoutAccount();
  const scope = useContext(PageAccountContext);
  const fetchJson = usePageFetch();
  const capturePage = useCurrentPage();
  const router = useRouter();
  const busy = useRef(false);
  const resumeWrite = useRef<(() => boolean) | null>(null);
  const [phase, setPhase] = useState<"idle" | "saving" | "reading" | "saved">("idle");
  const [error, setError] = useState("");
  const [review, setReview] = useState<{ reason: string; latest?: T; failure?: string } | null>(null);
  const matches = initial && isSameObjectId(layout?.accountId, editOwner(initial));
  const opening = matches && initial?.status === "ACTIVE" ? initial : null;
  const [session, setSession] = useState(() => opening ? beginTeacherEdit(opening, toDraft) : null);
  const [observed, setObserved] = useState(matches ? initial : undefined);
  const [replacement, setReplacement] = useState<{
    session: NonNullable<typeof session>;
    version: number;
    isCurrent: () => boolean;
  } | null>(null);

  // The layout owns account lifetime, the page owns resource identity. A new
  // server render can establish the first valid basis, never replace a draft.
  if (!layout || layout.suspended) return <LayoutIdentityUnavailable />;
  if (initial && !matches) return <ErrorState status={403} />;
  if (!session) {
    if (opening) {
      setSession(beginTeacherEdit(opening, toDraft));
      return null;
    }
    return (
      <div className="space-y-3">
        <ErrorState
          title={`${resource}不可编辑`}
          description={loadError ?? `该${resource}已归档，请恢复后再编辑。`}
        />
        <RefreshButton label="重新加载详情" />
      </div>
    );
  }

  const { baseline, draft, reference } = session;
  // A newer RSC snapshot can invalidate a draft, never rebase it.
  if (matches && initial && isSameObjectId(initial.id, baseline.id) &&
    (!observed || initial.version > observed.version)) {
    setObserved(initial);
    return null;
  }
  if (phase === "idle" && !review && observed && observed.version > baseline.version) {
    setReview({ reason: observed.status === "ARCHIVED"
      ? `该${resource}已归档，请恢复后再核对。`
      : "记录已更新，请核对最新内容后再操作。" });
    return null;
  }
  const path = `${resource === "课程" ? "courses" : "classrooms"}/${encodeURIComponent(baseline.id)}`;
  const body = request(baseline, draft);
  const locked = phase !== "idle" || !!review;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current || locked || body === undefined) return;
    if (!body) {
      setError(invalidInput);
      return;
    }
    if (!scope?.canWrite()) {
      setError("暂时无法确认当前账号，请先核对登录状态。");
      return;
    }
    const current = capturePage();
    busy.current = true;
    setPhase("saving");
    setError("");
    try {
      const data = await fetchJson<unknown>(path, {
        method: "PATCH",
        expectedStatus: 200,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      }, () => (resume) => { resumeWrite.current = resume; });
      if (!current()) return;
      receipt(data, baseline, body);
    } catch (reason) {
      if (!current() || isPageAccountMismatch(reason)) return;
      if (isRecordVersionConflict(reason)) {
        setReview({ reason: "记录版本不一致，请核对最新内容后再操作。" });
      } else if (reason instanceof BrowserFetchJsonError && reason.status >= 400 && reason.status < 500) {
        const message = rejection(reason.status, reason.data);
        const archived = reason.status === 400 && safeGet<unknown>(reason.data, "message", null) ===
          (resource === "课程" ? "Archived courses cannot be updated" : "Archived classrooms cannot be updated");
        if (archived || [401, 403, 404].includes(reason.status)) setReview({ reason: message });
        else setError(message);
      } else {
        setReview({
          reason: resumeWrite.current ? PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE :
            "保存结果暂时无法确认。请核对最新内容，当前状态不能单独证明上次保存成功。",
        });
      }
      busy.current = false;
      setPhase("idle");
      return;
    }
    setPhase("saved");
    router.push(destination(baseline.id));
    router.refresh();
  };

  const compare = async () => {
    if (busy.current || !review) return;
    const current = capturePage();
    busy.current = true;
    setPhase("reading");
    setReview({ reason: review.reason, latest: review.latest });
    try {
      const previous = review.latest ?? baseline;
      const floor = observed && observed.version > previous.version ? observed : previous;
      const latest = await readTeacherEdit(fetchJson, path, read, floor, current);
      if (!current() || !latest) return;
      if (resumeWrite.current && !resumeWrite.current()) throw new Error("Unconfirmed account");
      resumeWrite.current = null;
      setReview({ reason: review.reason, latest });
    } catch (reason) {
      if (!current() || isPageAccountMismatch(reason)) return;
      const failure = reason instanceof BrowserFetchJsonError && [401, 403, 404].includes(reason.status)
        ? rejection(reason.status, reason.data)
        : "读取最新内容失败，请重新核对。";
      setReview({ ...review, failure });
    } finally {
      busy.current = false;
      if (current()) setPhase("idle");
    }
  };

  const superseded = review?.latest && observed && observed.version > review.latest.version;
  const compared = phase === "reading" || review?.failure || superseded ? undefined : review?.latest;
  const plan = planTeacherEditRestart(session, compared, toDraft, body);
  if (replacement && (replacement.session !== session || replacement.version !== plan?.next.baseline.version)) {
    setReplacement(null);
  }
  const restart = (keepReference: boolean) => {
    if (busy.current || !plan || !scope?.canWrite()) return;
    setSession(keepReference ? plan.next : { ...plan.next, reference: undefined });
    setReview(null);
  };

  return (
    <>
      <form onSubmit={submit} className="mt-4 grid min-w-0 gap-3 md:grid-cols-4">
        {children({ baseline, draft, change: (draft) => setSession({ ...session, draft }), locked })}
        <div className="col-span-full flex flex-wrap items-center gap-3">
          <button type="submit" disabled={locked || body === undefined} className={primary}>
            {phase === "saving" ? "保存中..." : "保存修改"}
          </button>
          {links}
        </div>
      </form>
      {phase === "saved" && <p role="status" className="mt-3 text-sm text-emerald-700">{resource}更新成功。</p>}
      {error && <p role="alert" className="mt-3 text-sm text-red-800">{error}</p>}
      {review && (
        <div className="mt-4 space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
          <p role="alert">{review.reason} 原草稿已保留。</p>
          <div className="grid gap-3 md:grid-cols-2">
            <Preview title="本地草稿" text={describe(draft)} />
            {compared && <Preview title="最新服务端内容" text={describe(toDraft(compared))} />}
          </div>
          {review.failure && <p role="alert">{review.failure}</p>}
          {superseded && !review.failure && <p role="status">记录已更新，请重新核对。</p>}
          {compared?.status === "ARCHIVED" && (
            <p role="status">该{resource}已归档，暂时无法编辑。恢复后请重新核对。</p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={secondary} disabled={phase === "reading"} onClick={compare}>
              {phase === "reading" ? "核对中..." : "核对最新内容"}
            </button>
            {plan && (
              <>
                <button type="button" className={secondary} onClick={() => restart(false)}>
                  {plan.requiresConfirmation ? "放弃本轮草稿和上一份参考原稿，采用最新记录" : "放弃草稿"}
                </button>
                <button
                  type="button"
                  className={primary}
                  onClick={() => {
                    if (plan.requiresConfirmation) {
                      setReplacement({ session, version: plan.next.baseline.version, isCurrent: capturePage() });
                    } else {
                      restart(true);
                    }
                  }}
                >
                  基于最新记录重新编辑
                </button>
                {replacement && (
                  <ConfirmDialog
                    title="替换上一份参考原稿？"
                    description="重新编辑后，将保留本轮草稿作为参考，并替换上一份参考原稿。若仍需上一份原稿，请先取消并复制其中的内容。"
                    confirmLabel="替换并重新编辑"
                    destructive
                    onCancel={() => setReplacement(null)}
                    onConfirm={() => {
                      setReplacement(null);
                      if (replacement.isCurrent()) restart(true);
                    }}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}
      {reference !== undefined && (
        <div className="mt-4 rounded-md bg-zinc-50 p-3 text-sm text-zinc-700">
          <Preview title="上一份参考原稿（仅供参考，未合并）" text={describe(reference)} />
        </div>
      )}
    </>
  );
}

function Preview({ title, text }: { title: string; text: string }) {
  return (
    <div className="min-w-0">
      <p className="font-semibold">{title}</p>
      <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
    </div>
  );
}

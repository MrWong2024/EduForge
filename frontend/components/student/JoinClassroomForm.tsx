"use client";

import { useContext, useRef, useState } from "react";
import type { SubmitEventHandler } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/blocks/ConfirmDialog";
import { ErrorState } from "@/components/blocks/ErrorState";
import { isDefiniteCreateRejection, isPageAccountMismatch, readCurrentPageAccount } from "@/lib/api/browser-client";
import { isObjectIdString, isSameObjectId } from "@/lib/api/object-id";
import { PAGE_ACCOUNT_MISMATCH_MESSAGE, PAGE_ACCOUNT_UNAVAILABLE_MESSAGE } from "@/lib/api/page-account";
import { isNextRecordVersion, isRecordVersion, isRecordVersionConflict } from "@/lib/api/record-version";
import { toEnrollmentResponse } from "@/lib/api/types-teacher";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { paths } from "@/lib/routes/paths";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { safeGet } from "@/lib/ui/format";
import { getCommonErrorSummary } from "@/lib/ui/status";

type RejoinConfirmation = {
  joinCode: string;
  studentId: string;
  classroomId: string;
  expectedVersion: number;
};

type JoinResult =
  | { kind: "confirm"; confirmation: RejoinConfirmation }
  | { kind: "rejected" | "account" | "unknown"; status?: number; summary: string };

const unknownJoin = {
  kind: "unknown",
  summary: "暂时无法确认加入结果，请先核对学生看板。看板未显示该班级也不能证明加入失败。",
} as const;

export const normalizeJoinCodeInput = (value: string): string =>
  value.replace(/[a-z]/g, (letter) => letter.toUpperCase());

export async function submitJoinClassroom(
  joinCode: string,
  studentId: string,
  request: (path: string, init: RequestInit & { expectedStatus: number }) => Promise<unknown>,
  confirmation?: RejoinConfirmation,
): Promise<JoinResult | null> {
  const normalizedJoinCode = joinCode.trim();
  if (!normalizedJoinCode) {
    return { kind: "rejected", summary: "请输入班级加入码后再提交。" };
  }
  if (!isObjectIdString(studentId)) {
    return { kind: "account", summary: PAGE_ACCOUNT_UNAVAILABLE_MESSAGE };
  }
  if (confirmation && (
    confirmation.joinCode !== normalizedJoinCode ||
    !isSameObjectId(confirmation.studentId, studentId)
  )) {
    return { kind: "rejected", summary: "原确认已失效，请核对后重新发起加入。" };
  }

  try {
    const payload = await request("classrooms/join", {
      method: "POST",
      expectedStatus: 201,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(confirmation ? {
        joinCode: confirmation.joinCode,
        classroomId: confirmation.classroomId,
        expectedVersion: confirmation.expectedVersion,
      } : { joinCode: normalizedJoinCode }),
    });
    const classroom = toEnrollmentResponse(payload);
    const { enrollment } = classroom;
    if (
      classroom.status !== "ACTIVE" || classroom.joinCode !== normalizedJoinCode ||
      !isSameObjectId(enrollment.userId, studentId) || enrollment.status !== "ACTIVE" ||
      (confirmation && (
        !isSameObjectId(classroom.id, confirmation.classroomId) ||
        !isNextRecordVersion(confirmation.expectedVersion, enrollment.version)
      ))
    ) return unknownJoin;
    return null;
  } catch (error) {
    if (isPageAccountMismatch(error)) {
      return { kind: "account", summary: PAGE_ACCOUNT_MISMATCH_MESSAGE };
    }
    if (!isDefiniteCreateRejection(error)) return unknownJoin;
    if (isRecordVersionConflict(error)) {
      return {
        kind: "rejected",
        status: 409,
        summary: "成员关系已变化，请核对后重新发起加入。",
      };
    }
    if (
      !confirmation && error.status === 409 &&
      safeGet<unknown>(error.data, "code", null) === "ENROLLMENT_REJOIN_REQUIRED"
    ) {
      const classroomId = safeGet<unknown>(error.data, "classroomId", null);
      const version = safeGet<unknown>(error.data, "enrollmentVersion", null);
      if (isObjectIdString(classroomId) && isRecordVersion(version)) {
        return {
          kind: "confirm",
          confirmation: {
            studentId, joinCode: normalizedJoinCode, classroomId, expectedVersion: version,
          },
        };
      }
    }

    const summaryByStatus: Partial<Record<number, string>> = {
      400: "加入码无效或班级不存在，请检查后重试。",
      403: "当前账号无权限加入该班级。",
      404: "加入码无效或班级不存在，请检查后重试。",
      409: "加入请求被拒绝，请核对加入码及班级状态。",
    };
    const archived =
      error.status === 400 &&
      safeGet<unknown>(error.data, "message", undefined) === "Classroom is archived";
    return {
      kind: "rejected",
      status: error.status,
      summary: archived
        ? "该班级已归档，暂时无法加入。请联系任课教师确认。"
        : summaryByStatus[error.status] ?? getCommonErrorSummary(error.status, "加入班级"),
    };
  }
}

export function JoinClassroomForm() {
  const fetchJson = usePageFetch();
  const account = useContext(PageAccountContext);
  const router = useRouter();
  const captureCurrentPage = useCurrentPage();
  const [joinCode, setJoinCode] = useState("");
  const submitLocked = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [result, setResult] = useState<JoinResult | null>(null);
  const blocked = isSubmitting || result?.kind === "unknown" || result?.kind === "account";

  const submit = async (confirmation?: RejoinConfirmation) => {
    if (submitLocked.current || blocked) return;
    if (!account?.canWrite()) {
      setResult({ kind: "account", summary: PAGE_ACCOUNT_UNAVAILABLE_MESSAGE });
      return;
    }

    const isOriginalPage = captureCurrentPage();
    const isOriginalAccount = account.capture();
    submitLocked.current = true;
    setIsSubmitting(true);
    setResult(null);

    const outcome = await submitJoinClassroom(joinCode, account.expectedUserId, fetchJson, confirmation);
    if (!isOriginalPage() || !isOriginalAccount()) return;
    if (outcome?.kind === "confirm") {
      // The 409 carries a new decision for this student, outside the successful-write probe.
      const identity = await readCurrentPageAccount(outcome.confirmation.studentId);
      if (!isOriginalPage() || !isOriginalAccount()) return;
      if (identity === "mismatch") {
        account.onMismatch();
        return;
      }
      if (identity === "unavailable") {
        setResult({ kind: "account", summary: PAGE_ACCOUNT_UNAVAILABLE_MESSAGE });
        setIsSubmitting(false);
        return;
      }
    }
    if (!account.canWrite()) {
      setResult({ kind: "account", summary: "请先确认当前账号并核对加入结果，暂勿重复提交。" });
      setIsSubmitting(false);
      return;
    }
    if (outcome) {
      setResult(outcome);
      submitLocked.current = outcome.kind === "unknown" || outcome.kind === "account";
      setIsSubmitting(false);
      return;
    }

    router.push(paths.student.dashboard);
    router.refresh();
  };

  const handleSubmit: SubmitEventHandler<HTMLFormElement> = (event) => {
    event.preventDefault();
    if (result?.kind !== "confirm") void submit();
  };

  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1">
          <label className="block text-sm font-medium text-zinc-800" htmlFor="join-code-input">
            班级加入码
          </label>
          <input
            id="join-code-input"
            type="text"
            required
            value={joinCode}
            disabled={blocked}
            onChange={(event) => {
              setJoinCode(normalizeJoinCodeInput(event.target.value));
              setResult(null);
            }}
            className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm outline-none focus:border-zinc-500"
            placeholder="例如：ABCD12"
          />
        </div>

        <button
          type="submit"
          disabled={blocked}
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-500"
        >
          {isSubmitting ? "加入中..." : "加入班级"}
        </button>
      </form>

      {result?.kind === "confirm" ? (
        <ConfirmDialog
          title="确认重新加入班级"
          description="你曾被移出该班级，请确认是否重新加入。"
          confirmLabel="重新加入"
          onCancel={() => setResult(null)}
          onConfirm={() => void submit(result.confirmation)}
        />
      ) : result?.kind === "unknown" ? (
        <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <p role="status">{result.summary}</p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Link
              href={paths.student.dashboard}
              target="_blank"
              rel="noopener noreferrer"
              prefetch={false}
              className="text-blue-700 underline"
            >
              查看学生看板（新标签页）
            </Link>
            <button
              type="button"
              className="rounded-md border border-amber-300 px-3 py-1.5 hover:bg-amber-100"
              onClick={() => {
                setResult(null);
                submitLocked.current = false;
              }}
            >
              已核对，结束本次操作
            </button>
          </div>
        </div>
      ) : result ? (
        <div role="alert" className="mt-4">
          <ErrorState
            status={result.status}
            title={result.kind === "account" ? "请先确认页面账号" : "本次加入请求未通过"}
            description={result.summary}
          />
        </div>
      ) : null}
    </section>
  );
}

"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import { getAuthError, type AuthError } from "@/lib/auth/auth-errors";
import {
  PASSWORD_RULES,
  validateNewPassword,
  validatePassword,
} from "@/lib/auth/password-policy";
import { useCurrentPage } from "@/lib/routes/use-current-page";

type ChangePasswordFormProps = {
  reviewAccount: () => Promise<boolean>;
  unavailable: boolean;
};

export function ChangePasswordForm({ reviewAccount, unavailable }: ChangePasswordFormProps) {
  const fetchJson = usePageFetch();
  const capturePage = useCurrentPage();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<AuthError | null>(null);
  const busyRef = useRef(false);
  const needsReview = errorState?.recovery === "review-account";

  const handleReview = async () => {
    if (!needsReview || busyRef.current) return;
    const current = capturePage();
    busyRef.current = true;
    setBusy(true);
    try {
      const confirmed = await reviewAccount();
      if (!current()) return;
      if (confirmed) {
        setErrorState(null);
        setSuccessMessage("已重新读取账户信息，请核对后再决定是否修改密码。");
      }
    } finally {
      busyRef.current = false;
      if (current()) setBusy(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current || needsReview || unavailable) {
      return;
    }

    setSuccessMessage(null);
    const currentValidation = validatePassword(currentPassword, "current");
    if (currentValidation.error) {
      setErrorState({ summary: currentValidation.error });
      return;
    }
    const newValidation = validateNewPassword(newPassword, confirmPassword, currentPassword);
    if (newValidation.error) {
      setErrorState({ summary: newValidation.error });
      return;
    }

    const current = capturePage();
    busyRef.current = true;
    setBusy(true);
    setErrorState(null);

    try {
      await fetchJson<{ ok?: boolean }>("users/me/change-password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          currentPassword,
          newPassword: newValidation.value,
        }),
      });

      if (!current()) return;
      setSuccessMessage("密码已修改成功。当前登录状态已保留，其他历史会话已失效。");
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
    } catch (error) {
      if (current()) setErrorState(getAuthError(error, "change"));
    } finally {
      busyRef.current = false;
      if (current()) setBusy(false);
    }
  };

  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="text-base font-semibold text-zinc-900">修改密码</h2>
      <p className="mt-1 text-sm text-zinc-600">修改后当前会话保留，其他历史会话将自动失效。</p>

      <form onSubmit={handleSubmit} className={unavailable ? "hidden" : "mt-4 grid gap-3 md:max-w-xl"}>
        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">当前密码</span>
          <input
            type="password"
            autoComplete="current-password"
            disabled={busy}
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          />
          <span className="mt-1 block text-xs text-zinc-500">{PASSWORD_RULES.current}</span>
        </label>

        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">新密码</span>
          <input
            type="password"
            autoComplete="new-password"
            disabled={busy}
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          />
          <span className="mt-1 block text-xs text-zinc-500">{PASSWORD_RULES.new}</span>
        </label>

        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">确认新密码</span>
          <input
            type="password"
            autoComplete="new-password"
            disabled={busy}
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          />
        </label>

        <div>
          <button
            type="submit"
            disabled={busy || needsReview}
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
          >
            {busy && !needsReview ? "提交中..." : "确认修改密码"}
          </button>
        </div>
      </form>

      {successMessage ? <p className="mt-3 text-sm text-emerald-700">{successMessage}</p> : null}

      {errorState ? (
        <div className="mt-4">
          <ErrorState status={errorState.status} title="修改密码提示" description={errorState.summary} />
          {needsReview ? (
            <div className="mt-3 text-sm">
              {unavailable && !busy ? (
                <p role="alert" className="mb-2 text-red-800">暂时无法读取最新账户信息，请稍后重试。</p>
              ) : null}
              <button
                type="button"
                disabled={busy}
                onClick={handleReview}
                className="rounded-md border border-zinc-300 px-3 py-2 disabled:opacity-50"
              >
                {busy ? "读取中..." : "重新读取账户信息"}
              </button>
            </div>
          ) : errorState.recovery ? (
            <div className="mt-3 text-sm">
              <p className="mb-2 text-zinc-600">
                如仍处于登录状态，请先通过顶部“退出登录”，再重新登录核实；改密结果不确定时可尝试新密码。
              </p>
              <div className="flex flex-wrap gap-4">
                <Link href="/login" className="text-zinc-600 underline underline-offset-4 hover:text-zinc-900">
                  重新登录核实
                </Link>
                {errorState.recovery === "reset" ? (
                  <Link href="/forgot-password" className="text-zinc-600 underline underline-offset-4 hover:text-zinc-900">
                    申请密码重置
                  </Link>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

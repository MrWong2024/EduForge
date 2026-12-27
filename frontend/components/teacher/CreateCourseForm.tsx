"use client";

import { useContext, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ErrorState } from "@/components/blocks/ErrorState";
import { CreateOutcomeReview } from "@/components/teacher/CreateOutcomeReview";
import { isDefiniteCreateRejection } from "@/lib/api/browser-client";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { buildErrorDescription, extractRawDetail } from "@/lib/api/error-presenter";
import type { CreateCourseRequest } from "@/lib/api/types-teacher";
import { createTeacherResource } from "@/lib/teacher-resource-lifecycle";
import {
  normalizeTaskCourseLabel,
  TASK_COURSE_LABEL_FORM_OPTIONS,
} from "@/lib/learning-tasks/course-labels";
import { paths } from "@/lib/routes/paths";
import { useCurrentPage } from "@/lib/routes/use-current-page";

type CreateCourseFormErrorState = {
  status?: number;
  description: string;
};

const getTermPlaceholder = (date = new Date()): string => {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;

  if (month === 1) {
    return `例如 ${year - 1} 秋`;
  }

  if (month >= 2 && month <= 7) {
    return `例如 ${year} 春`;
  }

  return `例如 ${year} 秋`;
};

const getCreateErrorSummary = (status: number): string => {
  if (status === 401) {
    return "登录状态已失效，请重新登录。";
  }
  if (status === 403) {
    return "无权限执行该操作。";
  }
  if (status === 404) {
    return "功能未启用、不可用或资源不存在。";
  }
  if (status >= 500) {
    return "操作失败，请稍后重试。";
  }
  return "操作失败，请稍后重试。";
};

export function CreateCourseForm({ listAvailable }: { listAvailable: boolean }) {
  const fetchJson = usePageFetch();
  const pageAccount = useContext(PageAccountContext);
  const router = useRouter();
  const captureCurrentPage = useCurrentPage();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [term, setTerm] = useState("");
  const [courseLabel, setCourseLabel] = useState("");
  const submitLocked = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isNavigating, startNavigation] = useTransition();
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<CreateCourseFormErrorState | null>(null);
  const [outcomeUncertain, setOutcomeUncertain] = useState(false);
  const isLocked = isSubmitting || isNavigating;
  const termPlaceholder = getTermPlaceholder();

  useEffect(() => {
    if (successMessage && !isLocked) {
      submitLocked.current = false;
    }
  }, [isLocked, successMessage]);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitLocked.current || isLocked || outcomeUncertain || !pageAccount?.canWrite()) {
      return;
    }

    const trimmedCode = code.trim();
    const trimmedName = name.trim();
    const trimmedTerm = term.trim();
    const normalizedCourseLabel = normalizeTaskCourseLabel(courseLabel);

    if (!trimmedCode || !trimmedName || !trimmedTerm) {
      setErrorState({
        description: "请填写课程代码、课程名称和学期。",
      });
      return;
    }

    const requestBody: CreateCourseRequest = {
      code: trimmedCode,
      name: trimmedName,
      term: trimmedTerm,
    };
    if (normalizedCourseLabel) {
      requestBody.courseLabel = normalizedCourseLabel;
    }

    const isOriginalPage = captureCurrentPage();
    submitLocked.current = true;
    setIsSubmitting(true);
    setSuccessMessage(null);
    setErrorState(null);

    let courseId: string;
    try {
      courseId = await createTeacherResource(fetchJson, pageAccount.expectedUserId, {
        resource: "course",
        body: requestBody,
      });
    } catch (error) {
      if (!isOriginalPage()) return;
      if (isDefiniteCreateRejection(error)) {
        const summary = getCreateErrorSummary(error.status);
        const detail = extractRawDetail(error);
        setErrorState({
          status: error.status,
          description: buildErrorDescription(summary, detail),
        });
        submitLocked.current = false;
      } else {
        setOutcomeUncertain(true);
      }
      setIsSubmitting(false);
      return;
    }

    if (!isOriginalPage()) return;
    startNavigation(() => {
      router.push(paths.teacher.courseOverview(courseId));
      setCode("");
      setName("");
      setTerm("");
      setCourseLabel("");
      setSuccessMessage("课程已创建。");
      setIsSubmitting(false);
    });
  };

  // Keep the draft and the creation review gate across a failed list refresh.
  if (!listAvailable) return null;

  return (
    <section id="create-course-form" className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="text-base font-semibold text-zinc-900">创建课程</h2>
      <p className="mt-1 text-sm text-zinc-600">
        填写最小信息后创建课程，成功后将自动进入课程总览。
      </p>

      <form onSubmit={handleSubmit} className="mt-4 grid gap-3 md:grid-cols-4">
        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">课程代码</span>
          <input
            value={code}
            disabled={isLocked}
            onChange={(event) => setCode(event.target.value)}
            placeholder="例如 CS101"
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          />
        </label>

        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">课程名称</span>
          <input
            value={name}
            disabled={isLocked}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如 程序设计基础"
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          />
        </label>

        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">学期</span>
          <input
            value={term}
            disabled={isLocked}
            onChange={(event) => setTerm(event.target.value)}
            placeholder={termPlaceholder}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          />
        </label>

        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">课程分类</span>
          <select
            value={courseLabel}
            disabled={isLocked}
            onChange={(event) => setCourseLabel(event.target.value)}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          >
            <option value="">未分类（可不选）</option>
            {TASK_COURSE_LABEL_FORM_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>

        <div className="md:col-span-4">
          <button
            type="submit"
            disabled={isLocked || outcomeUncertain}
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
          >
            {isLocked ? "创建中..." : "创建课程"}
          </button>
        </div>
      </form>

      {successMessage ? <p className="mt-3 text-sm text-emerald-700">{successMessage}</p> : null}

      {outcomeUncertain ? (
        <CreateOutcomeReview
          listHref={paths.teacher.courses}
          listLabel="查看课程列表"
          onConfirm={() => {
            setOutcomeUncertain(false);
            submitLocked.current = false;
          }}
        />
      ) : null}

      {errorState ? (
        <div className="mt-4">
          <ErrorState status={errorState.status} title="创建课程失败" description={errorState.description} />
        </div>
      ) : null}
    </section>
  );
}

"use client";

import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ErrorState } from "@/components/blocks/ErrorState";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { CreateOutcomeReview } from "@/components/teacher/CreateOutcomeReview";
import {
  BrowserFetchJsonError,
  isDefiniteCreateRejection,
  readCurrentPageAccount,
  type PageAccountScope,
} from "@/lib/api/browser-client";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import { buildErrorDescription, extractRawDetail } from "@/lib/api/error-presenter";
import {
  type CreateClassroomRequest,
  toClassroomCreateResponse,
  toCourseListResponse,
} from "@/lib/api/types-teacher";
import {
  checkClassroomCreationCoursePage,
  classroomCoursePagePath,
  mergeClassroomCourseOptions,
  readClassroomCreationCourse,
  selectClassroomCreationCourseId,
  type ClassroomCreationCourses,
  type ClassroomCourseDetailResult,
  type ClassroomCourseOption,
} from "@/lib/classroom-creation-courses";
import { paths } from "@/lib/routes/paths";
import { useCurrentPage } from "@/lib/routes/use-current-page";

type CreateClassroomFormErrorState = {
  status?: number;
  description: string;
};

type CoursePageSnapshot = Pick<ClassroomCreationCourses, "courses" | "nextPage">;

type LoadedCoursePages = CoursePageSnapshot & {
  source: CoursePageSnapshot;
  status: "loading" | "ready" | "empty" | "mismatch" | "unverified" | "failed";
};

type CourseSelectionCheck = {
  source: CoursePageSnapshot;
  courseId: string;
} & (ClassroomCourseDetailResult | { status: "failed" });

const NO_COURSES: ClassroomCourseOption[] = [];
const UNAVAILABLE_COURSES: ClassroomCreationCourses = {
  courses: NO_COURSES,
  accountId: null,
  coursesUnverified: true,
  initialCourseId: undefined,
  targetUnavailable: false,
  nextPage: undefined,
};

async function checkCourseReadAccount(
  pageAccount: PageAccountScope | undefined,
  isCurrent: () => boolean,
) {
  if (!pageAccount || !isCurrent()) return;
  const isCurrentAccount = pageAccount.capture();
  // A new identity read can confirm a switch in this tab's shared session.
  const currentUserId = await readCurrentPageAccount();
  if (currentUserId && currentUserId !== pageAccount.expectedUserId && isCurrent() && isCurrentAccount()) {
    pageAccount.onMismatch();
  }
}

const getClassroomNamePlaceholder = (date = new Date()): string => {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;

  if (month === 1) {
    return `例如 ${year - 1} 秋-1 班`;
  }

  if (month >= 2 && month <= 7) {
    return `例如 ${year} 春-1 班`;
  }

  return `例如 ${year} 秋-1 班`;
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
  return "操作失败，请稍后重试。";
};

export function CreateClassroomForm({ creationCourses }: { creationCourses: ClassroomCreationCourses | null }) {
  const {
    courses: initialCourses,
    accountId,
    coursesUnverified,
    initialCourseId: openingCourseId,
    targetUnavailable,
    nextPage: initialNextPage,
  } = creationCourses ?? UNAVAILABLE_COURSES;
  const fetchJson = usePageFetch();
  const pageAccount = useContext(PageAccountContext);
  const router = useRouter();
  const captureCurrentPage = useCurrentPage();
  const courseAccountMismatch = accountId !== null && accountId !== pageAccount?.expectedUserId;
  const coursesUnavailable = courseAccountMismatch || coursesUnverified;
  const firstPage = useMemo(
    () => ({ courses: initialCourses, nextPage: initialNextPage }),
    [initialCourses, initialNextPage],
  );
  const courses = coursesUnavailable ? NO_COURSES : firstPage.courses;
  const initialCourseId = coursesUnavailable ? undefined : openingCourseId;
  const nextPage = coursesUnavailable ? undefined : firstPage.nextPage;
  const activeFirstPage = useRef<CoursePageSnapshot | null>(null);
  const loadingPage = useRef<CoursePageSnapshot | null>(null);
  const [loadedPages, setLoadedPages] = useState<LoadedCoursePages>();
  const [selectionCheck, setSelectionCheck] = useState<CourseSelectionCheck>();
  const [selectedCourseId, setSelectedCourseId] = useState(initialCourseId);
  const [name, setName] = useState("");
  const submitLocked = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isNavigating, startNavigation] = useTransition();
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<CreateClassroomFormErrorState | null>(null);
  const [outcomeUncertain, setOutcomeUncertain] = useState(false);
  const isLocked = isSubmitting || isNavigating;
  const classroomNamePlaceholder = getClassroomNamePlaceholder();
  const appliedPages = loadedPages?.source === firstPage ? loadedPages : undefined;
  const pagedCourses = useMemo(
    () => appliedPages === undefined
      ? courses
      : mergeClassroomCourseOptions(courses, appliedPages.courses),
    [courses, appliedPages],
  );
  const selectedCourseOutsidePages = !coursesUnavailable && !targetUnavailable &&
    selectedCourseId !== undefined &&
    !pagedCourses.some((course) => course.id === selectedCourseId);
  const appliedCheck = selectionCheck?.source === firstPage && selectionCheck.courseId === selectedCourseId
    ? selectionCheck
    : undefined;
  const availableCourses = selectedCourseOutsidePages && appliedCheck?.status === "confirmed"
    ? [...pagedCourses, appliedCheck.course]
    : pagedCourses;
  const courseId = selectClassroomCreationCourseId(availableCourses, selectedCourseId ?? initialCourseId);
  const hasVerifiedCourse = !coursesUnavailable && !targetUnavailable && Boolean(courseId);
  const nextPageToLoad = appliedPages === undefined ? nextPage : appliedPages.nextPage;
  const isLoadingMore = appliedPages?.status === "loading";
  const showForm = availableCourses.length > 0 || selectedCourseOutsidePages;
  let selectionMessage: string | null = null;
  if (selectedCourseOutsidePages && !courseId) {
    if (appliedCheck?.status === "mismatch") {
      selectionMessage = "所选课程与此页面账号不一致。";
    } else if (appliedCheck?.status === "unverified") {
      selectionMessage = "暂时无法确认所选课程。";
    } else if (appliedCheck?.status === "failed") {
      selectionMessage = "读取所选课程失败。";
    } else {
      selectionMessage = "正在核对所选课程…";
    }
  }

  useLayoutEffect(() => {
    activeFirstPage.current = firstPage;
    return () => {
      activeFirstPage.current = null;
    };
  }, [firstPage]);

  useEffect(() => {
    if (!courseAccountMismatch) return;

    const isOriginalPage = captureCurrentPage();
    void checkCourseReadAccount(
      pageAccount, () => isOriginalPage() && activeFirstPage.current === firstPage,
    );
  }, [captureCurrentPage, courseAccountMismatch, firstPage, pageAccount]);

  useEffect(() => {
    if (!selectedCourseOutsidePages || selectedCourseId === undefined) {
      return;
    }

    let current = true;
    const check = { source: firstPage, courseId: selectedCourseId };
    const isOriginalPage = captureCurrentPage();
    const isCurrent = () => current && isOriginalPage() && activeFirstPage.current === firstPage;
    void readClassroomCreationCourse(
      selectedCourseId,
      pageAccount?.expectedUserId ?? null,
      (id) => fetchJson<unknown>(`courses/${encodeURIComponent(id)}`),
    ).then(
      (result) => {
        if (!isCurrent()) return;
        setSelectionCheck({ ...check, ...result });
        if (result.status === "mismatch") {
          void checkCourseReadAccount(pageAccount, isCurrent);
        }
      },
      (error: unknown) => {
        if (isCurrent()) {
          // The browser's 404 does not identify the account used by this read.
          const missing = error instanceof BrowserFetchJsonError && error.status === 404;
          setSelectionCheck({ ...check, status: missing ? "unverified" : "failed" });
          if (missing) void checkCourseReadAccount(pageAccount, isCurrent);
        }
      },
    );

    return () => {
      current = false;
    };
  }, [captureCurrentPage, fetchJson, firstPage, pageAccount, selectedCourseId, selectedCourseOutsidePages]);

  useEffect(() => {
    if (successMessage && !isLocked) {
      submitLocked.current = false;
    }
  }, [isLocked, successMessage]);

  const handleLoadMore = async () => {
    if (targetUnavailable || loadingPage.current === firstPage || isLoadingMore || nextPageToLoad === undefined) {
      return;
    }

    const pending: LoadedCoursePages = {
      source: firstPage,
      courses: appliedPages?.courses ?? [],
      nextPage: nextPageToLoad,
      status: "loading",
    };
    loadingPage.current = firstPage;
    setLoadedPages(pending);
    const isOriginalPage = captureCurrentPage();
    const isCurrent = () => isOriginalPage() && activeFirstPage.current === firstPage;
    try {
      const payload = await fetchJson<unknown>(classroomCoursePagePath(nextPageToLoad));
      if (!isCurrent()) return;

      const result = checkClassroomCreationCoursePage(
        toCourseListResponse(payload),
        nextPageToLoad,
        pageAccount?.expectedUserId ?? null,
      );
      if (result.status === "ready") {
        setLoadedPages({
          ...pending,
          courses: mergeClassroomCourseOptions(pending.courses, result.courses),
          nextPage: result.nextPage,
          status: "ready",
        });
      } else {
        setLoadedPages({ ...pending, status: result.status });
        if (result.status === "mismatch" || result.status === "empty") {
          void checkCourseReadAccount(pageAccount, isCurrent);
        }
      }
    } catch {
      if (isCurrent()) {
        setLoadedPages({ ...pending, status: "failed" });
      }
    } finally {
      if (loadingPage.current === firstPage) {
        loadingPage.current = null;
      }
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!hasVerifiedCourse || submitLocked.current || isLocked || outcomeUncertain) {
      return;
    }
    const trimmedName = name.trim();

    if (!trimmedName) {
      setErrorState({
        description: "请填写班级名称。",
      });
      return;
    }

    const requestBody: CreateClassroomRequest = {
      courseId,
      name: trimmedName,
    };

    const isOriginalPage = captureCurrentPage();
    submitLocked.current = true;
    setSelectedCourseId(courseId);
    setIsSubmitting(true);
    setSuccessMessage(null);
    setErrorState(null);

    let classroomId: string | undefined;
    try {
      const payload = await fetchJson<unknown>("classrooms", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(requestBody),
      });

      const response = toClassroomCreateResponse(payload);
      if (response.status !== "ACTIVE") throw new Error("Unexpected classroom create response");
      classroomId = response.id;
    } catch (error) {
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

    startNavigation(() => {
      if (isOriginalPage()) {
        if (classroomId) {
          router.push(paths.teacher.classroomDashboard(classroomId));
        } else {
          router.push(paths.teacher.classrooms);
          router.refresh();
        }
      }
      setName("");
      setSuccessMessage("班级已创建。");
      setIsSubmitting(false);
    });
  };

  // Keep this form instance for recovery in the same entry while both lists are required.
  if (!creationCourses) return null;

  return (
    <section id="create-classroom-form" className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="text-base font-semibold text-zinc-900">创建班级</h2>
      <p className="mt-1 text-sm text-zinc-600">
        先选择课程再创建班级，成功后将自动进入班级看板。
      </p>

      {coursesUnavailable ? (
        <div className="mt-3 text-sm text-amber-800">
          <p role="status">
            {courseAccountMismatch ? "课程列表与此页面账号不一致。" : "暂时无法确认课程归属。"}
          </p>
          <RefreshButton label="重新核对课程" />
        </div>
      ) : targetUnavailable ? (
        <p className="mt-3 text-sm text-amber-800">
          无法确认入口指定的课程。请
          <Link href={paths.teacher.classrooms} className="text-blue-700 underline">
            返回班级列表重新选择课程
          </Link>
          。
        </p>
      ) : !showForm && nextPageToLoad === undefined ? (
        <p className="mt-3 text-sm text-amber-700">当前暂无可选课程，请先在课程页创建课程。</p>
      ) : showForm ? (
        <form onSubmit={handleSubmit} className="mt-4 grid gap-3 md:grid-cols-2">
          <div className="text-sm">
            <label>
              <span className="mb-1 block text-zinc-700">所属课程</span>
              <select
                value={courseId}
                disabled={isLocked || availableCourses.length === 0}
                onChange={(event) => setSelectedCourseId(event.target.value)}
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                {!courseId ? <option value="" disabled>请选择课程</option> : null}
                {availableCourses.map((course) => (
                  <option key={course.id} value={course.id}>
                    {(course.code ?? "未命名课程") + " - " + (course.name ?? "未命名课程")}
                  </option>
                ))}
              </select>
            </label>
            {selectionMessage ? (
              <div className="mt-1 text-amber-800">
                <p role="status">{selectionMessage}</p>
                {appliedCheck ? <RefreshButton label="重试核对所选课程" /> : null}
              </div>
            ) : null}
          </div>

          <label className="block text-sm">
            <span className="mb-1 block text-zinc-700">班级名称</span>
            <input
              value={name}
              disabled={isLocked}
              onChange={(event) => setName(event.target.value)}
              placeholder={classroomNamePlaceholder}
              className="w-full rounded-md border border-zinc-300 px-3 py-2"
            />
          </label>

          <div className="md:col-span-2">
            <button
              type="submit"
              disabled={isLocked || outcomeUncertain || !hasVerifiedCourse}
              className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
            >
              {isLocked ? "创建中..." : "创建班级"}
            </button>
          </div>
        </form>
      ) : null}

      {!targetUnavailable && nextPageToLoad !== undefined ? (
        <button
          type="button"
          onClick={handleLoadMore}
          disabled={isLoadingMore}
          className="mt-3 rounded-md border border-zinc-300 px-3 py-2 text-sm text-zinc-700 hover:bg-zinc-50 disabled:opacity-60"
        >
          {isLoadingMore ? "正在加载课程…" : "加载更多课程"}
        </button>
      ) : null}
      {appliedPages?.status === "failed" ? (
        <p role="status" className="mt-2 text-sm text-amber-800">加载更多课程失败，请重试。</p>
      ) : null}
      {appliedPages?.status === "mismatch" ? (
        <p role="status" className="mt-2 text-sm text-amber-800">加载的课程与此页面账号不一致。</p>
      ) : null}
      {appliedPages?.status === "unverified" ? (
        <p role="status" className="mt-2 text-sm text-amber-800">暂时无法确认新增课程归属，请重试。</p>
      ) : null}
      {appliedPages?.status === "empty" ? (
        <p role="status" className="mt-2 text-sm text-zinc-600">本次未返回更多课程。</p>
      ) : null}

      {successMessage ? <p className="mt-3 text-sm text-emerald-700">{successMessage}</p> : null}

      {outcomeUncertain && hasVerifiedCourse ? (
        <CreateOutcomeReview
          listHref={paths.teacher.classrooms}
          listLabel="查看班级列表"
          onConfirm={() => {
            setOutcomeUncertain(false);
            submitLocked.current = false;
          }}
        />
      ) : null}

      {errorState ? (
        <div className="mt-4">
          <ErrorState status={errorState.status} title="创建班级失败" description={errorState.description} />
        </div>
      ) : null}
    </section>
  );
}

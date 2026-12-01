import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState } from "@/components/blocks/EmptyState";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { Tabs } from "@/components/blocks/Tabs";
import { CreateCourseForm } from "@/components/teacher/CreateCourseForm";
import { CourseLifecycleActions } from "@/components/teacher/CourseLifecycleActions";
import { TeacherLifecycleList, TeacherLifecycleListSummary } from "@/components/teacher/TeacherLifecycleList";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { buildErrorDescription, extractRawDetail } from "@/lib/api/error-presenter";
import {
  toCourseListResponse,
  type CourseStatus,
} from "@/lib/api/types-teacher";
import {
  isUnclassifiedTaskCourseLabel,
  toTaskCourseLabelDisplayText,
} from "@/lib/learning-tasks/course-labels";
import { paths } from "@/lib/routes/paths";
import { findLastPageForOutOfRangeRequest } from "@/lib/routes/teacher-list-pagination";
import { getCommonErrorSummary, getCourseStatusLabel } from "@/lib/ui/status";
import { getSingleSearchParam, parsePositiveInt, toDisplayText } from "@/lib/ui/format";

export const metadata: Metadata = {
  title: "课程列表",
};

const COURSE_STATUS_VIEW_VALUES = ["active", "archived", "all"] as const;
type CourseStatusView = (typeof COURSE_STATUS_VIEW_VALUES)[number];
const COURSES_PAGE_SIZE = 100;

const COURSE_STATUS_VIEW_LABEL: Record<CourseStatusView, string> = {
  active: "进行中",
  archived: "已归档",
  all: "全部",
};

const COURSE_STATUS_META: Record<
  CourseStatus,
  {
    label: string;
    hint: string;
    badgeClassName: string;
  }
> = {
  ACTIVE: {
    label: "进行中",
    hint: "可继续用于创建班级与教学安排。",
    badgeClassName: "border-emerald-300 bg-emerald-50 text-emerald-700",
  },
  ARCHIVED: {
    label: "已归档",
    hint: "默认不出现在进行中列表。",
    badgeClassName: "border-zinc-300 bg-zinc-100 text-zinc-700",
  },
};

type TeacherCoursesPageProps = {
  searchParams: Promise<{
    page?: string | string[];
    limit?: string | string[];
    statusView?: string | string[];
  }>;
};

const parseStatusView = (value: string | undefined): CourseStatusView => {
  if (!value) {
    return "active";
  }
  const normalized = value.toLowerCase();
  return COURSE_STATUS_VIEW_VALUES.includes(normalized as CourseStatusView)
    ? (normalized as CourseStatusView)
    : "active";
};

const toStatusFilter = (statusView: CourseStatusView): CourseStatus | undefined => {
  if (statusView === "active") {
    return "ACTIVE";
  }
  if (statusView === "archived") {
    return "ARCHIVED";
  }
  return undefined;
};

type CoursesViewModel =
  | {
      mode: "ready";
      response: ReturnType<typeof toCourseListResponse>;
      statusView: CourseStatusView;
    }
  | { mode: "error"; status: number; description: string };

export default async function TeacherCoursesPage({ searchParams }: TeacherCoursesPageProps) {
  const query = await searchParams;
  const page = parsePositiveInt(getSingleSearchParam(query.page), 1, { min: 1 });
  const limit = parsePositiveInt(getSingleSearchParam(query.limit), COURSES_PAGE_SIZE, {
    min: 1,
    max: COURSES_PAGE_SIZE,
  });
  const statusView = parseStatusView(getSingleSearchParam(query.statusView));
  const statusFilter = toStatusFilter(statusView);

  const requestQuery = new URLSearchParams({
    page: String(page),
    limit: String(limit),
  });
  if (statusFilter) {
    requestQuery.set("status", statusFilter);
  }

  let viewModel: CoursesViewModel = {
    mode: "error",
    status: 500,
    description: "加载课程列表失败，请稍后重试。",
  };

  try {
    const payload = await fetchJson<unknown>(`courses?${requestQuery.toString()}`, {
      cache: "no-store",
    });
    const response = toCourseListResponse(payload);
    viewModel = {
      mode: "ready",
      response,
      statusView,
    };
  } catch (error) {
    if (error instanceof FetchJsonError) {
      const detail = extractRawDetail(error);
      const summary =
        error.status === 403
          ? "无权限访问课程列表。"
          : getCommonErrorSummary(error.status, "加载课程列表");
      viewModel = {
        mode: "error",
        status: error.status,
        description: buildErrorDescription(summary, detail),
      };
    }
  }

  if (viewModel.mode === "error") {
    return (
      <ErrorState status={viewModel.status} title="课程列表加载失败" description={viewModel.description} />
    );
  }

  const currentPageSource =
    typeof viewModel.response.page === "number" && viewModel.response.page > 0
      ? viewModel.response.page
      : page;
  const currentLimit =
    typeof viewModel.response.limit === "number" &&
    Number.isSafeInteger(viewModel.response.limit) &&
    viewModel.response.limit > 0
      ? viewModel.response.limit
      : limit;
  const lastValidPage = findLastPageForOutOfRangeRequest(
    page,
    currentLimit,
    Array.isArray(viewModel.response.raw) ? undefined : viewModel.response.total
  );
  const validPageHref = lastValidPage === undefined
    ? undefined
    : buildCourseListHref(lastValidPage, limit, viewModel.statusView);
  const displayedCoursesCount = viewModel.response.items.length;
  const totalCoursesCount =
    typeof viewModel.response.total === "number" ? viewModel.response.total : displayedCoursesCount;
  const totalPages = Math.max(1, Math.ceil(totalCoursesCount / currentLimit));
  const currentPage = Math.min(currentPageSource, totalPages);
  const showPagination = totalCoursesCount > currentLimit;
  const hasPrev = currentPage > 1;
  const hasNext = currentPage < totalPages;

  const tabItems = [
    {
      label: "进行中",
      href: buildCourseListHref(1, currentLimit, "active"),
    },
    {
      label: "已归档",
      href: buildCourseListHref(1, currentLimit, "archived"),
    },
    {
      label: "全部",
      href: buildCourseListHref(1, currentLimit, "all"),
    },
  ];

  const activeTabHref = buildCourseListHref(1, currentLimit, viewModel.statusView);
  const emptyStateTitle =
    viewModel.statusView === "archived"
      ? "暂无已归档课程"
      : viewModel.statusView === "active"
        ? "还没有进行中课程"
        : "还没有课程";
  const emptyStateDescription =
    viewModel.statusView === "archived"
      ? "归档后的课程会显示在这里。"
      : "可使用上方“创建课程”表单创建首门课程，再基于课程创建班级。";
  const archivedEmptyActionHref = buildCourseListHref(1, currentLimit, "active");

  return (
    <TeacherLifecycleList validPageHref={validPageHref}>
      <PageHeader
        title="课程"
        description={`当前视图：${COURSE_STATUS_VIEW_LABEL[viewModel.statusView]}${validPageHref ? "" : ` · 第 ${currentPage} 页，每页 ${currentLimit} 条`}`}
        actions={
          <Link href={paths.teacher.classrooms} className="text-sm text-blue-700 hover:underline">
            去班级列表
          </Link>
        }
      />

      <Tabs items={tabItems} activeHref={activeTabHref} />

      <CreateCourseForm />

      <TeacherLifecycleListSummary>
        {!validPageHref ? <>共 {totalCoursesCount} 门课程，当前显示 {displayedCoursesCount} 门</> : null}
      </TeacherLifecycleListSummary>

      {validPageHref ? (
        <p role="status" className="text-sm text-zinc-600">正在加载课程列表…</p>
      ) : viewModel.response.items.length === 0 ? (
        <EmptyState
          title={emptyStateTitle}
          description={emptyStateDescription}
          actions={
            viewModel.statusView === "archived" ? (
              <div className="flex flex-wrap items-center gap-3">
                <Link
                  href={archivedEmptyActionHref}
                  className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700"
                >
                  查看进行中课程
                </Link>
              </div>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
          <table className="min-w-full border-collapse text-sm">
            <thead className="bg-zinc-50 text-left text-zinc-600">
              <tr>
                <th className="px-4 py-3">课程代码</th>
                <th className="px-4 py-3">课程名称</th>
                <th className="px-4 py-3">学期</th>
                <th className="px-4 py-3">课程分类</th>
                <th className="px-4 py-3">状态</th>
                <th className="px-4 py-3">操作</th>
              </tr>
            </thead>
            <tbody>
              {viewModel.response.items.map((course, index) => {
                const courseId = course.id;
                const displayName = toDisplayText(course.name);
                const statusMeta = course.status ? COURSE_STATUS_META[course.status] : undefined;

                return (
                  <tr key={courseId ?? `course-${index}`} className="border-t border-zinc-100">
                    <td className="px-4 py-3">{toDisplayText(course.code)}</td>
                    <td className="px-4 py-3">{displayName}</td>
                    <td className="px-4 py-3">{toDisplayText(course.term)}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded border px-2 py-0.5 text-xs font-medium ${
                          isUnclassifiedTaskCourseLabel(course.courseLabel)
                            ? "border-zinc-200 bg-zinc-100 text-zinc-700"
                            : "border-indigo-200 bg-indigo-100 text-indigo-700"
                        }`}
                      >
                        {toTaskCourseLabelDisplayText(course.courseLabel)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {statusMeta ? (
                        <div className="space-y-1">
                          <span
                            className={`inline-flex rounded border px-2 py-0.5 text-xs font-semibold ${statusMeta.badgeClassName}`}
                          >
                            {statusMeta.label}
                          </span>
                          <p className="text-xs text-zinc-500">{statusMeta.hint}</p>
                        </div>
                      ) : (
                        <span className="text-zinc-500">{getCourseStatusLabel(course.status)}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 align-top">
                      {courseId ? (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center gap-3">
                            {course.status === "ACTIVE" ? (
                              <Link
                                href={paths.teacher.courseEdit(courseId)}
                                className="text-blue-700 hover:underline"
                              >
                                编辑
                              </Link>
                            ) : null}
                            <Link
                              href={paths.teacher.courseOverview(courseId)}
                              className="text-blue-700 hover:underline"
                            >
                              课程总览
                            </Link>
                            <Link
                              href={`${paths.teacher.classrooms}?courseId=${encodeURIComponent(courseId)}`}
                              className="text-blue-700 hover:underline"
                            >
                              班级列表
                            </Link>
                          </div>

                          <CourseLifecycleActions
                            courseId={courseId}
                            displayName={displayName}
                            status={course.status}
                            hasStatusFilter={statusFilter !== undefined}
                          />
                        </div>
                      ) : (
                        <span className="text-zinc-500">缺少课程标识</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!validPageHref && showPagination ? (
        <div className="flex items-center gap-4 text-sm">
          <span className="text-zinc-600">
            第 {currentPage} / {totalPages} 页
          </span>
          {hasPrev ? (
            <Link
              href={buildCourseListHref(currentPage - 1, currentLimit, viewModel.statusView)}
              className="text-blue-700 hover:underline"
            >
              上一页
            </Link>
          ) : (
            <span className="text-zinc-400">上一页</span>
          )}
          {hasNext ? (
            <Link
              href={buildCourseListHref(currentPage + 1, currentLimit, viewModel.statusView)}
              className="text-blue-700 hover:underline"
            >
              下一页
            </Link>
          ) : (
            <span className="text-zinc-400">下一页</span>
          )}
        </div>
      ) : null}
    </TeacherLifecycleList>
  );
}

const buildCourseListHref = (
  page: number,
  limit: number,
  statusView: CourseStatusView
): string => {
  const query = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    statusView,
  });
  return `${paths.teacher.courses}?${query.toString()}`;
};

import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState } from "@/components/blocks/EmptyState";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { Tabs } from "@/components/blocks/Tabs";
import { FormPageAccountBoundary } from "@/components/layout/PageAccountBoundary";
import { CreateClassroomForm } from "@/components/teacher/CreateClassroomForm";
import { ClassroomLifecycleActions } from "@/components/teacher/ClassroomLifecycleActions";
import { TeacherLifecycleList, TeacherLifecycleListSummary } from "@/components/teacher/TeacherLifecycleList";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { buildErrorDescription, extractRawDetail } from "@/lib/api/error-presenter";
import {
  toClassroomListResponse,
  toCourseListResponse,
  type ClassroomStatus,
} from "@/lib/api/types-teacher";
import {
  classroomCourseName,
  classroomCoursePagePath,
  resolveClassroomCreationCourses,
} from "@/lib/classroom-creation-courses";
import { paths } from "@/lib/routes/paths";
import { findLastPageForOutOfRangeRequest } from "@/lib/routes/teacher-list-pagination";
import { getClassroomStatusLabel, getCommonErrorSummary } from "@/lib/ui/status";
import { toDisplayText } from "@/lib/ui/format";

export const metadata: Metadata = {
  title: "班级列表",
};

const CLASSROOM_STATUS_VIEW_VALUES = ["active", "archived", "all"] as const;
type ClassroomStatusView = (typeof CLASSROOM_STATUS_VIEW_VALUES)[number];
const CLASSROOMS_PAGE_SIZE = 100;

const CLASSROOM_STATUS_VIEW_LABEL: Record<ClassroomStatusView, string> = {
  active: "进行中",
  archived: "已归档",
  all: "全部",
};

const CLASSROOM_STATUS_META: Record<
  ClassroomStatus,
  {
    label: string;
    hint: string;
    badgeClassName: string;
  }
> = {
  ACTIVE: {
    label: "进行中",
    hint: "可继续教学与任务发布。",
    badgeClassName: "border-emerald-300 bg-emerald-50 text-emerald-700",
  },
  ARCHIVED: {
    label: "已归档",
    hint: "默认不出现在进行中列表。",
    badgeClassName: "border-zinc-300 bg-zinc-100 text-zinc-700",
  },
};

type TeacherClassroomsPageProps = {
  searchParams: Promise<{
    page?: string | string[];
    limit?: string | string[];
    courseId?: string | string[];
    statusView?: string | string[];
  }>;
};

const getSingleSearchParam = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

const parsePositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const parseStatusView = (value: string | undefined): ClassroomStatusView => {
  if (!value) {
    return "active";
  }
  const normalized = value.toLowerCase();
  return CLASSROOM_STATUS_VIEW_VALUES.includes(normalized as ClassroomStatusView)
    ? (normalized as ClassroomStatusView)
    : "active";
};

const toStatusFilter = (statusView: ClassroomStatusView): ClassroomStatus | undefined => {
  if (statusView === "active") {
    return "ACTIVE";
  }
  if (statusView === "archived") {
    return "ARCHIVED";
  }
  return undefined;
};

type ClassroomsViewModel =
  | {
      mode: "ready";
      response: ReturnType<typeof toClassroomListResponse>;
      selectedCourseId?: string;
      creationCourses: Awaited<ReturnType<typeof resolveClassroomCreationCourses>>;
      statusView: ClassroomStatusView;
    }
  | { mode: "error"; status: number; description: string };

export default async function TeacherClassroomsPage({ searchParams }: TeacherClassroomsPageProps) {
  const query = await searchParams;
  const page = parsePositiveInt(getSingleSearchParam(query.page), 1);
  const limit = Math.min(
    parsePositiveInt(getSingleSearchParam(query.limit), CLASSROOMS_PAGE_SIZE),
    100
  );
  const selectedCourseId = getSingleSearchParam(query.courseId)?.trim();
  const statusView = parseStatusView(getSingleSearchParam(query.statusView));
  const statusFilter = toStatusFilter(statusView);

  const requestQuery = new URLSearchParams({
    page: String(page),
    limit: String(limit),
  });
  if (selectedCourseId) {
    requestQuery.set("courseId", selectedCourseId);
  }
  if (statusFilter) {
    requestQuery.set("status", statusFilter);
  }

  let viewModel: ClassroomsViewModel = {
    mode: "error",
    status: 500,
    description: "加载班级列表失败，请稍后重试。",
  };

  try {
    const [classroomsPayload, coursesPayload] = await Promise.all([
      fetchJson<unknown>(`classrooms?${requestQuery.toString()}`, {
        cache: "no-store",
      }),
      fetchJson<unknown>(classroomCoursePagePath(1), {
        cache: "no-store",
      }),
    ]);

    const list = toClassroomListResponse(classroomsPayload);
    const creationCourses = await resolveClassroomCreationCourses(
      toCourseListResponse(coursesPayload),
      selectedCourseId,
      (id) => fetchJson<unknown>(`courses/${encodeURIComponent(id)}`, { cache: "no-store" }),
    );
    viewModel = {
      mode: "ready",
      response: list,
      selectedCourseId,
      creationCourses,
      statusView,
    };
  } catch (error) {
    if (error instanceof FetchJsonError) {
      const detail = extractRawDetail(error);
      const summary =
        error.status === 403
          ? "无权限访问班级列表。"
          : getCommonErrorSummary(error.status, "加载班级列表");
      viewModel = {
        mode: "error",
        status: error.status,
        description: buildErrorDescription(summary, detail),
      };
    }
  }

  if (viewModel.mode === "error") {
    return (
      <ErrorState status={viewModel.status} title="班级列表加载失败" description={viewModel.description} />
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
  const lastValidPage = findLastPageForOutOfRangeRequest(page, currentLimit, viewModel.response.total);
  const validPageHref = lastValidPage === undefined
    ? undefined
    : buildClassroomListHref(lastValidPage, limit, viewModel.selectedCourseId, viewModel.statusView);
  const displayedClassroomsCount = viewModel.response.items.length;
  const totalClassroomsCount =
    typeof viewModel.response.total === "number"
      ? viewModel.response.total
      : displayedClassroomsCount;
  const totalPages = Math.max(1, Math.ceil(totalClassroomsCount / currentLimit));
  const currentPage = Math.min(currentPageSource, totalPages);
  const showPagination = totalClassroomsCount > currentLimit;
  const hasPrev = currentPage > 1;
  const hasNext = currentPage < totalPages;

  const courseNameMap = new Map(
    viewModel.creationCourses.courses.map((course) => [course.id, course.name]),
  );

  const tabItems = [
    {
      label: "进行中",
      href: buildClassroomListHref(1, currentLimit, viewModel.selectedCourseId, "active"),
    },
    {
      label: "已归档",
      href: buildClassroomListHref(1, currentLimit, viewModel.selectedCourseId, "archived"),
    },
    {
      label: "全部",
      href: buildClassroomListHref(1, currentLimit, viewModel.selectedCourseId, "all"),
    },
  ];

  const activeTabHref = buildClassroomListHref(
    1,
    currentLimit,
    viewModel.selectedCourseId,
    viewModel.statusView
  );
  const emptyStateTitle =
    viewModel.statusView === "archived"
      ? "暂无已归档班级"
      : viewModel.statusView === "active"
        ? "还没有进行中班级"
        : "还没有班级";
  const emptyStateDescription =
    viewModel.statusView === "archived"
      ? "归档后的班级会显示在这里。"
      : "可使用上方“创建班级”表单创建首个班级，再发布课堂任务。";
  const archivedEmptyActionHref = buildClassroomListHref(
    1,
    currentLimit,
    viewModel.selectedCourseId,
    "active"
  );

  return (
    <TeacherLifecycleList validPageHref={validPageHref}>
      <PageHeader
        title="班级"
        description={`当前视图：${CLASSROOM_STATUS_VIEW_LABEL[viewModel.statusView]}${validPageHref ? "" : ` · 第 ${currentPage} 页，每页 ${currentLimit} 条`}`}
      />

      <Tabs items={tabItems} activeHref={activeTabHref} />

      <FormPageAccountBoundary
        key={viewModel.selectedCourseId === undefined ? "all-courses" : `course:${viewModel.selectedCourseId}`}
      >
        <CreateClassroomForm {...viewModel.creationCourses} />
      </FormPageAccountBoundary>

      <TeacherLifecycleListSummary>
        {!validPageHref ? <>共 {totalClassroomsCount} 个班级，当前显示 {displayedClassroomsCount} 个</> : null}
      </TeacherLifecycleListSummary>

      {validPageHref ? (
        <p role="status" className="text-sm text-zinc-600">正在加载班级列表…</p>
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
                  查看进行中班级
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
                <th className="px-4 py-3">班级名称</th>
                <th className="px-4 py-3">状态</th>
                <th className="px-4 py-3">所属课程</th>
                <th className="px-4 py-3">加入码</th>
                <th className="px-4 py-3">操作</th>
              </tr>
            </thead>
            <tbody>
              {viewModel.response.items.map((item, index) => {
                const classroomId = item.id;
                const displayName = toDisplayText(item.name, "未命名班级");
                const courseName = classroomCourseName(item, courseNameMap);
                const statusMeta =
                  item.status && (item.status === "ACTIVE" || item.status === "ARCHIVED")
                    ? CLASSROOM_STATUS_META[item.status]
                    : undefined;

                return (
                  <tr key={classroomId ?? `classroom-${index}`} className="border-t border-zinc-100">
                    <td className="px-4 py-3">{displayName}</td>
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
                        <span className="text-zinc-500">{getClassroomStatusLabel(item.status)}</span>
                      )}
                    </td>
                    <td className="px-4 py-3">{courseName}</td>
                    <td className="px-4 py-3">{toDisplayText(item.joinCode)}</td>
                    <td className="px-4 py-3 align-top">
                      {classroomId ? (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center gap-3">
                            <Link
                              href={paths.teacher.classroomDashboard(classroomId)}
                              className="text-blue-700 hover:underline"
                            >
                              进入班级
                            </Link>
                            <Link
                              href={paths.teacher.classroomEdit(classroomId)}
                              className="text-blue-700 hover:underline"
                            >
                              编辑班级
                            </Link>
                          </div>

                          <ClassroomLifecycleActions
                            classroomId={classroomId}
                            displayName={displayName}
                            status={item.status}
                            hasStatusFilter={statusFilter !== undefined}
                          />
                        </div>
                      ) : (
                        <span className="text-zinc-500">缺少班级标识</span>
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
        <div className="mt-4 flex items-center gap-4 text-sm">
          <span className="text-zinc-600">
            第 {currentPage} / {totalPages} 页
          </span>

          {hasPrev ? (
            <Link
              href={buildClassroomListHref(
                currentPage - 1,
                currentLimit,
                viewModel.selectedCourseId,
                viewModel.statusView
              )}
              className="text-blue-700 hover:underline"
            >
              上一页
            </Link>
          ) : (
            <span className="text-zinc-400">上一页</span>
          )}

          {hasNext ? (
            <Link
              href={buildClassroomListHref(
                currentPage + 1,
                currentLimit,
                viewModel.selectedCourseId,
                viewModel.statusView
              )}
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

const buildClassroomListHref = (
  page: number,
  limit: number,
  courseId: string | undefined,
  statusView: ClassroomStatusView
): string => {
  const query = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    statusView,
  });
  if (courseId !== undefined) {
    query.set("courseId", courseId);
  }
  return `${paths.teacher.classrooms}?${query.toString()}`;
};

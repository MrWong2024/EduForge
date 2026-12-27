import Link from "next/link";
import { EmptyState } from "@/components/blocks/EmptyState";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { RefreshButton } from "@/components/blocks/RefreshButton";
import { FormPageAccountBoundary } from "@/components/layout/PageAccountBoundary";
import { ClassroomTaskTable } from "@/components/teacher/ClassroomTaskTable";
import { isSameObjectId } from "@/lib/api/object-id";
import { readPageAccountId } from "@/lib/api/page-account";
import {
  ClassroomTaskDeletionNotice,
  ClassroomTaskListInteractions,
} from "@/components/teacher/ClassroomTaskListInteractions";
import { PublishClassroomTaskForm } from "@/components/teacher/PublishClassroomTaskForm";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import {
  buildErrorDescription,
  extractRawDetail,
} from "@/lib/api/error-presenter";
import {
  toClassroomSummary,
  toClassroomTasksResponse,
  toPublishableTaskTemplateListResponse,
} from "@/lib/api/types-teacher";
import { getMe, hasRole } from "@/lib/auth/session";
import { normalizeTaskCourseLabel } from "@/lib/learning-tasks/course-labels";
import { parseDifficultyFilter } from "@/lib/learning-tasks/difficulty";
import { paths } from "@/lib/routes/paths";
import { getCommonErrorSummary } from "@/lib/ui/status";
import {
  buildQueryString,
  getSingleSearchParam,
  parsePositiveInt,
  toDisplayText,
} from "@/lib/ui/format";

type ClassroomTasksPageProps = {
  params: Promise<{ classroomId: string }>;
  searchParams: Promise<{
    page?: string | string[];
    courseLabel?: string | string[];
    onlyMine?: string | string[];
    knowledgeModule?: string | string[];
    difficulty?: string | string[];
  }>;
};

const CLASSROOM_TASKS_PAGE_SIZE = 100;
const PUBLISHED_TASKS_HEADING_ID = "published-classroom-tasks";

type TasksViewModel =
  | {
      mode: "ready";
      classroomName?: string;
      classroomArchived: boolean;
      readAt: number;
      taskList: ReturnType<typeof toClassroomTasksResponse>;
      availableTemplates?: ReturnType<typeof toPublishableTaskTemplateListResponse>;
      initialCourseLabelFilter?: string;
      initialOnlyMineFilter: boolean;
      initialKnowledgeModuleFilter?: string;
      initialDifficultyFilter?: ReturnType<typeof parseDifficultyFilter>;
      currentUserId: string;
    }
  | { mode: "error"; status: number; description: string };

const parseOnlyMine = (value: string | undefined): boolean => {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
};

async function readTaskList(classroomId: string, query: string) {
  const payload = await fetchJson<unknown>(
    `classrooms/${encodeURIComponent(classroomId)}/tasks?${query}`, { cache: "no-store" },
  );
  const taskList = toClassroomTasksResponse(payload);
  if (taskList.items.some((item) => !isSameObjectId(item.classroomId, classroomId))) {
    throw new Error("Unexpected classroom task list");
  }
  return { taskList, readAt: Date.now() };
}

export default async function ClassroomTasksPage({
  params,
  searchParams,
}: ClassroomTasksPageProps) {
  const { classroomId } = await params;
  const query = await searchParams;
  const currentPublishedTasksPage = parsePositiveInt(
    getSingleSearchParam(query.page),
    1,
    { min: 1 },
  );
  const initialCourseLabelFilter = normalizeTaskCourseLabel(
    getSingleSearchParam(query.courseLabel),
  );
  const initialOnlyMineFilter = parseOnlyMine(
    getSingleSearchParam(query.onlyMine),
  );
  const initialKnowledgeModuleFilter =
    getSingleSearchParam(query.knowledgeModule)?.trim() || undefined;
  const initialDifficultyFilter = parseDifficultyFilter(query.difficulty);
  let viewModel: TasksViewModel = {
    mode: "error",
    status: 500,
    description: "加载班级任务列表失败，请稍后重试。",
  };

  try {
    const publishableQuery = buildQueryString({
      page: 1,
      limit: 50,
      courseLabel: initialCourseLabelFilter,
      onlyMine: initialOnlyMineFilter ? "true" : undefined,
      knowledgeModule: initialKnowledgeModuleFilter,
      difficulty: initialDifficultyFilter,
    });
    const publishedTasksQuery = buildQueryString({
      page: currentPublishedTasksPage,
      limit: CLASSROOM_TASKS_PAGE_SIZE,
    });
    const classroomPromise = fetchJson<unknown>(
      `classrooms/${encodeURIComponent(classroomId)}`,
      { cache: "no-store" },
    ).then((payload) => toClassroomSummary(payload, classroomId));
    const [classroom, tasks, learningTasks, me] = await Promise.all([
      classroomPromise,
      readTaskList(classroomId, publishedTasksQuery),
      classroomPromise.then(async ({ status }) => {
        if (status !== "ACTIVE") {
          return undefined;
        }
        const candidates = await fetchJson<unknown>(
          `classrooms/${encodeURIComponent(classroomId)}/publishable-task-templates?${publishableQuery}`,
          { cache: "no-store" },
        );
        return toPublishableTaskTemplateListResponse(candidates);
      }),
      getMe(),
    ]);

    const currentUserId = readPageAccountId(me.id);
    if (!currentUserId) throw new Error("Invalid page account");
    if (!hasRole(me, "TEACHER")) throw new FetchJsonError(403, null);
    viewModel = {
      mode: "ready",
      classroomName: classroom.name,
      classroomArchived: classroom.status === "ARCHIVED",
      ...tasks,
      availableTemplates: learningTasks,
      initialCourseLabelFilter,
      initialOnlyMineFilter,
      initialKnowledgeModuleFilter,
      initialDifficultyFilter,
      currentUserId,
    };
  } catch (error) {
    if (error instanceof FetchJsonError) {
      const detail = extractRawDetail(error);
      const summary =
        error.status === 403
          ? "无权限管理任务。"
          : getCommonErrorSummary(error.status, "加载班级任务列表");
      viewModel = {
        mode: "error",
        status: error.status,
        description: buildErrorDescription(summary, detail),
      };
    }
  }

  if (viewModel.mode === "error") {
    const listError = (
      <ErrorState
        status={viewModel.status}
        title="课堂任务加载失败"
        description={viewModel.description}
      />
    );
    if (viewModel.status < 500) {
      return <section className="space-y-4">{listError}<RefreshButton label="重试加载课堂任务" /></section>;
    }
    return (
      <ClassroomTaskListInteractions key={classroomId}>
        {listError}
      </ClassroomTaskListInteractions>
    );
  }

  const {
    total: totalPublishedTasks,
    limit: publishedTasksLimit,
    page: responsePublishedTasksPage,
  } = viewModel.taskList;
  const totalPublishedTaskPages = Math.max(
    1,
    Math.ceil(totalPublishedTasks / publishedTasksLimit),
  );
  const currentPublishedTaskPage = Math.min(
    responsePublishedTasksPage,
    totalPublishedTaskPages,
  );
  const showPublishedTasksPagination = totalPublishedTaskPages > 1;
  const buildPublishedTasksHref = (page: number) =>
    `${paths.teacher.classroomTasks(classroomId)}?${buildQueryString({
      page,
      courseLabel: initialCourseLabelFilter,
      onlyMine: initialOnlyMineFilter ? "true" : undefined,
      knowledgeModule: initialKnowledgeModuleFilter,
      difficulty: initialDifficultyFilter,
    })}`;

  const validPageHref =
    currentPublishedTasksPage > totalPublishedTaskPages
      ? buildPublishedTasksHref(totalPublishedTaskPages)
      : undefined;

  const taskPage = (
    <section className="space-y-4">
      <PageHeader
        title="课堂任务"
        description={toDisplayText(viewModel.classroomName, "班级")}
        actions={
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <RefreshButton label="刷新课堂任务" />
            <Link
              href={paths.teacher.classrooms}
              className="text-blue-700 hover:underline"
            >
              返回班级列表
            </Link>
            <Link
              href={paths.teacher.classroomDashboard(classroomId)}
              className="text-blue-700 hover:underline"
            >
              查看班级看板
            </Link>
            <Link
              href={paths.teacher.classroomMembers(classroomId)}
              className="text-blue-700 hover:underline"
            >
              成员管理
            </Link>
            <Link
              href={
                viewModel.classroomArchived
                  ? paths.teacher.tasks
                  : paths.teacher.tasksFromClassroom(classroomId)
              }
              className="text-blue-700 hover:underline"
            >
              任务模板页
            </Link>
          </div>
        }
      />

      {viewModel.classroomArchived ? (
        <p className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
          班级已归档，不能发布新任务，学生不能新提交。
        </p>
      ) : (
        <>
          <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
            <p>此页管理本班课堂任务。</p>
            <p className="mt-1">
              这里先选择已发布任务模板，再配置截止时间与迟交设置后发布到班级。
            </p>
            <p className="mt-1">
              候选模板按当前班级与筛选条件实时检索，包含你自己的模板与可见共享模板。
            </p>
            <p className="mt-1">
              候选列表不包含已布置到本班的模板，并优先显示与课程分类匹配的模板。
            </p>
            <p className="mt-2">
              若没有合适模板，请先前往
              <Link
                href={paths.teacher.tasksFromClassroom(classroomId)}
                className="mx-1 text-blue-700 hover:underline"
              >
                任务模板页
              </Link>
              准备已发布模板，再回到本页发布到班级。
            </p>
          </section>
          {viewModel.availableTemplates ? (
            <FormPageAccountBoundary>
              <PublishClassroomTaskForm
                classroomId={classroomId}
                currentUserId={viewModel.currentUserId}
                initialCandidatePage={viewModel.availableTemplates}
                initialCourseLabelFilter={viewModel.initialCourseLabelFilter}
                initialOnlyMineFilter={viewModel.initialOnlyMineFilter}
                initialKnowledgeModuleFilter={viewModel.initialKnowledgeModuleFilter}
                initialDifficultyFilter={viewModel.initialDifficultyFilter}
              />
            </FormPageAccountBoundary>
          ) : null}
        </>
      )}

      <h2 id={PUBLISHED_TASKS_HEADING_ID} tabIndex={-1} className="text-base font-semibold text-zinc-900">
        已发布的课堂任务
      </h2>
      <ClassroomTaskDeletionNotice />
      <p className="text-sm text-zinc-600">
        共 {totalPublishedTasks} 个课堂任务，当前显示{" "}
        {viewModel.taskList.items.length} 个
      </p>

      {validPageHref ? (
        <p role="status" className="text-sm text-zinc-600">正在加载课堂任务列表…</p>
      ) : viewModel.taskList.items.length === 0 ? (
        <EmptyState
          title="还没有课堂任务"
          description={
            viewModel.classroomArchived
              ? "当前列表没有课堂任务。"
              : "当前班级还没有已发布任务。请先准备可见的已发布模板（含共享模板），再回到本页发布到当前班级。"
          }
          actions={
            <div className="flex flex-wrap items-center gap-3">
              {!viewModel.classroomArchived ? (
                <Link
                  href={`${buildPublishedTasksHref(currentPublishedTaskPage)}#publish-task-form`}
                  className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700"
                >
                  发布任务
                </Link>
              ) : null}
              <Link
                href={paths.teacher.classroomDashboard(classroomId)}
                className="text-sm text-blue-700 hover:underline"
              >
                返回班级看板
              </Link>
              {!viewModel.classroomArchived ? (
                <Link
                  href={paths.teacher.tasksFromClassroom(classroomId)}
                  className="text-sm text-blue-700 hover:underline"
                >
                  去创建任务模板
                </Link>
              ) : null}
            </div>
          }
        />
      ) : null}
      <FormPageAccountBoundary>
        <ClassroomTaskTable
          items={viewModel.taskList.items}
          currentUserId={viewModel.currentUserId}
          classroomArchived={viewModel.classroomArchived}
          listHeadingId={PUBLISHED_TASKS_HEADING_ID}
          now={viewModel.readAt}
        />
      </FormPageAccountBoundary>

      {showPublishedTasksPagination ? (
        <div className="flex items-center gap-4 text-sm">
          <span className="text-zinc-600">
            第 {currentPublishedTaskPage} / {totalPublishedTaskPages} 页
          </span>
          {currentPublishedTaskPage > 1 ? (
            <Link
              href={buildPublishedTasksHref(currentPublishedTaskPage - 1)}
              className="text-blue-700 hover:underline"
            >
              上一页
            </Link>
          ) : (
            <span className="text-zinc-400">上一页</span>
          )}
          {currentPublishedTaskPage < totalPublishedTaskPages ? (
            <Link
              href={buildPublishedTasksHref(currentPublishedTaskPage + 1)}
              className="text-blue-700 hover:underline"
            >
              下一页
            </Link>
          ) : (
            <span className="text-zinc-400">下一页</span>
          )}
        </div>
      ) : null}
    </section>
  );

  return (
    <ClassroomTaskListInteractions key={classroomId} viewerId={viewModel.currentUserId} validPageHref={validPageHref}>
      {taskPage}
    </ClassroomTaskListInteractions>
  );
}

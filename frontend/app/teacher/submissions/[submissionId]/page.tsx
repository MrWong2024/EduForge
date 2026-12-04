import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { TaskRubric } from "@/components/learning-tasks/TaskRubric";
import { PageHeader } from "@/components/blocks/PageHeader";
import {
  TeacherSubmissionReview,
  type TeacherSubmissionReviewContext,
} from "@/components/teacher/TeacherSubmissionReview";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { readPageAccountId } from "@/lib/api/page-account";
import { requireRole } from "@/lib/auth/session";
import {
  buildErrorDescription,
  extractRawDetail,
} from "@/lib/api/error-presenter";
import {
  toClassroomTask,
  type SubmissionDetailResponse,
  type TeacherFeedbackListResponse,
} from "@/lib/api/types-teacher";
import { isSameObjectId } from "@/lib/api/object-id";
import { readSubmissionWithFeedback } from "@/lib/learning-tasks/read-submission-with-feedback";
import { paths } from "@/lib/routes/paths";
import { getCommonErrorSummary } from "@/lib/ui/status";
import {
  getSingleSearchParam,
  toDisplayText,
} from "@/lib/ui/format";

type TeacherSubmissionDetailPageProps = {
  params: Promise<{ submissionId: string }>;
  searchParams: Promise<{
    classroomId?: string | string[];
    classroomTaskId?: string | string[];
  }>;
};

const getTeacherSubmissionErrorSummary = (status: number): string => {
  if (status === 403) {
    return "无权限查看该提交。";
  }
  if (status === 404) {
    return "提交不存在或功能未启用/不可用。";
  }
  if (status >= 500) {
    return "加载失败，请稍后重试。";
  }
  return getCommonErrorSummary(status);
};

const buildContext = (
  detail: SubmissionDetailResponse,
  query: Awaited<TeacherSubmissionDetailPageProps["searchParams"]>,
) => ({
  classroomId: getSingleSearchParam(query.classroomId),
  classroomTaskId:
    detail.classroomTaskId ?? getSingleSearchParam(query.classroomTaskId),
  studentName: detail.studentName ?? undefined,
});

type SubmissionFeedbackViewModel =
  | { mode: "denied" }
  | {
      mode: "ready";
      viewerId: string;
      detail: SubmissionDetailResponse;
      feedback: TeacherFeedbackListResponse;
      context: ReturnType<typeof buildContext>;
    }
  | {
      mode: "error";
      status: number;
      description: string;
    };

export default async function TeacherSubmissionDetailPage({
  params,
  searchParams,
}: TeacherSubmissionDetailPageProps) {
  const { submissionId } = await params;
  const query = await searchParams;
  const confirmedSubmissionId = submissionId.toLowerCase();
  const renderSubmissionDetail = (
    overview: ReactNode,
    context: TeacherSubmissionReviewContext | null,
    loadError: ReactNode = null,
    rubricOverview: ReactNode = null,
  ) => (
    <section className="min-w-0 space-y-4">
      <TeacherSubmissionReview
        key={confirmedSubmissionId}
        submissionId={confirmedSubmissionId}
        context={context}
        overview={overview}
        loadError={loadError}
        rubricOverview={rubricOverview}
      />
    </section>
  );

  let viewModel: SubmissionFeedbackViewModel = {
    mode: "error",
    status: 500,
    description: "加载提交详情失败，请稍后重试。",
  };

  try {
    const result = await readSubmissionWithFeedback(submissionId, fetchJson);
    // Keep this post-data check independent from the role layout's read.
    const gate = await requireRole("TEACHER", AbortSignal.timeout(30_000));
    const viewerId = readPageAccountId(gate.me.id);
    if (!gate.allowed) {
      viewModel = { mode: "denied" };
    } else if (viewerId) {
      viewModel = {
        mode: "ready",
        viewerId,
        ...result,
        context: buildContext(result.detail, query),
      };
    } else {
      viewModel = {
        mode: "error",
        status: 500,
        description: "当前账号身份无法确认，请重试。",
      };
    }
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof FetchJsonError) {
      const detail = extractRawDetail(error);
      viewModel = {
        mode: "error",
        status: error.status,
        description: buildErrorDescription(
          getTeacherSubmissionErrorSummary(error.status),
          detail,
        ),
      };
    }
  }

  if (viewModel.mode === "denied") return <ErrorState status={403} />;
  if (viewModel.mode === "error") {
    const error = (
      <ErrorState
        status={viewModel.status}
        title="提交详情加载失败"
        description={viewModel.description}
      />
    );
    if (viewModel.status < 500) return error;

    return renderSubmissionDetail(null, null, error);
  }

  let rubric: Record<string, unknown> | undefined;
  let rubricAvailable = false;
  if (viewModel.context.classroomId && viewModel.detail.classroomTaskId) {
    try {
      const taskPayload = await fetchJson<unknown>(
        `classrooms/${encodeURIComponent(viewModel.context.classroomId)}/tasks/${encodeURIComponent(viewModel.detail.classroomTaskId)}`,
        { cache: "no-store" },
      );
      const task = toClassroomTask(taskPayload, {
        classroomId: viewModel.context.classroomId,
        classroomTaskId: viewModel.detail.classroomTaskId,
      });
      if (isSameObjectId(task.taskId, viewModel.detail.taskId)) {
        rubric = task.rubric;
        rubricAvailable = true;
      }
    } catch {
      // Optional reference failure must not replace the saved work or draft form.
      rubricAvailable = false;
    }
  }

  const backHref =
    viewModel.context.classroomId && viewModel.context.classroomTaskId
      ? paths.teacher.classroomTaskSubmissions(
          viewModel.context.classroomId,
          viewModel.context.classroomTaskId,
        )
      : null;
  const taskHref =
    viewModel.context.classroomId && viewModel.context.classroomTaskId
      ? paths.teacher.classroomTaskDetail(
          viewModel.context.classroomId,
          viewModel.context.classroomTaskId,
        )
      : null;
  const classroomDashboardHref = viewModel.context.classroomId
    ? paths.teacher.classroomDashboard(viewModel.context.classroomId)
    : null;
  const overview = (
    <PageHeader
      title="提交详情 / 教师批阅"
      description={`任务：${viewModel.detail.taskTitle} | 学生：${toDisplayText(
        viewModel.context.studentName,
        "未知学生",
      )}`}
      actions={
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {classroomDashboardHref ? (
            <Link
              href={classroomDashboardHref}
              className="text-blue-700 hover:underline"
            >
              班级看板
            </Link>
          ) : null}
          {backHref ? (
            <Link href={backHref} className="text-blue-700 hover:underline">
              返回任务提交列表
            </Link>
          ) : null}
          {taskHref ? (
            <Link href={taskHref} className="text-blue-700 hover:underline">
              返回任务详情
            </Link>
          ) : null}
        </div>
      }
    />
  );

  const rubricOverview = rubricAvailable ? (
    <TaskRubric rubric={rubric} />
  ) : (
    <p className="text-sm text-zinc-600">
      评阅标准暂不可用，请从任务详情核对。
    </p>
  );

  return renderSubmissionDetail(
    overview,
    {
      viewerId: viewModel.viewerId,
      detail: viewModel.detail,
      feedback: viewModel.feedback,
    },
    null,
    rubricOverview,
  );
}

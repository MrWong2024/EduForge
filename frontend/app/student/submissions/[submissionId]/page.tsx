import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { FormPageAccountBoundary } from "@/components/layout/PageAccountBoundary";
import {
  EditSubmissionForm,
  type EditSubmissionContext,
} from "@/components/student/EditSubmissionForm";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { readPageAccountId } from "@/lib/api/page-account";
import { requireRole } from "@/lib/auth/session";
import {
  buildErrorDescription,
  extractRawDetail,
} from "@/lib/api/error-presenter";
import type {
  ListFeedbackResponse,
  SubmissionDetailResponse,
} from "@/lib/api/types-student";
import { readSubmissionWithFeedback } from "@/lib/learning-tasks/read-submission-with-feedback";
import { paths } from "@/lib/routes/paths";
import { getCommonErrorSummary } from "@/lib/ui/status";
import { getSingleSearchParam, toDisplayDate } from "@/lib/ui/format";

type SubmissionDetailPageProps = {
  params: Promise<{ submissionId: string }>;
  searchParams: Promise<{
    classroomId?: string | string[];
    classroomTaskId?: string | string[];
  }>;
};

const getStudentSubmissionErrorSummary = (status: number): string => {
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

type SubmissionFeedbackViewModel =
  | { mode: "denied" }
  | {
      mode: "ready";
      viewerId: string;
      detail: SubmissionDetailResponse;
      feedback: ListFeedbackResponse;
    }
  | {
      mode: "error";
      status: number;
      description: string;
    };

export default async function StudentSubmissionDetailPage({
  params,
  searchParams,
}: SubmissionDetailPageProps) {
  const { submissionId } = await params;
  const confirmedSubmissionId = submissionId.toLowerCase();
  const query = await searchParams;
  const classroomId = getSingleSearchParam(query.classroomId);
  const classroomTaskId = getSingleSearchParam(query.classroomTaskId);
  const taskDetailHref =
    classroomId && classroomTaskId
      ? paths.student.taskDetail(classroomId, classroomTaskId)
      : null;
  const renderSubmissionDetail = (
    overview: ReactNode,
    context: EditSubmissionContext | null,
    loadError: ReactNode = null,
  ) => (
    <FormPageAccountBoundary key={confirmedSubmissionId}>
      <EditSubmissionForm
        submissionId={confirmedSubmissionId}
        context={context}
        overview={overview}
        loadError={loadError}
      />
    </FormPageAccountBoundary>
  );

  let viewModel: SubmissionFeedbackViewModel = {
    mode: "error",
    status: 500,
    description: "加载提交详情失败，请稍后重试。",
  };

  try {
    const result = await readSubmissionWithFeedback(submissionId, fetchJson);
    // Keep this post-data check independent from the role layout's read.
    const gate = await requireRole("STUDENT", AbortSignal.timeout(30_000));
    const viewerId = readPageAccountId(gate.me.id);
    if (!gate.allowed || (viewerId && result.detail.studentId !== viewerId)) {
      viewModel = { mode: "denied" };
    } else if (viewerId) {
      viewModel = { mode: "ready", viewerId, ...result };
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
          getStudentSubmissionErrorSummary(error.status),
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

  const overview = (
    <>
      <PageHeader
        title="提交详情 / 反馈"
        description={`任务：${viewModel.detail.taskTitle} | 首次提交时间：${toDisplayDate(viewModel.detail.submittedAt)}`}
        actions={
          <div className="flex flex-wrap items-center gap-3 text-sm">
            {taskDetailHref ? (
              <Link
                href={taskDetailHref}
                className="text-blue-700 hover:underline"
              >
                返回任务详情
              </Link>
            ) : null}
            <Link
              href={paths.student.dashboard}
              className="text-blue-700 hover:underline"
            >
              返回学习看板
            </Link>
            <Link
              href={paths.student.aiHelp}
              className="text-blue-700 hover:underline"
            >
              AI 帮助
            </Link>
          </div>
        }
      />

      <section className="break-words rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
        <p>
          此页展示该次保存的作品和反馈。AI
          申请资格与重试安排以当前详情为准；排队、处理或已安排重试时才自动刷新。
        </p>
      </section>
    </>
  );
  return renderSubmissionDetail(overview, {
    viewerId: viewModel.viewerId,
    detail: viewModel.detail,
    feedback: viewModel.feedback,
  });
}

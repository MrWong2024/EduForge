import Link from "next/link";
import { PageHeader } from "@/components/blocks/PageHeader";
import { EditCourseForm } from "@/components/teacher/EditCourseForm";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { toCourseDetailResponse } from "@/lib/api/types-teacher";
import { paths } from "@/lib/routes/paths";
import { getCommonErrorSummary } from "@/lib/ui/status";

type EditCoursePageProps = {
  params: Promise<{ courseId: string }>;
};

type EditCourseViewModel =
  | {
      mode: "ready";
      course: ReturnType<typeof toCourseDetailResponse>;
    }
  | { mode: "error"; status: number; description: string };

const getCourseLoadSummary = (status: number): string => {
  if (status === 403) {
    return "无权限编辑该课程。";
  }
  if (status === 404) {
    return "课程不存在或功能未启用/不可用。";
  }
  return getCommonErrorSummary(status, "加载课程详情");
};

export default async function EditCoursePage({ params }: EditCoursePageProps) {
  const { courseId } = await params;

  let viewModel: EditCourseViewModel = {
    mode: "error",
    status: 500,
    description: "加载课程详情失败，请稍后重试。",
  };

  try {
    const payload = await fetchJson<unknown>(`courses/${encodeURIComponent(courseId)}`, {
      cache: "no-store",
    });
    const course = toCourseDetailResponse(payload, courseId);
    viewModel = {
      mode: "ready",
      course,
    };
  } catch (error) {
    if (error instanceof FetchJsonError) {
      viewModel = {
        mode: "error",
        status: error.status,
        description: getCourseLoadSummary(error.status),
      };
    }
  }

  const record = viewModel.mode === "ready" ? viewModel.course : undefined;
  const resolvedCourseId = record?.id ?? courseId;

  return (
    <section className="space-y-4">
      <PageHeader
        title="编辑课程"
        description="请核对课程信息后保存，修改会同步到课程列表。"
        actions={
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Link href={paths.teacher.courses} className="text-blue-700 hover:underline">
              返回课程列表
            </Link>
            <Link href={paths.teacher.courseOverview(resolvedCourseId)} className="text-blue-700 hover:underline">
              课程总览
            </Link>
          </div>
        }
      />

      <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
        <p>此页仅用于维护课程基础信息（课程代码、名称、学期、课程分类）。</p>
        <p className="mt-1">课程总览页仍以展示统计信息为主，不承担编辑职责。</p>
      </section>

      <EditCourseForm
        key={courseId.toLowerCase()}
        courseId={resolvedCourseId}
        initialCourse={record}
        loadError={viewModel.mode === "error" ? viewModel.description : undefined}
      />
    </section>
  );
}


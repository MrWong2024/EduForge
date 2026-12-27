import Link from "next/link";
import { PageHeader } from "@/components/blocks/PageHeader";
import { EditClassroomForm } from "@/components/teacher/EditClassroomForm";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { toClassroomEditDetailResponse } from "@/lib/api/types-teacher";
import { paths } from "@/lib/routes/paths";
import { getCommonErrorSummary } from "@/lib/ui/status";

type EditClassroomPageProps = {
  params: Promise<{ classroomId: string }>;
};

type EditClassroomViewModel =
  | {
      mode: "ready";
      classroom: ReturnType<typeof toClassroomEditDetailResponse>;
    }
  | { mode: "error"; status: number; description: string };

const getClassroomLoadSummary = (status: number): string => {
  if (status === 403) {
    return "无权限编辑该班级。";
  }
  if (status === 404) {
    return "班级不存在或功能未启用/不可用。";
  }
  return getCommonErrorSummary(status, "加载班级详情");
};

export default async function EditClassroomPage({ params }: EditClassroomPageProps) {
  const { classroomId } = await params;

  let viewModel: EditClassroomViewModel = {
    mode: "error",
    status: 500,
    description: "加载班级详情失败，请稍后重试。",
  };

  try {
    const payload = await fetchJson<unknown>(`classrooms/${encodeURIComponent(classroomId)}`, {
      cache: "no-store",
    });
    const classroom = toClassroomEditDetailResponse(payload, classroomId);
    viewModel = {
      mode: "ready",
      classroom,
    };
  } catch (error) {
    if (error instanceof FetchJsonError) {
      viewModel = {
        mode: "error",
        status: error.status,
        description: getClassroomLoadSummary(error.status),
      };
    }
  }

  const record = viewModel.mode === "ready" ? viewModel.classroom : undefined;
  const resolvedClassroomId = record?.id ?? classroomId;

  return (
    <section className="space-y-4">
      <PageHeader
        title="编辑班级"
        description="请核对班级信息后保存，修改会同步到班级列表。"
        actions={
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Link href={paths.teacher.classrooms} className="text-blue-700 hover:underline">
              返回班级列表
            </Link>
            <Link
              href={paths.teacher.classroomDashboard(resolvedClassroomId)}
              className="text-blue-700 hover:underline"
            >
              班级看板
            </Link>
          </div>
        }
      />

      <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
        <p>此页用于维护班级基础信息。</p>
        <p className="mt-1">
          修改班级信息不会影响班级成员、课堂任务和历史提交；归档、删除等低频操作请在班级列表的“更多”菜单中处理。
        </p>
      </section>

      <EditClassroomForm
        key={classroomId.toLowerCase()}
        classroomId={resolvedClassroomId}
        initialClassroom={record}
        loadError={viewModel.mode === "error" ? viewModel.description : undefined}
      />
    </section>
  );
}

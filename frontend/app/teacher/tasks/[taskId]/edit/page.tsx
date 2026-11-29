import { EditLearningTaskPageContent } from "@/components/teacher/EditLearningTaskPageContent";
import { fetchJson } from "@/lib/api/client";
import { getMe } from "@/lib/auth/session";
import { resolveTaskTemplateEditRead } from "@/lib/learning-tasks/template-edit";
import { toSafeTaskListReturnTo } from "@/lib/routes/task-list-return-to";
import { getSingleSearchParam } from "@/lib/ui/format";

type EditLearningTaskPageProps = {
  params: Promise<{ taskId: string }>;
  searchParams: Promise<{ returnTo?: string | string[] }>;
};

export default async function EditLearningTaskPage({
  params,
  searchParams,
}: EditLearningTaskPageProps) {
  const taskId = (await params).taskId.toLowerCase();
  const query = await searchParams;
  const returnTo = toSafeTaskListReturnTo(getSingleSearchParam(query.returnTo));
  const [detail, identity] = await Promise.allSettled([
    fetchJson<unknown>(`learning-tasks/tasks/${encodeURIComponent(taskId)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    }),
    getMe(AbortSignal.timeout(30_000)),
  ]);

  return (
    <EditLearningTaskPageContent
      key={taskId}
      taskId={taskId}
      returnTo={returnTo}
      view={resolveTaskTemplateEditRead(taskId, detail, identity)}
    />
  );
}

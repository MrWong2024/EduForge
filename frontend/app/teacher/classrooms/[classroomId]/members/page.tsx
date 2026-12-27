import Link from "next/link";
import { EmptyState } from "@/components/blocks/EmptyState";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import {
  ClassroomMemberRemovalFeedback,
  ClassroomMemberRow,
  RemoveStudentButton,
} from "@/components/teacher/RemoveStudentButton";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { buildErrorDescription, extractRawDetail } from "@/lib/api/error-presenter";
import {
  toClassroomStudentsResponse,
  toClassroomDetailResponse,
  type ClassroomStudent,
} from "@/lib/api/types-teacher";
import { paths } from "@/lib/routes/paths";
import { findLastPageForOutOfRangeRequest } from "@/lib/routes/teacher-list-pagination";
import { getCommonErrorSummary, getEnrollmentStatusLabel } from "@/lib/ui/status";
import {
  buildQueryString,
  getSingleSearchParam,
  parseBool01,
  parsePositiveInt,
  toDisplayDate,
  toDisplayText,
} from "@/lib/ui/format";

type MembersPageProps = {
  params: Promise<{ classroomId: string }>;
  searchParams: Promise<{ includeRemoved?: string | string[]; page?: string | string[] }>;
};

type MembersQueryState = {
  includeRemoved: boolean;
  page: number;
};

const MEMBERS_PAGE_SIZE = 100;

const resolveQueryState = (
  query: Awaited<MembersPageProps["searchParams"]>
): MembersQueryState => ({
  includeRemoved: parseBool01(getSingleSearchParam(query.includeRemoved), false),
  page: parsePositiveInt(getSingleSearchParam(query.page), 1, { min: 1 }),
});

const buildMembersHref = (classroomId: string, queryState: MembersQueryState): string => {
  const query = buildQueryString({
    includeRemoved: queryState.includeRemoved ? "1" : "0",
    page: String(queryState.page),
  });
  const basePath = paths.teacher.classroomMembers(classroomId);
  return query ? `${basePath}?${query}` : basePath;
};

type MembersViewModel =
  | {
      mode: "ready";
      classroomName?: string;
      teacherId: string;
      students: ClassroomStudent[];
      total: number;
      currentPage: number;
      totalPages: number;
      showPagination: boolean;
      query: MembersQueryState;
      validPageHref?: string;
    }
  | {
      mode: "error";
      status: number;
      description: string;
    };

const getMembersErrorSummary = (status: number): string => {
  if (status === 403) {
    return "无权限访问对应页面。";
  }
  if (status >= 500) {
    return "加载失败，请稍后重试。";
  }
  return getCommonErrorSummary(status);
};

export default async function ClassroomMembersPage({ params, searchParams }: MembersPageProps) {
  const { classroomId } = await params;
  const rawQuery = await searchParams;
  const queryState = resolveQueryState(rawQuery);
  const studentsPath = `classrooms/${encodeURIComponent(classroomId)}/students?${buildQueryString({
    includeRemoved: queryState.includeRemoved ? "1" : "0",
    page: String(queryState.page),
    limit: String(MEMBERS_PAGE_SIZE),
  })}`;

  let viewModel: MembersViewModel = {
    mode: "error",
    status: 500,
    description: "加载班级成员失败，请稍后重试。",
  };

  try {
    const [classroomPayload, studentsPayload] = await Promise.all([
      fetchJson<unknown>(`classrooms/${encodeURIComponent(classroomId)}`, {
        cache: "no-store",
      }),
      fetchJson<unknown>(studentsPath, {
        cache: "no-store",
      }),
    ]);

    const classroom = toClassroomDetailResponse(classroomPayload, classroomId);
    const studentsResponse = toClassroomStudentsResponse(studentsPayload);
    const { total, limit } = studentsResponse;
    const lastValidPage = findLastPageForOutOfRangeRequest(
      queryState.page,
      limit,
      total,
    );
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const currentPage = Math.min(studentsResponse.page, totalPages);

    viewModel = {
      mode: "ready",
      classroomName: classroom.name,
      teacherId: classroom.teacherId,
      students: studentsResponse.items,
      total,
      currentPage,
      totalPages,
      showPagination: total > limit,
      query: queryState,
      validPageHref:
        lastValidPage === undefined
          ? undefined
          : buildMembersHref(classroomId, { ...queryState, page: lastValidPage }),
    };
  } catch (error) {
    if (error instanceof FetchJsonError) {
      const detail = extractRawDetail(error);
      viewModel = {
        mode: "error",
        status: error.status,
        description: buildErrorDescription(getMembersErrorSummary(error.status), detail),
      };
    }
  }

  if (viewModel.mode === "error") {
    return (
      <section className="space-y-4">
        <ClassroomMemberRemovalFeedback key={classroomId} summary="班级成员加载失败">
          <ErrorState
            status={viewModel.status}
            title="班级成员加载失败"
            description={viewModel.description}
          />
        </ClassroomMemberRemovalFeedback>
      </section>
    );
  }

  const heading = (
    <div key="members-heading" className="space-y-4">
      <PageHeader
        title="班级成员"
        description={toDisplayText(viewModel.classroomName, "班级")}
        actions={
          <div className="flex items-center gap-3 text-sm">
            <Link href={paths.teacher.classroomDashboard(classroomId)} className="text-blue-700 hover:underline">
              返回班级看板
            </Link>
            <Link href={paths.teacher.classroomTasks(classroomId)} className="text-blue-700 hover:underline">
              课堂任务
            </Link>
          </div>
        }
      />

      <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700">
        <p>以当前班级名单为准；移除仅解除成员关系，不删除历史提交。</p>
      </section>

      <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm">
        <p className="font-medium text-zinc-900">筛选</p>
        <div className="mt-2">
          <Link
            href={buildMembersHref(classroomId, {
              includeRemoved: !viewModel.query.includeRemoved,
              page: 1,
            })}
            className="text-blue-700 hover:underline"
          >
            显示已移除成员：{viewModel.query.includeRemoved ? "开" : "关"}
          </Link>
        </div>
      </section>
    </div>
  );

  return (
    <section className="space-y-4">
      <ClassroomMemberRemovalFeedback
        key={classroomId}
        teacherId={viewModel.teacherId}
        heading={heading}
        summary={<>共 {viewModel.total} 名成员，当前显示 {viewModel.students.length} 名</>}
        validPageHref={viewModel.validPageHref}
      >
        {viewModel.students.length === 0 ? (
          <EmptyState title="暂无成员" description="当前筛选条件下没有可展示成员。" />
        ) : (
          <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
            <table className="min-w-full border-collapse text-sm">
              <thead className="bg-zinc-50 text-left text-zinc-600">
                <tr>
                  <th className="px-4 py-3">学生</th>
                  <th className="px-4 py-3">学号</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3">加入时间</th>
                  <th className="px-4 py-3">操作</th>
                </tr>
              </thead>
              <tbody>
                {viewModel.students.map((student) => {
                  const displayName = student.name ?? student.email;

                  return (
                    <ClassroomMemberRow
                      key={student.id.toLowerCase()}
                      studentUserId={student.id}
                      enrollmentVersion={student.enrollmentVersion}
                    >
                      <td className="px-4 py-3">
                        <p className="font-medium text-zinc-900">{displayName}</p>
                        {student.name !== null ? <p className="text-xs text-zinc-500">{student.email}</p> : null}
                      </td>
                      <td className="px-4 py-3">{toDisplayText(student.studentNo)}</td>
                      <td className="px-4 py-3">{getEnrollmentStatusLabel(student.status)}</td>
                      <td className="px-4 py-3">{toDisplayDate(student.joinedAt)}</td>
                      <td className="px-4 py-3">
                        {student.status === "ACTIVE" ? (
                          <RemoveStudentButton
                            classroomId={classroomId}
                            studentUserId={student.id}
                            studentName={displayName}
                            enrollmentVersion={student.enrollmentVersion}
                          />
                        ) : (
                          <span className="text-zinc-500">已移除</span>
                        )}
                      </td>
                    </ClassroomMemberRow>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {viewModel.showPagination ? (
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <span className="text-zinc-600">
              第 {viewModel.currentPage} / {viewModel.totalPages} 页
            </span>
            {viewModel.currentPage > 1 ? (
              <Link
                href={buildMembersHref(classroomId, {
                  includeRemoved: viewModel.query.includeRemoved,
                  page: viewModel.currentPage - 1,
                })}
                className="text-blue-700 hover:underline"
              >
                上一页
              </Link>
            ) : (
              <span className="text-zinc-400">上一页</span>
            )}
            {viewModel.currentPage < viewModel.totalPages ? (
              <Link
                href={buildMembersHref(classroomId, {
                  includeRemoved: viewModel.query.includeRemoved,
                  page: viewModel.currentPage + 1,
                })}
                className="text-blue-700 hover:underline"
              >
                下一页
              </Link>
            ) : (
              <span className="text-zinc-400">下一页</span>
            )}
          </div>
        ) : null}
      </ClassroomMemberRemovalFeedback>
    </section>
  );
}

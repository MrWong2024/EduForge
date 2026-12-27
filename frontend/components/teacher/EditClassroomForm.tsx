"use client";

import Link from "next/link";
import { TeacherRecordEdit } from "@/components/teacher/TeacherRecordEdit";
import {
  type ClassroomDetailResponse,
  type ClassroomEditDetailResponse,
  toClassroomEditDetailResponse,
} from "@/lib/api/types-teacher";
import {
  acceptClassroomEdit,
  classroomEditRequest,
  getClassroomUpdateErrorSummary,
  toClassroomNameInputValue,
} from "@/lib/classroom-edit";
import { paths } from "@/lib/routes/paths";
import { toDisplayText } from "@/lib/ui/format";
import { getClassroomStatusLabel } from "@/lib/ui/status";

type EditClassroomFormProps = {
  classroomId: string;
  initialClassroom?: ClassroomEditDetailResponse;
  loadError?: string;
};

type ClassroomCourseDisplay = {
  title: string;
  details: string[];
};

const getClassroomCourseDisplay = (
  classroom: ClassroomDetailResponse,
): ClassroomCourseDisplay => {
  const course = classroom.course;
  const title =
    course?.name?.trim() ||
    course?.code?.trim() ||
    course?.courseLabel ||
    "课程信息暂不可用";
  const details: string[] = [];

  if (course?.code && course.code !== title) {
    details.push(`课程编号：${course.code}`);
  }
  if (course?.term) {
    details.push(`学期：${course.term}`);
  }
  if (course?.courseLabel && course.courseLabel !== title) {
    details.push(`标签：${course.courseLabel}`);
  }

  return {
    title,
    details,
  };
};

export function EditClassroomForm({ classroomId, initialClassroom, loadError }: EditClassroomFormProps) {
  return (
    <section className="min-w-0 rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="text-base font-semibold text-zinc-900">编辑班级</h2>
      <p className="mt-1 text-sm text-zinc-600">
        本页可修改班级名称，所属课程与状态仅供查看。
      </p>
      <TeacherRecordEdit
        initial={initialClassroom}
        loadError={loadError}
        resource="班级"
        destination={paths.teacher.classroomDashboard}
        toDraft={(record: ClassroomEditDetailResponse) => toClassroomNameInputValue(record.name)}
        request={classroomEditRequest}
        read={toClassroomEditDetailResponse}
        receipt={acceptClassroomEdit}
        describe={(name) => `班级名称：${name}`}
        rejection={getClassroomUpdateErrorSummary}
        invalidInput="请填写班级名称。"
        links={
          <>
            <Link href={paths.teacher.classrooms} className="text-sm text-blue-700 hover:underline">
              返回班级列表
            </Link>
            <Link href={paths.teacher.classroomDashboard(classroomId)} className="text-sm text-blue-700 hover:underline">
              返回班级看板
            </Link>
          </>
        }
      >
        {({ baseline, draft, change, locked }) => {
          const courseDisplay = getClassroomCourseDisplay(baseline);
          return (
            <>
              <div className="col-span-full grid gap-2 text-sm text-zinc-600 [overflow-wrap:anywhere] md:grid-cols-3">
                <div>
                  <p>所属课程：{courseDisplay.title}</p>
                  {courseDisplay.details.length > 0 && (
                    <p className="mt-1 text-xs text-zinc-500">{courseDisplay.details.join(" · ")}</p>
                  )}
                </div>
                <p>当前状态：{getClassroomStatusLabel(baseline.status)}</p>
                <p>加入码：{toDisplayText(baseline.joinCode)}</p>
              </div>
              <label className="col-span-full block text-sm md:col-span-2">
                <span className="mb-1 block text-zinc-700">班级名称</span>
                <input
                  value={draft}
                  disabled={locked}
                  onChange={(event) => change(event.target.value)}
                  placeholder="例如 2026 春-1 班"
                  className="w-full rounded-md border border-zinc-300 px-3 py-2"
                />
              </label>
            </>
          );
        }}
      </TeacherRecordEdit>
    </section>
  );
}

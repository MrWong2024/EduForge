"use client";

import Link from "next/link";
import { TeacherRecordEdit } from "@/components/teacher/TeacherRecordEdit";
import { type CourseDetailResponse, toCourseDetailResponse } from "@/lib/api/types-teacher";
import { acceptCourseEdit, courseEditRequest, toCourseEditFields } from "@/lib/course-edit";
import { TASK_COURSE_LABEL_FORM_OPTIONS } from "@/lib/learning-tasks/course-labels";
import { paths } from "@/lib/routes/paths";
import { safeGet } from "@/lib/ui/format";

type EditCourseFormProps = {
  courseId: string;
  initialCourse?: CourseDetailResponse;
  loadError?: string;
};

const getUpdateErrorSummary = (status: number, body: unknown): string => {
  if (status === 400) {
    const message = safeGet<unknown>(body, "message", null);
    if (message === "Archived courses cannot be updated") return "课程已归档，不允许编辑课程基础信息。";
    if (message === "Course code already exists") return "课程代码已存在，请更换课程代码。";
    return "更新参数不合法，请检查后重试。";
  }
  if (status === 401) return "登录状态已失效，请重新登录。";
  if (status === 403) return "无权限编辑该课程。";
  if (status === 404) return "课程不存在或功能未启用/不可用。";
  return "更新课程被拒绝，请核对后再操作。";
};

export function EditCourseForm({ courseId, initialCourse, loadError }: EditCourseFormProps) {
  return (
    <section className="min-w-0 rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="text-base font-semibold text-zinc-900">编辑课程</h2>
      <p className="mt-1 text-sm text-zinc-600">
        可修改课程基础信息与课程分类；课程分类用于与任务模板分类坐标对齐。
      </p>
      <TeacherRecordEdit
        initial={initialCourse}
        loadError={loadError}
        resource="课程"
        destination={paths.teacher.courseOverview}
        toDraft={toCourseEditFields}
        request={courseEditRequest}
        read={toCourseDetailResponse}
        receipt={acceptCourseEdit}
        rejection={getUpdateErrorSummary}
        invalidInput="请填写课程代码、课程名称和学期。"
        describe={({ code, name, term, courseLabel }) =>
          `课程代码：${code}\n课程名称：${name}\n学期：${term}\n课程分类：${courseLabel || "未分类"}`
        }
        links={
          <>
            <Link href={paths.teacher.courses} className="text-sm text-blue-700 hover:underline">
              返回课程列表
            </Link>
            <Link href={paths.teacher.courseOverview(courseId)} className="text-sm text-blue-700 hover:underline">
              返回课程总览
            </Link>
          </>
        }
      >
        {({ draft, change, locked }) => (
          <>
            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">课程代码</span>
              <input
                value={draft.code}
                disabled={locked}
                onChange={(event) => change({ ...draft, code: event.target.value })}
                placeholder="例如 CS101"
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              />
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">课程名称</span>
              <input
                value={draft.name}
                disabled={locked}
                onChange={(event) => change({ ...draft, name: event.target.value })}
                placeholder="例如 程序设计基础"
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              />
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">学期</span>
              <input
                value={draft.term}
                disabled={locked}
                onChange={(event) => change({ ...draft, term: event.target.value })}
                placeholder="例如 2026 春"
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              />
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">课程分类</span>
              <select
                value={draft.courseLabel}
                disabled={locked}
                onChange={(event) => change({ ...draft, courseLabel: event.target.value })}
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                <option value="">未分类（可不选）</option>
                {TASK_COURSE_LABEL_FORM_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </TeacherRecordEdit>
    </section>
  );
}


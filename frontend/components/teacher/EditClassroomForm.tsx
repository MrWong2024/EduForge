"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ErrorState } from "@/components/blocks/ErrorState";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import { buildErrorDescription, extractRawDetail } from "@/lib/api/error-presenter";
import {
  type ClassroomDetailResponse,
  toClassroomUpdateResponse,
} from "@/lib/api/types-teacher";
import {
  buildClassroomEditPatch,
  toClassroomNameInputValue,
} from "@/lib/classroom-edit";
import { paths } from "@/lib/routes/paths";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { toDisplayText } from "@/lib/ui/format";
import { getClassroomStatusLabel } from "@/lib/ui/status";

type EditClassroomFormProps = {
  classroomId: string;
  initialClassroom: ClassroomDetailResponse;
};

type EditClassroomFormErrorState = {
  status?: number;
  title: string;
  description: string;
};

type ClassroomCourseDisplay = {
  title: string;
  details: string[];
};

const getUpdateErrorSummary = (status: number, detail?: string): string => {
  if (status === 400) {
    if (detail?.includes("Archived classrooms cannot be updated")) {
      return "班级已归档，不允许编辑班级基础信息。";
    }
    return "更新参数不合法，或当前班级状态不允许更新。";
  }
  if (status === 401) {
    return "登录状态已失效，请重新登录。";
  }
  if (status === 403) {
    return "无权限编辑该班级。";
  }
  if (status === 404) {
    return "班级不存在或功能未启用/不可用。";
  }
  if (status >= 500) {
    return "更新班级失败，请稍后重试。";
  }
  return "更新班级失败，请稍后重试。";
};

const getClassroomCourseDisplay = (
  classroom: ClassroomDetailResponse,
): ClassroomCourseDisplay => {
  const course = classroom.course;
  const title =
    course?.name?.trim() ||
    course?.code?.trim() ||
    course?.courseLabel?.trim() ||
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

export function EditClassroomForm({ classroomId, initialClassroom }: EditClassroomFormProps) {
  const fetchJson = usePageFetch();
  const router = useRouter();
  const captureCurrentPage = useCurrentPage();
  const [baselineName] = useState(initialClassroom.name ?? "");
  const [name, setName] = useState(() => toClassroomNameInputValue(baselineName));
  const submitLocked = useRef(false);
  const [saveStatus, setSaveStatus] = useState<"idle" | "submitting" | "saved">("idle");
  const [errorState, setErrorState] = useState<EditClassroomFormErrorState | null>(null);
  const courseDisplay = getClassroomCourseDisplay(initialClassroom);
  const requestBody = buildClassroomEditPatch(baselineName, name);
  const isUnchanged = requestBody !== null && Object.keys(requestBody).length === 0;
  const isLocked = saveStatus !== "idle";

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitLocked.current || isUnchanged) {
      return;
    }

    if (!requestBody) {
      setErrorState({
        title: "更新班级失败",
        description: "请填写班级名称。",
      });
      return;
    }

    const isOriginalPage = captureCurrentPage();
    submitLocked.current = true;
    setSaveStatus("submitting");
    setErrorState(null);

    let nextClassroomId: string;
    try {
      const payload = await fetchJson<unknown>(`classrooms/${encodeURIComponent(classroomId)}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(requestBody),
      });

      const response = toClassroomUpdateResponse(payload);
      if (response.status !== "ACTIVE") throw new Error("Unexpected classroom update response");
      nextClassroomId = response.id?.trim() || classroomId;
    } catch (error) {
      if (error instanceof BrowserFetchJsonError) {
        const detail = extractRawDetail(error.data);
        setErrorState({
          status: error.status,
          title: "更新班级失败",
          description: buildErrorDescription(getUpdateErrorSummary(error.status, detail), detail),
        });
      } else {
        setErrorState({
          title: "更新班级失败",
          description: "更新班级失败，请稍后重试。",
        });
      }
      submitLocked.current = false;
      setSaveStatus("idle");
      return;
    }

    setSaveStatus("saved");
    if (isOriginalPage()) {
      router.push(paths.teacher.classroomDashboard(nextClassroomId));
      router.refresh();
    }
  };

  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="text-base font-semibold text-zinc-900">编辑班级</h2>
      <p className="mt-1 text-sm text-zinc-600">
        本页可修改班级名称，所属课程与状态仅供查看。
      </p>

      <div className="mt-4 grid gap-2 text-sm text-zinc-600 md:grid-cols-3">
        <div>
          <p>所属课程：{courseDisplay.title}</p>
          {courseDisplay.details.length > 0 ? (
            <p className="mt-1 text-xs text-zinc-500">{courseDisplay.details.join(" · ")}</p>
          ) : null}
        </div>
        <p>当前状态：{getClassroomStatusLabel(initialClassroom.status)}</p>
        <p>加入码：{toDisplayText(initialClassroom.joinCode)}</p>
      </div>

      <form onSubmit={handleSubmit} className="mt-4 grid gap-3 md:grid-cols-2">
        <label className="block text-sm">
          <span className="mb-1 block text-zinc-700">班级名称</span>
          <input
            value={name}
            disabled={isLocked}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如 2026 春-1 班"
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          />
        </label>

        <div className="md:col-span-2 flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={isLocked || isUnchanged}
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
          >
            {saveStatus === "submitting" ? "保存中..." : "保存修改"}
          </button>
          <Link href={paths.teacher.classrooms} className="text-sm text-blue-700 hover:underline">
            返回班级列表
          </Link>
          <Link href={paths.teacher.classroomDashboard(classroomId)} className="text-sm text-blue-700 hover:underline">
            返回班级看板
          </Link>
        </div>
      </form>

      {saveStatus === "saved" ? (
        <p role="status" className="mt-3 text-sm text-emerald-700">
          班级更新成功。
        </p>
      ) : null}

      {errorState ? (
        <div className="mt-4">
          <ErrorState status={errorState.status} title={errorState.title} description={errorState.description} />
        </div>
      ) : null}
    </section>
  );
}

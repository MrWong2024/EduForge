import { readPageAccountId } from "../api/page-account";
import { BrowserFetchJsonError } from "../api/browser-client";
import {
  toMyTaskDetailResponse,
  type MyTaskDetailResponse,
} from "../api/types-student";
import {
  confirmSubmissionViewer,
  type ReadSubmissionJson,
} from "./read-submission-with-feedback";
import {
  canConfirmSubmissionHistory,
  readDistinctSubmissionHistoryIds,
} from "./text-submission";

export function getStudentTaskViewerId(
  detail: MyTaskDetailResponse,
  classroomId: string,
  classroomTaskId: string,
): string | null {
  if (
    detail.classroom.id !== classroomId.toLowerCase() ||
    detail.classroomTask.id !== classroomTaskId.toLowerCase()
  ) return null;
  return readPageAccountId(detail.me.studentId);
}

export function getTaskSubmissionHistoryIds(
  detail: MyTaskDetailResponse,
): string[] | null {
  if (!detail.submissionsAvailable) return null;
  const ids = readDistinctSubmissionHistoryIds(detail.submissions.map(({ id }) => id));
  return ids === null ? null : [...ids];
}

export function getStudentTaskDetailPath(
  classroomId: string,
  classroomTaskId: string,
  query: string,
): string {
  return `classrooms/${encodeURIComponent(classroomId)}/tasks/${encodeURIComponent(classroomTaskId)}/my-task-detail?${query}`;
}

export type TaskHistoryReadProblem =
  | { mode: "denied"; status: 401 | 403 }
  | { mode: "unavailable"; status: number };

export type TaskHistoryCheck = "unstarted" | "reading" | "failed" | string[];

export function getTaskHistoryConfirmation(
  check: TaskHistoryCheck | undefined,
  displayedHistory: string[] | null,
  refreshing: boolean,
): "here" | "elsewhere" | null {
  if (check === "unstarted") {
    return !refreshing && displayedHistory !== null &&
      readDistinctSubmissionHistoryIds(displayedHistory) !== null
      ? "elsewhere"
      : null;
  }
  return Array.isArray(check) && canConfirmSubmissionHistory(check, displayedHistory, refreshing)
    ? "here"
    : null;
}

export async function readTaskSubmissionHistoryForViewer(
  classroomId: string,
  classroomTaskId: string,
  viewerId: string,
  query: string,
  readJson: ReadSubmissionJson,
  isCurrent: () => boolean,
  signal = AbortSignal.timeout(30_000),
): Promise<{ mode: "ready"; ids: string[] } | TaskHistoryReadProblem | null> {
  try {
    const payload = await readJson(
      getStudentTaskDetailPath(classroomId, classroomTaskId, query),
      { cache: "no-store", signal },
    );
    if (!isCurrent()) return null;

    const detail = toMyTaskDetailResponse(payload);
    const detailViewer = getStudentTaskViewerId(detail, classroomId, classroomTaskId);
    const history = getTaskSubmissionHistoryIds(detail);
    if (!detailViewer || !history) return { mode: "unavailable", status: 503 };

    await confirmSubmissionViewer({ id: viewerId, role: "STUDENT" }, readJson, signal);
    if (!isCurrent()) return null;
    return detailViewer === viewerId
      ? { mode: "ready", ids: history }
      : { mode: "unavailable", status: 503 };
  } catch (error) {
    if (!isCurrent()) return null;
    const status = error instanceof BrowserFetchJsonError ? error.status : 503;
    return status === 401 || status === 403
      ? { mode: "denied", status }
      : { mode: "unavailable", status };
  }
}

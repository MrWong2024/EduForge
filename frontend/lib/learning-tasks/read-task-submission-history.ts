import { BrowserFetchJsonError } from "../api/browser-client";
import {
  toMyTaskDetailResponse,
  type MyTaskDetailResponse,
} from "../api/types-student";
import {
  confirmSubmissionViewer,
  type ReadSubmissionJson,
} from "./read-submission-with-feedback";
import { canConfirmSubmissionHistory } from "./text-submission";

export function getStudentTaskViewerId(
  detail: MyTaskDetailResponse,
  classroomId: string,
  classroomTaskId: string,
): string | null {
  if (
    detail.classroom.id !== classroomId.toLowerCase() ||
    detail.classroomTask.id !== classroomTaskId.toLowerCase()
  ) return null;
  return detail.me.studentId;
}

export function getStudentTaskDetailPath(
  classroomId: string,
  classroomTaskId: string,
  query: string,
): string {
  return `classrooms/${encodeURIComponent(classroomId)}/tasks/${encodeURIComponent(classroomTaskId)}/my-task-detail?${query}`;
}

export type TaskHistoryReadProblem =
  | { mode: "denied"; status: 401 | 403 | 404 }
  | { mode: "unavailable"; status: number };

export type TaskHistoryCheck = "unstarted" | "reading" | "failed" | string[];

export function getSubmissionRuleCheck(
  draftVersion: number | null,
  currentVersion: number,
  rejected: boolean,
  checkedVersion: number | null,
): "current" | "read" | "confirm" {
  if (!rejected && (draftVersion === null || draftVersion === currentVersion)) return "current";
  return checkedVersion === currentVersion ? "confirm" : "read";
}

export function getTaskHistoryConfirmation(
  check: TaskHistoryCheck | undefined,
  displayedHistory: string[] | null,
  refreshing: boolean,
): "here" | "elsewhere" | null {
  if (check === "unstarted") {
    return !refreshing && displayedHistory !== null ? "elsewhere" : null;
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
): Promise<{
  mode: "ready";
  ids: string[];
  version: number;
  taskId: string;
} | TaskHistoryReadProblem | null> {
  try {
    const payload = await readJson(
      getStudentTaskDetailPath(classroomId, classroomTaskId, query),
      { cache: "no-store", signal },
    );
    if (!isCurrent()) return null;

    const detail = toMyTaskDetailResponse(payload);
    const detailViewer = getStudentTaskViewerId(detail, classroomId, classroomTaskId);
    const history = detail.submissionHistoryIds;
    if (!detailViewer || !history) return { mode: "unavailable", status: 503 };

    await confirmSubmissionViewer({ id: viewerId, role: "STUDENT" }, readJson, signal);
    if (!isCurrent()) return null;
    const { version, taskId } = detail.classroomTask;
    return detailViewer === viewerId
      ? { mode: "ready", ids: history, version, taskId }
      : { mode: "unavailable", status: 503 };
  } catch (error) {
    if (!isCurrent()) return null;
    const status = error instanceof BrowserFetchJsonError ? error.status : 503;
    return status === 401 || status === 403 || status === 404
      ? { mode: "denied", status }
      : { mode: "unavailable", status };
  }
}

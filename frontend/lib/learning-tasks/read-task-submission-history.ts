import { readPageAccountId } from "../api/page-account";
import {
  toMyTaskDetailResponse,
  type MyTaskDetailResponse,
} from "../api/types-student";
import {
  confirmSubmissionViewer,
  type ReadSubmissionJson,
} from "./read-submission-with-feedback";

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
  return detail.submissions.flatMap(({ id }) => typeof id === "string" ? [id] : []);
}

export function getStudentTaskDetailPath(
  classroomId: string,
  classroomTaskId: string,
  query: string,
): string {
  return `classrooms/${encodeURIComponent(classroomId)}/tasks/${encodeURIComponent(classroomTaskId)}/my-task-detail?${query}`;
}

export async function readTaskSubmissionHistoryForViewer(
  classroomId: string,
  classroomTaskId: string,
  viewerId: string,
  query: string,
  readJson: ReadSubmissionJson,
  signal = AbortSignal.timeout(30_000),
): Promise<string[]> {
  const payload = await readJson(
    getStudentTaskDetailPath(classroomId, classroomTaskId, query),
    { cache: "no-store", signal },
  );
  const detail = toMyTaskDetailResponse(payload);
  const history = getTaskSubmissionHistoryIds(detail);
  if (!history || getStudentTaskViewerId(detail, classroomId, classroomTaskId) !== viewerId) {
    throw new Error("Unconfirmed task submission history");
  }
  await confirmSubmissionViewer({ id: viewerId, role: "STUDENT" }, readJson, signal);
  return history;
}

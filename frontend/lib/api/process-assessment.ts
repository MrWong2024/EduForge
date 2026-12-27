import { toClassroomSummary } from "./types-teacher";

export function readProcessAssessmentClassroomName(
  classroomId: string,
  response: Promise<unknown>,
): Promise<string | undefined> {
  return response
    .then((payload) => toClassroomSummary(payload, classroomId).name)
    .catch(() => undefined);
}

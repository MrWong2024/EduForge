import { toClassroomDetailResponse } from "./types-teacher";

export function readProcessAssessmentClassroomName(
  classroomId: string,
  response: Promise<unknown>,
): Promise<string | undefined> {
  return response
    .then((payload) => toClassroomDetailResponse(payload, classroomId).name)
    .catch(() => undefined);
}

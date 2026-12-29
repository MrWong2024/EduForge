import type { ClassroomEditDetailResponse, CourseDetailResponse } from "@/lib/api/types-teacher";
import type { PageFetch } from "@/lib/api/use-page-fetch";
import { isSameObjectId } from "@/lib/api/object-id";
import { requireRecordVersion } from "@/lib/api/record-version";

export type TeacherEditRecord = CourseDetailResponse | ClassroomEditDetailResponse;

export function editOwner(record: TeacherEditRecord) {
  return "teacherId" in record ? record.teacherId : record.createdBy;
}

// null means invalid input. An unchanged form has no request, even with a version.
export function versionedEdit<P extends object>(version: number, fields: P | null) {
  if (!fields) return null;
  if (!Object.keys(fields).length) return undefined;
  return { ...fields, expectedVersion: requireRecordVersion(version) };
}

export function beginTeacherEdit<T extends TeacherEditRecord, D>(
  baseline: T,
  toDraft: (record: T) => D,
  reference?: D,
) {
  if (baseline.status !== "ACTIVE") throw new Error("Archived record");
  return { baseline, draft: toDraft(baseline), reference };
}

export function planTeacherEditRestart<T extends TeacherEditRecord, D>(
  { draft, reference }: { draft: D; reference?: D },
  compared: T | undefined,
  toDraft: (record: T) => D,
  request: { expectedVersion: number } | null | undefined,
) {
  if (compared?.status !== "ACTIVE") return null;
  // Only undefined means unchanged. An incomplete draft (including an empty name) is still input.
  const hasInput = request !== undefined;
  return {
    requiresConfirmation: reference !== undefined && hasInput,
    next: beginTeacherEdit(compared, toDraft, reference !== undefined && !hasInput ? reference : draft),
  };
}

export async function readTeacherEdit<T extends TeacherEditRecord>(
  fetchJson: PageFetch,
  path: string,
  parse: (value: unknown, id: string) => T,
  last: T,
  isCurrent: () => boolean,
) {
  const payload = await fetchJson<unknown>(path, {
    verifyPageAccount: true,
    expectedStatus: 200,
    signal: AbortSignal.timeout(30_000),
  });
  if (!isCurrent()) return;
  const record = parse(payload, last.id);
  if (!isSameObjectId(editOwner(record), editOwner(last)) || record.version < last.version) {
    throw new Error("Unconfirmed edit detail");
  }
  return record;
}

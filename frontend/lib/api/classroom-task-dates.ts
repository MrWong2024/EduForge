const SERIALIZED_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export function isClassroomTaskTimestamp(value: unknown): value is string {
  return typeof value === "string" &&
    SERIALIZED_TIMESTAMP.test(value) &&
    Number.isFinite(Date.parse(value));
}

export function isNullableClassroomTaskTimestamp(value: unknown): value is string | null {
  return value === null || isClassroomTaskTimestamp(value);
}

export function readClassroomTaskDates({ publishedAt, dueAt }: Record<string, unknown>): {
  publishedAt: string;
  dueAt?: string;
} {
  if (!isClassroomTaskTimestamp(publishedAt) ||
      (dueAt !== undefined && !isClassroomTaskTimestamp(dueAt))) {
    throw new Error("Invalid classroom task response");
  }
  return { publishedAt, dueAt };
}

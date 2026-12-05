const SERIALIZED_TIMESTAMP = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(?:Z|[+-]\d{2}:\d{2})$/;

export function isClassroomTaskTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = SERIALIZED_TIMESTAMP.exec(value);
  if (!parts || parts[0] !== value || !Number.isFinite(Date.parse(value))) return false;

  // Reject calendar rollover while allowing equivalent timezone offsets.
  const wallTime = `${parts[1]}.${(parts[2] ?? "").padEnd(3, "0")}Z`;
  const wallInstant = Date.parse(wallTime);
  return Number.isFinite(wallInstant) && new Date(wallInstant).toISOString() === wallTime;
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

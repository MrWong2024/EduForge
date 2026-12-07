const SERIALIZED_TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export function isClassroomTaskTimestamp(value: unknown): value is string {
  return typeof value === "string" &&
    SERIALIZED_TIMESTAMP.test(value) &&
    Number.isFinite(Date.parse(value));
}

export function isNullableClassroomTaskTimestamp(value: unknown): value is string | null {
  return value === null || isClassroomTaskTimestamp(value);
}

export function requireClassroomTaskPublishedAt(value: unknown): string {
  if (!isClassroomTaskTimestamp(value)) {
    throw new Error("Invalid classroom task response");
  }
  return value;
}

export function readClassroomTaskDueAt(value: unknown): string | undefined {
  if (value !== undefined && !isClassroomTaskTimestamp(value)) {
    throw new Error("Invalid classroom task response");
  }
  return value;
}

export function readClassroomTaskDates({ publishedAt, dueAt }: Record<string, unknown>): {
  publishedAt: string;
  dueAt?: string;
} {
  return {
    publishedAt: requireClassroomTaskPublishedAt(publishedAt),
    dueAt: readClassroomTaskDueAt(dueAt),
  };
}

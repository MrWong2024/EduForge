export function requireSubmissionAttemptNo(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  throw new Error("Invalid submission attempt number");
}

export function requireSubmissionTimestamp(value: unknown): string {
  if (
    typeof value === "string" &&
    /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  ) {
    return value;
  }
  throw new Error("Invalid submission timestamp");
}

export function requireSubmissionFirstLateness({
  isLate,
  lateBySeconds,
}: Record<string, unknown>): { isLate: boolean; lateBySeconds: number } {
  if (
    typeof isLate !== "boolean" ||
    typeof lateBySeconds !== "number" ||
    !Number.isSafeInteger(lateBySeconds) ||
    lateBySeconds < 0 ||
    (!isLate && lateBySeconds !== 0)
  ) {
    throw new Error("Invalid submission lateness");
  }
  return { isLate, lateBySeconds };
}

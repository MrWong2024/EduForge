export function requireSubmissionAttemptNo(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  throw new Error("Invalid submission attempt number");
}

export function requireSubmissionTimestamp(value: unknown): string {
  if (typeof value === "string") {
    const instant = Date.parse(value);
    if (Number.isFinite(instant) && new Date(instant).toISOString() === value) {
      return value;
    }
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

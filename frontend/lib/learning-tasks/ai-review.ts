export const AI_STATUSES = [
  "NOT_REQUESTED",
  "PENDING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "DEAD",
] as const;
export type AiStatus = (typeof AI_STATUSES)[number];
export const normalizeAiStatus = (value: unknown): AiStatus | undefined =>
  AI_STATUSES.find((status) => status === value);

const aiUsageFields = [
  "reservedRequests",
  "reportedRequests",
  "unreportedRequests",
  "promptTokens",
  "inputTextTokens",
  "cachedInputTokens",
  "uncachedInputTokens",
  "completionTokens",
  "outputTextTokens",
  "reasoningTokens",
  "answerTokens",
  "totalTokens",
] as const;
type AiUsage = Record<(typeof aiUsageFields)[number], number | null>;

export type AiReview = {
  provider: "bailian" | "stub" | null;
  canRequest: boolean | null;
  requestBlockReason: string | null;
  failure: { code: string; message: string } | null;
  retryScheduled: boolean | null;
  nextRetryAt: string | null;
  inputCoverage: "FULL" | "NOT_SENT" | "UNKNOWN" | null;
  usage: AiUsage;
};
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const stringOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;
const isUsageValue = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

export function hasCompleteAiUsage(value: unknown): value is AiUsage {
  const usage = asRecord(value);
  return aiUsageFields.every(
    (field) => Object.hasOwn(usage, field) && isUsageValue(usage[field]),
  );
}

export function toAiReview(value: unknown): AiReview | undefined {
  const record = asRecord(value);
  const usage = record.usage;
  if (!hasCompleteAiUsage(usage)) return undefined;
  const failure = asRecord(record.failure);
  const code = stringOrNull(failure.code),
    message = stringOrNull(failure.message);
  const nextRetryAt = stringOrNull(record.nextRetryAt);
  return {
    provider:
      record.provider === "bailian" || record.provider === "stub"
        ? record.provider
        : null,
    canRequest:
      typeof record.canRequest === "boolean" ? record.canRequest : null,
    requestBlockReason: stringOrNull(record.requestBlockReason),
    failure: code && message ? { code, message } : null,
    retryScheduled:
      typeof record.retryScheduled === "boolean" ? record.retryScheduled : null,
    nextRetryAt:
      nextRetryAt && Number.isFinite(Date.parse(nextRetryAt))
        ? nextRetryAt
        : null,
    inputCoverage:
      record.inputCoverage === "FULL" ||
      record.inputCoverage === "NOT_SENT" ||
      record.inputCoverage === "UNKNOWN"
        ? record.inputCoverage
        : null,
    usage,
  };
}
export function getAutoRefreshPhase(
  status: unknown,
  review: AiReview | undefined,
): "PENDING" | "RUNNING" | "FAILED" | null {
  if (!review) return null;
  if (status === "PENDING" || status === "RUNNING") return status;
  return status === "FAILED" && review.retryScheduled === true
    ? "FAILED"
    : null;
}
export const displayAiUsage = (value: number | null | undefined): string =>
  value === null || value === undefined ? "未知" : String(value);

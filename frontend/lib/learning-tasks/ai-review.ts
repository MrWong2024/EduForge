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

const aiFailureCodes = [
  "AI_CONTEXT_UNAVAILABLE",
  "AI_CONTEXT_LIMIT_EXCEEDED",
  "INPUT_BUDGET_EXCEEDED",
  "OUTPUT_LIMIT_REACHED",
  "PROVIDER_CONFIGURATION",
  "RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "INVALID_RESPONSE",
  "TASK_INELIGIBLE",
  "LEGACY_JOB_UNSUPPORTED",
  "INTERNAL_ERROR",
] as const;

export type AiReview = {
  provider: "bailian" | "stub" | null;
  canRequest: boolean;
  requestBlockReason: string | null;
  failure: { code: (typeof aiFailureCodes)[number]; message: string } | null;
  retryScheduled: boolean;
  nextRetryAt: string | null;
  inputCoverage: "FULL" | "NOT_SENT" | "UNKNOWN";
  usage: AiUsage;
};
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const isNonBlankString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isUsageValue = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

function hasCompleteAiUsage(value: unknown): value is AiUsage {
  const usage = asRecord(value);
  return aiUsageFields.every(
    (field) => Object.hasOwn(usage, field) && isUsageValue(usage[field]),
  );
}

function readFailure(value: unknown): AiReview["failure"] | undefined {
  if (value === null) return null;
  const failure = asRecord(value);
  const code = aiFailureCodes.find((candidate) => candidate === failure.code);
  return code && isNonBlankString(failure.message)
    ? { code, message: failure.message }
    : undefined;
}

function isRetryTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const date = /^(\d{4}-\d{2}-\d{2}|[+-]\d{6}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1];
  if (!date || !Number.isFinite(Date.parse(value))) return false;
  const midnight = Date.parse(`${date}T00:00:00.000Z`);
  return (
    Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(`${date}T`)
  );
}

export function toAiReview(value: unknown): AiReview | undefined {
  const record = asRecord(value);
  const {
    provider,
    canRequest,
    requestBlockReason,
    retryScheduled,
    nextRetryAt,
    inputCoverage,
    usage,
  } = record;
  const failure = readFailure(record.failure);
  if (
    ![
      "provider", "canRequest", "requestBlockReason", "failure", "retryScheduled",
      "nextRetryAt", "inputCoverage", "usage",
    ].every((key) => Object.hasOwn(record, key)) ||
    (provider !== null && provider !== "bailian" && provider !== "stub") ||
    typeof canRequest !== "boolean" ||
    (requestBlockReason !== null && !isNonBlankString(requestBlockReason)) ||
    failure === undefined ||
    typeof retryScheduled !== "boolean" ||
    (nextRetryAt !== null && !isRetryTimestamp(nextRetryAt)) ||
    (inputCoverage !== "FULL" && inputCoverage !== "NOT_SENT" && inputCoverage !== "UNKNOWN") ||
    !hasCompleteAiUsage(usage)
  ) {
    return undefined;
  }
  return {
    provider,
    canRequest,
    requestBlockReason,
    failure,
    retryScheduled,
    nextRetryAt,
    inputCoverage,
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

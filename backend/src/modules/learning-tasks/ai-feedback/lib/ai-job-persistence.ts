import { requirePersistedField } from '../../../../common/persistence/require-persisted-field';
import { AI_FEEDBACK_ERROR_CODES } from '../interfaces/ai-feedback-provider.error-codes';
import type { AiTokenUsage } from '../interfaces/ai-feedback-provider.interface';
import { AiFeedbackJobStatus } from '../interfaces/ai-feedback-status.enum';

export const AI_JOB_MAX_ATTEMPTS = 3;
export const AI_JOB_CLAIM_NUMBERS = [1, 2, AI_JOB_MAX_ATTEMPTS] as const;

const statuses = new Set<string>(Object.values(AiFeedbackJobStatus));
const jobErrorCodes = [
  ...Object.values(AI_FEEDBACK_ERROR_CODES),
  'AI_CONTEXT_UNAVAILABLE',
  'AI_CONTEXT_LIMIT_EXCEEDED',
  'TASK_INELIGIBLE',
  'LEGACY_JOB_UNSUPPORTED',
  'INTERNAL_ERROR',
] as const;

export type AiJobErrorCode = (typeof jobErrorCodes)[number];
type AiJobLastError = `AI_FEEDBACK: ${AiJobErrorCode}`;
const storedErrors = new Map<string, AiJobErrorCode>(
  jobErrorCodes.map((code) => [`AI_FEEDBACK: ${code}`, code] as const),
);

export function requireAiJobStatus(value: unknown): AiFeedbackJobStatus {
  return requirePersistedField(
    'AiJob.status',
    value,
    (candidate): candidate is AiFeedbackJobStatus =>
      typeof candidate === 'string' && statuses.has(candidate),
  );
}

export function isTerminalAiJobStatus(status: AiFeedbackJobStatus): boolean {
  return (
    status === AiFeedbackJobStatus.Succeeded ||
    status === AiFeedbackJobStatus.Dead
  );
}

export function isNonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isAiJobAttempts(
  value: unknown,
  version: 1 | null,
): value is number {
  return (
    isNonnegativeSafeInteger(value) &&
    (version === null || value <= AI_JOB_MAX_ATTEMPTS)
  );
}

export function isAiJobMaxAttempts(
  value: unknown,
  version: 1 | null,
): value is number {
  return version === 1
    ? value === AI_JOB_MAX_ATTEMPTS
    : isNonnegativeSafeInteger(value) && value > 0;
}

export function requireAiJobAttempts(
  value: unknown,
  version: 1 | null = null,
): number {
  return requirePersistedField(
    'AiJob.attempts',
    value,
    (candidate): candidate is number => isAiJobAttempts(candidate, version),
  );
}

export function requireAiJobMaxAttempts(value: unknown): number {
  return requirePersistedField(
    'AiJob.maxAttempts',
    value,
    (candidate): candidate is number => isAiJobMaxAttempts(candidate, null),
  );
}

export function requireAiJobBudgetVersion(
  status: AiFeedbackJobStatus,
  budgetVersion: unknown,
): 1 | null {
  return requirePersistedField(
    'AiJob.budgetVersion',
    budgetVersion,
    (candidate): candidate is 1 | null =>
      candidate === 1 || (candidate === null && isTerminalAiJobStatus(status)),
  );
}

export function isAiJobClaimNo(value: unknown): value is number {
  return AI_JOB_CLAIM_NUMBERS.some((claimNo) => value === claimNo);
}

type AiJobRequestIdentity = { claimNo: number };

function isAiJobRequestIdentity(value: unknown): value is AiJobRequestIdentity {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'claimNo' in value &&
    isAiJobClaimNo(value.claimNo)
  );
}

export function isAiJobRequestLedger(
  value: unknown,
): value is AiJobRequestIdentity[] {
  if (!Array.isArray(value) || value.length > AI_JOB_MAX_ATTEMPTS) return false;
  const records: unknown[] = value;
  const claims = new Set<number>();
  for (const record of records) {
    if (!isAiJobRequestIdentity(record) || claims.has(record.claimNo))
      return false;
    claims.add(record.claimNo);
  }
  return true;
}

export function requireAiJobLedger(
  status: AiFeedbackJobStatus,
  budgetVersion: unknown,
  requests: unknown,
): AiJobRequestIdentity[] | null {
  const version = requireAiJobBudgetVersion(status, budgetVersion);
  return requirePersistedField(
    'AiJob.requests',
    requests,
    (candidate): candidate is AiJobRequestIdentity[] | null =>
      version === 1 ? isAiJobRequestLedger(candidate) : candidate === null,
  );
}

function isUsageDetail(value: unknown): value is number | null {
  return value === null || isNonnegativeSafeInteger(value);
}

function hasAiJobUsageShape(value: unknown): value is AiTokenUsage | null {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  const { promptTokens, completionTokens, totalTokens } = usage;
  return (
    isNonnegativeSafeInteger(promptTokens) &&
    isNonnegativeSafeInteger(completionTokens) &&
    isNonnegativeSafeInteger(totalTokens) &&
    isUsageDetail(usage.inputTextTokens) &&
    isUsageDetail(usage.cachedInputTokens) &&
    isUsageDetail(usage.outputTextTokens) &&
    isUsageDetail(usage.reasoningTokens)
  );
}

export function isStoredAiJobUsage(
  value: unknown,
): value is AiTokenUsage | null {
  if (!hasAiJobUsageShape(value)) return false;
  if (value === null) return true;
  const { promptTokens, completionTokens, totalTokens } = value;
  return (
    promptTokens + completionTokens === totalTokens &&
    (value.inputTextTokens === null || value.inputTextTokens <= promptTokens) &&
    (value.cachedInputTokens === null ||
      value.cachedInputTokens <= promptTokens) &&
    (value.outputTextTokens === null ||
      value.outputTextTokens <= completionTokens) &&
    (value.reasoningTokens === null ||
      value.reasoningTokens <= completionTokens)
  );
}

export function requireAiJobUsage(value: unknown): AiTokenUsage | null {
  return requirePersistedField(
    'AiJob.requests.usage',
    value,
    hasAiJobUsageShape,
  );
}

export function requireAiJobLastError(
  value: unknown,
  status: AiFeedbackJobStatus,
): AiJobLastError | null | undefined {
  return requirePersistedField(
    'AiJob.lastError',
    value,
    (candidate): candidate is AiJobLastError | null | undefined =>
      candidate === null ||
      (candidate === undefined &&
        (status === AiFeedbackJobStatus.Pending ||
          status === AiFeedbackJobStatus.Running)) ||
      (typeof candidate === 'string' &&
        storedErrors.has(candidate as AiJobLastError)),
  );
}

export function readAiJobErrorCode(
  value: unknown,
  status: AiFeedbackJobStatus,
): AiJobErrorCode | null {
  const stored = requireAiJobLastError(value, status);
  return typeof stored === 'string' ? (storedErrors.get(stored) ?? null) : null;
}

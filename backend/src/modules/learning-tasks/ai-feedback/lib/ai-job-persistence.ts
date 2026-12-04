import { requirePersistedField } from '../../../../common/persistence/require-persisted-field';
import { AI_FEEDBACK_ERROR_CODES } from '../interfaces/ai-feedback-provider.error-codes';
import type { AiTokenUsage } from '../interfaces/ai-feedback-provider.interface';
import { AiFeedbackJobStatus } from '../interfaces/ai-feedback-status.enum';

export const AI_JOB_MAX_ATTEMPTS = 3;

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

export function requireAiJobAttempts(value: unknown): number {
  return requirePersistedField(
    'AiJob.attempts',
    value,
    isNonnegativeSafeInteger,
  );
}

export function requireAiJobMaxAttempts(value: unknown): number {
  return requirePersistedField(
    'AiJob.maxAttempts',
    value,
    (candidate): candidate is number =>
      isNonnegativeSafeInteger(candidate) && candidate > 0,
  );
}

export function requireAiJobLedger(
  status: AiFeedbackJobStatus,
  budgetVersion: unknown,
  requests: unknown,
): unknown[] | null {
  const version = requirePersistedField(
    'AiJob.budgetVersion',
    budgetVersion,
    (candidate): candidate is 1 | null =>
      candidate === 1 || (candidate === null && isTerminalAiJobStatus(status)),
  );
  return requirePersistedField(
    'AiJob.requests',
    requests,
    (candidate): candidate is unknown[] | null =>
      version === 1
        ? Array.isArray(candidate) && candidate.length <= AI_JOB_MAX_ATTEMPTS
        : candidate === null,
  );
}

function isUsageDetail(
  value: unknown,
  maximum: number,
): value is number | null {
  return (
    value === null || (isNonnegativeSafeInteger(value) && value <= maximum)
  );
}

export function isStoredAiJobUsage(
  value: unknown,
): value is AiTokenUsage | null {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  const { promptTokens, completionTokens, totalTokens } = usage;
  return (
    isNonnegativeSafeInteger(promptTokens) &&
    isNonnegativeSafeInteger(completionTokens) &&
    isNonnegativeSafeInteger(totalTokens) &&
    promptTokens + completionTokens === totalTokens &&
    isUsageDetail(usage.inputTextTokens, promptTokens) &&
    isUsageDetail(usage.cachedInputTokens, promptTokens) &&
    isUsageDetail(usage.outputTextTokens, completionTokens) &&
    isUsageDetail(usage.reasoningTokens, completionTokens)
  );
}

export function requireAiJobUsage(value: unknown): AiTokenUsage | null {
  return requirePersistedField(
    'AiJob.requests.usage',
    value,
    isStoredAiJobUsage,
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

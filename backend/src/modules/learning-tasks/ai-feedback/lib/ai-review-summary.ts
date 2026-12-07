import { requirePersistedField } from '../../../../common/persistence/require-persisted-field';
import type { AiTokenUsage } from '../interfaces/ai-feedback-provider.interface';
import { AiFeedbackJobStatus } from '../interfaces/ai-feedback-status.enum';
import {
  requireAiJobAttempts,
  requireAiJobMaxAttempts,
  requireAiJobStatus,
  requireAiJobUsage,
  requireAiJobUsageLedger,
} from './ai-job-persistence';
export const AI_REVIEW_FAILURE_MESSAGES = {
  AI_CONTEXT_UNAVAILABLE:
    '作业已保存，任务参考资料暂不可用，本次未生成 AI 反馈，请联系教师。',
  AI_CONTEXT_LIMIT_EXCEEDED:
    '作业已保存，任务参考资料超过读取限额，本次未生成 AI 反馈，请联系教师。',
  INPUT_BUDGET_EXCEEDED:
    '作业已保存，完整内容超过 AI 输入限额，本次未生成 AI 反馈。',
  OUTPUT_LIMIT_REACHED: 'AI 输出达到上限，反馈不完整，本次未保存 AI 反馈。',
  PROVIDER_CONFIGURATION: 'AI 服务配置暂不可用，请联系教师或管理员。',
  RATE_LIMITED: 'AI 服务请求过于频繁，请稍后查看处理状态。',
  UPSTREAM_UNAVAILABLE: 'AI 服务暂不可用或响应超时，请稍后查看处理状态。',
  INVALID_RESPONSE: 'AI 返回的反馈格式无效，本次未保存 AI 反馈。',
  TASK_INELIGIBLE: '当前课堂任务不满足 AI 评阅条件。',
  LEGACY_JOB_UNSUPPORTED: '历史 AI 任务不支持当前评阅预算，请联系教师。',
  INTERNAL_ERROR: 'AI 评阅处理发生内部错误，请联系教师或管理员。',
} as const;
export type AiReviewFailureCode = keyof typeof AI_REVIEW_FAILURE_MESSAGES;
export type AiReviewJob = {
  status: unknown;
  budgetVersion?: unknown;
  provider?: unknown;
  failureCode?: unknown;
  attempts?: unknown;
  maxAttempts?: unknown;
  notBefore?: unknown;
  requests?: unknown;
};
export type AiReviewSummary = {
  provider: 'bailian' | 'stub' | null;
  canRequest: boolean;
  requestBlockReason: string | null;
  failure: { code: AiReviewFailureCode; message: string } | null;
  retryScheduled: boolean;
  nextRetryAt: string | null;
  inputCoverage: 'FULL' | 'NOT_SENT' | 'UNKNOWN';
  usage: {
    reservedRequests: number | null;
    reportedRequests: number | null;
    unreportedRequests: number | null;
    promptTokens: number | null;
    inputTextTokens: number | null;
    cachedInputTokens: number | null;
    uncachedInputTokens: number | null;
    completionTokens: number | null;
    outputTextTokens: number | null;
    reasoningTokens: number | null;
    answerTokens: number | null;
    totalTokens: number | null;
  };
};
function readRequestUsage(record: unknown): AiTokenUsage | null {
  const usage =
    record &&
    typeof record === 'object' &&
    !Array.isArray(record) &&
    'usage' in record
      ? record.usage
      : undefined;
  return requireAiJobUsage(usage);
}

export function buildAiReviewSummary(
  job: AiReviewJob | null,
  eligibilityReason: string | null,
  workerEnabled: boolean,
): AiReviewSummary {
  const status = job ? requireAiJobStatus(job.status) : null;
  const records =
    status && job
      ? requireAiJobUsageLedger(status, job.budgetVersion, job.requests)
      : [];
  const current = job !== null && records !== null;
  const usages = records?.map(readRequestUsage) ?? [];
  const reported = usages.filter((usage) => usage !== null).length;
  const sumKnown = (read: (usage: AiTokenUsage) => number | null) => {
    if (records === null) return null;
    let total = 0;
    for (const usage of usages) {
      const value = usage === null ? null : read(usage);
      if (value === null || !Number.isSafeInteger(total + value)) return null;
      total += value;
    }
    return total;
  };

  let retryDate: Date | null = null;
  if (
    workerEnabled &&
    job &&
    current &&
    status === AiFeedbackJobStatus.Failed
  ) {
    const attempts = requireAiJobAttempts(job.attempts);
    const maxAttempts = requireAiJobMaxAttempts(job.maxAttempts);
    if (attempts < maxAttempts) {
      retryDate = requirePersistedField(
        'AiJob.notBefore',
        job.notBefore ?? null,
        (value): value is Date | null =>
          value === null ||
          (value instanceof Date && Number.isFinite(value.getTime())),
      );
    }
  }
  const failureCode = requirePersistedField(
    'AiJob.failureCode',
    job?.failureCode ?? null,
    (value): value is AiReviewFailureCode | null =>
      value === null ||
      (typeof value === 'string' &&
        Object.hasOwn(AI_REVIEW_FAILURE_MESSAGES, value)),
  );
  const provider = current
    ? requirePersistedField(
        'AiJob.provider',
        job.provider ?? null,
        (value): value is AiReviewSummary['provider'] =>
          value === null || value === 'bailian' || value === 'stub',
      )
    : null;
  return {
    provider,
    canRequest: !job && eligibilityReason === null,
    requestBlockReason:
      eligibilityReason ??
      (job ? '该提交已有 AI 评阅任务，不能重复创建。' : null),
    failure: failureCode
      ? { code: failureCode, message: AI_REVIEW_FAILURE_MESSAGES[failureCode] }
      : null,
    retryScheduled: retryDate !== null,
    nextRetryAt: retryDate?.toISOString() ?? null,
    inputCoverage:
      !job || (records !== null && records.length === 0)
        ? 'NOT_SENT'
        : provider === 'bailian' && status === AiFeedbackJobStatus.Succeeded
          ? 'FULL'
          : 'UNKNOWN',
    usage: {
      reservedRequests: records === null ? null : records.length,
      reportedRequests: records === null ? null : reported,
      unreportedRequests: records === null ? null : records.length - reported,
      promptTokens: sumKnown((usage) => usage.promptTokens),
      inputTextTokens: sumKnown((usage) => usage.inputTextTokens),
      cachedInputTokens: sumKnown((usage) => usage.cachedInputTokens),
      uncachedInputTokens: sumKnown((usage) =>
        usage.cachedInputTokens === null
          ? null
          : usage.promptTokens - usage.cachedInputTokens,
      ),
      completionTokens: sumKnown((usage) => usage.completionTokens),
      outputTextTokens: sumKnown((usage) => usage.outputTextTokens),
      reasoningTokens: sumKnown((usage) => usage.reasoningTokens),
      answerTokens: sumKnown((usage) => {
        const { outputTextTokens, reasoningTokens } = usage;
        return outputTextTokens === null ||
          reasoningTokens === null ||
          reasoningTokens > outputTextTokens
          ? null
          : outputTextTokens - reasoningTokens;
      }),
      totalTokens: sumKnown((usage) => usage.totalTokens),
    },
  };
}

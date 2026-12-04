import { requirePersistedField } from '../../common/persistence/require-persisted-field';

export const isSubmissionAttemptNo = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const isSubmissionText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export function requireSubmissionAttemptNo(value: unknown): number {
  return requirePersistedField(
    'Submission.attemptNo',
    value,
    isSubmissionAttemptNo,
  );
}

export function requireSubmissionText(
  value: unknown,
  field: 'content.codeText' | 'content.language',
): string {
  return requirePersistedField(`Submission.${field}`, value, isSubmissionText);
}

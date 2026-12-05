import { requirePersistedField } from '../../common/persistence/require-persisted-field';

type SubmissionTextField = 'content.codeText' | 'content.language';

export const submissionTextProjection = {
  'content.codeText': 1,
  'content.language': 1,
  'content.submissionNote': 1,
};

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
  field: SubmissionTextField,
): string {
  return requirePersistedField(`Submission.${field}`, value, isSubmissionText);
}

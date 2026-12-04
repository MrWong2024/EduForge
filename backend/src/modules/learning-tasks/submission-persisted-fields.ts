import { requirePersistedField } from '../../common/persistence/require-persisted-field';

type SubmissionTextField = 'content.codeText' | 'content.language';

// The driver promotes a BSON Symbol to a JS string. Project the original
// string value only when MongoDB confirms its BSON type, keeping the row.
export function projectSubmissionBsonString(field: SubmissionTextField) {
  const value = `$${field}`;
  return { $cond: [{ $eq: [{ $type: value }, 'string'] }, value, '$$REMOVE'] };
}

export const submissionTextProjection = {
  'content.codeText': projectSubmissionBsonString('content.codeText'),
  'content.language': projectSubmissionBsonString('content.language'),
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

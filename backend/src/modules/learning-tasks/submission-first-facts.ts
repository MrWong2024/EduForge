import { isDate } from 'node:util/types';
import { requirePersistedField } from '../../common/persistence/require-persisted-field';

export const isSubmissionDate = (value: unknown): value is Date =>
  isDate(value) && Number.isFinite(value.getTime());

export const isSubmissionLateBySeconds = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function requireSubmissionSubmittedAt(value: unknown): Date {
  return requirePersistedField(
    'Submission.submittedAt',
    value,
    isSubmissionDate,
  );
}

export function requireSubmissionIsLate(value: unknown): boolean {
  return requirePersistedField(
    'Submission.isLate',
    value,
    (flag): flag is boolean => typeof flag === 'boolean',
  );
}

export function requireSubmissionFirstLateness(submission: {
  isLate?: unknown;
  lateBySeconds?: unknown;
}) {
  const isLate = requireSubmissionIsLate(submission.isLate);
  return {
    isLate,
    lateBySeconds: requirePersistedField(
      'Submission.lateBySeconds',
      submission.lateBySeconds,
      (seconds): seconds is number =>
        isSubmissionLateBySeconds(seconds) && (isLate || seconds === 0),
    ),
  };
}

export function requireSubmissionFirstFacts(submission: {
  submittedAt?: unknown;
  isLate?: unknown;
  lateBySeconds?: unknown;
}) {
  return {
    submittedAt: requireSubmissionSubmittedAt(submission.submittedAt),
    ...requireSubmissionFirstLateness(submission),
  };
}

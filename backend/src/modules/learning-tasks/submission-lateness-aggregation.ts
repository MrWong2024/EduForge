import type { Expression } from 'mongoose';
import { requirePersistedField } from '../../common/persistence/require-persisted-field';

export const isLateSubmission: Expression.Eq = { $eq: ['$isLate', true] };

// An aggregation $type checks the field itself, including missing fields and arrays.
export const hasInvalidSubmissionLateness: Expression.Ne = {
  $ne: [{ $type: '$isLate' }, 'bool'],
};

export function assertSubmissionLatenessAggregate(hasInvalidRow: unknown) {
  requirePersistedField(
    'Submission.isLate',
    hasInvalidRow,
    (value): value is false => value === false,
  );
}

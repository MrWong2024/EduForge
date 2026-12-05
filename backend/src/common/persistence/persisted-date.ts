import type { PipelineStage } from 'mongoose';
import { requirePersistedField } from './require-persisted-field';

export type PersistedTimestampField = `${
  | 'Course'
  | 'Classroom'
  | 'ClassroomTask'
  | 'Task'
  | 'Submission'
  | 'Feedback'}.${'createdAt' | 'updatedAt'}`;

export type PersistedDateField =
  PersistedTimestampField | 'ClassroomTask.publishedAt' | 'ClassroomTask.dueAt';

const maxDateMilliseconds = 8_640_000_000_000_000;

export function requirePersistedDate(
  value: unknown,
  field: PersistedDateField,
): Date {
  return requirePersistedField(
    field,
    value,
    (date): date is Date =>
      date instanceof Date && Number.isFinite(date.getTime()),
  );
}

export function requireValidPersistedDateAggregate(
  field: PersistedDateField,
  hasInvalidDate: unknown,
): void {
  requirePersistedField(
    field,
    hasInvalidDate,
    (value): value is false => value === false,
  );
}

// Use on the original scalar field before a sort or accumulator loses it.
export function persistedDateIsValidExpression(path: string) {
  return {
    $and: [
      { $eq: [{ $type: path }, 'date'] },
      { $gte: [path, new Date(-maxDateMilliseconds)] },
      { $lte: [path, new Date(maxDateMilliseconds)] },
    ],
  };
}

export type PersistedCreationDateCount = {
  total: number;
  hasInvalidCreatedAt: boolean;
};

export const persistedCreationDateCountStage: PipelineStage.Group = {
  $group: {
    _id: null,
    total: { $sum: 1 },
    hasInvalidCreatedAt: {
      $max: { $not: [persistedDateIsValidExpression('$createdAt')] },
    },
  },
};

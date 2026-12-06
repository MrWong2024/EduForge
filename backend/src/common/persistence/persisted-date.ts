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

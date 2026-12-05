import {
  persistedDateIsValidExpression,
  requirePersistedDate,
} from '../../../common/persistence/persisted-date';

export function requireClassroomTaskPublishedAt(value: unknown): Date {
  return requirePersistedDate(value, 'ClassroomTask.publishedAt');
}

export function readClassroomTaskDueAt(value: unknown): Date | undefined {
  return value === undefined
    ? undefined
    : requirePersistedDate(value, 'ClassroomTask.dueAt');
}

export function persistedClassroomTaskDueAtIsValidExpression(path: string) {
  return {
    $or: [
      { $eq: [{ $type: path }, 'missing'] },
      persistedDateIsValidExpression(path),
    ],
  };
}

// BSON undefined can decode like a missing value. Omit only on actual absence.
export const persistedClassroomTaskDueAtProjection = {
  dueAt: {
    $switch: {
      branches: [
        { case: { $eq: [{ $type: '$dueAt' }, 'missing'] }, then: '$$REMOVE' },
        { case: persistedDateIsValidExpression('$dueAt'), then: '$dueAt' },
      ],
      default: null,
    },
  },
};

import { requirePersistedDate } from '../../../common/persistence/persisted-date';

export function requireClassroomTaskPublishedAt(value: unknown): Date {
  return requirePersistedDate(value, 'ClassroomTask.publishedAt');
}

export function readClassroomTaskDueAt(value: unknown): Date | undefined {
  return value === undefined
    ? undefined
    : requirePersistedDate(value, 'ClassroomTask.dueAt');
}

export const persistedClassroomTaskDueAtProjection = {
  dueAt: 1,
};

import type { QueryFilter } from 'mongoose';
import { requirePersistedField } from '../../common/persistence/require-persisted-field';
import { validateAiContextReferences } from './ai-context/ai-context-reader.service';
import {
  AiContextError,
  type AiContextRef,
} from './ai-context/ai-context.types';
import type { Task } from './schemas/task.schema';
import {
  TASK_COURSE_LABELS,
  TASK_COURSE_LABEL_UNCLASSIFIED,
  type TaskCourseLabel,
} from './task-course-labels.constants';

export function isTaskContentObject(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export function isNonBlankTaskText(value: unknown): value is string {
  return typeof value === 'string' && /\S/u.test(value);
}

export function isTaskCourseLabel(value: unknown): value is TaskCourseLabel {
  return TASK_COURSE_LABELS.some((label) => label === value);
}

function isTaskAiContextRefsShape(value: unknown): value is AiContextRef[] {
  return (
    Array.isArray(value) &&
    value.every(
      (reference: unknown) =>
        isTaskContentObject(reference) &&
        Object.hasOwn(reference, 'archivePath') &&
        Object.hasOwn(reference, 'entryPaths') &&
        typeof reference.archivePath === 'string' &&
        Array.isArray(reference.entryPaths) &&
        reference.entryPaths.every((path: unknown) => typeof path === 'string'),
    )
  );
}

export function isTaskAiContextRefs(value: unknown): value is AiContextRef[] {
  if (
    !isTaskAiContextRefsShape(value) ||
    !value.every(
      (reference) =>
        isNonBlankTaskText(reference.archivePath) &&
        reference.entryPaths.length > 0 &&
        reference.entryPaths.every(isNonBlankTaskText),
    )
  ) {
    return false;
  }
  try {
    validateAiContextReferences(value);
    return true;
  } catch (error) {
    if (error instanceof AiContextError) return false;
    throw error;
  }
}

export function readTaskAiContextRefs(
  value: unknown,
): AiContextRef[] | undefined {
  return value === undefined
    ? undefined
    : requirePersistedField(
        'Task.aiContextRefs',
        value,
        isTaskAiContextRefsShape,
      );
}

export function requireTaskCourseLabel(
  value: unknown,
): TaskCourseLabel | undefined {
  return value === undefined
    ? undefined
    : requirePersistedField('Task.courseLabel', value, isTaskCourseLabel);
}

export function requireTaskAiContextRefs(
  value: unknown,
): AiContextRef[] | undefined {
  return value === undefined
    ? undefined
    : requirePersistedField('Task.aiContextRefs', value, isTaskAiContextRefs);
}

const OMITTED_COURSE_LABEL = { courseLabel: { $exists: false } };

export function taskCourseLabelFilter(label: string): QueryFilter<Task> {
  const exact: QueryFilter<Task> = {
    courseLabel: label,
  };
  return label === TASK_COURSE_LABEL_UNCLASSIFIED
    ? { $or: [OMITTED_COURSE_LABEL, exact] }
    : exact;
}

export const VALID_TASK_COURSE_LABEL_FILTER: QueryFilter<Task> = {
  $or: [
    OMITTED_COURSE_LABEL,
    {
      courseLabel: { $in: [...TASK_COURSE_LABELS] },
    },
  ],
};

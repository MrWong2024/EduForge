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

export function isTaskAiContextRefs(value: unknown): value is AiContextRef[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (reference): reference is AiContextRef =>
        isTaskContentObject(reference) &&
        Object.keys(reference).length === 2 &&
        Object.hasOwn(reference, 'archivePath') &&
        Object.hasOwn(reference, 'entryPaths') &&
        isNonBlankTaskText(reference.archivePath) &&
        Array.isArray(reference.entryPaths) &&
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

export function requireTaskDescription(value: unknown): string {
  return requirePersistedField('Task.description', value, isNonBlankTaskText);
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
    courseLabel: { $eq: label, $not: { $type: 'array' } },
  };
  return label === TASK_COURSE_LABEL_UNCLASSIFIED
    ? { $or: [OMITTED_COURSE_LABEL, exact] }
    : exact;
}

// $trim defaults differ from JavaScript's whitespace set. Pass the same
// characters explicitly and select only scalar strings before evaluating it.
const TASK_TEXT_WHITESPACE =
  '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

export const VALID_TASK_TEACHING_TEXT_FILTER: QueryFilter<Task> = {
  $or: [
    OMITTED_COURSE_LABEL,
    {
      courseLabel: { $in: [...TASK_COURSE_LABELS], $not: { $type: 'array' } },
    },
  ],
  $expr: {
    $cond: [
      { $eq: [{ $type: '$description' }, 'string'] },
      {
        $ne: [
          { $trim: { input: '$description', chars: TASK_TEXT_WHITESPACE } },
          '',
        ],
      },
      false,
    ],
  },
};

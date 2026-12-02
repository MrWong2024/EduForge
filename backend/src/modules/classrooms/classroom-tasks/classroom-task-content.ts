import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import { validateAiContextReferences } from '../../learning-tasks/ai-context/ai-context-reader.service';
import {
  AiContextError,
  type AiContextRef,
} from '../../learning-tasks/ai-context/ai-context.types';
import type { Task } from '../../learning-tasks/schemas/task.schema';
import { TASK_COURSE_LABELS } from '../../learning-tasks/task-course-labels.constants';

export type TaskSnapshot = Pick<
  Task,
  | 'title'
  | 'description'
  | 'knowledgeModule'
  | 'courseLabel'
  | 'difficulty'
  | 'aiContextRefs'
> & { rubric?: Record<string, unknown> | null };

export type PublicTaskContent = Omit<TaskSnapshot, 'aiContextRefs'>;

export function publicTaskContent(task: TaskSnapshot): PublicTaskContent {
  return {
    title: task.title,
    description: task.description,
    knowledgeModule: task.knowledgeModule,
    courseLabel: task.courseLabel,
    difficulty: task.difficulty,
    rubric: task.rubric,
  };
}

function isSnapshotObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function isNonBlankText(value: unknown): value is string {
  return typeof value === 'string' && /\S/u.test(value);
}

function isSnapshotReference(value: unknown): value is AiContextRef {
  return (
    isSnapshotObject(value) &&
    Object.keys(value).length === 2 &&
    Object.hasOwn(value, 'archivePath') &&
    Object.hasOwn(value, 'entryPaths') &&
    isNonBlankText(value.archivePath) &&
    Array.isArray(value.entryPaths) &&
    value.entryPaths.length > 0 &&
    value.entryPaths.every(isNonBlankText)
  );
}

function isSnapshotReferences(value: unknown): value is AiContextRef[] {
  if (!Array.isArray(value) || !value.every(isSnapshotReference)) return false;
  try {
    validateAiContextReferences(value);
    return true;
  } catch (error) {
    if (error instanceof AiContextError) return false;
    throw error;
  }
}

function isTaskSnapshot(value: unknown): value is TaskSnapshot {
  return (
    isSnapshotObject(value) &&
    isNonBlankText(value.title) &&
    isNonBlankText(value.description) &&
    isNonBlankText(value.knowledgeModule) &&
    (value.courseLabel === undefined ||
      TASK_COURSE_LABELS.some((label) => label === value.courseLabel)) &&
    (value.difficulty === undefined || typeof value.difficulty === 'string') &&
    (value.rubric === undefined ||
      value.rubric === null ||
      isSnapshotObject(value.rubric)) &&
    (value.aiContextRefs === undefined ||
      isSnapshotReferences(value.aiContextRefs))
  );
}

export function requireClassroomTaskSnapshot(value: unknown): TaskSnapshot {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    value,
    isTaskSnapshot,
  );
}

export function requireClassroomTaskSnapshotTitle(value: unknown): string {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    isSnapshotObject(value) ? value.title : undefined,
    isNonBlankText,
  );
}

export function requireClassroomTaskSnapshotKnowledgeModule(
  value: unknown,
): string {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    isSnapshotObject(value) ? value.knowledgeModule : undefined,
    isNonBlankText,
  );
}

export function snapshotTask(task: Task): TaskSnapshot {
  const content = requireClassroomTaskSnapshot({
    aiContextRefs: task.aiContextRefs,
    title: task.title,
    description: task.description,
    knowledgeModule: task.knowledgeModule,
    courseLabel: task.courseLabel,
    difficulty: task.difficulty,
    rubric: task.rubric,
  });
  const { aiContextRefs, courseLabel, difficulty, rubric } = content;
  return {
    title: content.title,
    description: content.description,
    knowledgeModule: content.knowledgeModule,
    ...(courseLabel !== undefined && { courseLabel }),
    ...(difficulty !== undefined && { difficulty }),
    ...(rubric !== undefined && { rubric: structuredClone(rubric) }),
    ...(aiContextRefs !== undefined && {
      aiContextRefs: aiContextRefs.map((ref) => ({
        archivePath: ref.archivePath,
        entryPaths: [...ref.entryPaths],
      })),
    }),
  };
}

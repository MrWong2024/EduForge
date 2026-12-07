import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import {
  isNonBlankTaskText,
  isTaskAiContextRefs,
  isTaskContentObject,
  isTaskCourseLabel,
} from '../../learning-tasks/task-template-fields';
import type { Task } from '../../learning-tasks/schemas/task.schema';
import {
  projectRubric,
  restoreProjectedRubric,
} from '../../learning-tasks/rubric-projection';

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

export function publicTaskContent(task: PublicTaskContent): PublicTaskContent {
  return {
    title: task.title,
    description: task.description,
    knowledgeModule: task.knowledgeModule,
    courseLabel: task.courseLabel,
    difficulty: task.difficulty,
    rubric: task.rubric,
  };
}

function isPublicTaskContent(
  value: unknown,
  forDetail = false,
): value is PublicTaskContent {
  return (
    isTaskContentObject(value) &&
    isNonBlankTaskText(value.title) &&
    (forDetail
      ? typeof value.description === 'string'
      : isNonBlankTaskText(value.description)) &&
    isNonBlankTaskText(value.knowledgeModule) &&
    (value.courseLabel === undefined ||
      (forDetail
        ? typeof value.courseLabel === 'string'
        : isTaskCourseLabel(value.courseLabel))) &&
    (value.difficulty === undefined || typeof value.difficulty === 'string') &&
    (value.rubric === undefined ||
      value.rubric === null ||
      isTaskContentObject(value.rubric))
  );
}

function isTaskSnapshot(value: unknown): value is TaskSnapshot {
  return (
    isPublicTaskContent(value) &&
    (!('aiContextRefs' in value) ||
      value.aiContextRefs === undefined ||
      isTaskAiContextRefs(value.aiContextRefs))
  );
}

export function requireClassroomTaskSnapshot(value: unknown): TaskSnapshot {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    value,
    isTaskSnapshot,
  );
}

export const classroomTaskSnapshotProjection = {
  $cond: [
    { $eq: [{ $type: '$taskSnapshot' }, 'object'] },
    {
      $mergeObjects: [
        '$taskSnapshot',
        { rubric: projectRubric('$taskSnapshot.rubric') },
      ],
    },
    '$taskSnapshot',
  ],
};

export const publicClassroomTaskSnapshotProjection = {
  $cond: [
    { $eq: [{ $type: '$taskSnapshot' }, 'object'] },
    {
      title: '$taskSnapshot.title',
      description: '$taskSnapshot.description',
      knowledgeModule: '$taskSnapshot.knowledgeModule',
      courseLabel: '$taskSnapshot.courseLabel',
      difficulty: '$taskSnapshot.difficulty',
      rubric: projectRubric('$taskSnapshot.rubric'),
    },
    '$$REMOVE',
  ],
};

export function readProjectedPublicClassroomTaskSnapshot(
  value: unknown,
  { forDetail = false } = {},
): PublicTaskContent {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    isTaskContentObject(value)
      ? restoreProjectedRubric(value, 'ClassroomTask.taskSnapshot')
      : value,
    // The two detail reads trust the course label already validated at publication.
    (content) => isPublicTaskContent(content, forDetail),
  );
}

export function requireProjectedClassroomTaskSnapshot(
  value: unknown,
): TaskSnapshot {
  return requireClassroomTaskSnapshot(
    isTaskContentObject(value)
      ? restoreProjectedRubric(value, 'ClassroomTask.taskSnapshot')
      : value,
  );
}

export function requireClassroomTaskSnapshotTitle(value: unknown): string {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    isTaskContentObject(value) ? value.title : undefined,
    isNonBlankTaskText,
  );
}

export function readClassroomTaskSnapshotTitle(value: unknown): string {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    isTaskContentObject(value) ? value.title : undefined,
    (title) => typeof title === 'string',
  );
}

export function requireClassroomTaskSnapshotKnowledgeModule(
  value: unknown,
): string {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    isTaskContentObject(value) ? value.knowledgeModule : undefined,
    (knowledgeModule) => typeof knowledgeModule === 'string',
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

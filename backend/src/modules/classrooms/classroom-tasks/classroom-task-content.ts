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

function isTaskSnapshot(value: unknown): value is TaskSnapshot {
  return (
    isTaskContentObject(value) &&
    isNonBlankTaskText(value.title) &&
    isNonBlankTaskText(value.description) &&
    isNonBlankTaskText(value.knowledgeModule) &&
    (value.courseLabel === undefined || isTaskCourseLabel(value.courseLabel)) &&
    (value.difficulty === undefined || typeof value.difficulty === 'string') &&
    (value.rubric === undefined ||
      value.rubric === null ||
      isTaskContentObject(value.rubric)) &&
    (value.aiContextRefs === undefined ||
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

export function requireClassroomTaskSnapshotKnowledgeModule(
  value: unknown,
): string {
  return requirePersistedField(
    'ClassroomTask.taskSnapshot',
    isTaskContentObject(value) ? value.knowledgeModule : undefined,
    isNonBlankTaskText,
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

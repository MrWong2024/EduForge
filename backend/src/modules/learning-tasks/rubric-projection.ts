import { requirePersistedField } from '../../common/persistence/require-persisted-field';
import { isTaskContentObject } from './task-template-fields';

export type WithProjectedRubric<T> = Omit<T, 'rubric'> & { rubric?: unknown };

export function projectRubric(field: string) {
  // Encode on the server before the BSON driver can reinterpret literal keys.
  return {
    $cond: [
      { $eq: [{ $type: field }, 'object'] },
      { json: { $toString: field } },
      field,
    ],
  };
}

export const taskTemplateRubricProjection = {
  _id: 1,
  __v: 1,
  title: 1,
  description: 1,
  knowledgeModule: 1,
  courseLabel: 1,
  visibility: 1,
  difficulty: 1,
  rubric: projectRubric('$rubric'),
  aiContextRefs: 1,
  status: 1,
  createdBy: 1,
  createdAt: 1,
  updatedAt: 1,
  publishedAt: 1,
};

export function restoreProjectedRubric<T extends { rubric?: unknown }>(
  row: T,
  field: 'Task.rubric' | 'ClassroomTask.taskSnapshot' = 'Task.rubric',
): Omit<T, 'rubric'> & { rubric?: Record<string, unknown> | null } {
  const { rubric, ...rest } = row;
  if (rubric === undefined) return rest;
  if (rubric === null) return { ...rest, rubric };

  const encoded = requirePersistedField(field, rubric, isTaskContentObject);
  const json = requirePersistedField(
    field,
    encoded.json,
    (value): value is string => typeof value === 'string',
  );
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    decoded = undefined;
  }
  return {
    ...rest,
    rubric: requirePersistedField(field, decoded, isTaskContentObject),
  };
}

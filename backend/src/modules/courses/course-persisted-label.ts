import { requirePersistedField } from '../../common/persistence/require-persisted-field';
import {
  TASK_COURSE_LABELS,
  type TaskCourseLabel,
} from '../learning-tasks/task-course-labels.constants';
import { isTaskCourseLabel } from '../learning-tasks/task-template-fields';

const courseLabelType = { $type: '$courseLabel' };
const isMissingCourseLabel = { $eq: [courseLabelType, 'missing'] };
const isBsonStringCourseLabel = { $eq: [courseLabelType, 'string'] };

export const courseSummaryProjection = {
  _id: 1,
  code: 1,
  name: 1,
  term: 1,
  status: 1,
  courseLabel: 1,
};

export const persistedCourseLabelIsValidExpression = {
  $or: [
    isMissingCourseLabel,
    {
      $and: [
        isBsonStringCourseLabel,
        { $in: ['$courseLabel', [...TASK_COURSE_LABELS]] },
      ],
    },
  ],
};

export function persistedCourseLabelDiffersExpression(label: string) {
  return {
    $not: [
      { $and: [isBsonStringCourseLabel, { $eq: ['$courseLabel', label] }] },
    ],
  };
}

export function requireCourseLabel(
  value: unknown,
): TaskCourseLabel | undefined {
  return value === undefined
    ? undefined
    : requirePersistedField('Course.courseLabel', value, isTaskCourseLabel);
}

import { InternalServerErrorException, Logger } from '@nestjs/common';
import type { PersistedDateField } from './persisted-date';

type PersistedField =
  | PersistedDateField
  | 'User.roles'
  | 'Session.createdAt'
  | 'Session.updatedAt'
  | 'Task.visibility'
  | 'Task.description'
  | 'Task.aiContextRefs'
  | 'Task.courseLabel'
  | 'Task.rubric'
  | 'Feedback.createdBy'
  | 'Course.status'
  | 'Course.courseLabel'
  | 'Classroom.status'
  | 'ClassroomTask.status'
  | 'ClassroomTask.taskSnapshot'
  | 'ClassroomTask.settings'
  | 'ClassroomTask.settings.allowLate'
  | 'AiJob.status'
  | 'AiJob.budgetVersion'
  | 'AiJob.requests'
  | 'AiJob.requests.usage'
  | 'AiJob.attempts'
  | 'AiJob.maxAttempts'
  | 'AiJob.provider'
  | 'AiJob.lastError'
  | 'AiJob.failureCode'
  | 'AiJob.notBefore'
  | 'Submission.attemptNo'
  | 'Submission.content.codeText'
  | 'Submission.content.language'
  | 'Submission.contentRevision'
  | 'Submission.submittedAt'
  | 'Submission.isLate'
  | 'Submission.lateBySeconds';

const logger = new Logger('PersistedData');

export function requirePersistedField<T>(
  field: PersistedField,
  value: unknown,
  isValid: (value: unknown) => value is T,
): T {
  if (!isValid(value)) {
    logger.error(field);
    throw new InternalServerErrorException();
  }
  return value;
}

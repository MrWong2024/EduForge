import { TaskStatus } from '../schemas/task.schema';
import type { TaskCourseLabel } from '../task-course-labels.constants';
import type { TaskVisibility } from '../task-template-visibility.constants';

import type { AiContextRef } from '../ai-context/ai-context.types';

export class TaskResponseDto {
  aiContextRefs?: AiContextRef[];
  id!: string;
  version!: number;
  title!: string;
  description!: string;
  knowledgeModule!: string;
  courseLabel?: TaskCourseLabel;
  visibility!: TaskVisibility;
  difficulty?: string;
  rubric?: Record<string, unknown> | null;
  status!: TaskStatus;
  createdBy!: string;
  publisher?: {
    id: string;
    name?: string;
  } | null;
  createdAt!: Date;
  updatedAt!: Date;
  publishedAt?: Date;
}

import { TaskStatus } from '../../../learning-tasks/schemas/task.schema';
import type { TaskCourseLabel } from '../../../learning-tasks/task-course-labels.constants';
import type { TaskVisibility } from '../../../learning-tasks/task-template-visibility.constants';

export class PublishableTaskTemplateItemResponseDto {
  id!: string;
  version!: number;
  title!: string;
  description!: string;
  knowledgeModule!: string;
  courseLabel?: TaskCourseLabel;
  visibility!: TaskVisibility;
  difficulty?: string;
  status!: TaskStatus;
  createdBy!: string;
  createdById!: string;
  publisher?: {
    id: string;
    name?: string;
  } | null;
  createdAt!: Date;
  updatedAt!: Date;
  publishedAt?: Date;
}

export class PublishableTaskTemplateListResponseDto {
  items!: PublishableTaskTemplateItemResponseDto[];
  total!: number;
  page!: number;
  limit!: number;
}

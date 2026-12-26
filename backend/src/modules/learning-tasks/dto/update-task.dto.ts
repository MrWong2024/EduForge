import { TaskAiContextDto } from './ai-context-ref.dto';
import {
  IsIn,
  IsEnum,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { IsRecordVersion } from '../../../common/dto/expected-version.dto';
import { TaskStatus } from '../schemas/task.schema';
import { TASK_COURSE_LABELS } from '../task-course-labels.constants';
import type { TaskCourseLabel } from '../task-course-labels.constants';
import { TASK_VISIBILITIES } from '../task-template-visibility.constants';
import type { TaskVisibility } from '../task-template-visibility.constants';
import { TASK_DIFFICULTY_WRITE_VALUES } from '../task-difficulty-filter.constants';

const trimCourseLabelInput = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

const trimVisibilityInput = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim().toUpperCase();
  return trimmed ? trimmed : undefined;
};

export class UpdateTaskDto extends TaskAiContextDto {
  @IsRecordVersion()
  expectedVersion!: number;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsString()
  @Matches(/\S/u)
  title?: string;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsString()
  @Matches(/\S/u)
  description?: string;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsString()
  @Matches(/\S/u)
  knowledgeModule?: string;

  @IsOptional()
  @Transform(trimCourseLabelInput)
  @IsIn(TASK_COURSE_LABELS)
  courseLabel?: TaskCourseLabel | null;

  @IsOptional()
  @Transform(trimVisibilityInput)
  @IsIn(TASK_VISIBILITIES)
  visibility?: TaskVisibility;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsString()
  @IsIn(TASK_DIFFICULTY_WRITE_VALUES)
  difficulty?: string;

  @IsOptional()
  @IsObject()
  @Transform(({ obj }: { obj: { rubric?: unknown } }) => obj.rubric, {
    toClassOnly: true,
  })
  rubric?: Record<string, unknown> | null;

  @IsOptional()
  @IsEnum(TaskStatus)
  status?: TaskStatus;
}

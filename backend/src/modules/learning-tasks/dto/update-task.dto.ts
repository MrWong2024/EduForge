import { TaskAiContextDto } from './ai-context-ref.dto';
import {
  IsIn,
  IsEnum,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { TaskStatus } from '../schemas/task.schema';
import { TASK_COURSE_LABELS } from '../task-course-labels.constants';
import type { TaskCourseLabel } from '../task-course-labels.constants';
import { TASK_VISIBILITIES } from '../task-template-visibility.constants';
import type { TaskVisibility } from '../task-template-visibility.constants';
import { TASK_DIFFICULTY_WRITE_VALUES } from '../task-difficulty-filter.constants';
import { isTaskAiContextRefs } from '../task-template-fields';
import type { AiContextRef } from '../ai-context/ai-context.types';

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

class ExpectedDescriptionDto {
  @IsString()
  @Matches(/\S/u)
  value!: string;
}

class ExpectedRubricDto {
  @IsOptional()
  @IsObject()
  @Transform(({ obj }: { obj: { value?: unknown } }) => obj.value, {
    toClassOnly: true,
  })
  value?: Record<string, unknown> | null;
}

class ExpectedAiContextRefsDto {
  @Transform(({ obj }: { obj: { value?: unknown } }) => obj.value, {
    toClassOnly: true,
  })
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @ValidateBy({
    name: 'isTaskAiContextRefs',
    validator: {
      validate: (value: unknown) =>
        isTaskAiContextRefs(value) &&
        value.every((reference) => Object.keys(reference).length === 2),
      defaultMessage: () =>
        'value must contain canonical AI context references',
    },
  })
  value?: AiContextRef[];
}

class ExpectedTaskContentDto {
  // An empty field object represents absence for optional fields.
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ExpectedDescriptionDto)
  description?: ExpectedDescriptionDto;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ExpectedRubricDto)
  rubric?: ExpectedRubricDto;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ExpectedAiContextRefsDto)
  aiContextRefs?: ExpectedAiContextRefsDto;
}

export class UpdateTaskDto extends TaskAiContextDto {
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

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ExpectedTaskContentDto)
  expected?: ExpectedTaskContentDto;
}

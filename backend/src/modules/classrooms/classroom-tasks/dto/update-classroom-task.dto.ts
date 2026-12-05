import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, ValidateIf } from 'class-validator';
import { IsClassroomTaskDueAt } from './classroom-task-due-at.validator';

const toNullWhenEmpty = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? null : value;

export class UpdateClassroomTaskDto {
  @IsOptional()
  @Transform(({ value }) => toNullWhenEmpty(value as unknown))
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsClassroomTaskDueAt()
  dueAt?: string | null;

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  allowLate?: boolean;
}

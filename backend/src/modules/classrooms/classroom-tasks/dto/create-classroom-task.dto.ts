import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsMongoId,
  IsObject,
  IsOptional,
  ValidateNested,
} from 'class-validator';
import { IsRecordVersion } from '../../../../common/dto/expected-version.dto';
import { IsClassroomTaskDueAt } from './classroom-task-due-at.validator';

class ClassroomTaskSettingsDto {
  @IsOptional()
  @IsBoolean()
  allowLate?: boolean;
}

export class CreateClassroomTaskDto {
  @IsMongoId()
  taskId!: string;

  @IsRecordVersion()
  expectedTaskVersion!: number;

  @IsOptional()
  @IsClassroomTaskDueAt()
  dueAt?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ClassroomTaskSettingsDto)
  settings?: ClassroomTaskSettingsDto;
}

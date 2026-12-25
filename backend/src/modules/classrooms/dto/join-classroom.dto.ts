import { IsMongoId, IsString, ValidateIf } from 'class-validator';
import { IsRecordVersion } from '../../../common/dto/expected-version.dto';

const hasConfirmation = (dto: JoinClassroomDto) =>
  dto.classroomId !== undefined || dto.expectedVersion !== undefined;

export class JoinClassroomDto {
  @IsString()
  joinCode!: string;

  @ValidateIf(hasConfirmation)
  @IsMongoId()
  classroomId?: string;

  @ValidateIf(hasConfirmation)
  @IsRecordVersion()
  expectedVersion?: number;
}

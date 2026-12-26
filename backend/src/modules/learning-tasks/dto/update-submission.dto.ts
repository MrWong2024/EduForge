import { Type } from 'class-transformer';
import { IsDefined, IsObject, ValidateNested } from 'class-validator';
import {
  ExpectedVersionDto,
  IsRecordVersion,
} from '../../../common/dto/expected-version.dto';
import { SubmissionContentDto } from './create-submission.dto';

export class UpdateSubmissionDto extends ExpectedVersionDto {
  @IsRecordVersion()
  expectedClassroomTaskVersion!: number;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => SubmissionContentDto)
  content!: SubmissionContentDto;
}

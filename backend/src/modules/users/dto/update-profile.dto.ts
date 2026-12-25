import { IsOptional, IsString, MaxLength } from 'class-validator';
import { ExpectedVersionDto } from '../../../common/dto/expected-version.dto';

export class UpdateProfileDto extends ExpectedVersionDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  studentNo?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  employeeNo?: string | null;
}

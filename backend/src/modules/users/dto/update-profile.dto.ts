import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateProfileDto {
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

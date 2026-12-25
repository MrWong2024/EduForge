import { Transform } from 'class-transformer';
import { ValidateBy } from 'class-validator';
import { isRecordVersion } from '../persistence/record-version';

export function IsRecordVersion(): PropertyDecorator {
  return ValidateBy({
    name: 'isRecordVersion',
    validator: {
      validate: isRecordVersion,
      defaultMessage: () => '$property must be a non-negative safe integer',
    },
  });
}

export class ExpectedVersionDto {
  @IsRecordVersion()
  expectedVersion!: number;
}

// Bind the whole query DTO so Nest does not coerce a named numeric parameter.
export class ExpectedVersionQueryDto {
  @Transform(
    ({ value }: { value: unknown }) =>
      typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)
        ? Number(value)
        : undefined,
    { toClassOnly: true },
  )
  @IsRecordVersion()
  expectedVersion!: number;
}

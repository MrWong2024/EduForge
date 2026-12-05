import { isDateString, ValidateBy } from 'class-validator';

function isClassroomTaskDueAt(value: unknown): boolean {
  if (
    typeof value !== 'string' ||
    !isDateString(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    return false;
  }

  const calendarDate = /^[+-]?(\d{4}-\d{2}-\d{2})/.exec(value)?.[1];
  if (calendarDate === undefined) return true;

  // Check the date itself in UTC so a request's time zone cannot hide rollover.
  const midnight = new Date(`${calendarDate}T00:00:00.000Z`);
  return midnight.toJSON()?.slice(0, 10) === calendarDate;
}

export function IsClassroomTaskDueAt(): PropertyDecorator {
  return ValidateBy({
    name: 'isClassroomTaskDueAt',
    validator: {
      validate: isClassroomTaskDueAt,
      defaultMessage: () => '$property must be a valid ISO 8601 date string',
    },
  });
}

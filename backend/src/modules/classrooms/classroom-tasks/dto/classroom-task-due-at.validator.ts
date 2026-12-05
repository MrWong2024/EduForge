import { isDateString, ValidateBy } from 'class-validator';

const calendarInput = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:[T\s](.+))?$/;

function isClassroomTaskDueAt(value: unknown): boolean {
  if (typeof value !== 'string' || !isDateString(value)) {
    return false;
  }

  const calendar = calendarInput.exec(value);
  if (!calendar) return false;

  const [, year, month = '01', day = '01', time] = calendar;
  const calendarDate = `${year}-${month}-${day}`;
  // Check the date itself in UTC so a request's time zone cannot hide rollover.
  const midnight = new Date(`${calendarDate}T00:00:00.000Z`);
  if (midnight.toJSON()?.slice(0, 10) !== calendarDate) return false;

  // Compare the original service conversion with an explicit ISO calendar date.
  // A space separator can send Node through its legacy parser, including for
  // years below 100. Preserve supported hour-only offsets in that comparison.
  const canonical =
    time === undefined
      ? calendarDate
      : `${calendarDate}T${time.replace(/([+-]\d{2})$/, '$1:00')}`;
  return Date.parse(value) === Date.parse(canonical);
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

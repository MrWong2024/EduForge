import { validateSync } from 'class-validator';
import { IsClassroomTaskDueAt } from './classroom-task-due-at.validator';

class DueAtDto {
  @IsClassroomTaskDueAt()
  dueAt!: string;
}

const validateDueAt = (dueAt: string) =>
  validateSync(Object.assign(new DueAtDto(), { dueAt }));

describe('IsClassroomTaskDueAt', () => {
  it.each([
    '2025-002',
    '2025-012',
    '2025-010 12:34:56Z',
    '-0001-02-03',
    '+0001-02-03',
    '+0099',
    '00010101',
    '0001001',
    '0001-02-03 10:30Z',
    '2024-02 10',
    '2024-02-29 10:30.030+08',
    '2025-02-29T10:15:30.456Z',
    '2025-W09-6',
  ])('rejects %s', (value) => {
    expect(validateDueAt(value)).toEqual([
      expect.objectContaining({
        property: 'dueAt',
        constraints: {
          isClassroomTaskDueAt: 'dueAt must be a valid ISO 8601 date string',
        },
      }),
    ]);
  });

  it.each([
    ['2025', '2025-01-01T00:00:00.000Z'],
    ['2025-02', '2025-02-01T00:00:00.000Z'],
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    ['0001-02-03T10:30:00Z', '0001-02-03T10:30:00.000Z'],
    ['2024-02-29T10:15:30.456Z', '2024-02-29T10:15:30.456Z'],
    ['2024-02-29T18:15:30.456+08:00', '2024-02-29T10:15:30.456Z'],
    ['2024-02-29 18:15:30+08', '2024-02-29T10:15:30.000Z'],
    ['2025-02T10:15:30Z', '2025-02-01T10:15:30.000Z'],
  ])('accepts %s as %s', (value, expected) => {
    expect(validateDueAt(value)).toEqual([]);
    expect(new Date(value).toISOString()).toBe(expected);
  });

  it.each(['T', ' '])(
    'keeps local-time interpretation with %p',
    (separator) => {
      const value = `2024-02-29${separator}10:15:30.456`;
      expect(validateDueAt(value)).toEqual([]);
      expect(new Date(value)).toEqual(new Date(2024, 1, 29, 10, 15, 30, 456));
    },
  );

  it('accepts ISO 24:00 as the following local midnight', () => {
    const value = '2024-02-29T24:00';
    expect(validateDueAt(value)).toEqual([]);
    expect(new Date(value)).toEqual(new Date(2024, 2, 1));
  });
});

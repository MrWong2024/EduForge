import { HttpException, Logger } from '@nestjs/common';
import { requirePersistedDate } from './persisted-date';
import { requirePersistedField } from './require-persisted-field';

const isActive = (value: unknown): value is 'ACTIVE' => value === 'ACTIVE';

describe('requirePersistedField', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the legal scalar without logging', () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    expect(requirePersistedField('Course.status', 'ACTIVE', isActive)).toBe(
      'ACTIVE',
    );
    expect(log).not.toHaveBeenCalled();
  });

  it('logs only the static field and throws a generic 500', () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    let thrown: unknown;
    try {
      requirePersistedField('Course.status', ['ACTIVE'], isActive);
    } catch (error) {
      thrown = error;
    }
    if (!(thrown instanceof HttpException)) {
      throw new Error('Expected a persisted-data HttpException', {
        cause: thrown,
      });
    }
    expect(thrown.getStatus()).toBe(500);
    expect(thrown.getResponse()).toStrictEqual({
      statusCode: 500,
      message: 'Internal Server Error',
    });
    expect(log.mock.calls).toEqual([['Course.status']]);
  });

  it.each([-8_640_000_000_000_000, -1, 0, 8_640_000_000_000_000])(
    'preserves a representable date at %s milliseconds',
    (milliseconds) => {
      const date = new Date(milliseconds);
      expect(requirePersistedDate(date, 'Submission.createdAt')).toBe(date);
    },
  );

  it.each([
    undefined,
    null,
    '1970-01-01T00:00:00.000Z',
    0,
    [new Date(0)],
    new Date(NaN),
  ])('rejects the invalid persisted date %p', (value) => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    expect(() => requirePersistedDate(value, 'Feedback.updatedAt')).toThrow(
      HttpException,
    );
    expect(log.mock.calls).toEqual([['Feedback.updatedAt']]);
  });
});

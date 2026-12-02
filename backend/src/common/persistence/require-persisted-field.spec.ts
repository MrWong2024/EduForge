import { HttpException, Logger } from '@nestjs/common';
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
    expect(() =>
      requirePersistedField('Course.status', ['ACTIVE'], isActive),
    ).toThrow(HttpException);
    expect(log.mock.calls).toEqual([['Course.status']]);
  });
});

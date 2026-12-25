import {
  ConflictException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { QueryFilter } from 'mongoose';
import {
  assertRecordVersion,
  isRecordVersion,
  nextRecordVersion,
  recordVersionFilter,
  requirePersistedRecordVersion,
} from './record-version';

describe('record versions', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([0, 1, 25, 9007199254740990, 9007199254740991])(
    'reads and matches %s without requiring an increment',
    (version) => {
      expect(isRecordVersion(version)).toBe(true);
      expect(requirePersistedRecordVersion(version)).toBe(version);
      expect(() => assertRecordVersion(version, version)).not.toThrow();
    },
  );

  it.each(
    [
      undefined,
      null,
      '',
      '0',
      -1,
      1.5,
      9007199254740992,
      NaN,
      Infinity,
      -Infinity,
      true,
      false,
      [1],
      {},
    ].map((value) => ({ value })),
  )('rejects invalid persisted version $value', ({ value }) => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    expect(isRecordVersion(value)).toBe(false);
    expect(() => requirePersistedRecordVersion(value)).toThrow(
      InternalServerErrorException,
    );
    expect(log.mock.calls).toStrictEqual([['__v']]);
  });

  it.each([
    [1, 0],
    [0, 1],
    [9007199254740991, 25],
    [25, 9007199254740991],
  ])(
    'rejects current %s vs expected %s before any no-op decision',
    (current, expected) => {
      let thrown: unknown;
      try {
        assertRecordVersion(current, expected);
      } catch (error) {
        thrown = error;
      }
      if (!(thrown instanceof ConflictException)) {
        throw new Error('Expected a record version conflict', {
          cause: thrown,
        });
      }
      expect(thrown.getStatus()).toBe(409);
      expect(thrown.getResponse()).toStrictEqual({
        code: 'RECORD_VERSION_CONFLICT',
        message: '记录版本不一致，请核对最新内容后再操作。',
      });
    },
  );

  it.each([
    [0, 1],
    [25, 26],
    [9007199254740990, 9007199254740991],
  ])('increments %s to %s', (current, next) => {
    expect(nextRecordVersion(current)).toBe(next);
  });

  it('stops a required increment at the safe integer limit', () => {
    expect(() => nextRecordVersion(9007199254740991)).toThrow(
      InternalServerErrorException,
    );
  });

  it.each([0, 25, 9007199254740991])(
    'combines whole-value equality to %s with independent write conditions',
    (expected) => {
      const filter = {
        status: 'ACTIVE',
        $and: [
          { $expr: { $lt: ['$used', '$limit'] } },
          recordVersionFilter(expected),
        ],
      } satisfies QueryFilter<{ status: string }>;
      expect(filter).toStrictEqual({
        status: 'ACTIVE',
        $and: [
          { $expr: { $lt: ['$used', '$limit'] } },
          { $expr: { $eq: ['$__v', expected] } },
        ],
      });
    },
  );
});

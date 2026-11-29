import { mongo } from 'mongoose';
import { isFixtureDeleteUnconfirmed } from '../../test/helpers/is-fixture-delete-unconfirmed';

describe('isFixtureDeleteUnconfirmed', () => {
  it('allows cleanup to continue after an explicit rejection', () => {
    expect(isFixtureDeleteUnconfirmed(new Error('rejected before write'))).toBe(
      false,
    );
    expect(
      isFixtureDeleteUnconfirmed(
        new mongo.MongoServerError({ message: 'bad command', code: 9 }),
      ),
    ).toBe(false);
  });

  it('preserves uncertain network, timeout and acknowledgement outcomes for readback', () => {
    const ambiguous = new mongo.MongoServerError({
      message: 'unknown outcome',
    });
    ambiguous.addErrorLabel(
      mongo.MongoErrorLabel.UnknownTransactionCommitResult,
    );

    for (const error of [
      new mongo.MongoNetworkError('connection interrupted'),
      new mongo.MongoServerError({ message: 'write concern failed', code: 64 }),
      new DOMException('deadline expired', 'TimeoutError'),
      ambiguous,
    ]) {
      expect(isFixtureDeleteUnconfirmed(error)).toBe(true);
    }
  });
});

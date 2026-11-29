import { mongo } from 'mongoose';

const interruptedWriteCodes = new Set([
  50, 64, 89, 91, 189, 262, 9001, 11600, 11601, 11602,
]);

export function isFixtureDeleteUnconfirmed(error: unknown): boolean {
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? error.name
      : undefined;
  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    name === 'MongooseServerSelectionError' ||
    name === 'MongoWaitQueueTimeoutError'
  )
    return true;

  return (
    error instanceof mongo.MongoError &&
    (error instanceof mongo.MongoNetworkError ||
      error instanceof mongo.MongoWriteConcernError ||
      error instanceof mongo.MongoOperationTimeoutError ||
      error instanceof mongo.MongoServerSelectionError ||
      error instanceof mongo.MongoNotConnectedError ||
      error instanceof mongo.MongoClientClosedError ||
      error instanceof mongo.MongoTopologyClosedError ||
      error.hasErrorLabel(
        mongo.MongoErrorLabel.UnknownTransactionCommitResult,
      ) ||
      error.hasErrorLabel(mongo.MongoErrorLabel.RetryableWriteError) ||
      error.hasErrorLabel(mongo.MongoErrorLabel.PoolRequestedRetry) ||
      (error instanceof mongo.MongoServerError &&
        (error.writeConcernError !== undefined ||
          (typeof error.code === 'number' &&
            interruptedWriteCodes.has(error.code)))))
  );
}

import { type Connection, type Model } from 'mongoose';
import {
  runMongoTransaction,
  type MongoTransaction,
} from './mongo-transaction';

export const CLASSROOM_TASK_TRANSACTION_CONNECTION = 'classroomTaskTransaction';

export class UnconfirmedClassroomTaskCommitError extends Error {
  constructor(cause: unknown) {
    super('MongoDB transaction commit could not be confirmed', { cause });
    this.name = 'UnconfirmedClassroomTaskCommitError';
  }
}

export type ClassroomTaskTransaction = MongoTransaction & {
  model<T>(source: Model<T>): Model<T>;
};

type TransactionConnection = Pick<
  Connection,
  'startSession' | 'model' | 'models'
>;

export type ClassroomReadSnapshot = ClassroomTaskTransaction & {
  referenceTime: Date;
};

export function runClassroomReadSnapshot<T>(
  connection: TransactionConnection,
  run: (snapshot: ClassroomReadSnapshot) => Promise<T>,
  retrySnapshotOn?: (error: unknown) => boolean,
): Promise<T> {
  const referenceTime = new Date();
  return runClassroomTaskTransaction(
    connection,
    (transaction) => run({ ...transaction, referenceTime }),
    { snapshot: true, retrySnapshotOn },
  );
}

export function getClassroomTaskTransactionModel<T>(
  connection: Pick<Connection, 'model' | 'models'>,
  source: Model<T>,
): Model<T> {
  if (connection.models[source.modelName]) {
    return connection.model<T>(source.modelName);
  }
  const schema = source.schema.clone();
  schema.set('autoCreate', false);
  schema.set('autoIndex', false);
  schema.set('bufferCommands', false);
  return connection.model<T>(source.modelName, schema, source.collection.name);
}

export function runClassroomTaskTransaction<T>(
  connection: TransactionConnection,
  run: (transaction: ClassroomTaskTransaction) => Promise<T>,
  options?: {
    distinguishUnconfirmedCommit?: boolean;
    snapshot?: boolean;
    retrySnapshotOn?: (error: unknown) => boolean;
    retryTransient?: boolean;
  },
): Promise<T> {
  let classroomTransaction: ClassroomTaskTransaction | undefined;
  return runMongoTransaction(
    connection,
    (transaction) => {
      classroomTransaction ??= {
        ...transaction,
        model: (source) => getClassroomTaskTransactionModel(connection, source),
      };
      return run(classroomTransaction);
    },
    {
      snapshot: options?.snapshot,
      retrySnapshotOn: options?.retrySnapshotOn,
      retryTransient: options?.retryTransient,
      unconfirmedCommitError: options?.distinguishUnconfirmedCommit
        ? (cause) => new UnconfirmedClassroomTaskCommitError(cause)
        : undefined,
    },
  );
}

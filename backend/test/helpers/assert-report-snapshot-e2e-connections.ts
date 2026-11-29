import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import { type Connection, Types } from 'mongoose';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
} from '../../src/lib/classroom-task-transaction';
import { assertAuthTestConnection } from './auth-test-environment';

export async function assertReportSnapshotE2eConnections(
  app: INestApplication,
  independentConnection: Connection,
): Promise<void> {
  const defaultConnection = app.get<Connection>(getConnectionToken());
  const transactionConnection = app.get<Connection>(
    getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
  );
  const connections = [
    defaultConnection,
    transactionConnection,
    independentConnection,
  ];
  for (const connection of connections) {
    await assertAuthTestConnection(connection);
  }
  if (
    new Set(connections.map((connection) => connection.getClient())).size !== 3
  ) {
    throw new Error('REPORT_E2E_REQUIRES_INDEPENDENT_CLIENTS');
  }
  if (app.get(ConfigService).get('AI_FEEDBACK_WORKER_ENABLED') !== false) {
    throw new Error('REPORT_E2E_REQUIRES_DISABLED_AI_WORKER');
  }

  const database = transactionConnection.db;
  if (!database) throw new Error('REPORT_E2E_TRANSACTION_DATABASE_REQUIRED');
  await runClassroomReadSnapshot(transactionConnection, async (snapshot) => {
    await database
      .collection('classrooms')
      .findOne(
        { _id: new Types.ObjectId() },
        { session: snapshot.session, ...snapshot.readOptions() },
      );
  });
  console.info('Report E2E database gates passed', {
    purpose: 'standard_test',
    default: defaultConnection.db?.databaseName,
    transaction: database.databaseName,
    independent: independentConnection.db?.databaseName,
    snapshot: 'committed',
  });
}

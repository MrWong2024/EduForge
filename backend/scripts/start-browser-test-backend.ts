import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { parse } from 'dotenv';
import type { INestApplication, Type } from '@nestjs/common';
import type { Connection } from 'mongoose';
import { createBrowserAcceptanceEnvironment } from '../src/config/browser-acceptance-environment';
import {
  assertBrowserAcceptancePreImportEnvironment,
  assertConnectedDatabaseMatchesPurpose,
  DatabaseGateError,
} from '../src/config/database-purpose';
import { isLocalSingleNodeReplicaSetPrimary } from '../src/config/local-mongo-replica-set';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
} from '../src/lib/classroom-task-transaction';

async function verifyAppConnection(connection: Connection) {
  const db = connection.db;
  assertConnectedDatabaseMatchesPurpose({
    nodeEnv: process.env.NODE_ENV,
    purpose: process.env.EDUFORGE_DATABASE_PURPOSE,
    databaseName: db?.databaseName,
  });
  if (!db) throw new Error('BROWSER_APP_DATABASE_NOT_CONNECTED');
  const readOptions = () => ({
    readPreference: 'primary' as const,
    signal: AbortSignal.timeout(5000),
  });
  const hello: unknown = await db.command({ hello: 1 }, readOptions());
  const address = connection.getClient().options.hosts[0]?.toString() ?? '';
  if (!isLocalSingleNodeReplicaSetPrimary(hello, address)) {
    throw new Error('BROWSER_APP_LOCAL_RS0_PRIMARY_REQUIRED');
  }
  const { authInfo } = (await db.command(
    { connectionStatus: 1, showPrivileges: false },
    readOptions(),
  )) as {
    authInfo?: {
      authenticatedUsers?: { user: string; db: string }[];
      authenticatedUserRoles?: { role: string; db: string }[];
    };
  };
  if (
    !authInfo?.authenticatedUsers?.some(
      ({ user, db }) => user === 'root' && db === 'admin',
    ) ||
    !authInfo.authenticatedUserRoles?.some(
      ({ role, db }) => role === 'root' && db === 'admin',
    )
  ) {
    throw new Error('BROWSER_APP_ROLE_MISMATCH');
  }
  return db;
}

async function bootstrap(): Promise<void> {
  const file = parse(
    readFileSync(resolve(__dirname, '..', '.env.browser-acceptance')),
  );
  process.env = createBrowserAcceptanceEnvironment(file, process.env);
  assertBrowserAcceptancePreImportEnvironment({
    nodeEnv: process.env.NODE_ENV,
    purpose: process.env.EDUFORGE_DATABASE_PURPOSE,
    mongoUri: process.env.MONGO_URI,
  });

  // Application imports must follow the dedicated-file Browser URI gate.
  const loadApplication = createRequire(__filename);
  const { NestFactory } = await import('@nestjs/core');
  const { ConfigService } = await import('@nestjs/config');
  const { getConnectionToken } = await import('@nestjs/mongoose');
  const { AppModule } = loadApplication('../src/app.module') as {
    AppModule: Type<unknown>;
  };
  const { configureApp } = loadApplication(
    '../src/app.setup',
  ) as typeof import('../src/app.setup');
  let app: INestApplication | undefined;
  try {
    // Report safe codes below; never print raw driver/config startup errors.
    app = await NestFactory.create(AppModule, {
      abortOnError: false,
      logger: false,
    });
    configureApp(app);
    const connection = app.get<Connection>(getConnectionToken());
    const transactionConnection = app.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    const db = await verifyAppConnection(connection);
    const transactionDb = await verifyAppConnection(transactionConnection);
    await runClassroomReadSnapshot(transactionConnection, (snapshot) =>
      transactionDb.collection('classrooms').findOne(
        {},
        {
          ...snapshot.readOptions(),
          session: snapshot.session,
          projection: { _id: 1 },
        },
      ),
    );
    app.enableShutdownHooks();
    const port = app.get(ConfigService).get<number>('app.port') ?? 5000;
    await app.listen(port, '127.0.0.1');
    console.log(
      JSON.stringify({
        ok: true,
        nodeEnv: 'test',
        purpose: 'browser_acceptance',
        databaseName: db.databaseName,
        transactionDatabaseName: transactionDb.databaseName,
        transactionProbe: 'committed',
        envFile: '.env.browser-acceptance',
        applicationUriSource: 'MONGO_URI',
        host: '127.0.0.1',
        port,
      }),
    );
  } catch (error: unknown) {
    if (app) await app.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      ok: false,
      code:
        error instanceof DatabaseGateError
          ? error.code
          : 'BROWSER_BACKEND_START_FAILED',
    }),
  );
  process.exit(1);
});

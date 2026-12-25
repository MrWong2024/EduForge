import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import {
  authTestEnvironment,
  assertAuthTestConnection,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { User } from '../src/modules/users/schemas/user.schema';
import { UsersService } from '../src/modules/users/services/users.service';
import { Session } from '../src/modules/auth/schemas/session.schema';
import {
  hashSessionToken,
  SessionService,
} from '../src/modules/auth/services/session.service';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import { prepareAuthSessionIndexes } from './helpers/auth-session-indexes';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';

jest.setTimeout(30000);

function requestBarrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    enter,
    release,
    released,
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('SESSION_LIMIT_TEST_BARRIER_TIMEOUT')),
              8000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

describe('Users change password (e2e)', () => {
  let app: INestApplication<App>;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let sessionService: SessionService;
  let resetTokenModel: Model<PasswordResetToken>;
  let readbackConnection: Connection | undefined;
  const ownedUserIds: Types.ObjectId[] = [];
  const forceMigrationTimeout =
    process.env.USERS_CHANGE_PASSWORD_E2E_FORCE_MIGRATION_TIMEOUT === '1';
  const migrationEvents: string[] = [];
  let migrationInFlight = 0;
  let mainAccount: FixtureAccount;

  const userEmail = `users.change-password.${Date.now()}@example.com`;
  let currentPassword = 'TeacherPass123!';

  const loginExpectSuccess = async (
    agent: ReturnType<typeof request.agent>,
    password: string,
  ) => {
    await agent
      .post('/api/auth/login')
      .send({ email: userEmail, password })
      .expect(201);
  };

  type FixtureAccount = { id: Types.ObjectId; email: string };
  type QuotaAccount = Omit<User, 'passwordHash'> & {
    __v: number;
    createdAt: Date;
    updatedAt: Date;
  };
  type FixtureSession = Session & {
    _id: Types.ObjectId;
    createdAt?: Date;
    updatedAt?: Date;
  };

  async function createFixtureAccount(password: string) {
    const id = new Types.ObjectId();
    const email = `session-limit.${randomUUID()}@example.invalid`;
    ownedUserIds.push(id);
    await userModel.create({
      _id: id,
      email,
      passwordHash: await bcrypt.hash(password, 10),
      roles: ['teacher'],
      credentialVersion: 0,
    });
    return { id, email };
  }

  async function issue(account: FixtureAccount, password: string) {
    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .timeout({ response: 10000, deadline: 15000 })
      .send({ email: account.email, password })
      .expect(201);
    const headers: unknown = response.headers['set-cookie'];
    if (!Array.isArray(headers) || typeof headers[0] !== 'string') {
      throw new Error('SESSION_LIMIT_COOKIE_MISSING');
    }
    const cookie = headers[0].split(';')[0];
    const token = cookie.slice(cookie.indexOf('=') + 1);
    return { cookie, tokenHash: hashSessionToken(token) };
  }

  function readback() {
    const db = readbackConnection?.db;
    if (!db) throw new Error('SESSION_LIMIT_READBACK_REQUIRED');
    return db;
  }

  function readSessions(account: FixtureAccount) {
    return readback()
      .collection<FixtureSession>(sessionModel.collection.name)
      .find({ userId: account.id }, { signal: AbortSignal.timeout(5000) })
      .toArray();
  }

  async function readQuotaAccount(account: FixtureAccount) {
    const row = await readback()
      .collection<QuotaAccount>(userModel.collection.name)
      .findOne(
        { _id: account.id },
        {
          projection: { passwordHash: 0 },
          signal: AbortSignal.timeout(5000),
        },
      );
    if (!row) throw new Error('SESSION_LIMIT_ACCOUNT_REQUIRED');
    return row;
  }

  async function readEffectiveSessions(
    account: FixtureAccount,
    credentialVersion: number,
  ) {
    const now = Date.now();
    return (await readSessions(account)).filter(
      (row) =>
        row.credentialVersion === credentialVersion &&
        row.expiresAt.getTime() > now,
    );
  }

  async function effectiveLabels(
    account: FixtureAccount,
    credentialVersion: number,
    labels: Map<string, string>,
  ) {
    return (await readEffectiveSessions(account, credentialVersion))
      .map((row) => labels.get(row.tokenHash) ?? 'unregistered')
      .sort();
  }

  beforeAll(async () => {
    await prepareAuthSessionIndexes();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    await assertAuthTestConnection(app.get<Connection>(getConnectionToken()));
    await assertAuthTestConnection(
      app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      ),
    );
    readbackConnection = await openAuthTestConnection();
    await assertReportSnapshotE2eConnections(app, readbackConnection);
    console.info(
      'Session limit gate: default/named/independent eduforge_test, local writable rs0.',
    );

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    sessionService = app.get(SessionService);
    resetTokenModel = app.get(getModelToken(PasswordResetToken.name));

    const passwordHash = await bcrypt.hash(currentPassword, 10);
    const userId = new Types.ObjectId();
    mainAccount = { id: userId, email: userEmail };
    ownedUserIds.push(userId);
    await userModel.create({
      _id: userId,
      email: userEmail,
      passwordHash,
      roles: ['teacher'],
      credentialVersion: 0,
      passwordResetRequestedAt: null,
    });
  });

  afterAll(async () => {
    if (migrationEvents.length) {
      migrationEvents.push('cleanup started');
      console.info('72 client timeout and server migration cleanup', {
        events: migrationEvents,
        inFlightAtCleanup: migrationInFlight,
      });
    }
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            const ownedIds = ownedUserIds;
            if (!ownedIds.length) return;
            const writer = userModel.db.db;
            const reader = readback();
            if (!writer || !reader)
              throw new Error(
                'Users change password fixture connections required',
              );
            const userIds = { $in: ownedIds };
            await cleanupFixtureRows(
              writer,
              reader,
              {
                sessions: [sessionModel.collection.name, { userId: userIds }],
                resets: [resetTokenModel.collection.name, { userId: userIds }],
                users: [userModel.collection.name, { _id: userIds }],
              },
              'Users change password',
            );
          },
          closeApp: () => app?.close(),
          closeIndependent: () => readbackConnection?.close(),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('rejects unauthenticated requests', async () => {
    await request(app.getHttpServer())
      .post('/api/users/me/change-password')
      .send({
        currentPassword,
        newPassword: 'TeacherPass456!',
      })
      .expect(401);
  });

  it('rejects when current password is incorrect', async () => {
    const agent = request.agent(app.getHttpServer());
    await loginExpectSuccess(agent, currentPassword);
    const before = await readQuotaAccount(mainAccount);

    await agent
      .post('/api/users/me/change-password')
      .send({
        currentPassword: 'WrongPassword!',
        newPassword: 'TeacherPass456!',
      })
      .expect(401);
    expect(await readQuotaAccount(mainAccount)).toStrictEqual(before);
  });

  it('rejects when new password is blank after trimming', async () => {
    const agent = request.agent(app.getHttpServer());
    await loginExpectSuccess(agent, currentPassword);
    const before = await readQuotaAccount(mainAccount);

    await agent
      .post('/api/users/me/change-password')
      .send({
        currentPassword,
        newPassword: '        ',
      })
      .expect(400)
      .expect(({ body }: { body: { code?: string } }) => {
        expect(body.code).toBe('PASSWORD_POLICY_VIOLATION');
      });
    expect(await readQuotaAccount(mainAccount)).toStrictEqual(before);
  });

  it('rejects when new password equals current password', async () => {
    const agent = request.agent(app.getHttpServer());
    await loginExpectSuccess(agent, currentPassword);
    const before = await readQuotaAccount(mainAccount);

    await agent
      .post('/api/users/me/change-password')
      .send({
        currentPassword,
        newPassword: currentPassword,
      })
      .expect(400);
    expect(await readQuotaAccount(mainAccount)).toStrictEqual(before);
  });

  it('changes password, keeps current session, and invalidates other sessions', async () => {
    const account = mainAccount;
    const current = await issue(account, currentPassword);
    const other = await issue(account, currentPassword);
    const original = (await readSessions(account)).find(
      (row) => row.tokenHash === current.tokenHash,
    );
    expect(original?.credentialVersion).toBe(0);
    const before = await readQuotaAccount(account);
    expect(before.__v).toBe(0);
    expect(before.credentialVersion).toBe(0);
    if (before.coordinationSeq === undefined)
      throw new Error('SESSION_LIMIT_LOGIN_COORDINATION_REQUIRED');

    const nextPassword = 'TeacherPass456!';
    await request(app.getHttpServer())
      .post('/api/users/me/change-password')
      .set('Cookie', current.cookie)
      .send({
        currentPassword,
        newPassword: nextPassword,
      })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual({ ok: true });
      });

    const profile = await request(app.getHttpServer())
      .get('/api/users/me')
      .set('Cookie', current.cookie)
      .expect(200);
    const profileBody = profile.body as Record<string, unknown>;
    expect(profileBody.version).toBe(1);
    for (const field of [
      '__v',
      'passwordHash',
      'tokenHash',
      'sessionId',
      'credentialVersion',
      'coordinationSeq',
      'passwordResetRequestedAt',
    ]) {
      expect(Object.hasOwn(profileBody, field)).toBe(false);
    }
    await request(app.getHttpServer())
      .get('/api/users/me')
      .set('Cookie', other.cookie)
      .expect(401);

    expect(await readQuotaAccount(account)).toMatchObject({
      credentialVersion: 1,
      coordinationSeq: before.coordinationSeq + 1,
      __v: before.__v + 1,
    });
    expect(
      (await readSessions(account)).map((row) => ({
        id: row._id,
        userId: row.userId,
        sameSessionToken: row.tokenHash === current.tokenHash,
        credentialVersion: row.credentialVersion,
      })),
    ).toEqual([
      {
        id: original?._id,
        userId: account.id,
        sameSessionToken: true,
        credentialVersion: 1,
      },
    ]);

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: userEmail, password: currentPassword })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: userEmail, password: nextPassword })
      .expect(201);

    currentPassword = nextPassword;
  });

  it('counts committed sessions while another login is still in admission', async () => {
    const password = 'SyntheticLimit123!';
    const account = await createFixtureAccount(password);
    const other = await createFixtureAccount(password);
    const seeded = await readback()
      .collection(userModel.collection.name)
      .updateOne(
        { _id: account.id, __v: 0 },
        { $set: { __v: 7 } },
        { timeoutMS: 5000 },
      );
    expect(seeded.modifiedCount).toBe(1);
    const before = await readQuotaAccount(account);
    expect(before).toMatchObject({ __v: 7, credentialVersion: 0 });
    expect(before).not.toHaveProperty('coordinationSeq');
    const now = Date.now();
    const tie = new Date(now - 60000);
    const labels = new Map<string, string>();
    const fixture = (
      label: string,
      userId = account.id,
      credentialVersion = 0,
      expiresAt = new Date(now + 3600000),
    ) => {
      const tokenHash = hashSessionToken(randomUUID());
      labels.set(tokenHash, label);
      return {
        _id: new Types.ObjectId(),
        userId,
        tokenHash,
        credentialVersion,
        expiresAt,
      };
    };
    // The tied IDs are consecutive, so higher IDs win within that group.
    const oldest = new Date(tie.getTime() - 1000);
    const pastCutoff = new Date(now + 1000);
    await sessionModel.collection.insertMany([
      { ...fixture('oldest'), createdAt: oldest, updatedAt: oldest },
      { ...fixture('tie-low'), createdAt: tie, updatedAt: tie },
      { ...fixture('tie-mid'), createdAt: tie, updatedAt: tie },
      { ...fixture('tie-high'), createdAt: tie, updatedAt: tie },
      {
        ...fixture('past-cutoff', account.id, 0, new Date(now + 300000)),
        createdAt: pastCutoff,
        updatedAt: pastCutoff,
      },
      {
        ...fixture('other-version', account.id, 1),
        createdAt: tie,
        updatedAt: tie,
      },
      { ...fixture('other-user', other.id), createdAt: tie, updatedAt: tie },
    ]);
    expect(
      (await readSessions(account)).some(
        (row) => labels.get(row.tokenHash) === 'past-cutoff',
      ),
    ).toBe(true);

    // Expired for the application clock, but retained by Mongo's real TTL
    // clock until the test ends, so the cutoff filter is exercised reliably.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 600000);
    try {
      expect(await effectiveLabels(account, 0, labels)).toEqual([
        'oldest',
        'tie-high',
        'tie-low',
        'tie-mid',
      ]);
      const exactlyFull = await issue(account, password);
      labels.set(exactlyFull.tokenHash, 'login-first');
      expect(await readQuotaAccount(account)).toStrictEqual({
        ...before,
        coordinationSeq: 1,
      });
      expect(await effectiveLabels(account, 0, labels)).toEqual([
        'login-first',
        'oldest',
        'tie-high',
        'tie-low',
        'tie-mid',
      ]);

      const originalIds = (await readEffectiveSessions(account, 0))
        .map((row) => row._id.toHexString())
        .sort();
      const insideAdmission = requestBarrier();
      const laterAdmission = requestBarrier();
      const remove = sessionModel.deleteMany.bind(
        sessionModel,
      ) as typeof sessionModel.deleteMany;
      const heldDelete = jest
        .spyOn(sessionModel, 'deleteMany')
        .mockImplementationOnce((...args) => {
          const query = remove(...args);
          const execute = query.exec.bind(query) as typeof query.exec;
          jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
            const admission = query.getOptions().session;
            if (!admission?.inTransaction()) {
              throw new Error('SESSION_LIMIT_TRANSACTION_REQUIRED');
            }
            const visibleInTransaction = await sessionModel
              .find({
                userId: account.id,
                credentialVersion: 0,
                expiresAt: { $gt: new Date(Date.now()) },
              })
              .select('_id')
              .session(admission)
              .read('primary')
              .setOptions({ signal: AbortSignal.timeout(5000) })
              .lean<{ _id: Types.ObjectId }[]>()
              .exec();
            const ids = visibleInTransaction
              .map((row) => row._id.toHexString())
              .sort();
            expect(ids).toHaveLength(6);
            expect(ids).toEqual(expect.arrayContaining(originalIds));
            insideAdmission.enter();
            await insideAdmission.released;
            return execute();
          });
          return query;
        });
      const admit = sessionService.createUserSession.bind(
        sessionService,
      ) as SessionService['createUserSession'];
      const pending = issue(account, password);
      void pending.catch(() => undefined);
      let heldAdmission: jest.SpyInstance | undefined;
      let later: ReturnType<typeof issue> | undefined;
      let second: Awaited<typeof pending>;
      try {
        await insideAdmission.wait();
        heldAdmission = jest
          .spyOn(sessionService, 'createUserSession')
          .mockImplementationOnce(async (...args) => {
            laterAdmission.enter();
            await laterAdmission.released;
            return admit(...args);
          });
        later = issue(account, password);
        void later.catch(() => undefined);
        await laterAdmission.wait();
        expect(
          (await readEffectiveSessions(account, 0))
            .map((row) => row._id.toHexString())
            .sort(),
        ).toEqual(originalIds);

        insideAdmission.release();
        labels.set((await pending).tokenHash, 'login-held');
        expect(await effectiveLabels(account, 0, labels)).toEqual([
          'login-first',
          'login-held',
          'tie-high',
          'tie-low',
          'tie-mid',
        ]);

        laterAdmission.release();
        second = await later;
        labels.set(second.tokenHash, 'login-later');
      } finally {
        insideAdmission.release();
        laterAdmission.release();
        await Promise.allSettled(later ? [pending, later] : [pending]);
        heldAdmission?.mockRestore();
        heldDelete.mockRestore();
      }
      const retained = [
        'login-first',
        'login-held',
        'login-later',
        'tie-high',
        'tie-mid',
      ];
      expect(await effectiveLabels(account, 0, labels)).toEqual(retained);
      expect(await readQuotaAccount(account)).toStrictEqual({
        ...before,
        coordinationSeq: 3,
      });
      expect(await effectiveLabels(account, 1, labels)).toEqual([
        'other-version',
      ]);
      expect(await effectiveLabels(other, 0, labels)).toEqual(['other-user']);
      expect(
        (await readSessions(account)).some(
          (row) => labels.get(row.tokenHash) === 'past-cutoff',
        ),
      ).toBe(true);

      await request(app.getHttpServer())
        .post('/api/auth/logout')
        .set('Cookie', second.cookie)
        .expect(201);
      expect(await effectiveLabels(account, 0, labels)).toEqual(
        retained.filter((label) => label !== 'login-later'),
      );
      const refill = await issue(account, password);
      labels.set(refill.tokenHash, 'login-refill');
      expect(await effectiveLabels(account, 0, labels)).toEqual([
        'login-first',
        'login-held',
        'login-refill',
        'tie-high',
        'tie-mid',
      ]);
      await request(app.getHttpServer())
        .get('/api/users/me')
        .set('Cookie', second.cookie)
        .expect(401);
      console.info(
        'Session limit login went from 4 to 5 active sessions. The sixth admission evicted the oldest session. The final five were login-first, login-held, login-later, tie-high and tie-mid. The cutoff, other-version and other-user rows remained outside the trim.',
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('trims a promoted password-change session together with concurrent new-version logins', async () => {
    const password = 'SyntheticLimit123!';
    const next = 'SyntheticLimit456!';
    const account = await createFixtureAccount(password);
    const current = await issue(account, password);
    const old = await issue(account, password);
    const currentRow = (await readSessions(account)).find(
      (row) => row.tokenHash === current.tokenHash,
    );
    if (!currentRow?.createdAt) {
      throw new Error('SESSION_LIMIT_ORIGINAL_TIMESTAMP_MISSING');
    }
    const admissionTime = new Date(currentRow.createdAt.getTime() + 1);
    const labels = new Map([
      [current.tokenHash, 'promoted'],
      [old.tokenHash, 'old-version'],
    ]);
    const gate = requestBarrier();
    const promote = sessionService.promoteCurrentSession.bind(
      sessionService,
    ) as SessionService['promoteCurrentSession'];
    let promotionStarted = false;
    let finishPromotion!: () => void;
    const promotionFinished = new Promise<void>((resolve) => {
      finishPromotion = resolve;
    });
    const heldPromotion = jest
      .spyOn(sessionService, 'promoteCurrentSession')
      .mockImplementationOnce(async (...args) => {
        promotionStarted = true;
        migrationInFlight++;
        if (forceMigrationTimeout)
          migrationEvents.push('server migration paused');
        gate.enter();
        try {
          await gate.released;
          return await promote(...args);
        } finally {
          migrationInFlight--;
          if (forceMigrationTimeout)
            migrationEvents.push('server migration ended');
          finishPromotion();
        }
      });
    const usersService = app.get(UsersService);
    const changePassword = usersService.changePassword.bind(
      usersService,
    ) as UsersService['changePassword'];
    let finishServerOperation!: () => void;
    const serverOperationFinished = new Promise<void>((resolve) => {
      finishServerOperation = resolve;
    });
    let serverOperationStarted = false;
    const observeServerOperation = jest
      .spyOn(usersService, 'changePassword')
      .mockImplementationOnce(async (...args) => {
        serverOperationStarted = true;
        try {
          return await changePassword(...args);
        } finally {
          if (forceMigrationTimeout)
            migrationEvents.push('server handler ended');
          finishServerOperation();
        }
      });
    const clock = jest.spyOn(sessionModel.base, 'now');
    let afterPasswordWrite: Awaited<ReturnType<typeof readQuotaAccount>>;
    if (forceMigrationTimeout) migrationEvents.push('HTTP dispatched');
    const changing = request(app.getHttpServer())
      .post('/api/users/me/change-password')
      .timeout({
        response: forceMigrationTimeout ? 3500 : 10000,
        deadline: 15000,
      })
      .set('Cookie', current.cookie)
      .send({ currentPassword: password, newPassword: next })
      .then((response) => response);
    const settledClient = Promise.allSettled([changing]);
    try {
      await gate.wait();
      if (forceMigrationTimeout) {
        const [outcome] = await settledClient;
        if (outcome.status === 'fulfilled') {
          throw new Error('Expected a client timeout before migration release');
        }
        expect(outcome.reason).toMatchObject({ code: 'ECONNABORTED' });
        expect(migrationInFlight).toBe(1);
        migrationEvents.push('HTTP client timed out');
        throw outcome.reason as Error;
      }
      afterPasswordWrite = await readQuotaAccount(account);
      expect(afterPasswordWrite).toMatchObject({
        credentialVersion: 1,
        coordinationSeq: 2,
        __v: 1,
      });
      clock.mockReturnValue(admissionTime);
      await request(app.getHttpServer())
        .get('/api/users/me')
        .set('Cookie', current.cookie)
        .expect(401);
      for (let index = 1; index <= 5; index += 1) {
        const fresh = await issue(account, next);
        labels.set(fresh.tokenHash, `before-${index}`);
      }
      expect(await effectiveLabels(account, 1, labels)).toEqual([
        'before-1',
        'before-2',
        'before-3',
        'before-4',
        'before-5',
      ]);
      expect(await readQuotaAccount(account)).toStrictEqual({
        ...afterPasswordWrite,
        coordinationSeq: 7,
      });
      const freshRows = (await readSessions(account)).filter(
        (row) => row.credentialVersion === 1,
      );
      expect(
        freshRows.map((row) => ({
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          hasHigherId: row._id.toHexString() > currentRow._id.toHexString(),
        })),
      ).toEqual(
        Array.from({ length: 5 }, () => ({
          createdAt: admissionTime,
          updatedAt: admissionTime,
          hasHigherId: true,
        })),
      );
    } finally {
      gate.release();
      if (forceMigrationTimeout) migrationEvents.push('barrier released');
      await settledClient;
      // A timed-out HTTP client does not cancel the paused server-side write.
      if (promotionStarted) await promotionFinished;
      if (serverOperationStarted) await serverOperationFinished;
      heldPromotion.mockRestore();
      observeServerOperation.mockRestore();
      clock.mockRestore();
      if (forceMigrationTimeout) migrationEvents.push('substitutes restored');
    }
    expect((await changing).status).toBe(200);
    await request(app.getHttpServer())
      .get('/api/users/me')
      .set('Cookie', current.cookie)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/users/me')
      .set('Cookie', old.cookie)
      .expect(401);
    expect(await effectiveLabels(account, 0, labels)).toEqual([]);
    expect(await effectiveLabels(account, 1, labels)).toEqual([
      'before-2',
      'before-3',
      'before-4',
      'before-5',
      'promoted',
    ]);
    expect(await readQuotaAccount(account)).toStrictEqual({
      ...afterPasswordWrite,
      coordinationSeq: 8,
    });
    const promoted = (await readSessions(account)).find(
      (row) => row.tokenHash === current.tokenHash,
    );
    expect({
      id: promoted?._id,
      userId: promoted?.userId,
      credentialVersion: promoted?.credentialVersion,
      expiresAt: promoted?.expiresAt,
      createdAt: promoted?.createdAt,
      updatedAt: promoted?.updatedAt,
    }).toEqual({
      id: currentRow._id,
      userId: account.id,
      credentialVersion: 1,
      expiresAt: currentRow.expiresAt,
      createdAt: currentRow.createdAt,
      updatedAt: admissionTime,
    });

    for (let index = 1; index <= 5; index += 1) {
      const fresh = await issue(account, next);
      labels.set(fresh.tokenHash, `after-${index}`);
    }
    expect(await effectiveLabels(account, 1, labels)).toEqual([
      'after-1',
      'after-2',
      'after-3',
      'after-4',
      'after-5',
    ]);
    await request(app.getHttpServer())
      .get('/api/users/me')
      .set('Cookie', current.cookie)
      .expect(401);
    console.info(
      'Session limit migration: transition 401, promotion 200 with 5 active (promoted plus four same-millisecond logins), five later logins kept 5 and evicted the promoted session.',
    );
  });

  it('commits the password change and rolls back migration when target quota times are invalid', async () => {
    const password = 'SyntheticLimit123!';
    const next = 'SyntheticLimit456!';
    const account = await createFixtureAccount(password);
    const current = await issue(account, password);
    await issue(account, password);
    const original = (await readSessions(account)).find(
      (row) => row.tokenHash === current.tokenHash,
    );
    if (!original) throw new Error('SESSION_LIMIT_SOURCE_REQUIRED');
    expect(original.credentialVersion).toBe(0);
    expect(original.createdAt).toBeInstanceOf(Date);
    expect(original.updatedAt).toEqual(original.createdAt);

    const sessions = readback().collection(sessionModel.collection.name);
    const now = Date.now();
    const createdAt = new Date(now - 60000);
    await sessions.insertMany(
      Array.from({ length: 5 }, (_, index) => ({
        userId: account.id,
        credentialVersion: 1,
        tokenHash: hashSessionToken(randomUUID()),
        expiresAt: new Date(now + 3600000),
        createdAt,
        updatedAt: index === 0 ? null : createdAt,
      })),
      { maxTimeMS: 5000 },
    );

    const readSessionRows = () =>
      sessions
        .find(
          { userId: account.id },
          {
            projection: { tokenHash: 0 },
            signal: AbortSignal.timeout(5000),
          },
        )
        .sort({ _id: 1 })
        .toArray();
    const readAccount = () =>
      readback()
        .collection<
          Pick<
            User,
            'credentialVersion' | 'passwordHash' | 'coordinationSeq'
          > & {
            __v: number;
          }
        >(userModel.collection.name)
        .findOne(
          { _id: account.id },
          {
            projection: {
              _id: 0,
              credentialVersion: 1,
              passwordHash: 1,
              coordinationSeq: 1,
              __v: 1,
            },
            signal: AbortSignal.timeout(5000),
          },
        );
    const before = await readAccount();
    if (!before) throw new Error('SESSION_LIMIT_ACCOUNT_REQUIRED');
    expect(before.credentialVersion).toBe(0);
    expect(before.__v).toBe(0);
    expect(before.coordinationSeq).toBe(2);
    const beforeSessions = await readSessionRows();
    const sourceBefore = beforeSessions.find((row) =>
      original._id.equals(row._id),
    );
    if (!sourceBefore) throw new Error('SESSION_LIMIT_SOURCE_REQUIRED');
    expect(sourceBefore.updatedAt).toEqual(original.updatedAt);
    const targetBefore = beforeSessions.filter(
      (row) => row.credentialVersion === 1,
    );
    expect(targetBefore).toHaveLength(5);
    expect(targetBefore.some((row) => row.updatedAt === null)).toBe(true);

    const promote = sessionService.promoteCurrentSession.bind(
      sessionService,
    ) as SessionService['promoteCurrentSession'];
    let afterPasswordWrite: QuotaAccount | undefined;
    const migration = jest
      .spyOn(sessionService, 'promoteCurrentSession')
      .mockImplementationOnce(async (...args) => {
        afterPasswordWrite = await readQuotaAccount(account);
        return promote(...args);
      });
    const coordinate = jest.spyOn(userModel.collection, 'findOneAndUpdate');
    const update = jest.spyOn(sessionModel.collection, 'updateOne');
    let response: request.Response;
    try {
      response = await request(app.getHttpServer())
        .post('/api/users/me/change-password')
        .timeout({ response: 10000, deadline: 15000 })
        .set('Cookie', current.cookie)
        .send({ currentPassword: password, newPassword: next })
        .expect(500);
      expect(coordinate).toHaveBeenCalledTimes(1);
      await expect(coordinate.mock.results[0].value).resolves.toMatchObject({
        _id: account.id,
      });
      expect(update).toHaveBeenCalledTimes(1);
      await expect(update.mock.results[0].value).resolves.toMatchObject({
        matchedCount: 1,
        modifiedCount: 1,
      });
    } finally {
      update.mockRestore();
      coordinate.mockRestore();
      migration.mockRestore();
    }
    const { timestamp, ...error } = response.body as Record<string, unknown>;
    expect(typeof timestamp).toBe('string');
    expect(error).toEqual({
      statusCode: 500,
      path: '/api/users/me/change-password',
      message: 'Internal server error',
    });

    const after = await readAccount();
    if (!after) throw new Error('SESSION_LIMIT_ACCOUNT_REQUIRED');
    expect(after.credentialVersion).toBe(1);
    expect(after.__v).toBe(before.__v + 1);
    expect(after.coordinationSeq).toBe(2);
    expect(afterPasswordWrite).toMatchObject({
      __v: 1,
      credentialVersion: 1,
      coordinationSeq: 2,
    });
    expect(await readQuotaAccount(account)).toStrictEqual(afterPasswordWrite);
    expect(await bcrypt.compare(next, after.passwordHash)).toBe(true);
    expect(await bcrypt.compare(password, after.passwordHash)).toBe(false);
    expect(await readSessionRows()).toEqual(beforeSessions);
    await request(app.getHttpServer())
      .get('/api/users/me')
      .set('Cookie', current.cookie)
      .expect(401);
  });
});

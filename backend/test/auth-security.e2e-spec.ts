import {
  authTestEnvironment,
  assertAuthTestConnection,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { prepareAuthSessionIndexes } from './helpers/auth-session-indexes';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import {
  assertAuthTestWritesConfirmed,
  runAuthTestWrite,
} from './helpers/auth-test-writes';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { runConcurrentOperations } from './helpers/run-concurrent-operations';
import { createHash, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import mongoose, { Model, Types, type Connection, mongo } from 'mongoose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import { CoursesService } from '../src/modules/courses/services/courses.service';
import { User, UserStatus } from '../src/modules/users/schemas/user.schema';
import type { UserRole } from '../src/modules/users/schemas/user-roles.constants';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { AuthService } from '../src/modules/auth/services/auth.service';
import { SessionService } from '../src/modules/auth/services/session.service';
import { MailService } from '../src/modules/mail/mail.service';
import { UsersService } from '../src/modules/users/services/users.service';
import * as passwordUtils from '../src/modules/users/password.utils';
import { createMongooseStore, importUsers } from '../scripts/import-users';
import { buildHeaderKeys, parseCsv } from '../scripts/import-users-csv';

jest.setTimeout(60000);
const password = 'SyntheticPass123!';
const nextPassword = 'SyntheticNext456!';
const namespace = `auth-security-${randomUUID()}`;
type TestUser = { id: Types.ObjectId; email: string };
type NativeQuotaSession = Pick<
  Session,
  'userId' | 'credentialVersion' | 'expiresAt' | 'tokenHash'
> & { _id: Types.ObjectId; createdAt?: unknown; updatedAt?: unknown };
type QuotaTimes = Pick<NativeQuotaSession, 'createdAt' | 'updatedAt'>;

function quotaFixture(
  userId: Types.ObjectId,
  expiresAt: Date,
  times: QuotaTimes,
  credentialVersion = 0,
): NativeQuotaSession {
  const _id = new Types.ObjectId();
  return {
    _id,
    userId,
    expiresAt,
    credentialVersion,
    tokenHash: createHash('sha256').update(_id.toHexString()).digest('hex'),
    ...times,
  };
}

function publicResponse(response: request.Response): Record<string, unknown> {
  const body: unknown = response.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('AUTH_TEST_JSON_OBJECT_REQUIRED');
  }
  return body as Record<string, unknown>;
}

function expectGenericServerError(response: request.Response, path: string) {
  const { timestamp, ...details } = publicResponse(response);
  expect(typeof timestamp).toBe('string');
  expect(details).toEqual({
    statusCode: 500,
    path,
    message: 'Internal server error',
  });
}

async function waitForBarrier(signal: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      signal,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('AUTH_TEST_BARRIER_TIMEOUT')),
          10000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    wait: () => waitForBarrier(Promise.race([entered, released])),
    async hold() {
      enter();
      await waitForBarrier(released);
    },
  };
}

async function finishPausedRequest<T>(
  gate: ReturnType<typeof barrier>,
  pending: Promise<request.Response>,
  duringPause: () => Promise<T>,
) {
  // Attach a rejection observer before the companion starts. Its failure must
  // reach Jest only after the already-dispatched HTTP request has finished.
  const settled = Promise.allSettled([pending]);
  let result: T;
  try {
    await Promise.race([
      gate.wait(),
      pending.then(({ status }) => {
        throw new Error(`AUTH_TEST_REQUEST_FINISHED_BEFORE_BARRIER: ${status}`);
      }),
    ]);
    result = await duringPause();
  } finally {
    gate.release();
    await settled;
  }
  return { response: await pending, result };
}

describe('Authentication security (real HTTP and Mongo)', () => {
  let app: INestApplication<App> | undefined;
  let users: Model<User>;
  let sessions: Model<Session>;
  let resets: Model<PasswordResetToken>;
  let sessionService: SessionService;
  let importConnection: Connection | undefined;
  let importStore: ReturnType<typeof createMongooseStore> | undefined;
  const controlledFailure =
    process.env.AUTH_SECURITY_E2E_FORCE_COMPANION_FAILURE === '1'
      ? { dispatched: 0, ended: 0 }
      : undefined;
  const resetFailureEvents: string[] = [];
  const forceResetCompanionFailure =
    process.env.AUTH_SECURITY_E2E_FORCE_RESET_COMPANION_FAILURE === '1';
  const ids: Types.ObjectId[] = [];
  const formalResetEmail = `${namespace}-formal-reset@example.invalid`;
  let formalResetCreationStarted = false;
  const mail = new Map<string, string[]>();
  const sender = jest.fn((options: { to: string; resetUrl: string }) => {
    const token = new URL(options.resetUrl).searchParams.get('token');
    if (!token) return Promise.reject(new Error('AUTH_TEST_CAPTURE_MISSING'));
    mail.set(options.to, [...(mail.get(options.to) ?? []), token]);
    return Promise.resolve();
  });
  const server = () => {
    if (!app) throw new Error('AUTH_TEST_APP_REQUIRED');
    return app.getHttpServer();
  };
  const post = (path: string) =>
    request(server()).post(path).timeout({ response: 10000, deadline: 15000 });
  const probe = (cookie: string) =>
    request(server())
      .get('/api/users/me')
      .set('Cookie', cookie)
      .timeout({ response: 10000, deadline: 15000 });
  const login = (user: TestUser, value = password) =>
    post('/api/auth/login').send({ email: user.email, password: value });
  function cookieFrom(response: request.Response): string {
    const value: unknown = response.headers['set-cookie'];
    if (!Array.isArray(value) || typeof value[0] !== 'string')
      throw new Error('AUTH_TEST_COOKIE_MISSING');
    return value[0].split(';')[0];
  }
  function independentDatabase(): mongo.Db {
    if (!importConnection?.db)
      throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
    return importConnection.db;
  }
  function nativeSessions(): mongo.Collection<NativeQuotaSession> {
    return independentDatabase().collection(sessions.collection.name);
  }
  function readQuotaSessions(filter: mongo.Filter<NativeQuotaSession>) {
    return nativeSessions()
      .find(filter, {
        projection: { tokenHash: 0 },
        maxTimeMS: 5000,
        signal: AbortSignal.timeout(5000),
      })
      .sort({ _id: 1 })
      .toArray();
  }
  function readQuotaAccount(user: TestUser) {
    return independentDatabase()
      .collection(users.collection.name)
      .findOne(
        { _id: user.id },
        {
          projection: { passwordHash: 0 },
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      );
  }
  async function makeUser(
    status: UserStatus = UserStatus.Active,
    role: UserRole = 'teacher',
  ): Promise<TestUser> {
    const id = new Types.ObjectId();
    ids.push(id);
    const email = `${namespace}-${ids.length}@example.invalid`;
    await users.create({
      _id: id,
      email,
      passwordHash: await passwordUtils.hashPassword(password),
      roles: [role],
      status,
    });
    return { id, email };
  }
  const change = (
    cookie: string,
    currentPassword = password,
    newPassword = nextPassword,
  ) =>
    post('/api/users/me/change-password')
      .set('Cookie', cookie)
      .send({ currentPassword, newPassword });
  const editProfile = (cookie: string) =>
    request(server())
      .patch('/api/users/me')
      .set('Cookie', cookie)
      .send({ expectedVersion: 0, name: 'Profile edit' })
      .timeout({ response: 10000, deadline: 15000 });
  const forgot = (user: TestUser) =>
    post('/api/auth/forgot-password').send({ email: user.email });
  const reset = (token: string, newPassword = nextPassword) =>
    post('/api/auth/reset-password').send({ token, newPassword });
  function latestToken(user: TestUser) {
    const token = mail.get(user.email)?.at(-1);
    if (!token) throw new Error('AUTH_TEST_MAIL_MISSING');
    return token;
  }

  function resetAccount(user: TestUser) {
    return independentDatabase()
      .collection(users.collection.name)
      .findOne(
        { _id: user.id },
        {
          projection: {
            _id: 0,
            requestType: { $type: '$passwordResetRequestedAt' },
            passwordResetRequestedAt: 1,
            updatedAt: 1,
            credentialVersion: 1,
            __v: 1,
          },
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      );
  }

  async function resetPasswordHash(user: TestUser) {
    const account = await independentDatabase()
      .collection<Pick<User, 'passwordHash'>>(users.collection.name)
      .findOne(
        { _id: user.id },
        {
          projection: { _id: 0, passwordHash: 1 },
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      );
    if (!account?.passwordHash) throw new Error('AUTH_TEST_ACCOUNT_REQUIRED');
    return account.passwordHash;
  }

  function resetTokens(user: TestUser) {
    return independentDatabase()
      .collection<Pick<PasswordResetToken, 'requestedAt' | 'usedAt'>>(
        resets.collection.name,
      )
      .find(
        { userId: user.id },
        {
          projection: { _id: 1, requestedAt: 1, usedAt: 1 },
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      )
      .sort({ requestedAt: 1 })
      .toArray();
  }

  async function writeResetRequestFixture(
    user: TestUser,
    update: mongo.UpdateFilter<mongo.Document>,
  ) {
    const collection = users.collection.name;
    const filter = { _id: user.id };
    const result = await runAuthTestWrite(
      independentDatabase(),
      { update: collection, updates: [{ q: filter, u: update, multi: false }] },
      { collection, filter },
      5000,
    );
    expect(result).toMatchObject({ n: 1, nModified: 1 });
  }

  async function expectAnonymousForgot(user: TestUser) {
    const response = await forgot(user).expect(200);
    expect(publicResponse(response)).toEqual({
      message: '如果邮箱存在，我们将发送密码重置邮件。',
    });
  }

  function expectInvalidReset(response: request.Response) {
    expect(response.status).toBe(400);
    const { timestamp, ...details } = publicResponse(response);
    expect(typeof timestamp).toBe('string');
    expect(details).toEqual({
      statusCode: 400,
      path: '/api/auth/reset-password',
      code: 'RESET_TOKEN_INVALID',
      message: 'Reset token is invalid',
    });
  }

  function lookupFormalResetAccount() {
    return independentDatabase()
      .collection<{ _id: Types.ObjectId }>(users.collection.name)
      .findOne(
        { email: formalResetEmail },
        {
          projection: { _id: 1 },
          maxTimeMS: 5000,
          signal: AbortSignal.timeout(5000),
        },
      );
  }
  async function imported(
    user: TestUser,
    status?: string,
    resetPassword = false,
  ) {
    if (!importStore) throw new Error('AUTH_TEST_IMPORT_CONNECTION_REQUIRED');
    const records = parseCsv(
      `email,roles,status\n${user.email},teacher,${status ?? ''}`,
    );
    return importUsers(
      importStore,
      records.slice(1),
      buildHeaderKeys(records[0].cells),
      { dryRun: false, resetPassword },
      {
        hashPassword: () => passwordUtils.hashPassword(nextPassword),
        now: () => new Date(),
        error: () => undefined,
      },
    );
  }

  beforeAll(async () => {
    await prepareAuthSessionIndexes();
    mongoose.set('maxTimeMS', 10000);
    const fixture = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({ sendPasswordResetEmail: sender })
      .compile();
    app = fixture.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
    await assertAuthTestConnection(app.get<Connection>(getConnectionToken()));
    await assertAuthTestConnection(
      app.get<Connection>(
        getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
      ),
    );
    users = app.get(getModelToken(User.name));
    sessions = app.get(getModelToken(Session.name));
    resets = app.get(getModelToken(PasswordResetToken.name));
    sessionService = app.get(SessionService);
    importConnection = await openAuthTestConnection({ budgetModelReads: true });
    await assertReportSnapshotE2eConnections(app, importConnection);
    importStore = createMongooseStore(importConnection);
    await sessions
      .aggregate([{ $match: { _id: new Types.ObjectId() } }])
      .read('primary')
      .readConcern('snapshot')
      .option({ maxTimeMS: 5000, signal: AbortSignal.timeout(5000) })
      .exec();
    console.info(
      'Auth security verified: default, named transaction and independent eduforge_test connections on loopback rs0 PRIMARY. Default read-only snapshot aggregate completed.',
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    if (resetFailureEvents.length) {
      resetFailureEvents.push('cleanup started');
      const dispatched = resetFailureEvents.filter((event) =>
        event.endsWith('dispatched'),
      ).length;
      const ended = resetFailureEvents.filter((event) =>
        event.endsWith('ended'),
      ).length;
      console.info('72 double reset failure cleanup', {
        events: resetFailureEvents,
        inFlightAtCleanup: dispatched - ended,
      });
    }
    const inFlightAtCleanup =
      controlledFailure &&
      controlledFailure.dispatched - controlledFailure.ended;
    if (controlledFailure) {
      console.info('Auth security controlled teardown', {
        ...controlledFailure,
        inFlightAtCleanup,
      });
    }
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (!users || (!ids.length && !formalResetCreationStarted)) return;
            await assertAuthTestConnection(users.db);
            const db = users.db.db;
            if (!db) throw new Error('AUTH_TEST_CLEANUP_DATABASE_REQUIRED');
            if (!importConnection?.db)
              throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
            await assertAuthTestConnection(importConnection);
            assertAuthTestWritesConfirmed(importConnection.db);
            if (formalResetCreationStarted) {
              const account = await lookupFormalResetAccount();
              if (account && !ids.some((id) => id.equals(account._id)))
                ids.push(account._id);
            }
            await cleanupFixtureRows(
              db,
              importConnection.db,
              {
                sessions: [sessions.collection.name, { userId: { $in: ids } }],
                resets: [resets.collection.name, { userId: { $in: ids } }],
                users: [users.collection.name, { _id: { $in: ids } }],
              },
              'Auth security',
            );
            if (controlledFailure) {
              expect(controlledFailure).toEqual({ dispatched: 2, ended: 2 });
              expect(inFlightAtCleanup).toBe(0);
            }
          },
          closeIndependent: () => importConnection?.close(),
          closeApp: () => app?.close(),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
      mail.clear();
    }
  });

  it('binds protected writes to the page account while preserving the real session and route permissions', async () => {
    if (!app || !importConnection?.db)
      throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
    const independentUsers = importConnection.db.collection<{
      _id: Types.ObjectId;
      credentialVersion: number;
    }>(users.collection.name);
    const readVersion = async (user: TestUser) =>
      (
        await independentUsers.findOne(
          { _id: user.id },
          {
            projection: { credentialVersion: 1 },
            signal: AbortSignal.timeout(5000),
          },
        )
      )?.credentialVersion;
    const teacherA = await makeUser();
    const teacherB = await makeUser();
    const student = await makeUser(UserStatus.Active, 'student');
    const originalA = cookieFrom(await login(teacherA).expect(201));
    const publicProfile = publicResponse(await probe(originalA).expect(200));
    const pageUserId = teacherA.id.toHexString();
    expect(publicProfile.id).toBe(pageUserId);
    const cookieB = cookieFrom(await login(teacherB).expect(201));
    const studentCookie = cookieFrom(await login(student).expect(201));
    const header = 'x-expected-user-id';
    const changePassword = jest.spyOn(app.get(UsersService), 'changePassword');
    const createCourse = jest.spyOn(app.get(CoursesService), 'createCourse');

    for (const { cookie, expected } of [
      { cookie: cookieB, expected: pageUserId },
      { cookie: studentCookie, expected: pageUserId },
      { cookie: cookieB, expected: '' },
    ]) {
      const denied = await change(cookie).set(header, expected).expect(409);
      expect(publicResponse(denied)).toMatchObject({
        statusCode: 409,
        code: 'PAGE_ACCOUNT_MISMATCH',
        message: '当前登录账号与此页面不一致，请重新打开页面后再操作。',
      });
    }
    await post('/api/users/me/change-password')
      .set(header, pageUserId)
      .send({ currentPassword: password, newPassword: nextPassword })
      .expect(401);
    await post('/api/courses')
      .set('Cookie', studentCookie)
      .set(header, student.id.toHexString())
      .send({ code: 'AUTH-PAGE-GUARD', name: 'Synthetic', term: '2026' })
      .expect(403);
    expect(changePassword.mock.calls).toHaveLength(0);
    expect(createCourse.mock.calls).toHaveLength(0);
    expect(
      await Promise.all([teacherA, teacherB, student].map(readVersion)),
    ).toEqual([0, 0, 0]);

    // A newer session for the same account still matches the original page.
    const renewedA = cookieFrom(await login(teacherA).expect(201));
    await change(renewedA).set(header, pageUserId).expect(200);
    await probe(renewedA).expect(200);
    expect(await readVersion(teacherA)).toBe(1);
    expect(await readVersion(teacherB)).toBe(0);

    // Established direct API callers can continue without the precondition.
    await change(cookieB).expect(200);
    expect(await readVersion(teacherB)).toBe(1);
    expect(await readVersion(student)).toBe(0);
  });

  it('logs out only the session whose account matches the page identity', async () => {
    if (!app || !importConnection?.db)
      throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
    const teacher = await makeUser();
    const student = await makeUser(UserStatus.Active, 'student');
    const teacherLogin = await login(teacher).expect(201);
    const teacherCookie = cookieFrom(teacherLogin);
    const otherTeacherCookie = cookieFrom(await login(teacher).expect(201));
    const studentCookie = cookieFrom(await login(student).expect(201));
    const teacherId = teacher.id.toHexString();
    const studentId = student.id.toHexString();
    const header = 'x-expected-user-id';
    const logout = jest.spyOn(app.get(AuthService), 'logout');
    const independentSessions = importConnection.db.collection(
      sessions.collection.name,
    );
    const countSessions = () =>
      Promise.all(
        [teacher, student].map(({ id }) =>
          independentSessions.countDocuments(
            { userId: id },
            { signal: AbortSignal.timeout(10000) },
          ),
        ),
      );

    expect(await countSessions()).toEqual([2, 1]);
    for (const { cookie, pageUserId } of [
      { cookie: teacherCookie, pageUserId: studentId },
      { cookie: studentCookie, pageUserId: teacherId },
      { cookie: teacherCookie, pageUserId: '' },
    ]) {
      const denied = await post('/api/auth/logout')
        .set('Cookie', cookie)
        .set(header, pageUserId)
        .expect(409);
      expect(publicResponse(denied)).toMatchObject({
        statusCode: 409,
        code: 'PAGE_ACCOUNT_MISMATCH',
      });
      expect(denied.headers['set-cookie'] === undefined).toBe(true);
    }

    const unauthenticated = await post('/api/auth/logout')
      .set(header, teacherId)
      .expect(401);
    expect(unauthenticated.headers['set-cookie'] === undefined).toBe(true);
    await post('/api/auth/logout').expect(401);
    expect(logout.mock.calls.length).toBe(0);
    expect(await countSessions()).toEqual([2, 1]);
    expect(publicResponse(await probe(teacherCookie).expect(200)).id).toBe(
      teacherId,
    );
    expect(publicResponse(await probe(studentCookie).expect(200)).id).toBe(
      studentId,
    );

    const success = await post('/api/auth/logout')
      .set('Cookie', teacherCookie)
      .set(header, teacherId)
      .expect(201);
    expect(publicResponse(success)).toEqual({ ok: true });
    const setCookie: unknown = success.headers['set-cookie'];
    const loginSetCookie: unknown = teacherLogin.headers['set-cookie'];
    if (
      !Array.isArray(setCookie) ||
      setCookie.length !== 1 ||
      typeof setCookie[0] !== 'string' ||
      !Array.isArray(loginSetCookie) ||
      typeof loginSetCookie[0] !== 'string'
    ) {
      throw new Error('AUTH_TEST_CLEAR_COOKIE_REQUIRED');
    }
    const [cookieValue, ...attributes] = setCookie[0].split('; ');
    expect(cookieValue === 'ef_session=').toBe(true);
    expect(attributes).toEqual(
      expect.arrayContaining([
        'Path=/',
        'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        'HttpOnly',
        'SameSite=Lax',
      ]),
    );
    expect(attributes.includes('Secure')).toBe(
      loginSetCookie[0].split('; ').includes('Secure'),
    );
    expect(logout.mock.calls.length).toBe(1);
    expect(await countSessions()).toEqual([1, 1]);
    await probe(teacherCookie).expect(401);
    await probe(otherTeacherCookie).expect(200);
    await probe(studentCookie).expect(200);
  });

  it('uses only the session hash and exposes only public user fields, then logs out', async () => {
    if (!app) throw new Error('AUTH_TEST_APP_REQUIRED');
    const user = await makeUser();
    const before = await readQuotaAccount(user);
    expect(before).toMatchObject({ __v: 0, credentialVersion: 0 });
    expect(before).not.toHaveProperty('coordinationSeq');
    const beforeLogin = Date.now();
    const response = await login(user).expect(201);
    const afterLogin = Date.now();
    expect(await readQuotaAccount(user)).toStrictEqual({
      ...before,
      coordinationSeq: 1,
    });
    const cookie = cookieFrom(response);
    const raw = cookie.slice('ef_session='.length);
    const session = await nativeSessions().findOne(
      { userId: user.id },
      { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) },
    );
    expect(
      session !== null &&
        !Object.hasOwn(session, 'token') &&
        session.tokenHash === createHash('sha256').update(raw).digest('hex') &&
        session.credentialVersion === 0,
    ).toBe(true);
    const { createdAt, updatedAt } = session ?? {};
    expect(createdAt).toBeInstanceOf(Date);
    expect(updatedAt).toEqual(createdAt);
    if (!(createdAt instanceof Date))
      throw new Error('AUTH_TEST_NATIVE_SESSION_DATE_REQUIRED');
    expect(createdAt.getTime()).toBeGreaterThanOrEqual(beforeLogin);
    expect(createdAt.getTime()).toBeLessThanOrEqual(afterLogin);
    for (const key of [
      '__v',
      'version',
      'passwordHash',
      'tokenHash',
      'sessionId',
      'credentialVersion',
      'coordinationSeq',
      'passwordResetRequestedAt',
    ]) {
      expect(Object.hasOwn(publicResponse(response), key)).toBe(false);
    }
    const result = await probe(cookie).expect(200);
    expect(publicResponse(result).version).toBe(0);
    expect(publicResponse(result)).not.toHaveProperty('__v');
    expect(publicResponse(result)).not.toHaveProperty('coordinationSeq');
    expect(Object.hasOwn(publicResponse(result), 'credentialVersion')).toBe(
      false,
    );
    await post('/api/auth/logout').set('Cookie', cookie).expect(201);
    const profile = jest.spyOn(app.get(UsersService), 'getMe');
    await probe(cookie).expect(401);
    expect(profile).not.toHaveBeenCalled();
  });

  it('serializes two logins from four effective sessions on the same User', async () => {
    const user = await makeUser();
    const other = await makeUser();
    const now = Date.now();
    const expiresAt = new Date(now + 3600000);
    const originals = Array.from({ length: 4 }, (_, index) => {
      const at = new Date(now - 60000 + index * 1000);
      return quotaFixture(user.id, expiresAt, { createdAt: at, updatedAt: at });
    });
    const times = { createdAt: new Date(now), updatedAt: new Date(now) };
    const excluded = [
      quotaFixture(user.id, expiresAt, times, 1),
      quotaFixture(other.id, expiresAt, times),
    ];
    await nativeSessions().insertMany([...originals, ...excluded], {
      maxTimeMS: 5000,
    });
    const scope = { userId: user.id, credentialVersion: 0 };
    const outside = { _id: { $in: excluded.map((row) => row._id) } };
    const previous = await readQuotaSessions(scope);
    const isolated = await readQuotaSessions(outside);
    expect(previous).toHaveLength(4);
    expect(isolated).toHaveLength(2);
    const before = await readQuotaAccount(user);
    expect(before).toMatchObject({ __v: 0, credentialVersion: 0 });
    expect(before).not.toHaveProperty('coordinationSeq');

    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = users.collection;
    const write = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const firstWrite = barrier();
    const conflict = barrier();
    let winner: mongo.ClientSession | undefined;
    let completedWrites = 0;
    const observed = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (filter, update, options) => {
        const { session } = options;
        if (
          !session?.inTransaction() ||
          !(filter._id instanceof Types.ObjectId) ||
          !filter._id.equals(user.id)
        ) {
          throw new Error('AUTH_TEST_QUOTA_TRANSACTION_REQUIRED');
        }
        let row: mongo.Document | null;
        try {
          row = await write(filter, update, options);
        } catch (error) {
          if (
            winner &&
            winner !== session &&
            error instanceof mongo.MongoServerError &&
            error.code === 112 &&
            error.hasErrorLabel(mongo.MongoErrorLabel.TransientTransactionError)
          ) {
            await conflict.hold();
          }
          throw error;
        }
        if (!row) throw new Error('AUTH_TEST_QUOTA_MATCH_REQUIRED');
        completedWrites++;
        if (!winner) {
          winner = session;
          await firstWrite.hold();
        }
        return row;
      });
    const pending: Promise<request.Response>[] = [];
    const start = () => {
      const attempt = login(user)
        .expect(201)
        .then((response) => response);
      pending.push(attempt);
      void attempt.catch(() => undefined);
      return attempt;
    };
    try {
      const first = start();
      await firstWrite.wait();
      const second = start();
      await conflict.wait();
      expect(await readQuotaAccount(user)).toStrictEqual(before);
      expect(await readQuotaSessions(scope)).toEqual(previous);
      firstWrite.release();
      const firstCookie = cookieFrom(await first);
      expect(await readQuotaAccount(user)).toStrictEqual({
        ...before,
        coordinationSeq: 1,
      });
      conflict.release();
      const secondCookie = cookieFrom(await second);
      expect(completedWrites).toBe(2);
      expect(await readQuotaAccount(user)).toStrictEqual({
        ...before,
        coordinationSeq: 2,
      });
      const retained = await readQuotaSessions({
        ...scope,
        expiresAt: { $gt: new Date() },
      });
      expect(retained).toHaveLength(5);
      const oldest = originals[0]._id;
      const remaining = previous.filter((row) => !oldest.equals(row._id));
      expect(retained).toEqual(expect.arrayContaining(remaining));
      expect(retained.some((row) => oldest.equals(row._id))).toBe(false);
      expect(await readQuotaSessions(outside)).toEqual(isolated);
      await probe(firstCookie).expect(200);
      await probe(secondCookie).expect(200);
    } finally {
      firstWrite.release();
      conflict.release();
      await Promise.allSettled(pending);
      observed.mockRestore();
    }
  });

  it.each([
    {
      position: 'among the five previously retained after login insertion',
      badIndex: 3,
      badTimes: (createdAt: Date) => ({ createdAt, updatedAt: null }),
    },
    {
      position: 'at the previous eviction boundary after login insertion',
      badIndex: 0,
      badTimes: (createdAt: Date) => ({
        createdAt,
        updatedAt: new Date(createdAt.getTime() - 1000),
      }),
    },
  ])('rejects a bad session timestamp $position', async (fixture) => {
    const user = await makeUser();
    const scope = { userId: user.id };
    const now = Date.now();
    const expiresAt = new Date(now + 3600000);
    // Older to newer, with every original row older than the new login.
    const originals = Array.from({ length: 5 }, (_, index) => {
      const createdAt = new Date(now - 60000 + index * 1000);
      const times =
        index === fixture.badIndex
          ? fixture.badTimes(createdAt)
          : { createdAt, updatedAt: createdAt };
      return quotaFixture(user.id, expiresAt, times);
    });
    await nativeSessions().insertMany(originals, { maxTimeMS: 5000 });
    const originalRows = await readQuotaSessions(scope);
    const quota = await readQuotaAccount(user);
    expect(originalRows).toHaveLength(originals.length);
    expect(quota).toMatchObject({ __v: 0, credentialVersion: 0 });
    expect(quota).not.toHaveProperty('coordinationSeq');

    const write = jest.spyOn(users.collection, 'findOneAndUpdate');
    const insert = jest.spyOn(sessions.collection, 'insertMany');
    const unauthorized = await login(user, 'wrong-synthetic-password').expect(
      401,
    );
    expect(unauthorized.headers['set-cookie'] === undefined).toBe(true);
    expect(write).not.toHaveBeenCalled();
    const rejected = await login(user).expect(500);
    expect(rejected.headers['set-cookie'] === undefined).toBe(true);
    expectGenericServerError(rejected, '/api/auth/login');
    expect(write).toHaveBeenCalledTimes(1);
    await expect(write.mock.results[0].value).resolves.toMatchObject({
      _id: user.id,
    });
    expect(insert).toHaveBeenCalledTimes(1);
    await expect(insert.mock.results[0].value).resolves.toMatchObject({
      insertedCount: 1,
    });
    expect(await readQuotaSessions(scope)).toEqual(originalRows);
    expect(await readQuotaAccount(user)).toStrictEqual(quota);
  });

  it('admits a login while bad session times outside the quota scope remain untouched', async () => {
    const user = await makeUser();
    const other = await makeUser();
    const now = Date.now();
    const cutoff = now + 600000;
    const createdAt = new Date(now - 60000);
    const expiresAt = new Date(now + 3600000);
    const outside = [
      quotaFixture(other.id, expiresAt, { createdAt }),
      quotaFixture(user.id, expiresAt, { createdAt, updatedAt: 'invalid' }, 1),
      quotaFixture(user.id, new Date(cutoff), { createdAt, updatedAt: null }),
    ];
    await nativeSessions().insertMany(outside, { maxTimeMS: 5000 });
    const outsideFilter = { _id: { $in: outside.map((row) => row._id) } };
    const originalRows = await readQuotaSessions(outsideFilter);
    expect(originalRows).toHaveLength(3);

    // Mongo TTL uses real time, so the cutoff row is still present to test.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(cutoff);
    try {
      await login(user).expect(201);
    } finally {
      clock.mockRestore();
    }
    expect(await readQuotaSessions(outsideFilter)).toEqual(originalRows);
    expect(
      await readQuotaSessions({
        userId: user.id,
        credentialVersion: 0,
        expiresAt: { $gt: new Date(cutoff) },
      }),
    ).toHaveLength(1);
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 0,
      coordinationSeq: 1,
      credentialVersion: 0,
    });
  });

  it('authenticates the current account roles and credential version in one snapshot command', async () => {
    if (!app || !importConnection?.db)
      throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
    const student = await makeUser(UserStatus.Active, 'student');
    const cookie = cookieFrom(await login(student).expect(201));
    const list = () =>
      request(server())
        .get('/api/courses')
        .set('Cookie', cookie)
        .timeout({ response: 10000, deadline: 15000 });
    const handler = jest.spyOn(app.get(CoursesService), 'listCourses');
    const aggregate = jest.spyOn(sessions.collection, 'aggregate');
    const sessionRead = jest.spyOn(sessions.collection, 'findOne');
    const userRead = jest.spyOn(users.collection, 'findOne');
    try {
      await list().expect(403);
      expect(handler).not.toHaveBeenCalled();
      expect(sessionRead).not.toHaveBeenCalled();
      expect(userRead).not.toHaveBeenCalled();
      expect(aggregate).toHaveBeenCalledTimes(1);
      const [pipeline, options] = aggregate.mock.calls[0];
      const lookup: unknown = pipeline?.find(
        (stage) => '$lookup' in stage,
      )?.$lookup;
      expect(lookup).toMatchObject({
        from: users.collection.name,
        localField: 'userId',
        foreignField: '_id',
      });
      expect(options?.readConcern).toMatchObject({ level: 'snapshot' });
    } finally {
      aggregate.mockRestore();
      sessionRead.mockRestore();
      userRead.mockRestore();
    }

    const independentUsers = importConnection.db.collection<
      Pick<User, 'status' | 'credentialVersion'> & { roles?: unknown }
    >(users.collection.name);
    const damaged = await independentUsers.updateOne(
      { _id: student.id },
      { $set: { roles: ['student', 'unknown-role-for-test'] } },
    );
    expect(damaged.modifiedCount).toBe(1);
    expectGenericServerError(await probe(cookie).expect(500), '/api/users/me');
    expectGenericServerError(await list().expect(500), '/api/courses');
    expect(handler).not.toHaveBeenCalled();

    // Changing only roles leaves the same session eligible for its new role.
    const changeRole = await independentUsers.updateOne(
      { _id: student.id, credentialVersion: 0 },
      { $set: { roles: ['user', 'teacher'] } },
      { maxTimeMS: 5000 },
    );
    expect(changeRole.modifiedCount).toBe(1);
    expect(publicResponse(await probe(cookie).expect(200))).toMatchObject({
      id: student.id.toHexString(),
      roles: ['user', 'teacher'],
    });
    await list().expect(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[1]).toBe(student.id.toHexString());

    // Hold the owned session at v0 while the account reaches v1.
    const changedVersion = await independentUsers.updateOne(
      { _id: student.id, credentialVersion: 0 },
      { $inc: { credentialVersion: 1 } },
      { maxTimeMS: 5000 },
    );
    expect(changedVersion.modifiedCount).toBe(1);
    expect(
      await importConnection.db
        .collection<Pick<Session, 'userId' | 'credentialVersion'>>(
          sessions.collection.name,
        )
        .findOne(
          { userId: student.id },
          {
            projection: { credentialVersion: 1 },
            signal: AbortSignal.timeout(5000),
          },
        ),
    ).toMatchObject({ credentialVersion: 0 });
    handler.mockClear();
    await list().expect(401);
    expect(handler).not.toHaveBeenCalled();
    console.info('Authentication guard snapshot evidence', {
      sessionAggregateCalls: 1,
      readConcern: 'snapshot',
      userLookup: true,
      separateAuthFinds: 0,
      rolesOnly:
        'same session reached teacher handler with the current identity',
      mismatchedVersionHandlerCalls: handler.mock.calls.length,
    });
  });

  it('keeps quota and all existing sessions intact when a correct password reaches missing roles', async () => {
    if (!importConnection?.db)
      throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
    const user = await makeUser();
    for (let index = 0; index < 5; index++) await login(user).expect(201);
    const db = importConnection.db;
    const accounts = db.collection(users.collection.name);
    const scope = { _id: user.id };
    const corrupted = await accounts.updateOne(scope, {
      $unset: { roles: '' },
    });
    expect(corrupted.modifiedCount).toBe(1);
    const quota = () => readQuotaAccount(user);
    const sessionsForUser = () =>
      db
        .collection(sessions.collection.name)
        .find({ userId: user.id }, { projection: { tokenHash: 0 } })
        .sort({ _id: 1 })
        .toArray();
    const before = await quota();
    const active = await sessionsForUser();
    expect(before).toMatchObject({
      __v: 0,
      coordinationSeq: 5,
      credentialVersion: 0,
    });
    expect(before).not.toHaveProperty('roles');
    expect(active).toHaveLength(5);

    const write = jest.spyOn(users.collection, 'findOneAndUpdate');
    const correct = await login(user).expect(500);
    expect(write).toHaveBeenCalledTimes(1);
    await expect(write.mock.results[0].value).resolves.toMatchObject({
      _id: user.id,
    });
    expect(correct.headers['set-cookie']).toBeUndefined();
    expectGenericServerError(correct, '/api/auth/login');
    expect(await quota()).toEqual(before);
    expect(await sessionsForUser()).toEqual(active);

    const wrong = await login(user, 'wrong-synthetic-password').expect(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect(await quota()).toEqual(before);
    expect(await sessionsForUser()).toEqual(active);
  });

  it('returns roles from the session admission transaction after a concurrent change', async () => {
    const user = await makeUser(UserStatus.Active, 'student');
    const accounts = independentDatabase().collection(users.collection.name);
    const admit = sessionService.createUserSession.bind(
      sessionService,
    ) as typeof sessionService.createUserSession;
    const interleave = jest
      .spyOn(sessionService, 'createUserSession')
      .mockImplementationOnce(async (...args) => {
        const change = await accounts.updateOne(
          { _id: user.id, roles: ['student'] },
          { $set: { roles: ['teacher'] } },
          { timeoutMS: 5000 },
        );
        expect(change.modifiedCount).toBe(1);
        return admit(...args);
      });
    try {
      const response = await login(user).expect(201);
      expect(response.body).toMatchObject({
        id: user.id.toHexString(),
        roles: ['teacher'],
      });
      expect(interleave).toHaveBeenCalledTimes(1);
      await probe(cookieFrom(response)).expect(200);
    } finally {
      interleave.mockRestore();
    }
  });

  it('rolls back quota coordination when roles become invalid before admission', async () => {
    if (!importConnection?.db)
      throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
    const user = await makeUser();
    const db = importConnection.db;
    const accounts = db.collection(users.collection.name);
    const scope = { _id: user.id };
    const quota = () =>
      accounts.findOne(scope, {
        projection: { __v: 1, coordinationSeq: 1, updatedAt: 1 },
      });
    const before = await quota();
    expect(before).not.toHaveProperty('coordinationSeq');
    const write = jest.spyOn(users.collection, 'findOneAndUpdate');
    const admit = sessionService.createUserSession.bind(
      sessionService,
    ) as typeof sessionService.createUserSession;
    const interleave = jest
      .spyOn(sessionService, 'createUserSession')
      .mockImplementationOnce(async (...args) => {
        const damaged = await accounts.updateOne(scope, {
          $set: { roles: [] },
        });
        expect(damaged.modifiedCount).toBe(1);
        return admit(...args);
      });
    const response = await login(user).expect(500);
    expect(interleave).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    await expect(write.mock.results[0].value).resolves.toMatchObject({
      _id: user.id,
    });
    expect(response.headers['set-cookie']).toBeUndefined();
    expectGenericServerError(response, '/api/auth/login');
    expect(await quota()).toEqual(before);
    expect(
      await db
        .collection(sessions.collection.name)
        .countDocuments({ userId: user.id }),
    ).toBe(0);
  });

  it('fails a corrupt existing roles row in real import dry-run and apply without side effects', async () => {
    if (!importConnection?.db || !importStore)
      throw new Error('AUTH_TEST_IMPORT_CONNECTION_REQUIRED');
    const user = await makeUser();
    await login(user).expect(201);
    await forgot(user).expect(200);
    const db = importConnection.db;
    const accounts = db.collection(users.collection.name);
    const scope = { _id: user.id };
    const corrupted = await accounts.updateOne(scope, {
      $unset: { roles: '' },
    });
    expect(corrupted.modifiedCount).toBe(1);
    const snapshot = async () => ({
      user: await accounts.findOne(scope, { projection: { passwordHash: 0 } }),
      sessions: await db
        .collection(sessions.collection.name)
        .find({ userId: user.id }, { projection: { tokenHash: 0 } })
        .sort({ _id: 1 })
        .toArray(),
      resets: await db
        .collection(resets.collection.name)
        .find({ userId: user.id }, { projection: { tokenHash: 0 } })
        .sort({ _id: 1 })
        .toArray(),
    });
    const before = await snapshot();
    expect(before.sessions).toHaveLength(1);
    expect(before.resets).toHaveLength(1);
    const [header, ...records] = parseCsv(
      `email,roles,status,name\n${user.email},student,suspended,Should not save`,
    );
    const hashPassword = jest.fn(() =>
      passwordUtils.hashPassword(nextPassword),
    );
    const error = jest.fn();
    for (const dryRun of [true, false]) {
      error.mockClear();
      const summary = await importUsers(
        importStore,
        records,
        buildHeaderKeys(header.cells),
        { dryRun, resetPassword: true },
        { hashPassword, now: () => new Date(), error },
      );
      expect(summary).toMatchObject({ created: 0, updated: 0, failed: 1 });
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        '[import-users] line=2 failed code=IMPORT_USERS_OPERATION_FAILED',
      );
      expect(hashPassword).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    }
  });

  it('rejects real JSON Cookies, malformed tokens and expired sessions', async () => {
    if (!app) throw new Error('AUTH_TEST_APP_REQUIRED');
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    const profile = jest.spyOn(app.get(UsersService), 'getMe');
    for (const value of [
      { $ne: null },
      ['any'],
      null,
      '',
      'f'.repeat(63),
      'A'.repeat(64),
    ]) {
      await probe(
        'ef_session=' +
          encodeURIComponent(
            typeof value === 'string' ? value : 'j:' + JSON.stringify(value),
          ),
      ).expect(401);
    }
    await sessions.updateMany(
      { userId: user.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    await probe(cookie).expect(401);
    expect(profile).not.toHaveBeenCalled();
  });

  it('rejects suspended logins and existing sessions, and import reactivation cannot revive credentials', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await forgot(user).expect(200);
    const token = latestToken(user);
    expect(await imported(user, 'suspended')).toMatchObject({
      updated: 1,
      failed: 0,
    });
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 1,
      credentialVersion: 1,
      status: UserStatus.Suspended,
    });
    await probe(cookie).expect(401);
    await login(user).expect(401);
    expect(await imported(user, 'active')).toMatchObject({
      updated: 1,
      failed: 0,
    });
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 2,
      credentialVersion: 2,
      status: UserStatus.Active,
    });
    await probe(cookie).expect(401);
    const result = await reset(token).expect(400);
    expect(publicResponse(result).code).toBe('RESET_TOKEN_INVALID');
    await login(user).expect(201);
  });

  it('keeps the current Cookie on change and invalidates other old sessions and reset links', async () => {
    const user = await makeUser();
    const primary = cookieFrom(await login(user).expect(201));
    const other = cookieFrom(await login(user).expect(201));
    await forgot(user).expect(200);
    const token = latestToken(user);
    await change(primary).expect(200);
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 1,
      credentialVersion: 1,
      coordinationSeq: 3,
    });
    await probe(primary).expect(200);
    await probe(other).expect(401);
    expect(publicResponse(await reset(token).expect(400)).code).toBe(
      'RESET_TOKEN_INVALID',
    );
    await login(user).expect(401);
    await login(user, nextPassword).expect(201);
  });

  it.each(['change', 'reset'])(
    'rejects a stale password %s when a profile edit wins before the User CAS',
    async (operation) => {
      const user = await makeUser();
      const cookie = cookieFrom(await login(user).expect(201));
      await expectAnonymousForgot(user);
      const token = latestToken(user);
      const issued = await resetTokens(user);
      expect(issued).toMatchObject([{ usedAt: null }]);
      const hash = await resetPasswordHash(user);
      const originalSessions = await readQuotaSessions({ userId: user.id });
      const cleanup = jest.spyOn(
        sessionService,
        'clearUserSessionsBeforeVersion',
      );
      const invalidate = jest.spyOn(resets.collection, 'updateMany');
      const gate = barrier();
      const collection = users.collection;
      const update = collection.updateOne.bind(
        collection,
      ) as typeof collection.updateOne;
      const writes = jest
        .spyOn(collection, 'updateOne')
        .mockImplementationOnce(async (...args) => {
          await gate.hold();
          return update(...args);
        });
      const pending = operation === 'change' ? change(cookie) : reset(token);
      const { response, result } = await finishPausedRequest(
        gate,
        pending.then((value) => value),
        async () => {
          const tokens = await resetTokens(user);
          if (operation === 'reset') {
            expect(tokens).toMatchObject([{ _id: issued[0]._id }]);
            expect(tokens[0].usedAt).toBeInstanceOf(Date);
          } else {
            expect(tokens).toEqual(issued);
          }
          const patch = await editProfile(cookie).expect(200);
          expect(publicResponse(patch)).toMatchObject({
            version: 1,
            name: 'Profile edit',
          });
          const account = await readQuotaAccount(user);
          expect(account).toMatchObject({
            name: 'Profile edit',
            __v: 1,
            credentialVersion: 0,
            coordinationSeq: 1,
          });
          return { account, tokens };
        },
      );
      if (operation === 'change') {
        expect(response.status).toBe(409);
        expect(publicResponse(response)).toMatchObject({
          code: 'RECORD_VERSION_CONFLICT',
          message: '记录版本不一致，请核对最新内容后再操作。',
        });
      } else {
        expectInvalidReset(response);
      }
      expect(writes).toHaveBeenCalledTimes(1);
      await expect(writes.mock.results[0].value).resolves.toMatchObject({
        matchedCount: 0,
        modifiedCount: 0,
      });
      expect(cleanup).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(await readQuotaAccount(user)).toEqual(result.account);
      expect((await resetPasswordHash(user)) === hash).toBe(true);
      expect(await resetTokens(user)).toEqual(result.tokens);
      expect(await readQuotaSessions({ userId: user.id })).toEqual(
        originalSessions,
      );
      await probe(cookie).expect(200);
      await login(user, nextPassword).expect(401);
      await login(user).expect(201);
    },
  );

  it('prioritizes revoked credentials for an in-flight edit and rejects the old version after migration', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    const gate = barrier();
    const collection = users.collection;
    const patch = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        await gate.hold();
        return patch(...args);
      });
    const { response, result } = await finishPausedRequest(
      gate,
      editProfile(cookie).then((value) => value),
      async () => {
        await change(cookie).expect(200);
        return readQuotaAccount(user);
      },
    );
    expect(response.status).toBe(401);
    expect(result).toMatchObject({
      __v: 1,
      credentialVersion: 1,
      coordinationSeq: 2,
    });
    expect(result).not.toHaveProperty('name');
    expect(publicResponse(await probe(cookie).expect(200)).version).toBe(1);
    const stale = await editProfile(cookie).expect(409);
    expect(publicResponse(stale).code).toBe('RECORD_VERSION_CONFLICT');
    expect(await readQuotaAccount(user)).toEqual(result);
    await login(user).expect(401);
    await login(user, nextPassword).expect(201);
  });

  it('uses the profile version at reset precheck, not the version at link issuance', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await expectAnonymousForgot(user);
    const token = latestToken(user);
    await editProfile(cookie).expect(200);
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 1,
      credentialVersion: 0,
    });
    await reset(token).expect(200);
    expect(await readQuotaAccount(user)).toMatchObject({
      name: 'Profile edit',
      __v: 2,
      credentialVersion: 1,
      coordinationSeq: 1,
    });
    await probe(cookie).expect(401);
    expectInvalidReset(await reset(token));
    await login(user).expect(401);
    await login(user, nextPassword).expect(201);
  });

  it('stores an explicit null on formal import and resets after the exact cooldown boundary', async () => {
    if (!importStore) throw new Error('AUTH_TEST_IMPORT_CONNECTION_REQUIRED');
    const [header, ...records] = parseCsv(
      `email,roles,status\n${formalResetEmail},teacher,active`,
    );
    formalResetCreationStarted = true;
    const importedAccount = await importUsers(
      importStore,
      records,
      buildHeaderKeys(header.cells),
      { dryRun: false, resetPassword: false },
      {
        hashPassword: () => passwordUtils.hashPassword(password),
        now: () => new Date(),
        error: () => undefined,
      },
    );
    const account = await lookupFormalResetAccount();
    if (!account) throw new Error('AUTH_TEST_IMPORTED_ACCOUNT_REQUIRED');
    ids.push(account._id);
    expect(importedAccount).toMatchObject({ created: 1, failed: 0 });
    const user = { id: account._id, email: formalResetEmail };
    expect(await resetAccount(user)).toMatchObject({
      requestType: 'null',
      passwordResetRequestedAt: null,
      credentialVersion: 0,
      __v: 0,
    });
    const cookie = cookieFrom(await login(user).expect(201));
    const initialHash = await resetPasswordHash(user);
    const start = Date.now();
    jest.useFakeTimers({
      now: start,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    let token: string;
    try {
      await expectAnonymousForgot(user);
      const occupied = await resetAccount(user);
      expect(occupied).toMatchObject({
        requestType: 'date',
        passwordResetRequestedAt: new Date(start),
        credentialVersion: 0,
        __v: 0,
      });
      const initialTokens = await resetTokens(user);
      expect(initialTokens).toMatchObject([
        { requestedAt: new Date(start), usedAt: null },
      ]);
      expect(mail.get(user.email)?.length).toBe(1);

      jest.setSystemTime(start + 59999);
      await expectAnonymousForgot(user);
      expect(await resetAccount(user)).toEqual(occupied);
      expect(await resetTokens(user)).toEqual(initialTokens);
      expect(mail.get(user.email)?.length).toBe(1);

      const boundary = start + 60000;
      jest.setSystemTime(boundary);
      await expectAnonymousForgot(user);
      expect(await resetAccount(user)).toMatchObject({
        requestType: 'date',
        passwordResetRequestedAt: new Date(boundary),
        credentialVersion: 0,
        __v: 0,
      });
      expect(await resetTokens(user)).toMatchObject([
        { requestedAt: new Date(start), usedAt: new Date(boundary) },
        { requestedAt: new Date(boundary), usedAt: null },
      ]);
      expect(mail.get(user.email)?.length).toBe(2);
      token = latestToken(user);
    } finally {
      jest.useRealTimers();
    }
    const response = await reset(token).expect(200);
    expect(publicResponse(response)).toEqual({
      message: '密码已重置，请使用新密码登录。',
    });
    expect(response.headers['set-cookie'] === undefined).toBe(true);
    expect(await resetAccount(user)).toMatchObject({
      requestType: 'date',
      passwordResetRequestedAt: new Date(start + 60000),
      credentialVersion: 1,
      __v: 1,
    });
    expect((await resetPasswordHash(user)) === initialHash).toBe(false);
    expect(
      (await resetTokens(user)).every((row) => row.usedAt instanceof Date),
    ).toBe(true);
    expect(await readQuotaSessions({ userId: user.id })).toHaveLength(0);
    await probe(cookie).expect(401);
    expectInvalidReset(await reset(token).expect(400));
    await login(user).expect(401);
    await login(user, nextPassword).expect(201);
  });

  it.each([
    ['missing field', 'missing', { $unset: { passwordResetRequestedAt: '' } }],
    [
      'array containing null',
      'array',
      { $set: { passwordResetRequestedAt: [null] } },
    ],
    [
      'array containing an old Date',
      'array',
      { $set: { passwordResetRequestedAt: [new Date(0)] } },
    ],
    ['string', 'string', { $set: { passwordResetRequestedAt: '1970-01-01' } }],
  ] as const)(
    'rejects %s when requesting a cooldown slot',
    async (_label, type, update) => {
      const user = await makeUser();
      await expectAnonymousForgot(user);
      await writeResetRequestFixture(user, { ...update });
      const before = await resetAccount(user);
      expect(before?.requestType).toBe(type);
      const previousTokens = await resetTokens(user);
      expect(previousTokens).toMatchObject([{ usedAt: null }]);

      await expectAnonymousForgot(user);

      expect(await resetAccount(user)).toEqual(before);
      expect(await resetTokens(user)).toEqual(previousTokens);
      expect(mail.get(user.email)?.length).toBe(1);
    },
  );

  it('keeps forgotten-password replies anonymous for missing, suspended and failed mail requests', async () => {
    const missing = {
      id: new Types.ObjectId(),
      email: `${namespace}-missing@example.invalid`,
    };
    const suspended = await makeUser(UserStatus.Suspended);
    const before = await readQuotaAccount(suspended);
    const sent = sender.mock.calls.length;
    await expectAnonymousForgot(missing);
    await expectAnonymousForgot(suspended);
    expect(sender.mock.calls.length).toBe(sent);
    expect(await readQuotaAccount(suspended)).toEqual(before);
    expect(await resetTokens(suspended)).toEqual([]);

    const user = await makeUser();
    sender.mockRejectedValueOnce(new Error('Synthetic mail failure'));
    await expectAnonymousForgot(user);
    const occupied = await resetAccount(user);
    expect(occupied).toMatchObject({
      requestType: 'date',
      credentialVersion: 0,
      __v: 0,
    });
    const tokens = await resetTokens(user);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].usedAt).toBeInstanceOf(Date);
    await expectAnonymousForgot(user);
    expect(sender.mock.calls.length).toBe(sent + 1);
    expect(await resetAccount(user)).toEqual(occupied);
    expect(await resetTokens(user)).toEqual(tokens);
  });

  it.each([
    ['missing', { $unset: { __v: '' } }],
    ['string', { $set: { __v: '0' } }],
    ['maximum', { $set: { __v: Number.MAX_SAFE_INTEGER } }],
  ] as const)(
    'rejects a %s User version before password changes or token consumption',
    async (_label, update) => {
      const user = await makeUser();
      const cookie = cookieFrom(await login(user).expect(201));
      await expectAnonymousForgot(user);
      const token = latestToken(user);
      await writeResetRequestFixture(user, { ...update });
      const before = await readQuotaAccount(user);
      const hash = await resetPasswordHash(user);
      const tokens = await resetTokens(user);
      const originalSessions = await readQuotaSessions({ userId: user.id });
      expect(tokens).toMatchObject([{ usedAt: null }]);
      expectGenericServerError(
        await reset(token).expect(500),
        '/api/auth/reset-password',
      );
      expectGenericServerError(
        await change(cookie).expect(500),
        '/api/users/me/change-password',
      );
      expect(await readQuotaAccount(user)).toEqual(before);
      expect((await resetPasswordHash(user)) === hash).toBe(true);
      expect(await resetTokens(user)).toEqual(tokens);
      expect(await readQuotaSessions({ userId: user.id })).toEqual(
        originalSessions,
      );
    },
  );

  it('rejects a reset during precheck when an array contains the exact requestedAt', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await expectAnonymousForgot(user);
    const tokens = await resetTokens(user);
    expect(tokens).toMatchObject([{ usedAt: null }]);
    expect(tokens[0].requestedAt instanceof Date).toBe(true);
    await writeResetRequestFixture(user, {
      $set: { passwordResetRequestedAt: [tokens[0].requestedAt] },
    });
    const account = await resetAccount(user);
    expect(account?.requestType).toBe('array');
    const hash = await resetPasswordHash(user);
    const oldSessions = await readQuotaSessions({ userId: user.id });
    expect(oldSessions).toHaveLength(1);
    const sessionCleanup = jest.spyOn(
      sessionService,
      'clearUserSessionsBeforeVersion',
    );

    expectInvalidReset(await reset(latestToken(user)));

    expect(await resetTokens(user)).toEqual(tokens);
    expect(await resetAccount(user)).toEqual(account);
    expect((await resetPasswordHash(user)) === hash).toBe(true);
    expect(await readQuotaSessions({ userId: user.id })).toEqual(oldSessions);
    expect(sessionCleanup).not.toHaveBeenCalled();
    await probe(cookie).expect(200);
  });

  it('keeps a token consumed when the final User CAS rejects an array containing its requestedAt', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await expectAnonymousForgot(user);
    const [issued] = await resetTokens(user);
    expect(issued.usedAt).toBeNull();
    expect((await resetAccount(user))?.requestType).toBe('date');
    const hash = await resetPasswordHash(user);
    const oldSessions = await readQuotaSessions({ userId: user.id });
    expect(oldSessions).toHaveLength(1);
    const sessionCleanup = jest.spyOn(
      sessionService,
      'clearUserSessionsBeforeVersion',
    );
    const gate = barrier();
    const collection = users.collection;
    const actual = collection.updateOne.bind(
      collection,
    ) as typeof collection.updateOne;
    let finalMatch:
      Pick<mongo.UpdateResult, 'matchedCount' | 'modifiedCount'> | undefined;
    jest
      .spyOn(collection, 'updateOne')
      .mockImplementationOnce(async (...args) => {
        await gate.hold();
        const result = await actual(...args);
        finalMatch = {
          matchedCount: result.matchedCount,
          modifiedCount: result.modifiedCount,
        };
        return result;
      });
    const { response, result: paused } = await finishPausedRequest(
      gate,
      reset(latestToken(user)).then((value) => value),
      async () => {
        const claimed = await resetTokens(user);
        expect(claimed).toMatchObject([
          {
            _id: issued._id,
            requestedAt: issued.requestedAt,
          },
        ]);
        expect(claimed[0].usedAt instanceof Date).toBe(true);
        await writeResetRequestFixture(user, {
          $set: { passwordResetRequestedAt: [issued.requestedAt] },
        });
        const account = await resetAccount(user);
        expect(account).toMatchObject({
          requestType: 'array',
          credentialVersion: 0,
        });
        return { account, claimed };
      },
    );

    expectInvalidReset(response);
    expect(finalMatch).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(await resetTokens(user)).toEqual(paused.claimed);
    expect(await resetAccount(user)).toEqual(paused.account);
    expect((await resetPasswordHash(user)) === hash).toBe(true);
    expect(await readQuotaSessions({ userId: user.id })).toEqual(oldSessions);
    expect(sessionCleanup).not.toHaveBeenCalled();
    await probe(cookie).expect(200);
  });

  it('rejects a delayed login that verified the previous password', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    const readback = importConnection?.db;
    if (!readback) throw new Error('AUTH_TEST_INDEPENDENT_READBACK_REQUIRED');
    const readSessionVersions = async () =>
      (
        await readback
          .collection<Pick<Session, 'userId' | 'credentialVersion'>>(
            sessions.collection.name,
          )
          .find(
            { userId: user.id },
            {
              projection: { _id: 1, credentialVersion: 1 },
              signal: AbortSignal.timeout(5000),
            },
          )
          .toArray()
      ).map(({ _id, credentialVersion }) => ({
        id: _id.toHexString(),
        credentialVersion,
      }));
    const originalVersions = await readSessionVersions();
    expect(originalVersions).toHaveLength(1);
    expect(originalVersions[0].credentialVersion).toBe(0);
    const migrated = [{ id: originalVersions[0].id, credentialVersion: 1 }];
    const gate = barrier();
    const original = sessionService.createUserSession.bind(
      sessionService,
    ) as SessionService['createUserSession'];
    jest
      .spyOn(sessionService, 'createUserSession')
      .mockImplementationOnce(async (...args) => {
        await gate.hold();
        return original(...args);
      });
    const { response } = await finishPausedRequest(
      gate,
      login(user).then((value) => value),
      async () => {
        await change(cookie).expect(200);
        expect(await readSessionVersions()).toEqual(migrated);
      },
    );
    expect(response.status).toBe(401);
    expect(await readSessionVersions()).toEqual(migrated);
    await probe(cookie).expect(200);
  });

  it('version-scoped delayed cleanup cannot delete a newly issued session', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await editProfile(cookie).expect(200);
    const gate = barrier();
    const original = sessionService.clearUserSessionsBeforeVersion.bind(
      sessionService,
    ) as SessionService['clearUserSessionsBeforeVersion'];
    jest
      .spyOn(sessionService, 'clearUserSessionsBeforeVersion')
      .mockImplementationOnce(async (...args) => {
        await gate.hold();
        return original(...args);
      });
    if (controlledFailure) controlledFailure.dispatched++;
    const pending = change(cookie)
      .then((response) => response)
      .finally(() => {
        if (controlledFailure) controlledFailure.ended++;
      });
    const { response, result: fresh } = await finishPausedRequest(
      gate,
      pending,
      async () => {
        if (!controlledFailure) {
          await expectAnonymousForgot(user);
          return cookieFrom(await login(user, nextPassword).expect(201));
        }
        controlledFailure.dispatched++;
        try {
          expect(controlledFailure.ended).toBe(0);
          throw new Error('AUTH_TEST_CONTROLLED_COMPANION_FAILURE');
        } finally {
          controlledFailure.ended++;
        }
      },
    );
    expect(response.status).toBe(200);
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 2,
      credentialVersion: 1,
      coordinationSeq: 3,
    });
    expect(await resetTokens(user)).toMatchObject([{ usedAt: null }]);
    await probe(fresh).expect(200);
    await probe(cookie).expect(200);
  });

  it('a claimed reset cannot overwrite a password changed before its final User CAS', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await forgot(user).expect(200);
    const token = latestToken(user);
    const gate = barrier();
    const original = users.updateOne.bind(users) as typeof users.updateOne;
    jest
      .spyOn(users, 'updateOne')
      .mockImplementationOnce((...args: Parameters<typeof original>) => {
        const query = original(...args);
        const execute = query.exec.bind(query) as typeof query.exec;
        jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
          await gate.hold();
          return execute();
        });
        return query;
      });
    const { response } = await finishPausedRequest(
      gate,
      reset(token, 'ResetDifferent789!').then((value) => value),
      () =>
        change(cookie)
          .expect(200)
          .then(() => undefined),
    );
    expectInvalidReset(response);
    expect(await resetAccount(user)).toMatchObject({
      __v: 1,
      credentialVersion: 1,
    });
    await login(user, nextPassword).expect(201);
  });

  it('a reset paused after precheck cannot overwrite a password changed while hashing', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await forgot(user).expect(200);
    const token = latestToken(user);
    const resetPassword = 'ResetDifferent789!';
    const gate = barrier();
    const originalHash = passwordUtils.hashPassword;
    jest
      .spyOn(passwordUtils, 'hashPassword')
      .mockImplementationOnce(async (value) => {
        await gate.hold();
        return originalHash(value);
      });
    const { response } = await finishPausedRequest(
      gate,
      reset(token, resetPassword).then((value) => value),
      () =>
        change(cookie)
          .expect(200)
          .then(() => undefined),
    );
    expect(response.status).toBe(400);
    expect(publicResponse(response).message).toBe('Reset token is invalid');
    expect(publicResponse(response).code).toBe('RESET_TOKEN_INVALID');
    expect(await resetAccount(user)).toMatchObject({
      __v: 1,
      credentialVersion: 1,
    });
    await probe(cookie).expect(200);
    await login(user, nextPassword).expect(201);
    await login(user, resetPassword).expect(401);
    expect(
      publicResponse(await reset(token, resetPassword).expect(400)).code,
    ).toBe('RESET_TOKEN_INVALID');
  });

  it('allows only one competing change and cannot revive a logged-out current session', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    const changeGate = barrier();
    const collection = users.collection;
    const update = collection.updateOne.bind(
      collection,
    ) as typeof collection.updateOne;
    const changes = jest
      .spyOn(collection, 'updateOne')
      .mockImplementationOnce(async (...args) => {
        await changeGate.hold();
        return update(...args);
      });
    const competing = await finishPausedRequest(
      changeGate,
      change(cookie, password, 'CompetingPass789!').then((value) => value),
      () => change(cookie).expect(200),
    );
    expect(competing.response.status).toBe(401);
    expect(changes).toHaveBeenCalledTimes(2);
    changes.mockRestore();
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 1,
      credentialVersion: 1,
      coordinationSeq: 2,
    });
    await probe(cookie).expect(200);
    await login(user, 'CompetingPass789!').expect(401);
    await login(user, nextPassword).expect(201);
    const second = await makeUser();
    const current = cookieFrom(await login(second).expect(201));
    const sourceRows = await readQuotaSessions({ userId: second.id });
    expect(sourceRows).toHaveLength(1);
    const [source] = sourceRows;
    expect(source.credentialVersion).toBe(0);
    const gate = barrier();
    const original = sessionService.promoteCurrentSession.bind(
      sessionService,
    ) as SessionService['promoteCurrentSession'];
    jest
      .spyOn(sessionService, 'promoteCurrentSession')
      .mockImplementationOnce(async (...args) => {
        await gate.hold();
        return original(...args);
      });
    const { response, result } = await finishPausedRequest(
      gate,
      change(current).then((value) => value),
      () =>
        nativeSessions().deleteOne(
          { _id: source._id, userId: second.id },
          { maxTimeMS: 5000 },
        ),
    );
    expect(result.deletedCount).toBe(1);
    expect(response.status).toBe(401);
    expect(await readQuotaSessions({ userId: second.id })).toEqual([]);
    // The User match committed even though the source Session was gone.
    expect(await readQuotaAccount(second)).toMatchObject({
      credentialVersion: 1,
      coordinationSeq: 2,
      __v: 1,
    });
    await login(second).expect(401);
    await login(second, nextPassword).expect(201);
  });

  it('allows only one consumer of the same reset token', async () => {
    const user = await makeUser();
    await forgot(user).expect(200);
    const token = latestToken(user);
    const first = () => reset(token).then((result) => result.status);
    const second = () =>
      reset(token, 'OtherReset789!').then((result) => result.status);
    const gate = barrier();
    const collection = resets.collection;
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    if (!forceResetCompanionFailure) {
      const claims = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementationOnce(async (...args) => {
          await gate.hold();
          return actual(...args);
        });
      const { response, result } = await finishPausedRequest(
        gate,
        reset(token).then((value) => value),
        second,
      );
      expect(result).toBe(200);
      expectInvalidReset(response);
      expect(claims).toHaveBeenCalledTimes(2);
      expect(await resetAccount(user)).toMatchObject({
        __v: 1,
        credentialVersion: 1,
      });
      expect((await resetTokens(user))[0].usedAt).toBeInstanceOf(Date);
      await login(user, nextPassword).expect(401);
      await login(user, 'OtherReset789!').expect(201);
      return;
    }
    const spy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        const result = await actual(...args);
        resetFailureEvents.push('database write paused');
        await gate.hold();
        return result;
      });
    const controlled =
      (label: string, operation: () => Promise<number>) => async () => {
        resetFailureEvents.push(label + ' dispatched');
        try {
          await operation();
          await gate.wait();
          throw new Error('AUTH_TEST_CONTROLLED_RESET_COMPANION_FAILURE');
        } finally {
          resetFailureEvents.push(label + ' ended');
        }
      };
    try {
      await runConcurrentOperations(
        [controlled('reset A', first), controlled('reset B', second)],
        () => {
          resetFailureEvents.push('barrier released');
          gate.release();
        },
      );
    } finally {
      spy.mockRestore();
      resetFailureEvents.push('substitute restored');
    }
  });

  it('issues one token/email for concurrent forgot requests and a newer request supersedes a delayed older insert', async () => {
    const user = await makeUser();
    const before = sender.mock.calls.length;
    await runConcurrentOperations([
      () => expectAnonymousForgot(user),
      () => expectAnonymousForgot(user),
    ]);
    expect(sender.mock.calls.length - before).toBe(1);
    expect(await resets.countDocuments({ userId: user.id })).toBe(1);
    expect(await resetAccount(user)).toMatchObject({
      __v: 0,
      credentialVersion: 0,
    });
    const second = await makeUser();
    const gate = barrier();
    const original = resets.collection.insertOne.bind(
      resets.collection,
    ) as typeof resets.collection.insertOne;
    jest
      .spyOn(resets.collection, 'insertOne')
      .mockImplementationOnce(async (document, options) => {
        await gate.hold();
        return original(document, options);
      });
    const { response, result: newer } = await finishPausedRequest(
      gate,
      forgot(second).then((value) => value),
      async () => {
        await users.updateOne(
          { _id: second.id },
          { $set: { passwordResetRequestedAt: new Date(Date.now() - 61000) } },
        );
        await forgot(second).expect(200);
        return latestToken(second);
      },
    );
    expect(response.status).toBe(200);
    const older = latestToken(second);
    expect(publicResponse(await reset(older).expect(400)).code).toBe(
      'RESET_TOKEN_INVALID',
    );
    await reset(newer).expect(200);
  });

  it('uses the formal import Store for reset/CAS, preserves omitted status, and rejects invalid emails', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    await forgot(user).expect(200);
    const token = latestToken(user);
    const client = importConnection?.getClient();
    if (!client) throw new Error('AUTH_TEST_IMPORT_CONNECTION_REQUIRED');
    const observed: Array<{ command: string; maxTimeMS: unknown }> = [];
    const observe = (event: mongo.CommandStartedEvent) => {
      if (['find', 'update', 'delete'].includes(event.commandName)) {
        observed.push({
          command: event.commandName,
          maxTimeMS: event.command.maxTimeMS,
        });
      }
    };
    client.on('commandStarted', observe);
    const result = await imported(user, undefined, true).finally(() => {
      client.off('commandStarted', observe);
    });
    expect(result.updated).toBe(1);
    expect(result.failed).toBe(0);
    expect(observed.map(({ command }) => command)).toEqual([
      'find',
      'update',
      'delete',
      'update',
    ]);
    for (const { maxTimeMS } of observed) {
      expect(typeof maxTimeMS).toBe('number');
      expect(maxTimeMS).toBeGreaterThan(0);
      expect(maxTimeMS).toBeLessThanOrEqual(5000);
    }
    console.info('Auth security import Store command maxTimeMS (ms)', observed);
    const updated = await users
      .findById(user.id)
      .select('+passwordHash')
      .exec();
    expect(updated?.credentialVersion).toBe(1);
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 1,
      credentialVersion: 1,
    });
    expect(updated?.status).toBe('active');
    expect(
      updated !== null &&
        (await passwordUtils.comparePassword(
          nextPassword,
          updated.passwordHash,
        )),
    ).toBe(true);
    await probe(cookie).expect(401);
    expect(publicResponse(await reset(token).expect(400)).code).toBe(
      'RESET_TOKEN_INVALID',
    );
    if (!importStore) throw new Error('AUTH_TEST_IMPORT_CONNECTION_REQUIRED');
    const records = parseCsv('email,roles\ninvalid@localhost,teacher');
    const invalid = await importUsers(
      importStore,
      records.slice(1),
      buildHeaderKeys(records[0].cells),
      { dryRun: false, resetPassword: false },
      {
        hashPassword: () => passwordUtils.hashPassword(password),
        now: () => new Date(),
        error: () => undefined,
      },
    );
    expect(invalid.failed).toBe(1);
    expect(await users.countDocuments({ email: 'invalid@localhost' })).toBe(0);
  });

  it('enforces password policy and rejects internal fields through formal HTTP validation', async () => {
    const user = await makeUser();
    const cookie = cookieFrom(await login(user).expect(201));
    for (const operation of [
      () => login(user, 'a'.repeat(73)),
      () => change(cookie, 'a'.repeat(73)),
      () => change(cookie, password, '汉'.repeat(25)),
    ]) {
      const response = await operation().expect(400);
      expect(publicResponse(response).code).toBe('PASSWORD_POLICY_VIOLATION');
    }
    await expectAnonymousForgot(user);
    const token = latestToken(user);
    const policy = await reset(token, 'short').expect(400);
    expect(publicResponse(policy).code).toBe('PASSWORD_POLICY_VIOLATION');
    for (const field of ['credentialVersion', 'expectedVersion', '__v']) {
      await post('/api/users/me/change-password')
        .set('Cookie', cookie)
        .send({
          currentPassword: password,
          newPassword: nextPassword,
          [field]: 50,
        })
        .expect(400);
      await post('/api/auth/reset-password')
        .send({ token, newPassword: nextPassword, [field]: 50 })
        .expect(400);
    }
    expect(await resetTokens(user)).toMatchObject([{ usedAt: null }]);
    await request(server())
      .patch('/api/users/me')
      .set('Cookie', cookie)
      .send({
        expectedVersion: 0,
        credentialVersion: 50,
        passwordResetRequestedAt: null,
      })
      .timeout({ deadline: 15000 })
      .expect(400);
    const before = await readQuotaAccount(user);
    await request(server())
      .patch('/api/users/me')
      .set('Cookie', cookie)
      .send({ expectedVersion: 0, name: 'Synthetic', coordinationSeq: 50 })
      .timeout({ deadline: 15000 })
      .expect(400);
    expect(await readQuotaAccount(user)).toStrictEqual(before);
    await login(user).expect(201);
    expect(await readQuotaAccount(user)).toMatchObject({
      __v: 0,
      credentialVersion: 0,
    });
  });
});

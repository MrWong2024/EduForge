import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import {
  authTestEnvironment,
  assertAuthTestConnection,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { runAuthTestWrite } from './helpers/auth-test-writes';
import { isDeepStrictEqual } from 'node:util';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { User } from '../src/modules/users/schemas/user.schema';
import {
  comparePassword,
  hashPassword,
} from '../src/modules/users/password.utils';
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { MailService } from '../src/modules/mail/mail.service';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import { readMongoIndexes } from '../src/lib/mongo-index-cursor';
import { prepareAuthSessionIndexes } from './helpers/auth-session-indexes';
import {
  createMongooseStore,
  importUsers,
  type ImportStore,
} from '../scripts/import-users';
import { buildHeaderKeys, parseCsv } from '../scripts/import-users-csv';

jest.setTimeout(30000);

const path = '/api/users/me';
const timeout = { response: 10000, deadline: 15000 };
const userPassword = 'TeacherPass123!';
const importPassword = 'SyntheticImport456!';
type Account = { _id: Types.ObjectId; email: string };
type StoredUser = Account & {
  roles: string[];
  status: string;
  name?: string | null;
  studentNo?: string | null;
  employeeNo?: string | null;
  createdAt: Date;
  updatedAt: Date;
  __v?: unknown;
  credentialVersion: number;
  coordinationSeq?: number;
  passwordHash: string;
  passwordResetRequestedAt: Date | null;
};

function expectProfile(response: request.Response, user: StoredUser) {
  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    id: user._id.toHexString(),
    email: user.email,
    roles: user.roles,
    status: user.status,
    name: user.name,
    studentNo: user.studentNo,
    employeeNo: user.employeeNo,
    createdAt: user.createdAt.toISOString(),
    version: user.__v,
  });
}

function expectConflict(response: request.Response) {
  expect(response.status).toBe(409);
  expect(response.body).toMatchObject({
    code: 'RECORD_VERSION_CONFLICT',
    message: '记录版本不一致，请核对最新内容后再操作。',
  });
}

function expectInternalError(response: request.Response) {
  expect(response.status).toBe(500);
  expect(response.body).toEqual({
    statusCode: 500,
    timestamp: expect.any(String) as unknown,
    path,
    message: 'Internal server error',
  });
}

describe('Users /me profile update (e2e)', () => {
  let app: INestApplication<App>;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let resetTokenModel: Model<PasswordResetToken>;
  let readbackConnection: Connection | undefined;
  let importConnection: Connection | undefined;
  let store: ImportStore;
  let passwordHash: string;
  const ownedIds: Types.ObjectId[] = [];
  const importEmails: string[] = [];

  function reader() {
    if (!readbackConnection?.db)
      throw new Error('Users me independent readback required');
    return readbackConnection.db;
  }

  async function read(account: Account) {
    const user = await reader()
      .collection<StoredUser>(userModel.collection.name)
      .findOne({ _id: account._id }, { signal: AbortSignal.timeout(5000) });
    if (!user || user.email !== account.email)
      throw new Error('Users me fixture not found');
    return user;
  }

  async function expectUnchanged(before: StoredUser) {
    // Compare the entire persisted record without logging credential material.
    expect(isDeepStrictEqual(await read(before), before)).toBe(true);
  }

  async function expectChange(before: StoredUser, fields: Partial<StoredUser>) {
    const after = await read(before);
    expect(after.updatedAt).toBeInstanceOf(Date);
    expect(
      isDeepStrictEqual(after, {
        ...before,
        ...fields,
        updatedAt: after.updatedAt,
      }),
    ).toBe(true);
    return after;
  }

  async function login(account: Account, password = userPassword) {
    const agent = request.agent(app.getHttpServer());
    const result = await agent
      .post('/api/auth/login')
      .timeout(timeout)
      .send({ email: account.email, password })
      .expect(201);
    expect(result.body).toEqual({
      id: account._id.toHexString(),
      email: account.email,
      roles: ['teacher'],
      status: 'active',
      createdAt: expect.any(String) as unknown,
    });
    return {
      get: () => agent.get(path).timeout(timeout),
      patch: (payload: object) =>
        agent.patch(path).timeout(timeout).send(payload),
    };
  }

  async function accountFixture() {
    const _id = new Types.ObjectId();
    const email = `users.me.${_id.toHexString()}@example.invalid`;
    ownedIds.push(_id);
    await userModel.create({
      _id,
      email,
      passwordHash,
      roles: ['teacher'],
      credentialVersion: 0,
      passwordResetRequestedAt: null,
    });
    return { _id, email };
  }

  async function requestReset(account: Account) {
    await request(app.getHttpServer())
      .post('/api/auth/forgot-password')
      .timeout(timeout)
      .send({ email: account.email })
      .expect(200);
  }

  async function importRows(
    lines: string[],
    { dryRun = false, resetPassword = false } = {},
  ) {
    const records = parseCsv(
      ['email,roles,name,status,studentNo,employeeNo', ...lines].join('\n'),
    );
    const hash = jest.fn(() => hashPassword(importPassword));
    const error = jest.fn<void, [string]>();
    const stats = await importUsers(
      store,
      records.slice(1),
      buildHeaderKeys(records[0].cells),
      { dryRun, resetPassword },
      { hashPassword: hash, now: () => new Date(), error },
    );
    return { stats, error, hash };
  }

  // The import generates its own ID. Reserve a unique address before dispatch
  // so teardown can still locate the row if the create receipt is lost.
  async function reserveImportEmail() {
    const email = `import.me.${new Types.ObjectId().toHexString()}@example.invalid`;
    const count = await reader()
      .collection(userModel.collection.name)
      .countDocuments({ email }, { signal: AbortSignal.timeout(5000) });
    expect(count).toBe(0);
    importEmails.push(email);
    return email;
  }

  beforeAll(async () => {
    await prepareAuthSessionIndexes();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MailService)
      .useValue({ sendPasswordResetEmail: () => Promise.resolve() })
      .compile();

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
    importConnection = await openAuthTestConnection({ budgetModelReads: true });
    store = createMongooseStore(importConnection);
    console.info(
      'Users me verified: default, named transaction, import and independent eduforge_test connections on loopback rs0 PRIMARY.',
    );
    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    resetTokenModel = app.get(getModelToken(PasswordResetToken.name));
    passwordHash = await hashPassword(userPassword);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (!ownedIds.length && !importEmails.length) return;
            const writer = userModel.db.db;
            if (!writer)
              throw new Error('Users me fixture connection required');
            const db = reader();
            if (importEmails.length) {
              const imported = await db
                .collection(userModel.collection.name)
                .find(
                  { email: { $in: importEmails } },
                  { projection: { _id: 1 }, signal: AbortSignal.timeout(5000) },
                )
                .toArray();
              ownedIds.push(...imported.map(({ _id }) => _id));
            }
            const userIds = { $in: ownedIds };
            await cleanupFixtureRows(
              writer,
              db,
              {
                sessions: [sessionModel.collection.name, { userId: userIds }],
                resets: [resetTokenModel.collection.name, { userId: userIds }],
                users: [userModel.collection.name, { _id: userIds }],
              },
              'Users me',
            );
          },
          closeImport: () => importConnection?.close(),
          closeIndependent: () => readbackConnection?.close(),
          closeApp: () => app?.close(),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('keeps login coordination separate and returns the exact stored profile on each change', async () => {
    const account = await accountFixture();
    const initial = await read(account);
    expect(initial.__v).toBe(0);
    expect(initial.credentialVersion).toBe(0);
    expect(initial.passwordResetRequestedAt).toBeNull();
    expect(typeof initial.passwordHash).toBe('string');
    expect(initial).not.toHaveProperty('name');
    const { get, patch } = await login(account);
    const before = { ...initial, coordinationSeq: 1 };
    await expectUnchanged(before);
    expectProfile(await get(), before);

    const first = await patch({
      expectedVersion: 0,
      name: '  Professor Wang  ',
      studentNo: null,
      employeeNo: '  $roles  ',
    });
    const saved = await expectChange(before, {
      name: 'Professor Wang',
      studentNo: null,
      employeeNo: '$roles',
      __v: 1,
    });
    expectProfile(first, saved);
    expectProfile(await get(), saved);

    const second = await patch({
      expectedVersion: 1,
      studentNo: ' 20260001 ',
      employeeNo: 'T0001',
    });
    const updated = await expectChange(saved, {
      studentNo: '20260001',
      employeeNo: 'T0001',
      __v: 2,
    });
    expectProfile(second, updated);
    expectProfile(await get(), updated);
    const cleared = await patch({ expectedVersion: 2, studentNo: '  ' });
    const empty = await expectChange(updated, { studentNo: '', __v: 3 });
    expectProfile(cleared, empty);
    expectProfile(await get(), empty);
  });

  it('accepts the matching version alone and normalized no-ops without a write', async () => {
    const account = await accountFixture();
    const { patch, get } = await login(account);
    await patch({ expectedVersion: 0, name: 'A', studentNo: null }).expect(200);
    const before = await read(account);
    const write = jest.spyOn(userModel.collection, 'findOneAndUpdate');
    expectProfile(await patch({ expectedVersion: 1 }), before);
    expectProfile(
      await patch({ expectedVersion: 1, name: ' A ', studentNo: null }),
      before,
    );
    expect(write).not.toHaveBeenCalled();
    await expectUnchanged(before);
    expectProfile(await get(), before);
  });

  it('rejects missing and non-numeric, unsafe or malformed expected versions at the HTTP DTO', async () => {
    const account = await accountFixture();
    const { patch } = await login(account);
    const before = await read(account);
    for (const body of [
      {},
      { name: 'legacy' },
      ...[null, '0', true, -1, 0.5, [0], {}, Number.MAX_SAFE_INTEGER + 1].map(
        (expectedVersion) => ({ expectedVersion, name: 'rejected' }),
      ),
    ]) {
      const rejected = await patch(body).expect(400);
      expect(rejected.body).toMatchObject({
        message: 'expectedVersion must be a non-negative safe integer',
      });
    }
    await expectUnchanged(before);
  });

  it('rejects each protected field and invalid profile input independently of the version', async () => {
    const account = await accountFixture();
    const { get, patch } = await login(account);
    const before = await read(account);
    expectProfile(await get(), before);
    for (const [field, value] of Object.entries({
      email: 'hacker@example.com',
      roles: ['admin'],
      status: 'suspended',
      id: new Types.ObjectId().toHexString(),
      userId: new Types.ObjectId().toHexString(),
      _id: new Types.ObjectId().toHexString(),
      version: 0,
      __v: 0,
      coordinationSeq: 2,
      credentialVersion: 99,
      passwordResetRequestedAt: new Date(0).toISOString(),
      sessionId: new Types.ObjectId().toHexString(),
      tokenHash: 'client-controlled',
      passwordHash: 'client-controlled',
      unknown: 'extra',
    })) {
      const payload = { expectedVersion: 0, [field]: value };
      const rejected = await patch(payload).expect(400);
      expect(rejected.body).toMatchObject({
        message: `property ${field} should not exist`,
      });
    }
    for (const [field, max] of Object.entries({
      name: 100,
      studentNo: 64,
      employeeNo: 64,
    })) {
      for (const value of [false, 'x'.repeat(max + 1)]) {
        const payload = { expectedVersion: 0, [field]: value };
        const rejected = await patch(payload).expect(400);
        expect(rejected.body).toMatchObject({
          message: expect.stringContaining(field) as unknown,
        });
      }
    }
    await expectUnchanged(before);
    expectProfile(await get(), before);
  });

  it('keeps account mismatch and unauthenticated writes separate from version conflicts', async () => {
    const account = await accountFixture();
    const { patch } = await login(account);
    const before = await read(account);
    const body = { expectedVersion: 0, name: 'rejected' };
    await request(app.getHttpServer())
      .patch(path)
      .timeout(timeout)
      .send(body)
      .expect(401);
    const denied = await patch(body)
      .set('X-Expected-User-Id', new Types.ObjectId().toHexString())
      .expect(409);
    expect(denied.body).toMatchObject({ code: 'PAGE_ACCOUNT_MISMATCH' });
    await expectUnchanged(before);
  });

  it('rejects the first A version after A to B to A, a stale no-op and a higher version', async () => {
    const account = await accountFixture();
    const { patch, get } = await login(account);
    for (const [expectedVersion, name] of ['A', 'B', 'A'].entries()) {
      const previous = await read(account);
      const response = await patch({ expectedVersion, name });
      const saved = await expectChange(previous, {
        name,
        __v: expectedVersion + 1,
      });
      expectProfile(response, saved);
    }
    const before = await read(account);
    const write = jest.spyOn(userModel.collection, 'findOneAndUpdate');
    expectConflict(await patch({ expectedVersion: 1, name: 'C' }));
    expectConflict(await patch({ expectedVersion: 1, name: 'A' }));
    expectConflict(await patch({ expectedVersion: 4, name: 'D' }));
    expect(write).not.toHaveBeenCalled();
    await expectUnchanged(before);
    expectProfile(await get(), before);
  });

  // Hold the first real PATCH after its read but before its MongoDB CAS.
  // The companion completes its real write before the first one proceeds.
  async function racePatch(
    pending: request.Test,
    companion: () => Promise<void>,
    expectedWrites: number,
  ) {
    const collection = userModel.collection;
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    let competing: Promise<void> | undefined;
    const writes = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        competing = companion();
        await competing;
        return actual(...args);
      });
    try {
      return await pending;
    } finally {
      await competing;
      expect(writes).toHaveBeenCalledTimes(expectedWrites);
    }
  }

  it.each([
    { scenario: 'same field', stale: { name: 'B', studentNo: 'lost' } },
    { scenario: 'different fields', stale: { employeeNo: 'lost' } },
    { scenario: 'identical target', stale: { name: 'A' } },
  ])('accepts only one concurrent PATCH for $scenario', async ({ stale }) => {
    const account = await accountFixture();
    const { patch, get } = await login(account);
    const before = await read(account);
    const rejected = await racePatch(
      patch({ expectedVersion: 0, ...stale }),
      async () => {
        const response = await patch({ expectedVersion: 0, name: 'A' });
        const saved = await expectChange(before, { name: 'A', __v: 1 });
        expectProfile(response, saved);
      },
      2,
    );
    expectConflict(rejected);
    const saved = await expectChange(before, { name: 'A', __v: 1 });
    expectProfile(await get(), saved);
  });

  it.each([
    {
      scenario: 'roles',
      row: 'student|teacher',
      fields: { roles: ['student', 'teacher'] },
    },
    {
      scenario: 'profile',
      row: 'teacher,Imported',
      fields: { name: 'Imported' },
    },
  ])('rejects PATCH after $scenario import', async ({ row, fields }) => {
    const account = await accountFixture();
    const { patch, get } = await login(account);
    const before = await read(account);
    const rejected = await racePatch(
      patch({ expectedVersion: 0, name: '  $roles  ', employeeNo: 'T0002' }),
      async () => {
        const { stats } = await importRows([`${account.email},${row}`]);
        expect(stats).toMatchObject({ total: 1, updated: 1, failed: 0 });
      },
      1,
    );
    expectConflict(rejected);
    const saved = await expectChange(before, { ...fields, __v: 1 });
    expectProfile(await get(), saved);
  });

  it('fails one stale import row without replay or revocation when PATCH wins', async () => {
    const account = await accountFixture();
    const { get, patch } = await login(account);
    await requestReset(account);
    const before = await read(account);
    const find = jest.spyOn(store, 'findUser');
    const remove = jest.spyOn(store, 'deleteSessions');
    const invalidate = jest.spyOn(store, 'invalidateResetTokens');
    const actual = store.updateUser;
    const write = jest
      .spyOn(store, 'updateUser')
      .mockImplementationOnce(async (...args) => {
        const response = await patch({ expectedVersion: 0, name: 'Profile' });
        const saved = await expectChange(before, { name: 'Profile', __v: 1 });
        expectProfile(response, saved);
        return actual(...args);
      });
    const { stats, error } = await importRows([
      `${account.email},student,Imported,suspended`,
    ]);
    expect(stats).toEqual({
      total: 1,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 1,
    });
    expect(error.mock.calls).toEqual([
      ['[import-users] line=2 failed code=USER_UPDATE_NOT_MATCHED'],
    ]);
    expect(find).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    const saved = await expectChange(before, { name: 'Profile', __v: 1 });
    expectProfile(await get(), saved);
    expect(await credentials(account)).toEqual({
      sessions: [0],
      resets: [{ version: 0, used: false }],
    });
  });

  async function credentials(account: Account) {
    const filter = { userId: account._id };
    const sessions = await reader()
      .collection<Pick<Session, 'credentialVersion'>>(
        sessionModel.collection.name,
      )
      .find(filter, {
        projection: { credentialVersion: 1 },
        signal: AbortSignal.timeout(5000),
      })
      .toArray();
    const resets = await reader()
      .collection<Pick<PasswordResetToken, 'credentialVersion' | 'usedAt'>>(
        resetTokenModel.collection.name,
      )
      .find(filter, {
        projection: { credentialVersion: 1, usedAt: 1 },
        signal: AbortSignal.timeout(5000),
      })
      .toArray();
    return {
      sessions: sessions.map((s) => s.credentialVersion),
      resets: resets.map((r) => ({
        version: r.credentialVersion,
        used: r.usedAt instanceof Date,
      })),
    };
  }

  it.each([
    { scenario: 'status', status: 'suspended', resetPassword: false },
    { scenario: 'password', status: '', resetPassword: true },
    { scenario: 'both', status: 'suspended', resetPassword: true },
  ])('401 after $scenario rotation', async ({ status, resetPassword }) => {
    const account = await accountFixture();
    const { patch, get } = await login(account);
    await patch({ expectedVersion: 0, name: 'Original' }).expect(200);
    await requestReset(account);
    const before = await read(account);
    expect(await credentials(account)).toEqual({
      sessions: [0],
      resets: [{ version: 0, used: false }],
    });
    const rejected = await racePatch(
      patch({ expectedVersion: 1, employeeNo: 'lost' }),
      async () => {
        const { stats } = await importRows(
          [`${account.email},teacher,,${status}`],
          { resetPassword },
        );
        expect(stats).toMatchObject({ total: 1, updated: 1, failed: 0 });
      },
      1,
    );
    expect(rejected.status).toBe(401);
    await get().expect(401);
    await patch({ expectedVersion: 2, name: 'lost' }).expect(401);
    const after = await read(account);
    if (resetPassword) {
      const valid = await comparePassword(importPassword, after.passwordHash);
      expect(valid).toBe(true);
    }
    await expectChange(before, {
      status: status || 'active',
      ...(resetPassword ? { passwordHash: after.passwordHash } : {}),
      credentialVersion: 1,
      __v: 2,
    });
    expect(await credentials(account)).toEqual({
      sessions: [],
      resets: [{ version: 0, used: true }],
    });
  });

  it('retains credentials issued between import CAS and cleanup when the business version is higher', async () => {
    const account = await accountFixture();
    const original = await login(account);
    await original.patch({ expectedVersion: 0, name: 'A' }).expect(200);
    const remove = store.deleteSessions;
    const cleanup = jest
      .spyOn(store, 'deleteSessions')
      .mockImplementationOnce(async (id, version) => {
        const latest = await login(account, importPassword);
        await requestReset(account);
        expectProfile(await latest.get(), await read(account));
        return remove(id, version);
      });
    const { stats } = await importRows([`${account.email},teacher`], {
      resetPassword: true,
    });
    expect(stats).toMatchObject({ total: 1, updated: 1, failed: 0 });
    expect(cleanup).toHaveBeenCalledWith(account._id, 1);
    const saved = await read(account);
    expect(saved.__v).toBe(2);
    expect(saved.credentialVersion).toBe(1);
    expect(saved.coordinationSeq).toBe(2);
    expect(await credentials(account)).toEqual({
      sessions: [1],
      resets: [{ version: 1, used: false }],
    });
    await original.get().expect(401);
  });

  it('creates a version-zero import, skips unchanged rows and advances once for multiple fields without reactivating', async () => {
    const email = await reserveImportEmail();
    const created = await importRows([`${email},teacher,,suspended`]);
    expect(created.stats).toMatchObject({ total: 1, created: 1, failed: 0 });
    const initial = await reader()
      .collection<StoredUser>(userModel.collection.name)
      .findOne({ email }, { signal: AbortSignal.timeout(5000) });
    if (!initial) throw new Error('Imported user missing');
    expect(initial.__v).toBe(0);
    expect(initial.credentialVersion).toBe(0);
    expect(initial.passwordResetRequestedAt).toBeNull();
    expect(initial.status).toBe('suspended');
    expect(initial.roles).toEqual(['teacher']);
    const valid = await comparePassword(importPassword, initial.passwordHash);
    expect(valid).toBe(true);

    const write = jest.spyOn(store, 'updateUser');
    const skipped = await importRows([`${email},teacher`]);
    expect(skipped.stats).toMatchObject({ total: 1, skipped: 1, failed: 0 });
    expect(write).not.toHaveBeenCalled();
    await expectUnchanged(initial);
    const updated = await importRows([`${email},teacher,First,,S1,T1`]);
    expect(updated.stats).toMatchObject({ total: 1, updated: 1, failed: 0 });
    const first = await expectChange(initial, {
      name: 'First',
      studentNo: 'S1',
      employeeNo: 'T1',
      __v: 1,
    });
    const reordered = await importRows([`${email},student|teacher,  `]);
    expect(reordered.stats).toMatchObject({ total: 1, updated: 1, failed: 0 });
    await expectChange(first, { roles: ['student', 'teacher'], __v: 2 });
    expect(write).toHaveBeenCalledTimes(2);
  });

  async function setFixtureVersion(account: Account, version: unknown) {
    const db = userModel.db.db;
    if (!db) throw new Error('Users me fixture connection required');
    const collection = userModel.collection.name;
    const filter = { _id: account._id };
    const update =
      version === undefined
        ? { $unset: { __v: '' } }
        : { $set: { __v: version } };
    const result = await runAuthTestWrite(
      db,
      { update: collection, updates: [{ q: filter, u: update }] },
      { collection, filter },
    );
    expect(result.nModified).toBe(1);
    const stored = await read(account);
    expect(stored.__v).toBe(version);
    return stored;
  }

  it.each([
    { label: 'missing', version: undefined },
    { label: 'string', version: '0' },
  ])('rejects a $label version in HTTP and import', async ({ version }) => {
    const account = await accountFixture();
    const { get, patch } = await login(account);
    const before = await setFixtureVersion(account, version);
    const write = jest.spyOn(userModel.collection, 'findOneAndUpdate');
    expectInternalError(await get());
    expectInternalError(await patch({ expectedVersion: 0, name: 'Rejected' }));
    expect(write).not.toHaveBeenCalled();
    const update = jest.spyOn(store, 'updateUser');
    const { stats, error } = await importRows([`${account.email},teacher`]);
    expect(stats).toMatchObject({ total: 1, skipped: 0, failed: 1 });
    expect(error.mock.calls).toEqual([
      ['[import-users] line=2 failed code=IMPORT_USERS_OPERATION_FAILED'],
    ]);
    expect(update).not.toHaveBeenCalled();
    await expectUnchanged(before);
  });

  it('reads and accepts unchanged maximum versions but refuses increments before writes or hashes', async () => {
    const account = await accountFixture();
    const { get, patch } = await login(account);
    const expectedVersion = Number.MAX_SAFE_INTEGER;
    const before = await setFixtureVersion(account, expectedVersion);
    const write = jest.spyOn(userModel.collection, 'findOneAndUpdate');
    expectProfile(await get(), before);
    expectProfile(await patch({ expectedVersion }), before);
    expectInternalError(await patch({ expectedVersion, name: 'Overflow' }));
    expect(write).not.toHaveBeenCalled();
    const update = jest.spyOn(store, 'updateUser');
    const row = [`${account.email},teacher`];
    expect((await importRows(row)).stats.skipped).toBe(1);
    const { stats, hash, error } = await importRows(row, {
      resetPassword: true,
    });
    expect(stats).toMatchObject({ total: 1, updated: 0, failed: 1 });
    expect(error.mock.calls).toEqual([
      ['[import-users] line=2 failed code=IMPORT_USERS_OPERATION_FAILED'],
    ]);
    expect(hash).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await expectUnchanged(before);
  });

  async function snapshot(accounts: Account[], newEmail: string) {
    const db = reader();
    const userId = { $in: accounts.map((account) => account._id) };
    const email = {
      $in: [...accounts.map((account) => account.email), newEmail],
    };
    const result: unknown[] = [];
    for (const [name, filter] of [
      [userModel.collection.name, { email }],
      [sessionModel.collection.name, { userId }],
      [resetTokenModel.collection.name, { userId }],
    ] as const) {
      const metadata = await db
        .listCollections({ name }, { nameOnly: false, timeoutMS: 5000 })
        .toArray();
      expect(metadata).toHaveLength(1);
      const indexes = await readMongoIndexes(db, name, 5000);
      const rows = await db
        .collection(name)
        .find(filter, { signal: AbortSignal.timeout(5000) })
        .sort({ _id: 1 })
        .toArray();
      result.push({ metadata, indexes, rows });
    }
    return result;
  }

  it('previews real import rows without hashing, dispatching writes or altering data and metadata', async () => {
    const account = await accountFixture();
    const { patch } = await login(account);
    await patch({ expectedVersion: 0, name: 'Current' }).expect(200);
    await requestReset(account);
    expect(await credentials(account)).toEqual({
      sessions: [0],
      resets: [{ version: 0, used: false }],
    });
    const newEmail = await reserveImportEmail();
    const unchanged = await accountFixture();
    const missing = await accountFixture();
    await setFixtureVersion(missing, undefined);
    const max = await accountFixture();
    await setFixtureVersion(max, Number.MAX_SAFE_INTEGER);
    const accounts = [account, unchanged, missing, max];
    const before = await snapshot(accounts, newEmail);
    const create = jest.spyOn(store, 'createUser');
    const update = jest.spyOn(store, 'updateUser');
    const remove = jest.spyOn(store, 'deleteSessions');
    const invalidate = jest.spyOn(store, 'invalidateResetTokens');
    const preview = await importRows(
      [
        `${newEmail},teacher`,
        `${account.email},student,Next,suspended`,
        `${unchanged.email},teacher`,
        `${missing.email},teacher`,
        `${max.email},teacher,Overflow`,
      ],
      { dryRun: true },
    );
    expect(preview.stats).toEqual({
      total: 5,
      created: 1,
      updated: 1,
      skipped: 1,
      failed: 2,
    });
    expect(preview.error.mock.calls).toEqual([
      ['[import-users] line=5 failed code=IMPORT_USERS_OPERATION_FAILED'],
      ['[import-users] line=6 failed code=IMPORT_USERS_OPERATION_FAILED'],
    ]);
    const reset = await importRows(
      [`${account.email},teacher`, `${max.email},teacher`],
      { dryRun: true, resetPassword: true },
    );
    expect(reset.stats).toMatchObject({ total: 2, updated: 1, failed: 1 });
    expect(reset.error.mock.calls).toEqual([
      ['[import-users] line=3 failed code=IMPORT_USERS_OPERATION_FAILED'],
    ]);
    expect(preview.hash).not.toHaveBeenCalled();
    expect(reset.hash).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    const after = await snapshot(accounts, newEmail);
    expect(isDeepStrictEqual(after, before)).toBe(true);
  });
});

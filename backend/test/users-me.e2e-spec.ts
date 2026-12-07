import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import {
  authTestEnvironment,
  assertAuthTestConnection,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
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
import { Session } from '../src/modules/auth/schemas/session.schema';
import { PasswordResetToken } from '../src/modules/auth/schemas/password-reset-token.schema';
import { CLASSROOM_TASK_TRANSACTION_CONNECTION } from '../src/lib/classroom-task-transaction';
import { prepareAuthSessionIndexes } from './helpers/auth-session-indexes';
import { createMongooseStore } from '../scripts/import-users';

jest.setTimeout(30000);

type MeResponse = {
  id: string;
  email: string;
  roles: string[];
  status: string;
  name?: string;
  studentNo?: string;
  employeeNo?: string;
  createdAt?: string;
};

function expectPublicUser(body: MeResponse): void {
  for (const field of [
    'passwordHash',
    'token',
    'tokenHash',
    'sessionId',
    'credentialVersion',
    'passwordResetRequestedAt',
  ]) {
    expect(Object.hasOwn(body, field)).toBe(false);
  }
}

describe('Users /me profile update (e2e)', () => {
  let app: INestApplication<App>;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let resetTokenModel: Model<PasswordResetToken>;
  let readbackConnection: Connection | undefined;
  let agent: ReturnType<typeof request.agent>;
  let createdUserId = '';

  const userEmail = `users.me.${Date.now()}@example.com`;
  const userPassword = 'TeacherPass123!';

  const login = async () => {
    await agent
      .post('/api/auth/login')
      .send({ email: userEmail, password: userPassword })
      .expect(201);
  };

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
    console.info(
      'Users me verified: default, named transaction and independent eduforge_test connections on loopback rs0 PRIMARY.',
    );

    agent = request.agent(app.getHttpServer());
    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    resetTokenModel = app.get(getModelToken(PasswordResetToken.name));

    const passwordHash = await bcrypt.hash(userPassword, 10);
    const userId = new Types.ObjectId();
    createdUserId = userId.toString();
    await userModel.create({
      _id: userId,
      email: userEmail,
      passwordHash,
      roles: ['teacher'],
      credentialVersion: 0,
      passwordResetRequestedAt: null,
    });

    await login();
  });

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            const ownedIds = createdUserId
              ? [new Types.ObjectId(createdUserId)]
              : [];
            if (!ownedIds.length) return;
            const writer = userModel.db.db;
            const reader = readbackConnection?.db;
            if (!writer || !reader)
              throw new Error('Users me fixture connections required');
            const userIds = { $in: ownedIds };
            await cleanupFixtureRows(
              writer,
              reader,
              {
                sessions: [sessionModel.collection.name, { userId: userIds }],
                resets: [resetTokenModel.collection.name, { userId: userIds }],
                users: [userModel.collection.name, { _id: userIds }],
              },
              'Users me',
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

  it('allows authenticated user to update name', async () => {
    const updated = await agent
      .patch('/api/users/me')
      .send({ name: 'Professor Wang' })
      .expect(200);
    const body = updated.body as MeResponse;
    expectPublicUser(body);

    expect(body.name).toBe('Professor Wang');
    expect(body.email).toBe(userEmail);
  });

  it('allows authenticated user to update studentNo and employeeNo', async () => {
    const patched = await agent
      .patch('/api/users/me')
      .send({
        studentNo: '20260001',
        employeeNo: 'T0001',
      })
      .expect(200);
    const patchBody = patched.body as MeResponse;
    expectPublicUser(patchBody);

    expect(patchBody.studentNo).toBe('20260001');
    expect(patchBody.employeeNo).toBe('T0001');

    const fetched = await agent.get('/api/users/me').expect(200);
    const getBody = fetched.body as MeResponse;
    expectPublicUser(getBody);
    expect(getBody).toEqual(patchBody);
  });

  it('does not allow updating email, roles, or status via PATCH /api/users/me', async () => {
    const before = await agent.get('/api/users/me').expect(200);
    const beforeBody = before.body as MeResponse;
    expectPublicUser(beforeBody);

    await agent
      .patch('/api/users/me')
      .send({
        email: 'hacker@example.com',
        roles: ['admin'],
        status: 'suspended',
      })
      .expect(400);

    const after = await agent.get('/api/users/me').expect(200);
    const afterBody = after.body as MeResponse;
    expectPublicUser(afterBody);

    expect(afterBody.email).toBe(beforeBody.email);
    expect(afterBody.roles).toEqual(beforeBody.roles);
    expect(afterBody.status).toBe(beforeBody.status);
  });

  it.each([
    { field: 'credentialVersion', value: 99 },
    { field: 'passwordResetRequestedAt', value: new Date(0).toISOString() },
    { field: 'sessionId', value: new Types.ObjectId().toString() },
    { field: 'tokenHash', value: 'client-controlled' },
    { field: 'passwordHash', value: 'client-controlled' },
  ])(
    'rejects internal field $field in profile updates',
    async ({ field, value }) => {
      const collection = readbackConnection?.db?.collection(
        userModel.collection.name,
      );
      if (!collection)
        throw new Error('Users me independent readback required');
      const readCredentials = () =>
        collection.findOne(
          { _id: new Types.ObjectId(createdUserId) },
          {
            projection: {
              _id: 0,
              credentialVersion: 1,
              passwordResetRequestedAt: 1,
              sessionId: 1,
              tokenHash: 1,
              passwordHash: 1,
            },
            maxTimeMS: 5000,
          },
        );
      const before = await agent.get('/api/users/me').expect(200);
      const beforeBody = before.body as MeResponse;
      expectPublicUser(beforeBody);
      const beforeCredentials = await readCredentials();
      expect(beforeCredentials).toMatchObject({
        credentialVersion: 0,
        passwordResetRequestedAt: null,
        passwordHash: expect.any(String) as unknown,
      });

      await agent
        .patch('/api/users/me')
        .send({ [field]: value })
        .expect(400);

      const after = await agent.get('/api/users/me').expect(200);
      const afterBody = after.body as MeResponse;
      expectPublicUser(afterBody);
      expect(afterBody).toEqual(beforeBody);
      await expect(readCredentials()).resolves.toEqual(beforeCredentials);
    },
  );

  it('handles empty patch payload without corrupting data', async () => {
    const collection = readbackConnection?.db?.collection(
      userModel.collection.name,
    );
    if (!collection) throw new Error('Users me independent readback required');
    const readProfile = () =>
      collection.findOne(
        { _id: new Types.ObjectId(createdUserId) },
        { projection: { passwordHash: 0 }, maxTimeMS: 5000 },
      );
    const beforeStored = await readProfile();
    expect(beforeStored).toMatchObject({ email: userEmail });
    const before = await agent.get('/api/users/me').expect(200);
    const beforeBody = before.body as MeResponse;
    expectPublicUser(beforeBody);

    const patched = await agent.patch('/api/users/me').send({}).expect(200);
    const patchBody = patched.body as MeResponse;
    expectPublicUser(patchBody);

    expect(patchBody).toEqual(beforeBody);
    await expect(readProfile()).resolves.toEqual(beforeStored);
  });

  it('updates only profile fields and returns a role changed by the import store after Guard', async () => {
    if (!readbackConnection?.db)
      throw new Error('Users me independent readback required');
    const collection = userModel.collection;
    const independent = readbackConnection.db.collection<
      Pick<User, 'email' | 'roles' | 'status' | 'credentialVersion'> & {
        name?: string;
        studentNo?: string;
        employeeNo?: string;
        createdAt: Date;
        updatedAt: Date;
      }
    >(collection.name);
    const store = createMongooseStore(readbackConnection);
    const scope = { _id: new Types.ObjectId(createdUserId) };
    const profile = () =>
      independent.findOne(scope, {
        projection: {
          email: 1,
          roles: 1,
          status: 1,
          credentialVersion: 1,
          name: 1,
          studentNo: 1,
          employeeNo: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        maxTimeMS: 5000,
      });
    const before = await profile();
    expect(before?.roles).toEqual(['teacher']);
    const actual = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const update = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        const result = await store.updateUser(
          scope._id,
          { roles: ['student'] },
          { expectedCredentialVersion: 0, rotateCredentials: false },
        );
        expect(result).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
        return actual(...args);
      });

    try {
      const response = await agent
        .patch('/api/users/me')
        .send({ name: '  $roles  ', employeeNo: 'T0002' })
        .expect(200);
      expect(update).toHaveBeenCalledTimes(1);
      const saved = {
        roles: ['student'],
        name: '$roles',
        employeeNo: 'T0002',
      };
      const body = response.body as MeResponse;
      expectPublicUser(body);
      expect(body).toMatchObject({
        id: createdUserId,
        email: userEmail,
        ...saved,
      });
      const stored = await profile();
      expect(stored?.updatedAt).toBeInstanceOf(Date);
      expect(stored).toEqual({
        ...before,
        ...saved,
        updatedAt: stored?.updatedAt,
      });
    } finally {
      update.mockRestore();
    }
  });
});

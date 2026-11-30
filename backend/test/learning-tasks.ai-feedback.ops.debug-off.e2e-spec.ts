import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { type Connection, Model, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { User } from '../src/modules/users/schemas/user.schema';
import { Session } from '../src/modules/auth/schemas/session.schema';

jest.setTimeout(30000);

describe('LearningTasks AI Feedback Ops (e2e) - debug gate OFF', () => {
  let app: INestApplication<App>;
  let independentConnection: Connection;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let adminAgent: ReturnType<typeof request.agent>;

  let teacherId = '';
  let adminId = '';

  const teacherEmail = `teacher.debugoff.${Date.now()}@example.com`;
  const adminEmail = `admin.debugoff.${Date.now()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const adminPassword = 'AdminPass123!';

  const login = async (
    agent: ReturnType<typeof request.agent>,
    email: string,
    password: string,
  ) => {
    await agent
      .post('/api/auth/login')
      .send({ email, password })
      .expect((res) => {
        if (![200, 201].includes(res.status)) {
          throw new Error(
            `Unexpected login status ${res.status}, body=${JSON.stringify(res.body)}`,
          );
        }
      });
  };

  beforeAll(async () => {
    process.env.AI_FEEDBACK_WORKER_ENABLED = 'false';
    process.env.AI_FEEDBACK_DEBUG_ENABLED = 'false';

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.use(cookieParser());
    independentConnection = await openAuthTestConnection();
    await assertReportSnapshotE2eConnections(app, independentConnection);
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    adminAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));

    const [teacherHash, adminHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(adminPassword, 10),
    ]);

    const teacherObjectId = new Types.ObjectId();
    const adminObjectId = new Types.ObjectId();
    teacherId = teacherObjectId.toString();
    adminId = adminObjectId.toString();

    await userModel.create({
      _id: teacherObjectId,
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: adminObjectId,
      email: adminEmail,
      passwordHash: adminHash,
      roles: ['admin'],
    });

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(adminAgent, adminEmail, adminPassword);
  });

  afterAll(async () => {
    try {
      await runFixtureSteps(
        {
          cleanup: async () => {
            if (!(teacherId || adminId)) return;
            const writer = userModel.db.db;
            const reader = independentConnection?.db;
            if (!writer || !reader)
              throw new Error('AI feedback scoped cleanup databases required');
            const accounts = {
              $in: [teacherId, adminId]
                .filter(Boolean)
                .map((id) => new Types.ObjectId(id)),
            };
            await cleanupFixtureRows(
              writer,
              reader,
              {
                sessions: [sessionModel.collection.name, { userId: accounts }],
                resets: ['passwordresettokens', { userId: accounts }],
                users: [userModel.collection.name, { _id: accounts }],
              },
              'AI feedback debug off',
            );
          },
          closeApp: () => app?.close(),
          closeIndependent: () => independentConnection?.close(),
        },
        'serial',
      );
    } finally {
      authTestEnvironment.restore();
    }
  });

  it('returns 404 for teacher and admin on debug ops routes', async () => {
    await teacherAgent.get('/api/learning-tasks/ai-feedback/jobs').expect(404);
    await teacherAgent
      .post('/api/learning-tasks/ai-feedback/jobs/process-once')
      .send({})
      .expect(404);
    await adminAgent.get('/api/learning-tasks/ai-feedback/jobs').expect(404);
    await adminAgent
      .post('/api/learning-tasks/ai-feedback/jobs/process-once')
      .send({})
      .expect(404);
  });
});

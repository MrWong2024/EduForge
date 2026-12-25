import {
  authTestEnvironment,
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
import { Course } from '../src/modules/courses/schemas/course.schema';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { Enrollment } from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';

import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
import { runFixtureSteps } from './helpers/run-fixture-steps';

jest.setTimeout(30000);

type CreatedCourseResponse = {
  id: string;
};

type CreatedClassroomResponse = {
  id: string;
  joinCode: string;
  version: number;
};

type ClassroomStudentItem = {
  id: string;
  email: string;
  roles: string[];
  status: string;
  name: string | null;
  studentNo: string | null;
  employeeNo: string | null;
  joinedAt: string;
  enrollmentVersion: number;
};

type ListClassroomStudentsResponse = {
  items: ClassroomStudentItem[];
  total: number;
  page: number;
  limit: number;
};

describe('Classroom Students List (e2e)', () => {
  let app: INestApplication<App>;
  let connection: Connection | undefined;
  let independent: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let enrollmentModel: Model<Enrollment>;

  let ownerTeacherAgent: ReturnType<typeof request.agent>;
  let otherTeacherAgent: ReturnType<typeof request.agent>;
  let studentAAgent: ReturnType<typeof request.agent>;
  let studentBAgent: ReturnType<typeof request.agent>;
  let removedStudentAgent: ReturnType<typeof request.agent>;

  let classroomId = '';
  let joinCode = '';
  let originalRemovedVersion: number;
  let courseId = '';
  let studentAId = '';
  let studentBId = '';
  let removedStudentId = '';
  let legacyPollutedStudentId = '';
  const createdUserIds: string[] = [];

  const ownerTeacherEmail = `owner.teacher.students.${Date.now()}@example.com`;
  const otherTeacherEmail = `other.teacher.students.${Date.now()}@example.com`;
  const studentAEmail = `studentA.students.${Date.now()}@example.com`;
  const studentBEmail = `studentB.students.${Date.now()}@example.com`;
  const removedStudentEmail = `removed.students.${Date.now()}@example.com`;
  const pollutedStudentEmail = `polluted.students.${Date.now()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';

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

  function readMembers(id: string) {
    const db = independent?.db;
    if (!db) throw new Error('Classroom students readback DB missing');
    return db
      .collection<{
        userId: Types.ObjectId;
        classroomId: Types.ObjectId;
        status: string;
        __v: number;
        joinedAt: Date;
      }>(enrollmentModel.collection.name)
      .find({ classroomId: new Types.ObjectId(id) }, { timeoutMS: 5000 })
      .sort({ joinedAt: -1, _id: -1 })
      .toArray();
  }
  function readParent(id: string) {
    const db = independent?.db;
    if (!db) throw new Error('Classroom students readback DB missing');
    return db
      .collection(classroomModel.collection.name)
      .findOne({ _id: new Types.ObjectId(id) }, { timeoutMS: 5000 });
  }

  const listStudents = async (
    agent: ReturnType<typeof request.agent>,
    page: number,
    limit: number,
    includeRemoved?: '0' | '1' | 'true' | 'false',
  ) => {
    const query: Record<string, string | number> = { page, limit };
    if (includeRemoved !== undefined) {
      query.includeRemoved = includeRemoved;
    }
    const response = await agent
      .get(`/api/classrooms/${classroomId}/students`)
      .query(query)
      .expect(200);
    return response.body as ListClassroomStudentsResponse;
  };

  beforeAll(async () => {
    connection = await openAuthTestConnection({ budgetModelReads: true });
    independent = await openAuthTestConnection();
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await assertReportSnapshotE2eConnections(app, independent);
    await app.init();

    ownerTeacherAgent = request.agent(app.getHttpServer());
    otherTeacherAgent = request.agent(app.getHttpServer());
    studentAAgent = request.agent(app.getHttpServer());
    studentBAgent = request.agent(app.getHttpServer());
    removedStudentAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    enrollmentModel = app.get(getModelToken(Enrollment.name));

    const [
      ownerTeacherHash,
      otherTeacherHash,
      studentAHash,
      studentBHash,
      removedStudentHash,
      pollutedStudentHash,
    ] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    const ownerTeacherObjectId = new Types.ObjectId();
    const otherTeacherObjectId = new Types.ObjectId();
    const studentAObjectId = new Types.ObjectId();
    const studentBObjectId = new Types.ObjectId();
    const removedStudentObjectId = new Types.ObjectId();
    const pollutedStudentObjectId = new Types.ObjectId();
    studentAId = studentAObjectId.toString();
    studentBId = studentBObjectId.toString();
    removedStudentId = removedStudentObjectId.toString();
    legacyPollutedStudentId = pollutedStudentObjectId.toString();
    createdUserIds.push(
      ownerTeacherObjectId.toString(),
      otherTeacherObjectId.toString(),
      studentAId,
      studentBId,
      removedStudentId,
      legacyPollutedStudentId,
    );

    await userModel.create({
      _id: ownerTeacherObjectId,
      email: ownerTeacherEmail,
      passwordHash: ownerTeacherHash,
      roles: ['teacher'],
      name: 'Owner Teacher',
    });
    await userModel.create({
      _id: otherTeacherObjectId,
      email: otherTeacherEmail,
      passwordHash: otherTeacherHash,
      roles: ['teacher'],
      name: 'Other Teacher',
    });
    await userModel.create({
      _id: studentAObjectId,
      email: studentAEmail,
      passwordHash: studentAHash,
      roles: ['student'],
      name: 'Student A',
      studentNo: 'S0001',
      employeeNo: 'NA-A',
    });
    await userModel.create({
      _id: studentBObjectId,
      email: studentBEmail,
      passwordHash: studentBHash,
      roles: ['student'],
      name: 'Student B',
      studentNo: 'S0002',
      employeeNo: 'NA-B',
    });
    await userModel.create({
      _id: removedStudentObjectId,
      email: removedStudentEmail,
      passwordHash: removedStudentHash,
      roles: ['student'],
      name: 'Removed Student',
      studentNo: 'S0003',
      employeeNo: 'NA-C',
    });
    await userModel.create({
      _id: pollutedStudentObjectId,
      email: pollutedStudentEmail,
      passwordHash: pollutedStudentHash,
      roles: ['student'],
      name: 'Legacy Only',
      studentNo: 'S9999',
      employeeNo: 'NA-Z',
    });

    await login(ownerTeacherAgent, ownerTeacherEmail, teacherPassword);
    await login(otherTeacherAgent, otherTeacherEmail, teacherPassword);
    await login(studentAAgent, studentAEmail, studentPassword);
    await login(studentBAgent, studentBEmail, studentPassword);
    await login(removedStudentAgent, removedStudentEmail, studentPassword);

    const createdCourse = await ownerTeacherAgent
      .post('/api/courses')
      .send({
        code: `CLSSTU${Date.now()}`,
        name: 'Classroom Students Course',
        term: '2026-Spring',
      })
      .expect(201);
    courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createdClassroom = await ownerTeacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: 'Classroom Students',
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    classroomId = classroomBody.id;
    joinCode = classroomBody.joinCode;
    expect(classroomBody).not.toHaveProperty('enrollment');

    await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);
    await studentBAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomBody.joinCode })
      .expect(201);
    const third = await removedStudentAgent
      .post('/api/classrooms/join')
      .send({ joinCode })
      .expect(201);
    originalRemovedVersion = (third.body as { enrollment: { version: number } })
      .enrollment.version;
    expect(originalRemovedVersion).toBe(0);
  });

  afterAll(async () => {
    await runFixtureSteps(
      {
        'delete owned fixtures': async () => {
          if (!createdUserIds.length) return;
          const writer = userModel.db.db;
          const reader = independent?.db;
          if (!writer || !reader)
            throw new Error('Classroom students cleanup DB missing');
          const ownedUsers = {
            $in: createdUserIds.map((id) => new Types.ObjectId(id)),
          };
          const teacherId = ownedUsers.$in[0];
          await cleanupFixtureRows(
            writer,
            reader,
            {
              enrollments: [
                enrollmentModel.collection.name,
                { userId: ownedUsers },
              ],
              classrooms: [classroomModel.collection.name, { teacherId }],
              courses: [courseModel.collection.name, { createdBy: teacherId }],
              sessions: [sessionModel.collection.name, { userId: ownedUsers }],
              users: [userModel.collection.name, { _id: ownedUsers }],
            },
            'Classroom students',
          );
        },
        'close app': () => app?.close(),
        'close default connection': () => connection?.close(),
        'close independent connection': () => independent?.close(),
        'restore test environment': () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('owner teacher can list students with page/limit and response has no sensitive fields', async () => {
    const page1 = await listStudents(ownerTeacherAgent, 1, 2);
    expect(page1.total).toBe(3);
    expect(page1.page).toBe(1);
    expect(page1.limit).toBe(2);
    expect(page1.items.length).toBe(2);

    const page2 = await listStudents(ownerTeacherAgent, 2, 2);
    expect(page2.total).toBe(3);
    expect(page2.page).toBe(2);
    expect(page2.limit).toBe(2);
    expect(page2.items.length).toBe(1);

    const allItems = [...page1.items, ...page2.items];
    const allIds = allItems.map((item) => item.id);
    expect(new Set(allIds)).toEqual(
      new Set([studentAId, studentBId, removedStudentId]),
    );

    const stored = await readMembers(classroomId);
    expect(allIds).toEqual(stored.map((row) => row.userId.toHexString()));
    for (const item of allItems) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'id',
          'email',
          'roles',
          'status',
          'name',
          'studentNo',
          'employeeNo',
          'joinedAt',
          'enrollmentVersion',
        ].sort(),
      );
      expect(item.status).toBe('ACTIVE');
      expect(item.enrollmentVersion).toBe(0);
      expect(item).toHaveProperty('id');
      expect(item).toHaveProperty('email');
      expect(item.roles).toEqual(['student']);
      expect(item).toHaveProperty('status');
      expect(item).toHaveProperty('name');
      expect(item).toHaveProperty('studentNo');
      expect(item).toHaveProperty('employeeNo');
      expect(item).toHaveProperty('joinedAt');
      expect(item).not.toHaveProperty('passwordHash');
    }
  });

  it('includeRemoved query contract works and legacy classroom.studentIds pollution does not affect result', async () => {
    const before = await readMembers(classroomId);
    const removed = await ownerTeacherAgent
      .post(
        `/api/classrooms/${classroomId}/students/${removedStudentId}/remove`,
      )
      .send({ expectedVersion: originalRemovedVersion })
      .expect(201);
    expect(removed.body).toMatchObject({
      version: 0,
      enrollment: { userId: removedStudentId, status: 'REMOVED', version: 1 },
    });
    const after = await readMembers(classroomId);
    const unaffected = (row: { userId: Types.ObjectId }) =>
      !row.userId.equals(removedStudentId);
    expect(after.filter(unaffected)).toEqual(before.filter(unaffected));
    expect(
      after.find((row) => row.userId.equals(removedStudentId)),
    ).toMatchObject({ status: 'REMOVED', __v: 1 });

    await classroomModel.collection.updateOne(
      { _id: new Types.ObjectId(classroomId) },
      {
        $addToSet: {
          studentIds: {
            $each: [
              new Types.ObjectId(removedStudentId),
              new Types.ObjectId(legacyPollutedStudentId),
            ],
          },
        },
      },
    );
    const pollutedClassroom = await classroomModel.collection.findOne({
      _id: new Types.ObjectId(classroomId),
    });
    expect(pollutedClassroom).toMatchObject({
      _id: new Types.ObjectId(classroomId),
      studentIds: [
        new Types.ObjectId(removedStudentId),
        new Types.ObjectId(legacyPollutedStudentId),
      ],
    });

    const defaultList = await listStudents(ownerTeacherAgent, 1, 20);
    const includeRemovedFalseList = await listStudents(
      ownerTeacherAgent,
      1,
      20,
      '0',
    );
    const includeRemovedTrueList = await listStudents(
      ownerTeacherAgent,
      1,
      20,
      '1',
    );
    const includeRemovedLiteralFalseList = await listStudents(
      ownerTeacherAgent,
      1,
      20,
      'false',
    );
    const includeRemovedLiteralTrueList = await listStudents(
      ownerTeacherAgent,
      1,
      20,
      'true',
    );

    const defaultIds = defaultList.items.map((item) => item.id);
    const includeRemovedFalseIds = includeRemovedFalseList.items.map(
      (item) => item.id,
    );
    const includeRemovedTrueIds = includeRemovedTrueList.items.map(
      (item) => item.id,
    );
    const includeRemovedLiteralFalseIds =
      includeRemovedLiteralFalseList.items.map((item) => item.id);
    const includeRemovedLiteralTrueIds =
      includeRemovedLiteralTrueList.items.map((item) => item.id);

    expect(defaultList.total).toBe(2);
    expect(defaultIds).toEqual(
      expect.arrayContaining([studentAId, studentBId]),
    );
    expect(defaultIds).not.toContain(removedStudentId);
    expect(defaultIds).not.toContain(legacyPollutedStudentId);

    expect(includeRemovedFalseList.total).toBe(2);
    expect(includeRemovedFalseIds).toEqual(
      expect.arrayContaining([studentAId, studentBId]),
    );
    expect(includeRemovedFalseIds).not.toContain(removedStudentId);
    expect(includeRemovedFalseIds).not.toContain(legacyPollutedStudentId);

    expect(includeRemovedTrueList.total).toBe(3);
    expect(includeRemovedTrueIds).toEqual(
      expect.arrayContaining([studentAId, studentBId, removedStudentId]),
    );
    expect(includeRemovedTrueIds).not.toContain(legacyPollutedStudentId);
    expect(
      includeRemovedTrueList.items.find((item) => item.id === removedStudentId)
        ?.status,
    ).toBe('REMOVED');

    expect(includeRemovedLiteralFalseList.total).toBe(2);
    expect(includeRemovedLiteralFalseIds).not.toContain(removedStudentId);

    expect(includeRemovedLiteralTrueList.total).toBe(3);
    expect(includeRemovedLiteralTrueIds).toContain(removedStudentId);
    for (const list of [
      includeRemovedTrueList,
      includeRemovedLiteralTrueList,
    ]) {
      expect(
        list.items.map(({ id, status, enrollmentVersion, joinedAt }) => ({
          id,
          status,
          enrollmentVersion,
          joinedAt,
        })),
      ).toEqual(
        after.map((row) => ({
          id: row.userId.toHexString(),
          status: row.status,
          enrollmentVersion: row.__v,
          joinedAt: row.joinedAt.toISOString(),
        })),
      );
    }
  });

  it('rejects malformed confirmation and removal bodies before coordinating or changing membership', async () => {
    const before = await readMembers(classroomId);
    const parent = await readParent(classroomId);
    const roster = await listStudents(ownerTeacherAgent, 1, 20);
    const start = roster.items.find((item) => item.id === studentAId);
    if (!start) throw new Error('Expected active member');
    const expectedVersion = start.enrollmentVersion;
    const join = (body: object) =>
      studentAAgent
        .post('/api/classrooms/join')
        .timeout(5000)
        .send({ joinCode, ...body });
    const remove = (body: object) =>
      ownerTeacherAgent
        .post(`/api/classrooms/${classroomId}/students/${studentAId}/remove`)
        .timeout(5000)
        .send(body);
    for (const body of [
      { classroomId },
      { expectedVersion },
      { classroomId: null },
      { expectedVersion: null },
      { classroomId: null, expectedVersion },
      { classroomId: 'not-an-id', expectedVersion },
    ]) {
      await join(body).expect(400);
    }
    await remove({}).expect(400);
    await remove({}).query({ expectedVersion }).expect(400);
    for (const value of [
      null,
      '0',
      false,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      [],
      {},
    ]) {
      for (const result of [
        await join({ classroomId, expectedVersion: value }).expect(400),
        await remove({ expectedVersion: value }).expect(400),
      ]) {
        expect(result.body).toMatchObject({
          message: 'expectedVersion must be a non-negative safe integer',
        });
      }
    }
    for (const key of [
      '__v',
      'version',
      'enrollmentVersion',
      'userId',
      'role',
      'status',
      'removedAt',
    ]) {
      const extra = { [key]: studentBId };
      for (const result of [
        await join(extra).expect(400),
        await join({ classroomId, expectedVersion, ...extra }).expect(400),
        await remove({ expectedVersion, ...extra }).expect(400),
      ]) {
        expect(result.body).toMatchObject({
          message: `property ${key} should not exist`,
        });
      }
    }
    const future = { expectedVersion: expectedVersion + 1 };
    for (const result of [
      await join({ classroomId, ...future }).expect(409),
      await remove(future).expect(409),
    ]) {
      expect(result.body).toMatchObject({ code: 'RECORD_VERSION_CONFLICT' });
      expect(result.body).not.toHaveProperty('enrollmentVersion');
      expect(result.body).not.toHaveProperty('classroomId');
    }
    expect(await readMembers(classroomId)).toEqual(before);
    expect(await readParent(classroomId)).toEqual(parent);
  });

  it('preserves role, page identity, ownership and student scope before disclosing a relationship', async () => {
    const anonymous = request.agent(app.getHttpServer());
    const roster = await listStudents(ownerTeacherAgent, 1, 20);
    const member = roster.items.find((item) => item.id === studentAId);
    if (!member) throw new Error('Expected active member');
    const expectedVersion = member.enrollmentVersion;
    const before = await readMembers(classroomId);
    const parent = await readParent(classroomId);
    const join = (agent: ReturnType<typeof request.agent>) =>
      agent.post('/api/classrooms/join').timeout(5000).send({ joinCode });
    const remove = (agent: ReturnType<typeof request.agent>) =>
      agent
        .post(`/api/classrooms/${classroomId}/students/${studentAId}/remove`)
        .timeout(5000)
        .send({ expectedVersion });
    await join(anonymous).expect(401);
    await remove(anonymous).expect(401);
    for (const send of [
      () => join(studentAAgent),
      () => remove(ownerTeacherAgent),
    ]) {
      const mismatch = await send()
        .set('X-Expected-User-Id', studentBId)
        .expect(409);
      expect(mismatch.body).toMatchObject({ code: 'PAGE_ACCOUNT_MISMATCH' });
      expect(mismatch.body).not.toHaveProperty('classroomId');
      expect(mismatch.body).not.toHaveProperty('enrollmentVersion');
    }
    await join(ownerTeacherAgent).expect(403);
    await remove(studentAAgent).expect(403);
    const hidden = await remove(otherTeacherAgent).expect(404);
    expect(hidden.body).toMatchObject({ message: 'Classroom not found' });
    expect(await readMembers(classroomId)).toEqual(before);
    expect(await readParent(classroomId)).toEqual(parent);
  });

  it('binds confirmations to the original class and membership and still allows archived removal', async () => {
    const created = await ownerTeacherAgent
      .post('/api/classrooms')
      .timeout(5000)
      .send({ courseId, name: 'Membership confirmation target' })
      .expect(201);
    const other = created.body as CreatedClassroomResponse;
    const owner = await listStudents(ownerTeacherAgent, 1, 20);
    const member = owner.items.find((item) => item.id === studentAId);
    if (!member) throw new Error('Expected active member');
    const expectedVersion = member.enrollmentVersion;
    const before = await readParent(other.id);
    const original = await readParent(classroomId);
    const confirm = (id: string, code: string, version: number) =>
      studentAAgent
        .post('/api/classrooms/join')
        .timeout(5000)
        .send({ classroomId: id, joinCode: code, expectedVersion: version });
    for (const id of [other.id, new Types.ObjectId().toHexString()]) {
      const mismatch = await confirm(id, joinCode, expectedVersion).expect(404);
      expect(mismatch.body).toMatchObject({ message: 'Classroom not found' });
    }
    const missing = await confirm(
      other.id,
      other.joinCode,
      expectedVersion,
    ).expect(404);
    expect(missing.body).toMatchObject({ message: 'Enrollment not found' });
    expect(await readMembers(other.id)).toEqual([]);
    expect(await readParent(other.id)).toEqual(before);
    expect(await readParent(classroomId)).toEqual(original);

    const joined = await studentAAgent
      .post('/api/classrooms/join')
      .timeout(5000)
      .send({ joinCode: other.joinCode })
      .expect(201);
    const initial = (joined.body as { enrollment: { version: number } })
      .enrollment.version;
    const archived = await ownerTeacherAgent
      .post(`/api/classrooms/${other.id}/archive`)
      .timeout(5000)
      .send({ expectedVersion: other.version })
      .expect(201);
    expect(archived.body).not.toHaveProperty('enrollment');
    const parent = await readParent(other.id);
    const removed = await ownerTeacherAgent
      .post(`/api/classrooms/${other.id}/students/${studentAId}/remove`)
      .timeout(5000)
      .send({ expectedVersion: initial })
      .expect(201);
    expect(removed.body).toMatchObject({
      id: other.id,
      version: 1,
      enrollment: { userId: studentAId, status: 'REMOVED', version: 1 },
    });
    const version = (removed.body as { enrollment: { version: number } })
      .enrollment.version;
    const rejected = await confirm(other.id, other.joinCode, version).expect(
      400,
    );
    expect(rejected.body).toMatchObject({ message: 'Classroom is archived' });
    expect(await readMembers(other.id)).toMatchObject([
      { status: 'REMOVED', __v: 1 },
    ]);
    expect(await readParent(other.id)).toEqual(parent);
  });

  it('non-owner teacher cannot access list and gets 404', async () => {
    await otherTeacherAgent
      .get(`/api/classrooms/${classroomId}/students`)
      .query({ page: 1, limit: 20 })
      .expect(404);
  });

  it('non-teacher cannot access list and gets 403', async () => {
    await studentAAgent
      .get(`/api/classrooms/${classroomId}/students`)
      .query({ page: 1, limit: 20 })
      .expect(403);
  });
});

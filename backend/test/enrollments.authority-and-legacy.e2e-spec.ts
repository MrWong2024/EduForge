import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Connection, Model, STATES, Types } from 'mongoose';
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

type WeeklyReportResponse = {
  progress: {
    studentsCount: number;
    submissionRate: number;
  };
};

type MineDashboardResponse = {
  items: Array<{
    classroom: {
      id: string;
    };
  }>;
};

type CourseOverviewResponse = {
  total: number;
  items: Array<{
    classroomId: string;
    studentsCount: number;
    submissionRate: number;
  }>;
};

describe('Enrollments Authority And Legacy Compatibility (e2e)', () => {
  let app: INestApplication<App>;
  let connection: Connection | undefined;
  let fixtureWritesAllowed = false;
  let readbackConnection: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let enrollmentModel: Model<Enrollment>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAgent: ReturnType<typeof request.agent>;
  let legacyStudentAgent: ReturnType<typeof request.agent>;

  const createdCourseIds: string[] = [];
  const createdClassroomIds: string[] = [];

  let teacherId = '';
  let studentId = '';
  let legacyStudentId = '';

  const teacherEmail = `teacher.enrollment.af.${Date.now()}@example.com`;
  const studentEmail = `student.enrollment.af.${Date.now()}@example.com`;
  const legacyStudentEmail = `student.legacy.af.${Date.now()}@example.com`;
  const teacherPassword = 'TeacherPass123!';
  const studentPassword = 'StudentPass123!';
  const legacyStudentPassword = 'StudentPass123!';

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

  const createCourseAndClassroom = async (suffix: string) => {
    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `ENR${suffix}${Date.now()}`,
        name: `Enrollments ${suffix}`,
        term: '2026-Spring',
      })
      .expect(201);
    const courseId = (createdCourse.body as CreatedCourseResponse).id;
    createdCourseIds.push(courseId);

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: `Classroom-${suffix}`,
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    createdClassroomIds.push(classroomBody.id);
    expect(classroomBody).not.toHaveProperty('studentIds');
    expect(classroomBody).not.toHaveProperty('enrollment');
    expect(classroomBody).toMatchObject({
      courseId,
      version: 0,
      course: {
        id: courseId,
        name: `Enrollments ${suffix}`,
        term: '2026-Spring',
      },
    });
    expect(classroomBody).not.toHaveProperty('course.version');

    return {
      courseId,
      classroomId: classroomBody.id,
      joinCode: classroomBody.joinCode,
    };
  };

  beforeAll(async () => {
    connection = await openAuthTestConnection({ budgetModelReads: true });
    readbackConnection = await openAuthTestConnection();
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await assertReportSnapshotE2eConnections(app, readbackConnection);
    fixtureWritesAllowed = true;
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    studentAgent = request.agent(app.getHttpServer());
    legacyStudentAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    enrollmentModel = app.get(getModelToken(Enrollment.name));

    const [teacherHash, studentHash, legacyStudentHash] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(legacyStudentPassword, 10),
    ]);

    const teacherObjectId = new Types.ObjectId();
    const studentObjectId = new Types.ObjectId();
    const legacyStudentObjectId = new Types.ObjectId();
    teacherId = teacherObjectId.toString();
    studentId = studentObjectId.toString();
    legacyStudentId = legacyStudentObjectId.toString();

    await userModel.create({
      _id: teacherObjectId,
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: studentObjectId,
      email: studentEmail,
      passwordHash: studentHash,
      roles: ['student'],
    });
    await userModel.create({
      _id: legacyStudentObjectId,
      email: legacyStudentEmail,
      passwordHash: legacyStudentHash,
      roles: ['student'],
    });

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAgent, studentEmail, studentPassword);
    await login(legacyStudentAgent, legacyStudentEmail, legacyStudentPassword);
  });

  afterAll(async () => {
    await runFixtureSteps(
      {
        'delete and verify owned fixtures': async () => {
          if (!fixtureWritesAllowed || !teacherId) return;
          const teacherObjectId = new Types.ObjectId(teacherId);
          const ownedClassrooms = {
            $in: createdClassroomIds.map((id) => new Types.ObjectId(id)),
          };
          const ownedCourses = {
            $in: createdCourseIds.map((id) => new Types.ObjectId(id)),
          };
          const ownedUsers = {
            $in: [teacherId, studentId, legacyStudentId]
              .filter(Boolean)
              .map((id) => new Types.ObjectId(id)),
          };
          const cleanup: Record<string, () => Promise<unknown>> = {};
          if (createdClassroomIds.length > 0) {
            cleanup.enrollments = () =>
              enrollmentModel
                .deleteMany({ classroomId: ownedClassrooms })
                .exec();
          }
          // These parents also include any creates whose receipts were lost.
          cleanup.classrooms = () =>
            classroomModel.deleteMany({ teacherId: teacherObjectId }).exec();
          cleanup.courses = () =>
            courseModel.deleteMany({ createdBy: teacherObjectId }).exec();
          if (ownedUsers.$in.length > 0) {
            cleanup.sessions = () =>
              sessionModel.deleteMany({ userId: ownedUsers }).exec();
            cleanup.users = () =>
              userModel.deleteMany({ _id: ownedUsers }).exec();
          }
          await runFixtureSteps(cleanup, 'serial');

          const readback = readbackConnection?.db;
          if (!readback || ownedUsers.$in.length === 0) return;
          const scopes = {
            enrollments: {
              $or: [{ classroomId: ownedClassrooms }, { userId: ownedUsers }],
            },
            classrooms: {
              $or: [{ _id: ownedClassrooms }, { teacherId: teacherObjectId }],
            },
            courses: {
              $or: [{ _id: ownedCourses }, { createdBy: teacherObjectId }],
            },
            sessions: { userId: ownedUsers },
            passwordresettokens: { userId: ownedUsers },
            users: { _id: ownedUsers },
          };
          const remaining: Record<string, number> = {};
          await runFixtureSteps(
            Object.fromEntries(
              Object.entries(scopes).map(([name, filter]) => [
                name,
                async () => {
                  remaining[name] = await readback
                    .collection(name)
                    .countDocuments(filter, {
                      maxTimeMS: 5000,
                      signal: AbortSignal.timeout(5000),
                      readPreference: 'primary',
                    });
                },
              ]),
            ),
            'parallel',
          );
          console.info(
            JSON.stringify({
              stage: 'enrollment-authority-cleanup',
              remaining,
            }),
          );
          for (const count of Object.values(remaining)) expect(count).toBe(0);
        },
        'close app': () => app?.close(),
        'close default connection': async () => {
          if (!connection) return;
          if (connection.readyState !== STATES.disconnected)
            await connection.close();
          expect(connection.readyState).toBe(STATES.disconnected);
        },
        'close readback connection': async () => {
          if (!readbackConnection) return;
          await readbackConnection.close();
          expect(readbackConnection.readyState).toBe(STATES.disconnected);
        },
        'restore test environment': () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('A/B: enrollment authority for join/remove with weekly-report counts', async () => {
    const { courseId, classroomId, joinCode } =
      await createCourseAndClassroom('AB');
    const classroomObjectId = new Types.ObjectId(classroomId);
    const studentObjectId = new Types.ObjectId(studentId);
    const expectedClassroom = {
      id: classroomId,
      courseId,
      course: {
        id: courseId,
        name: 'Enrollments AB',
        term: '2026-Spring',
      },
    };
    const reader = readbackConnection?.db;
    if (!reader) throw new Error('Enrollment authority readback DB missing');
    const readClassroom = () =>
      reader
        .collection(classroomModel.collection.name)
        .findOne({ _id: classroomObjectId }, { timeoutMS: 5000 });
    const createdDocument = await readClassroom();
    expect(createdDocument).toMatchObject({ _id: classroomObjectId, __v: 0 });
    expect(createdDocument).not.toHaveProperty('studentIds');

    const detail = await teacherAgent
      .get(`/api/classrooms/${classroomId}`)
      .expect(200);
    expect(detail.body).toMatchObject(expectedClassroom);
    expect(detail.body).not.toHaveProperty('studentIds');
    expect(detail.body).not.toHaveProperty('enrollment');
    const expectedVersion = (detail.body as CreatedClassroomResponse).version;
    expect(expectedVersion).toBe(0);

    const updated = await teacherAgent
      .patch(`/api/classrooms/${classroomId}`)
      .send({ expectedVersion, name: 'Classroom-AB-updated' })
      .expect(200);
    const updatedClassroom = {
      ...expectedClassroom,
      name: 'Classroom-AB-updated',
      version: expectedVersion + 1,
    };
    expect(updated.body).toMatchObject(updatedClassroom);
    expect(updated.body).not.toHaveProperty('studentIds');
    expect(updated.body).not.toHaveProperty('enrollment');

    const beforeJoin = await readClassroom();
    expect(beforeJoin).toMatchObject({ __v: 1 });
    expect(beforeJoin).not.toHaveProperty('coordinationSeq');
    const stored = async () => {
      const records = await reader
        .collection<{
          classroomId: Types.ObjectId;
          userId: Types.ObjectId;
          role: string;
          joinedAt: Date;
          createdAt: Date;
          updatedAt: Date;
          removedAt: Date | null;
          status: string;
          __v: number;
        }>(enrollmentModel.collection.name)
        .find({ classroomId: classroomObjectId }, { timeoutMS: 5000 })
        .toArray();
      expect(records).toHaveLength(1);
      return records[0];
    };
    const checkReceipt = (
      response: request.Response,
      status: string,
      version: number,
    ) => {
      expect(response.body).toEqual({
        ...(updated.body as CreatedClassroomResponse),
        enrollment: { userId: studentId, status, version },
      });
      expect(response.body).not.toHaveProperty('studentIds');
    };
    const list = async (includeRemoved?: '1' | 'true') => {
      const response = await teacherAgent
        .get(`/api/classrooms/${classroomId}/students`)
        .query(includeRemoved ? { includeRemoved } : {})
        .timeout(5000)
        .expect(200);
      const body = response.body as {
        items: { id: string; status: string; enrollmentVersion: number }[];
        total: number;
      };
      expect(body.total).toBe(1);
      expect(body.items).toHaveLength(1);
      expect(body.items[0].id).toBe(studentId);
      return body.items[0];
    };
    const join = () =>
      studentAgent
        .post('/api/classrooms/join')
        .timeout(5000)
        .send({ joinCode });
    const remove = (version: number) =>
      teacherAgent
        .post(`/api/classrooms/${classroomId}/students/${studentId}/remove`)
        .timeout(5000)
        .send({ expectedVersion: version });
    const confirm = (confirmation: {
      classroomId: string;
      enrollmentVersion: number;
    }) =>
      studentAgent.post('/api/classrooms/join').timeout(5000).send({
        joinCode,
        classroomId: confirmation.classroomId,
        expectedVersion: confirmation.enrollmentVersion,
      });
    const expectConflict = async (operation: request.Test) => {
      const response = await operation.expect(409);
      expect(response.body).toEqual({
        statusCode: 409,
        timestamp: expect.any(String) as unknown,
        path: expect.any(String) as unknown,
        code: 'RECORD_VERSION_CONFLICT',
        message: '记录版本不一致，请核对最新内容后再操作。',
      });
    };
    const assertUnchanged = async (
      record: Awaited<ReturnType<typeof stored>>,
      coordinationSeq: number,
    ) => {
      expect(await stored()).toEqual(record);
      expect(await readClassroom()).toEqual({ ...beforeJoin, coordinationSeq });
    };
    const requestConfirmation = async (version: number) => {
      const response = await join().expect(409);
      expect(response.body).toEqual({
        statusCode: 409,
        timestamp: expect.any(String) as unknown,
        path: '/api/classrooms/join',
        message: '你曾被移出该班级，请确认是否重新加入。',
        code: 'ENROLLMENT_REJOIN_REQUIRED',
        classroomId,
        enrollmentVersion: version,
      });
      return response.body as {
        classroomId: string;
        enrollmentVersion: number;
      };
    };
    const checkTransition = async (
      previous: Awaited<ReturnType<typeof stored>>,
      status: 'ACTIVE' | 'REMOVED',
      version: number,
      coordinationSeq: number,
    ) => {
      const next = await stored();
      expect(next).toEqual({
        ...previous,
        status,
        __v: version,
        updatedAt: expect.any(Date) as unknown,
        removedAt: status === 'ACTIVE' ? null : (expect.any(Date) as unknown),
      });
      expect(next.updatedAt.getTime()).toBeGreaterThan(
        previous.updatedAt.getTime(),
      );
      expect(await readClassroom()).toEqual({ ...beforeJoin, coordinationSeq });
      return next;
    };

    checkReceipt(await join().expect(201), 'ACTIVE', 0);
    const first = await stored();
    expect(first).toMatchObject({
      userId: studentObjectId,
      role: 'STUDENT',
      status: 'ACTIVE',
      __v: 0,
      joinedAt: expect.any(Date) as unknown,
      createdAt: expect.any(Date) as unknown,
      updatedAt: expect.any(Date) as unknown,
      removedAt: null,
    });
    await assertUnchanged(first, 1);
    await studentAgent.get(`/api/classrooms/${classroomId}`).expect(200);
    checkReceipt(await join().expect(201), 'ACTIVE', 0);
    await assertUnchanged(first, 2);
    await studentAgent.get(`/api/classrooms/${classroomId}`).expect(200);
    const original = await list();
    expect(original).toMatchObject({ status: 'ACTIVE', enrollmentVersion: 0 });

    const weeklyBefore = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: '7d' })
      .expect(200);
    const weeklyBeforeBody = weeklyBefore.body as WeeklyReportResponse;
    expect(weeklyBeforeBody.progress.studentsCount).toBe(1);
    expect(typeof weeklyBeforeBody.progress.submissionRate).toBe('number');

    checkReceipt(
      await remove(original.enrollmentVersion).expect(201),
      'REMOVED',
      1,
    );
    const removed = await checkTransition(first, 'REMOVED', 1, 2);
    await studentAgent.get(`/api/classrooms/${classroomId}`).expect(403);
    await expectConflict(remove(original.enrollmentVersion));
    await assertUnchanged(removed, 2);
    const history = await list('1');
    expect(history).toMatchObject({ status: 'REMOVED', enrollmentVersion: 1 });
    checkReceipt(
      await remove(history.enrollmentVersion).expect(201),
      'REMOVED',
      1,
    );
    await assertUnchanged(removed, 2);
    await studentAgent.get(`/api/classrooms/${classroomId}`).expect(403);

    const weeklyAfter = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: '7d' })
      .expect(200);
    const weeklyAfterBody = weeklyAfter.body as WeeklyReportResponse;
    expect(weeklyAfterBody.progress.studentsCount).toBe(0);
    expect(weeklyAfterBody.progress.studentsCount).toBeLessThan(
      weeklyBeforeBody.progress.studentsCount,
    );
    // Freeze both operation starts before their respective intervening transitions.
    const invitation = await requestConfirmation(1);
    await assertUnchanged(removed, 2);
    checkReceipt(await confirm(invitation).expect(201), 'ACTIVE', 2);
    const restored = await checkTransition(removed, 'ACTIVE', 2, 3);
    await studentAgent.get(`/api/classrooms/${classroomId}`).expect(200);
    await expectConflict(remove(original.enrollmentVersion));
    await assertUnchanged(restored, 3);
    await expectConflict(confirm(invitation));
    await assertUnchanged(restored, 3);
    const refreshed = await list();
    expect(refreshed).toMatchObject({ status: 'ACTIVE', enrollmentVersion: 2 });
    checkReceipt(
      await remove(refreshed.enrollmentVersion).expect(201),
      'REMOVED',
      3,
    );
    const removedAgain = await checkTransition(restored, 'REMOVED', 3, 3);
    if (!removed.removedAt || !removedAgain.removedAt)
      throw new Error('Expected both removal timestamps');
    expect(removedAgain.removedAt.getTime()).toBeGreaterThan(
      removed.removedAt.getTime(),
    );
    await expectConflict(confirm(invitation));
    await assertUnchanged(removedAgain, 3);
    const renewed = await requestConfirmation(3);
    await assertUnchanged(removedAgain, 3);
    checkReceipt(await confirm(renewed).expect(201), 'ACTIVE', 4);
    const final = await checkTransition(removedAgain, 'ACTIVE', 4, 4);
    expect(await list('true')).toMatchObject({
      status: 'ACTIVE',
      enrollmentVersion: 4,
    });
    await studentAgent.get(`/api/classrooms/${classroomId}`).expect(200);

    const edited = await teacherAgent
      .patch(`/api/classrooms/${classroomId}`)
      .send({
        expectedVersion: (updated.body as CreatedClassroomResponse).version,
        name: 'After rejoin',
      })
      .expect(200);
    expect(edited.body).toMatchObject({ version: 2, name: 'After rejoin' });
    expect(edited.body).not.toHaveProperty('enrollment');
    expect(await readClassroom()).toMatchObject({
      __v: 2,
      coordinationSeq: 4,
      name: 'After rejoin',
    });
    expect(await stored()).toEqual(final);
    const listed = await teacherAgent
      .get('/api/classrooms')
      .query({ courseId })
      .timeout(5000)
      .expect(200);
    expect(
      (listed.body as { items: CreatedClassroomResponse[] }).items,
    ).toEqual([edited.body as CreatedClassroomResponse]);
  });

  it('C: legacy-only dirty studentIds must not grant membership privilege', async () => {
    const { classroomId } = await createCourseAndClassroom('LEGACY');
    const classroomObjectId = new Types.ObjectId(classroomId);

    await enrollmentModel.deleteMany({ classroomId: classroomObjectId });
    await classroomModel.collection.updateOne(
      { _id: classroomObjectId },
      { $addToSet: { studentIds: new Types.ObjectId(legacyStudentId) } },
    );
    const pollutedClassroom = await classroomModel.collection.findOne({
      _id: classroomObjectId,
    });
    expect(pollutedClassroom).toMatchObject({
      _id: classroomObjectId,
      studentIds: [new Types.ObjectId(legacyStudentId)],
    });

    const classroomAccess = await legacyStudentAgent
      .get(`/api/classrooms/${classroomId}`)
      .expect(403);
    expect(classroomAccess.body).toMatchObject({
      message: 'Not allowed to view classroom',
    });

    const mine = await legacyStudentAgent
      .get('/api/classrooms/mine/dashboard')
      .query({ page: 1, limit: 20 })
      .expect(200);
    const mineBody = mine.body as MineDashboardResponse;
    const hasClassroom = mineBody.items.some(
      (item) => item.classroom.id === classroomId,
    );
    expect(hasClassroom).toBe(false);
  });

  it('D: overview studentsCount differentiates enrolled vs not enrolled classrooms', async () => {
    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `ENROVD${Date.now()}`,
        name: 'Enrollment Overview',
        term: '2026-Spring',
      })
      .expect(201);
    const courseId = (createdCourse.body as CreatedCourseResponse).id;
    createdCourseIds.push(courseId);

    const createdClassroomA = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Overview-A' })
      .expect(201);
    const classroomABody = createdClassroomA.body as CreatedClassroomResponse;
    expect(Types.ObjectId.isValid(classroomABody.id)).toBe(true);
    createdClassroomIds.push(classroomABody.id);

    const createdClassroomB = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Overview-B' })
      .expect(201);
    const classroomBBody = createdClassroomB.body as CreatedClassroomResponse;
    expect(Types.ObjectId.isValid(classroomBBody.id)).toBe(true);
    createdClassroomIds.push(classroomBBody.id);

    await studentAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomABody.joinCode })
      .expect(201);

    const overview = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({ window: '7d', page: 1, limit: 50 })
      .expect(200);
    const body = overview.body as CourseOverviewResponse;

    expect(body.total).toBe(2);
    const itemA = body.items.find(
      (item) => item.classroomId === classroomABody.id,
    );
    const itemB = body.items.find(
      (item) => item.classroomId === classroomBBody.id,
    );
    expect(itemA).toBeDefined();
    expect(itemB).toBeDefined();
    expect(itemA?.studentsCount).toBe(1);
    expect(itemB?.studentsCount).toBe(0);
    expect(typeof itemA?.submissionRate).toBe('number');
    expect(typeof itemB?.submissionRate).toBe('number');
  });
});

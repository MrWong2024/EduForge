import {
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import { assertReportSnapshotE2eConnections } from './helpers/assert-report-snapshot-e2e-connections';
import { cleanupFixtureRows } from './helpers/cleanup-fixture-rows';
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
import { ClassroomTask } from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Task } from '../src/modules/learning-tasks/schemas/task.schema';

import { runFixtureSteps } from './helpers/run-fixture-steps';

jest.setTimeout(30000);

type CreatedCourseResponse = { id: string };
type MemberReceipt = {
  enrollment: { userId: string; status: string; version: number };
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

describe('Enrollment Only Regression Lock (e2e)', () => {
  let app: INestApplication<App>;
  let connection: Connection | undefined;
  let readbackConnection: Connection | undefined;
  let userModel: Model<User>;
  let sessionModel: Model<Session>;
  let courseModel: Model<Course>;
  let classroomModel: Model<Classroom>;
  let classroomTaskModel: Model<ClassroomTask>;
  let taskModel: Model<Task>;
  let enrollmentModel: Model<Enrollment>;
  let teacherAgent: ReturnType<typeof request.agent>;
  let studentAAgent: ReturnType<typeof request.agent>;
  let studentBAgent: ReturnType<typeof request.agent>;
  let studentCAgent: ReturnType<typeof request.agent>;
  let studentDAgent: ReturnType<typeof request.agent>;

  const createdClassroomIds: string[] = [];
  const createdUserIds: string[] = [];

  let teacherId = '';
  let studentAId = '';
  let studentBId = '';
  let studentCId = '';
  let studentDId = '';

  const teacherEmail = `teacher.enrollment.ai.${Date.now()}@example.com`;
  const studentAEmail = `studentA.enrollment.ai.${Date.now()}@example.com`;
  const studentBEmail = `studentB.enrollment.ai.${Date.now()}@example.com`;
  const studentCEmail = `studentC.enrollment.ai.${Date.now()}@example.com`;
  const studentDEmail = `studentD.enrollment.ai.${Date.now()}@example.com`;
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

  const pollUntil = async (
    assertion: () => Promise<void>,
    retries = 15,
    intervalMs = 120,
  ) => {
    let lastError: unknown;
    for (let index = 0; index < retries; index += 1) {
      try {
        await assertion();
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    throw lastError;
  };

  const createCourseAndClassroom = async (suffix: string) => {
    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `ENRONLY${suffix}${Date.now()}`,
        name: `EnrollmentOnly-${suffix}`,
        term: '2026-Spring',
      })
      .expect(201);
    const courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createdClassroom = await teacherAgent
      .post('/api/classrooms')
      .send({
        courseId,
        name: `Classroom-${suffix}`,
      })
      .expect(201);
    const classroomBody = createdClassroom.body as CreatedClassroomResponse;
    createdClassroomIds.push(classroomBody.id);
    expect(classroomBody.version).toBe(0);

    return {
      courseId,
      classroomId: classroomBody.id,
      joinCode: classroomBody.joinCode,
      expectedVersion: classroomBody.version,
    };
  };

  function readClassroom(id: string) {
    const db = readbackConnection?.db;
    if (!db) throw new Error('Enrollment readback DB missing');
    return db
      .collection(classroomModel.collection.name)
      .findOne(
        { _id: new Types.ObjectId(id) },
        { signal: AbortSignal.timeout(5000) },
      );
  }

  const fetchWeeklyReport = async (classroomId: string) => {
    const weekly = await teacherAgent
      .get(`/api/classrooms/${classroomId}/weekly-report`)
      .query({ window: '7d' })
      .expect(200);
    return weekly.body as WeeklyReportResponse;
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
    await app.init();

    teacherAgent = request.agent(app.getHttpServer());
    studentAAgent = request.agent(app.getHttpServer());
    studentBAgent = request.agent(app.getHttpServer());
    studentCAgent = request.agent(app.getHttpServer());
    studentDAgent = request.agent(app.getHttpServer());

    userModel = app.get(getModelToken(User.name));
    sessionModel = app.get(getModelToken(Session.name));
    courseModel = app.get(getModelToken(Course.name));
    classroomModel = app.get(getModelToken(Classroom.name));
    classroomTaskModel = app.get(getModelToken(ClassroomTask.name));
    taskModel = app.get(getModelToken(Task.name));
    enrollmentModel = app.get(getModelToken(Enrollment.name));

    const [
      teacherHash,
      studentAHash,
      studentBHash,
      studentCHash,
      studentDHash,
    ] = await Promise.all([
      bcrypt.hash(teacherPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(studentPassword, 10),
      bcrypt.hash(studentPassword, 10),
    ]);

    const teacherObjectId = new Types.ObjectId();
    const studentAObjectId = new Types.ObjectId();
    const studentBObjectId = new Types.ObjectId();
    const studentCObjectId = new Types.ObjectId();
    const studentDObjectId = new Types.ObjectId();
    teacherId = teacherObjectId.toString();
    studentAId = studentAObjectId.toString();
    studentBId = studentBObjectId.toString();
    studentCId = studentCObjectId.toString();
    studentDId = studentDObjectId.toString();
    createdUserIds.push(
      teacherId,
      studentAId,
      studentBId,
      studentCId,
      studentDId,
    );

    await userModel.create({
      _id: teacherObjectId,
      email: teacherEmail,
      passwordHash: teacherHash,
      roles: ['teacher'],
    });
    await userModel.create({
      _id: studentAObjectId,
      email: studentAEmail,
      passwordHash: studentAHash,
      roles: ['student'],
    });
    await userModel.create({
      _id: studentBObjectId,
      email: studentBEmail,
      passwordHash: studentBHash,
      roles: ['student'],
    });
    await userModel.create({
      _id: studentCObjectId,
      email: studentCEmail,
      passwordHash: studentCHash,
      roles: ['student'],
    });
    await userModel.create({
      _id: studentDObjectId,
      email: studentDEmail,
      passwordHash: studentDHash,
      roles: ['student'],
    });

    await login(teacherAgent, teacherEmail, teacherPassword);
    await login(studentAAgent, studentAEmail, studentPassword);
    await login(studentBAgent, studentBEmail, studentPassword);
    await login(studentCAgent, studentCEmail, studentPassword);
    await login(studentDAgent, studentDEmail, studentPassword);
  });

  afterAll(async () => {
    await runFixtureSteps(
      {
        'delete owned fixtures': async () => {
          if (!createdUserIds.length) return;
          const writer = userModel.db.db;
          const reader = readbackConnection?.db;
          if (!writer || !reader)
            throw new Error('Enrollment cleanup DB missing');
          const ownedUsers = {
            $in: createdUserIds.map((id) => new Types.ObjectId(id)),
          };
          const classroomId = {
            $in: createdClassroomIds.map((id) => new Types.ObjectId(id)),
          };
          // The dedicated teacher identifies parents even if a POST receipt was lost.
          const owner = new Types.ObjectId(teacherId);
          await cleanupFixtureRows(
            writer,
            reader,
            {
              classroomTasks: [
                classroomTaskModel.collection.name,
                { classroomId },
              ],
              enrollments: [enrollmentModel.collection.name, { classroomId }],
              classrooms: [
                classroomModel.collection.name,
                { teacherId: owner },
              ],
              courses: [courseModel.collection.name, { createdBy: owner }],
              tasks: [taskModel.collection.name, { createdBy: owner }],
              sessions: [sessionModel.collection.name, { userId: ownedUsers }],
              users: [userModel.collection.name, { _id: ownedUsers }],
            },
            'Enrollment regression',
          );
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

  it('1) authorization anti-cheat: dirty studentIds must not grant classroom access', async () => {
    const { classroomId } = await createCourseAndClassroom('AUTH');
    const classroomObjectId = new Types.ObjectId(classroomId);

    await enrollmentModel
      .deleteMany({
        classroomId: classroomObjectId,
        userId: new Types.ObjectId(studentAId),
      })
      .exec();
    await classroomModel.collection.updateOne(
      { _id: classroomObjectId },
      { $addToSet: { studentIds: new Types.ObjectId(studentAId) } },
    );
    const pollutedClassroom = await classroomModel.collection.findOne({
      _id: classroomObjectId,
    });
    expect(pollutedClassroom).toMatchObject({
      _id: classroomObjectId,
      studentIds: [new Types.ObjectId(studentAId)],
    });

    const classroomAccess = await studentAAgent
      .get(`/api/classrooms/${classroomId}`)
      .expect(403);
    expect(classroomAccess.body).toMatchObject({
      message: 'Not allowed to view classroom',
    });
  });

  it('2) statistics anti-cheat: weekly studentsCount only follows enrollment', async () => {
    const { classroomId, joinCode } = await createCourseAndClassroom('WEEKLY');
    const classroomObjectId = new Types.ObjectId(classroomId);

    const joined = await studentBAgent
      .post('/api/classrooms/join')
      .send({ joinCode })
      .expect(201);
    const { enrollment } = joined.body as MemberReceipt;
    expect(enrollment).toEqual({
      userId: studentBId,
      status: 'ACTIVE',
      version: 0,
    });

    await pollUntil(async () => {
      const report = await fetchWeeklyReport(classroomId);
      expect(report.progress.studentsCount).toBe(1);
      expect(typeof report.progress.submissionRate).toBe('number');
    });

    await teacherAgent
      .post(`/api/classrooms/${classroomId}/students/${studentBId}/remove`)
      .send({ expectedVersion: enrollment.version })
      .expect(201);

    await pollUntil(async () => {
      const report = await fetchWeeklyReport(classroomId);
      expect(report.progress.studentsCount).toBe(0);
    });

    await classroomModel.collection.updateOne(
      { _id: classroomObjectId },
      { $addToSet: { studentIds: new Types.ObjectId(studentBId) } },
    );
    const pollutedClassroom = await classroomModel.collection.findOne({
      _id: classroomObjectId,
    });
    expect(pollutedClassroom).toMatchObject({
      _id: classroomObjectId,
      studentIds: [new Types.ObjectId(studentBId)],
    });

    const reportAfterPollution = await fetchWeeklyReport(classroomId);
    expect(reportAfterPollution.progress.studentsCount).toBe(0);
  });

  it('3) mine anti-cheat: mine dashboard is enrollment-driven only', async () => {
    const { classroomId } = await createCourseAndClassroom('MINE');
    const classroomObjectId = new Types.ObjectId(classroomId);

    await enrollmentModel
      .deleteMany({
        classroomId: classroomObjectId,
        userId: new Types.ObjectId(studentCId),
      })
      .exec();
    await classroomModel.collection.updateOne(
      { _id: classroomObjectId },
      { $addToSet: { studentIds: new Types.ObjectId(studentCId) } },
    );
    const pollutedClassroom = await classroomModel.collection.findOne({
      _id: classroomObjectId,
    });
    expect(pollutedClassroom).toMatchObject({
      _id: classroomObjectId,
      studentIds: [new Types.ObjectId(studentCId)],
    });

    const mine = await studentCAgent
      .get('/api/classrooms/mine/dashboard')
      .query({ page: 1, limit: 20 })
      .expect(200);
    const mineBody = mine.body as MineDashboardResponse;
    const hasClassroom = mineBody.items.some(
      (item) => item.classroom.id === classroomId,
    );
    expect(hasClassroom).toBe(false);
  });

  it('4) overview anti-cheat: batch studentsCount is not affected by dirty studentIds', async () => {
    const createdCourse = await teacherAgent
      .post('/api/courses')
      .send({
        code: `ENROVREG${Date.now()}`,
        name: 'Enrollment Overview Regression',
        term: '2026-Spring',
      })
      .expect(201);
    const courseId = (createdCourse.body as CreatedCourseResponse).id;

    const createdClassroomA = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Overview-Enrolled' })
      .expect(201);
    const classroomABody = createdClassroomA.body as CreatedClassroomResponse;
    expect(Types.ObjectId.isValid(classroomABody.id)).toBe(true);
    createdClassroomIds.push(classroomABody.id);

    const createdClassroomB = await teacherAgent
      .post('/api/classrooms')
      .send({ courseId, name: 'Overview-Polluted' })
      .expect(201);
    const classroomBBody = createdClassroomB.body as CreatedClassroomResponse;
    expect(Types.ObjectId.isValid(classroomBBody.id)).toBe(true);
    createdClassroomIds.push(classroomBBody.id);

    await studentDAgent
      .post('/api/classrooms/join')
      .send({ joinCode: classroomABody.joinCode })
      .expect(201);

    await classroomModel.collection.updateOne(
      { _id: new Types.ObjectId(classroomBBody.id) },
      { $addToSet: { studentIds: new Types.ObjectId(studentDId) } },
    );
    const pollutedClassroom = await classroomModel.collection.findOne({
      _id: new Types.ObjectId(classroomBBody.id),
    });
    expect(pollutedClassroom).toMatchObject({
      _id: new Types.ObjectId(classroomBBody.id),
      studentIds: [new Types.ObjectId(studentDId)],
    });

    const overview = await teacherAgent
      .get(`/api/courses/${courseId}/overview`)
      .query({
        window: '7d',
        sort: 'studentsCount',
        order: 'desc',
        page: 1,
        limit: 50,
      })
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

  it('5) allows deleting an empty classroom', async () => {
    const { classroomId, expectedVersion } =
      await createCourseAndClassroom('DEL-EMPTY');

    const deleted = await teacherAgent
      .delete(`/api/classrooms/${classroomId}`)
      .query({ expectedVersion })
      .expect(200);
    expect(deleted.body).toEqual({
      ok: true,
      id: classroomId,
      version: expectedVersion,
    });
    expect(await readClassroom(classroomId)).toBeNull();

    await teacherAgent.get(`/api/classrooms/${classroomId}`).expect(404);
  });

  it('6) rejects deleting classroom with enrollment history (including REMOVED)', async () => {
    const { classroomId, joinCode, expectedVersion } =
      await createCourseAndClassroom('DEL-ENROLL');
    const enrollmentFilter = {
      classroomId: new Types.ObjectId(classroomId),
      userId: new Types.ObjectId(studentAId),
    };

    const joined = await studentAAgent
      .post('/api/classrooms/join')
      .send({ joinCode })
      .expect(201);
    const { enrollment } = joined.body as MemberReceipt;
    expect(enrollment).toEqual({
      userId: studentAId,
      status: 'ACTIVE',
      version: 0,
    });
    expect(
      await enrollmentModel.findOne(enrollmentFilter).exec(),
    ).toMatchObject({
      role: 'STUDENT',
      status: 'ACTIVE',
    });
    const activeResponse = await teacherAgent
      .delete(`/api/classrooms/${classroomId}`)
      .query({ expectedVersion })
      .expect(409);
    expect(activeResponse.body).toMatchObject({
      code: 'CLASSROOM_NOT_EMPTY',
      message: '该班级已有成员或任务记录，不能删除，只能归档',
    });

    await teacherAgent
      .post(`/api/classrooms/${classroomId}/students/${studentAId}/remove`)
      .send({ expectedVersion: enrollment.version })
      .expect(201);
    expect(
      await enrollmentModel.findOne(enrollmentFilter).exec(),
    ).toMatchObject({
      role: 'STUDENT',
      status: 'REMOVED',
    });

    const response = await teacherAgent
      .delete(`/api/classrooms/${classroomId}`)
      .query({ expectedVersion })
      .expect(409);
    const body = response.body as { code?: string; message?: string };
    expect(body.code).toBe('CLASSROOM_NOT_EMPTY');
    expect(body.message).toBe('该班级已有成员或任务记录，不能删除，只能归档');
    expect(
      await classroomModel.exists({ _id: enrollmentFilter.classroomId }),
    ).not.toBeNull();
    expect(
      await enrollmentModel.findOne(enrollmentFilter).exec(),
    ).toMatchObject({
      role: 'STUDENT',
      status: 'REMOVED',
    });
  });

  it.each(['max', 'missing', 'string'] as const)(
    'protects %s persisted membership versions without changing existing enrollment facts',
    async (scenario) => {
      const { classroomId, joinCode } = await createCourseAndClassroom(
        'VERS-' + scenario,
      );
      const reader = readbackConnection?.db;
      if (!reader) throw new Error('Enrollment readback DB missing');
      const filter = {
        classroomId: new Types.ObjectId(classroomId),
        userId: new Types.ObjectId(studentAId),
      };
      const read = () =>
        reader
          .collection(enrollmentModel.collection.name)
          .find(filter, { timeoutMS: 5000 })
          .toArray();
      const join = () =>
        studentAAgent
          .post('/api/classrooms/join')
          .timeout(5000)
          .send({ joinCode });
      const remove = (expectedVersion: number) =>
        teacherAgent
          .post(`/api/classrooms/${classroomId}/students/${studentAId}/remove`)
          .timeout(5000)
          .send({ expectedVersion });
      const roster = () =>
        teacherAgent
          .get(`/api/classrooms/${classroomId}/students`)
          .timeout(5000);
      const created = await join().expect(201);
      const original = (created.body as MemberReceipt).enrollment;
      expect(original).toEqual({
        userId: studentAId,
        status: 'ACTIVE',
        version: 0,
      });
      // Isolate the persisted-version contract from the normal HTTP lifecycle.
      const seeded = await enrollmentModel.collection.updateOne(
        filter,
        scenario === 'missing'
          ? { $unset: { __v: 1 } }
          : {
              $set: { __v: scenario === 'max' ? Number.MAX_SAFE_INTEGER : '0' },
            },
        { timeoutMS: 5000 },
      );
      expect(seeded.modifiedCount).toBe(1);
      const before = await read();
      expect(before).toHaveLength(1);
      const parent = await readClassroom(classroomId);
      const privateFailure = {
        message: 'Internal server error',
        statusCode: 500,
        path: expect.any(String) as unknown,
        timestamp: expect.any(String) as unknown,
      };
      if (scenario === 'max') {
        const listed = await roster().expect(200);
        const { items } = listed.body as {
          items: { id: string; enrollmentVersion: number }[];
        };
        expect(items).toMatchObject([
          { id: studentAId, enrollmentVersion: Number.MAX_SAFE_INTEGER },
        ]);
        const expectedVersion = items[0].enrollmentVersion;
        const ordinary = await join().expect(201);
        expect(ordinary.body).toMatchObject({
          enrollment: { ...original, version: expectedVersion },
        });
        const confirmed = await studentAAgent
          .post('/api/classrooms/join')
          .timeout(5000)
          .send({ joinCode, classroomId, expectedVersion })
          .expect(201);
        expect(confirmed.body).toEqual(ordinary.body);
        const rejected = await remove(expectedVersion).expect(500);
        expect(rejected.body).toEqual(privateFailure);
        expect(await readClassroom(classroomId)).toEqual({
          ...parent,
          coordinationSeq: 3,
        });
      } else {
        const listed = await roster().expect(500);
        const denied = await join().expect(500);
        const rejected = await remove(original.version).expect(500);
        for (const result of [listed, denied, rejected])
          expect(result.body).toEqual(privateFailure);
        expect(await readClassroom(classroomId)).toEqual(parent);
      }
      expect(await read()).toEqual(before);
    },
  );

  it('7) rejects deleting classroom when classroomTask exists', async () => {
    const { classroomId, expectedVersion } =
      await createCourseAndClassroom('DEL-TASK');
    const title = `Classroom deletion guard fixture ${teacherId}`;
    const ownedTemplate = { createdBy: new Types.ObjectId(teacherId), title };
    console.info(
      'Enrollment template cleanup scope',
      JSON.stringify({ createdBy: teacherId, title }),
    );
    const template = await teacherAgent
      .post('/api/learning-tasks/tasks')
      .send({
        title,
        description: 'A classroom with a published task cannot be deleted.',
        knowledgeModule: 'Lifecycle',
        status: 'PUBLISHED',
      })
      .expect(201);
    const { id: taskId, version: expectedTaskVersion } = template.body as {
      id: string;
      version: number;
    };
    expect(await taskModel.exists(ownedTemplate)).toEqual({
      _id: new Types.ObjectId(taskId),
    });
    const published = await teacherAgent
      .post(`/api/classrooms/${classroomId}/tasks`)
      .send({ taskId, expectedTaskVersion })
      .expect(201);
    const { id: classroomTaskId } = published.body as { id: string };

    const response = await teacherAgent
      .delete(`/api/classrooms/${classroomId}`)
      .query({ expectedVersion })
      .expect(409);
    const body = response.body as { code?: string };
    expect(body.code).toBe('CLASSROOM_NOT_EMPTY');
    expect(await classroomModel.exists({ _id: classroomId })).not.toBeNull();
    expect(
      await classroomTaskModel.findById(classroomTaskId).exec(),
    ).toMatchObject({
      classroomId: new Types.ObjectId(classroomId),
      taskId: new Types.ObjectId(taskId),
    });
  });

  it('8) archives classroom via PATCH status', async () => {
    const { classroomId, expectedVersion } =
      await createCourseAndClassroom('ARCHIVE');

    const patched = await teacherAgent
      .patch(`/api/classrooms/${classroomId}`)
      .send({ status: 'ARCHIVED', expectedVersion })
      .expect(200);
    expect(patched.body).toMatchObject({
      id: classroomId,
      status: 'ARCHIVED',
      version: expectedVersion + 1,
    });
    expect(await readClassroom(classroomId)).toMatchObject({
      status: 'ARCHIVED',
      __v: expectedVersion + 1,
    });
  });

  it('9) restores archived classroom via PATCH status', async () => {
    const { classroomId, expectedVersion } =
      await createCourseAndClassroom('RESTORE');
    const archived = await teacherAgent
      .patch(`/api/classrooms/${classroomId}`)
      .send({ status: 'ARCHIVED', expectedVersion })
      .expect(200);
    const archivedVersion = (archived.body as CreatedClassroomResponse).version;
    expect(archivedVersion).toBe(expectedVersion + 1);

    const restored = await teacherAgent
      .patch(`/api/classrooms/${classroomId}`)
      .send({ status: 'ACTIVE', expectedVersion: archivedVersion })
      .expect(200);
    expect(restored.body).toMatchObject({
      id: classroomId,
      status: 'ACTIVE',
      version: archivedVersion + 1,
    });
    expect(await readClassroom(classroomId)).toMatchObject({
      status: 'ACTIVE',
      __v: archivedVersion + 1,
    });
  });

  it('10) keeps classroom management authorization unchanged', async () => {
    const { classroomId, expectedVersion } =
      await createCourseAndClassroom('AUTHZ');
    await studentBAgent
      .delete(`/api/classrooms/${classroomId}`)
      .query({ expectedVersion })
      .expect(403);
  });

  it('11) allows deleting a classroom with only legacy studentIds and no enrollment or task', async () => {
    const { classroomId, expectedVersion } =
      await createCourseAndClassroom('DEL-LEGACY');
    const classroomObjectId = new Types.ObjectId(classroomId);
    await classroomModel.collection.updateOne(
      { _id: classroomObjectId },
      { $addToSet: { studentIds: new Types.ObjectId(studentAId) } },
    );
    const pollutedClassroom = await classroomModel.collection.findOne({
      _id: classroomObjectId,
    });
    expect(pollutedClassroom).toMatchObject({
      _id: classroomObjectId,
      studentIds: [new Types.ObjectId(studentAId)],
    });
    expect(
      await enrollmentModel.countDocuments({ classroomId: classroomObjectId }),
    ).toBe(0);
    expect(
      await classroomTaskModel.countDocuments({
        classroomId: classroomObjectId,
      }),
    ).toBe(0);

    const deleted = await teacherAgent
      .delete(`/api/classrooms/${classroomId}`)
      .query({ expectedVersion })
      .expect(200);
    expect(deleted.body).toEqual({
      ok: true,
      id: classroomId,
      version: expectedVersion,
    });
    expect(await readClassroom(classroomId)).toBeNull();
  });
});

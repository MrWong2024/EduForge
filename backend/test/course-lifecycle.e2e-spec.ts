import {
  assertAuthTestConnection,
  authTestEnvironment,
  openAuthTestConnection,
} from './helpers/auth-test-environment';
import {
  assertAuthTestWritesConfirmed,
  runAuthTestWrite,
} from './helpers/auth-test-writes';
import { runFixtureDeletesAndVerify } from './helpers/cleanup-fixture-rows';
import { createFixtureUser } from './helpers/create-fixture-user';
import { deleteFixtureRows } from './helpers/delete-fixture-rows';
import { observeResourceDecisionReads } from './helpers/observe-resource-decision-reads';
import {
  readFixtureCounts,
  runFixtureSteps,
} from './helpers/run-fixture-steps';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { type Connection, type Model, mongo, STATES, Types } from 'mongoose';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  getClassroomTaskTransactionModel,
  runClassroomTaskTransaction,
} from '../src/lib/classroom-task-transaction';
import { Classroom } from '../src/modules/classrooms/schemas/classroom.schema';
import { ClassroomsService } from '../src/modules/classrooms/services/classrooms.service';
import {
  Course,
  CourseStatus,
} from '../src/modules/courses/schemas/course.schema';
import { CoursesService } from '../src/modules/courses/services/courses.service';
import { hashPassword } from '../src/modules/users/password.utils';
import { User, UserStatus } from '../src/modules/users/schemas/user.schema';

jest.setTimeout(60000);

const namespace = `course-lifecycle-${randomUUID()}`;
const accounts = [
  { id: new Types.ObjectId(), name: 'owner', role: 'teacher' },
  { id: new Types.ObjectId(), name: 'other', role: 'teacher' },
  { id: new Types.ObjectId(), name: 'student', role: 'student' },
] as const;
const ownerId = accounts[0].id;
const password = 'CourseLifecycle123!';
const httpTimeout = { response: 15000, deadline: 20000 };
const courseNotEmpty = {
  code: 'COURSE_NOT_EMPTY',
  message: '该课程下已有班级记录，不能删除，只能归档',
};
const databaseRead = () => ({
  maxTimeMS: 5000,
  signal: AbortSignal.timeout(5000),
  readPreference: 'primary' as const,
});

type Agent = ReturnType<typeof request.agent>;
type CourseRow = Course & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  __v?: unknown;
};
type ClassroomRow = Classroom & { _id: Types.ObjectId };
type CourseSummary = Pick<
  Course,
  'code' | 'name' | 'term' | 'status' | 'courseLabel'
> & {
  id: string;
};
type CourseVersion = { id: string; version: number };
type CreatedClassroomResponse = {
  version: number;
  id: string;
  courseId: string;
  teacherId: string;
  joinCode: string;
  course: CourseSummary;
};
type ParentWriter = 'delete' | 'create';
function courseVersion(response: request.Response): CourseVersion {
  const { id, version } = response.body as CourseVersion;
  expect(Types.ObjectId.isValid(id)).toBe(true);
  expect(Number.isSafeInteger(version)).toBe(true);
  expect(response.body).not.toHaveProperty('__v');
  expect(response.body).not.toHaveProperty('coordinationSeq');
  expect(response.body).not.toHaveProperty('expectedVersion');
  return { id, version };
}

function expectVersionConflict(response: request.Response) {
  expect(response.status).toBe(409);
  expect(response.body).toMatchObject({
    code: 'RECORD_VERSION_CONFLICT',
    message: '记录版本不一致，请核对最新内容后再操作。',
  });
}

function expectDeleted(response: request.Response, course: CourseVersion) {
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ ok: true, ...course });
}

function summarizeCourseResponse(response: request.Response) {
  const body = response.body as Partial<CourseSummary & CourseVersion> & {
    message?: string;
    ok?: boolean;
    updatedAt?: string;
  };
  return {
    http: response.status,
    version: body.version,
    name: body.name,
    status: body.status,
    courseLabel: body.courseLabel,
    updatedAt: body.updatedAt,
    message: body.message,
    ok: body.ok,
  };
}

function checkpoint() {
  let signal!: () => void;
  const reached = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { reached, signal };
}

async function waitForCheckpoint(
  reached: Promise<void>,
  http: Promise<request.Response>,
  label: string,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      reached,
      http.then(({ status }) => {
        throw new Error(`${label}_MISSING: HTTP ${status}`);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT`)), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('Course Lifecycle (e2e)', () => {
  let app: INestApplication<App> | undefined;
  let moduleFixture: TestingModule | undefined;
  let connection: Connection | undefined;
  let readbackConnection: Connection | undefined;
  let transactionConnection: Connection;
  let fixtureDb: mongo.Db | undefined;
  let courseModel: Model<Course>;
  let transactionCourseModel: Model<Course>;
  let classroomsService: ClassroomsService;
  let teacherAgent: Agent;
  let otherTeacherAgent: Agent;
  let studentAgent: Agent;

  const courseIds = new Set<string>();
  const courseCodes = new Set<string>();
  const classroomTargets = new Set<string>();
  const emailFor = (account: (typeof accounts)[number]) =>
    `${namespace}.${account.name}@example.invalid`;

  function database(): mongo.Db {
    if (!readbackConnection?.db)
      throw new Error('COURSE_LIFECYCLE_READBACK_DATABASE_REQUIRED');
    return readbackConnection.db;
  }

  function storedCourse(courseId: string) {
    return database()
      .collection<CourseRow>('courses')
      .findOne({ _id: new Types.ObjectId(courseId) }, databaseRead());
  }

  function storedClassrooms(courseId: string) {
    return database()
      .collection<ClassroomRow>('classrooms')
      .find({ courseId: new Types.ObjectId(courseId) }, databaseRead())
      .toArray();
  }

  const remove = ({ id, version }: CourseVersion, agent = teacherAgent) =>
    agent
      .delete(`/api/courses/${id}`)
      .query({ expectedVersion: version })
      .timeout(httpTimeout);

  const get = (courseId: string) =>
    teacherAgent.get(`/api/courses/${courseId}`).timeout(httpTimeout);

  const patch = (
    { id, version }: CourseVersion,
    changes: Record<string, unknown>,
    agent = teacherAgent,
  ) =>
    agent
      .patch(`/api/courses/${id}`)
      .timeout(httpTimeout)
      .send({ ...changes, expectedVersion: version });

  const archive = ({ id, version }: CourseVersion, agent = teacherAgent) =>
    agent
      .post(`/api/courses/${id}/archive`)
      .timeout(httpTimeout)
      .send({ expectedVersion: version });

  async function expectStoredReceipt(
    response: request.Response,
    { id, version }: CourseVersion,
  ) {
    const row = await storedCourse(id);
    if (!row) throw new Error('COURSE_LIFECYCLE_PARENT_MISSING');
    expect(row.__v).toBe(version);
    expect(row).not.toHaveProperty('expectedVersion');
    expect(response.body).toEqual({
      id,
      version,
      name: row.name,
      code: row.code,
      status: row.status,
      term: row.term,
      courseLabel: row.courseLabel,
      createdBy: ownerId.toHexString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
    return row;
  }

  const buildClassroom = (
    courseId: string,
    suffix: string,
    agent = teacherAgent,
  ) => {
    const name = `${namespace}-${suffix}`;
    classroomTargets.add(`${courseId}/${name}`);
    return agent
      .post('/api/classrooms')
      .timeout(httpTimeout)
      .send({ courseId, name });
  };

  async function observeCourseCoordination(
    courseId: string,
    suffix: string,
    status: number,
    attempts = 1,
  ) {
    const writes = jest.spyOn(
      transactionCourseModel.collection,
      'findOneAndUpdate',
    );
    try {
      const response = await buildClassroom(courseId, suffix).expect(status);
      expect(writes).toHaveBeenCalledTimes(attempts);
      for (const result of writes.mock.results) {
        await expect(result.value).resolves.toMatchObject({
          _id: new Types.ObjectId(courseId),
        });
      }
      return response;
    } finally {
      writes.mockRestore();
    }
  }

  async function createCourse(
    suffix: string,
    overrides: {
      name?: string;
      term?: string;
      courseLabel?: string | null;
    } = {},
  ) {
    const code = `${namespace}-${suffix}`;
    courseCodes.add(code);
    const created = await teacherAgent
      .post('/api/courses')
      .timeout(httpTimeout)
      .send({
        code,
        name: code,
        term: '2026-Spring',
        courseLabel: '通用编程',
        ...overrides,
      })
      .expect(201);
    const start = courseVersion(created);
    courseIds.add(start.id);
    expect(start.version).toBe(0);
    await expectStoredReceipt(created, start);
    return start;
  }

  async function raceCourseWrite(
    { id, version }: CourseVersion,
    pause: 'update' | 'delete',
    delayedRequest: () => request.Test,
    firstRequest: () => request.Test,
  ) {
    if (!app) throw new Error('COURSE_LIFECYCLE_APPLICATION_REQUIRED');
    const service = app.get(CoursesService);
    const handlers = [
      jest.spyOn(service, 'updateCourse'),
      jest.spyOn(service, 'deleteCourse'),
    ];
    const target = new Types.ObjectId(id);
    const collection: {
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = courseModel.collection;
    const txCollection = transactionCourseModel.collection;
    const update = collection.findOneAndUpdate.bind(
      collection,
    ) as typeof collection.findOneAndUpdate;
    const removeOne = txCollection.deleteOne.bind(
      txCollection,
    ) as typeof txCollection.deleteOne;
    const reachedWrite = checkpoint();
    const releaseWrite = checkpoint();
    const decision = observeResourceDecisionReads(
      courseModel.collection,
      target,
    );
    let delayedUpdatedAt: unknown;
    let missed = false;
    let writeConflict = false;
    // Pause just before the original Mongo write, after its authorized read.
    const updates = jest.spyOn(collection, 'findOneAndUpdate');
    const deletes = jest.spyOn(txCollection, 'deleteOne');
    if (pause === 'update') {
      updates.mockImplementationOnce(async (filter, changes, options) => {
        expect(filter._id).toEqual(target);
        if (!Array.isArray(changes)) delayedUpdatedAt = changes.$set?.updatedAt;
        reachedWrite.signal();
        await releaseWrite.reached;
        const result = await update(filter, changes, options);
        missed = result === null;
        return result;
      });
    } else {
      deletes.mockImplementationOnce(async (filter, options) => {
        expect(filter?._id).toEqual(target);
        expect(options?.session?.inTransaction()).toBe(true);
        reachedWrite.signal();
        await releaseWrite.reached;
        try {
          return await removeOne(filter, options);
        } catch (error) {
          writeConflict =
            error instanceof mongo.MongoServerError && error.code === 112;
          throw error;
        }
      });
    }
    const requests: Promise<request.Response>[] = [];
    const start = (send: () => request.Test) => {
      const pending = send().then((response) => response);
      requests.push(pending);
      return pending;
    };
    try {
      const delayed = start(delayedRequest);
      await waitForCheckpoint(
        reachedWrite.reached,
        delayed,
        'COURSE_CONDITIONAL_WRITE',
      );
      const first = await start(firstRequest);
      releaseWrite.signal();
      const rejected = await delayed;
      expect(updates.mock.calls.length + deletes.mock.calls.length).toBe(2);
      if (pause === 'update') expect(missed).toBe(true);
      else expect(writeConflict).toBe(true);
      console.info('Course interleaving', {
        version,
        pause,
        first: summarizeCourseResponse(first),
        delayed: summarizeCourseResponse(rejected),
        missed,
        writeConflict,
      });
      return {
        first,
        delayed: rejected,
        delayedUpdatedAt,
        reads: decision.reads,
      };
    } finally {
      releaseWrite.signal();
      try {
        await Promise.allSettled(requests);
        // HTTP timeout does not imply the server-side write has finished.
        const pendingHandlers = handlers.flatMap(({ mock }) =>
          mock.results.flatMap((result: jest.MockResult<unknown>) =>
            result.type === 'return' ? [Promise.resolve(result.value)] : [],
          ),
        );
        await Promise.allSettled(pendingHandlers);
      } finally {
        decision.restore();
        for (const spy of [updates, deletes, ...handlers]) spy.mockRestore();
      }
    }
  }

  async function raceDeleteAndCreate(
    course: CourseVersion,
    first: ParentWriter,
  ): Promise<Record<ParentWriter, request.Response>> {
    const { id: courseId } = course;
    const courseCollection: {
      deleteOne: mongo.Collection['deleteOne'];
      findOneAndUpdate(
        filter: mongo.Filter<mongo.Document>,
        update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
        options?: mongo.FindOneAndUpdateOptions,
      ): Promise<mongo.Document | null>;
    } = transactionCourseModel.collection;
    const deleteOne = courseCollection.deleteOne.bind(
      courseCollection,
    ) as typeof courseCollection.deleteOne;
    const findOneAndUpdate = courseCollection.findOneAndUpdate.bind(
      courseCollection,
    ) as typeof courseCollection.findOneAndUpdate;
    const target = new Types.ObjectId(courseId);
    const firstWrite = checkpoint();
    const releaseWrite = checkpoint();
    const writeConflict = checkpoint();
    let winnerSession: mongo.ClientSession | undefined;

    async function observeParentWrite<Result>(
      writer: ParentWriter,
      documentId: unknown,
      session: mongo.ClientSession | undefined,
      execute: () => Promise<Result>,
      wrote: (result: Result) => boolean,
    ): Promise<Result> {
      if (!(documentId instanceof Types.ObjectId) || !documentId.equals(target))
        return execute();
      if (!session?.inTransaction())
        throw new Error('COURSE_PARENT_WRITE_WITHOUT_TRANSACTION');
      let result: Result;
      try {
        result = await execute();
      } catch (error: unknown) {
        if (
          writer !== first &&
          winnerSession &&
          session !== winnerSession &&
          error instanceof mongo.MongoServerError &&
          error.code === 112
        ) {
          writeConflict.signal();
        }
        throw error;
      }
      if (writer === first && !winnerSession) {
        // Hold the successful Mongo write before its transaction can commit.
        expect(wrote(result)).toBe(true);
        winnerSession = session;
        firstWrite.signal();
        await releaseWrite.reached;
      }
      return result;
    }

    const deleteSpy = jest
      .spyOn(courseCollection, 'deleteOne')
      .mockImplementation((filter, options) =>
        observeParentWrite(
          'delete',
          filter?._id,
          options?.session,
          () => deleteOne(filter, options),
          (result) => result.deletedCount === 1,
        ),
      );
    const updateSpy = jest
      .spyOn(courseCollection, 'findOneAndUpdate')
      .mockImplementation((filter, update, options) =>
        observeParentWrite(
          'create',
          filter._id,
          options?.session,
          () => findOneAndUpdate(filter, update, options),
          (result) => result !== null,
        ),
      );
    const requests: Promise<request.Response>[] = [];
    const send = (kind: ParentWriter) => {
      const pending = (
        kind === 'delete' ? remove(course) : buildClassroom(courseId, first)
      ).then((response) => response);
      requests.push(pending);
      return pending;
    };

    try {
      const winner = send(first);
      await waitForCheckpoint(firstWrite.reached, winner, 'FIRST_COURSE_WRITE');
      const loser = send(first === 'delete' ? 'create' : 'delete');
      await waitForCheckpoint(
        writeConflict.reached,
        loser,
        'MONGO_COURSE_WRITE_CONFLICT',
      );
      releaseWrite.signal();
      const [won, lost] = await Promise.all([winner, loser]);
      return first === 'delete'
        ? { delete: won, create: lost }
        : { delete: lost, create: won };
    } finally {
      releaseWrite.signal();
      try {
        await Promise.allSettled(requests);
      } finally {
        deleteSpy.mockRestore();
        updateSpy.mockRestore();
      }
    }
  }

  beforeAll(async () => {
    connection = await openAuthTestConnection();
    readbackConnection = await openAuthTestConnection();
    moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .compile();
    transactionConnection = moduleFixture.get<Connection>(
      getConnectionToken(CLASSROOM_TASK_TRANSACTION_CONNECTION),
    );
    await assertAuthTestConnection(connection);
    await assertAuthTestConnection(transactionConnection);
    await assertAuthTestConnection(readbackConnection);
    courseModel = moduleFixture.get<Model<Course>>(getModelToken(Course.name));
    expect(courseModel.db).toBe(connection);
    transactionCourseModel = getClassroomTaskTransactionModel(
      transactionConnection,
      courseModel,
    );
    await runClassroomTaskTransaction(transactionConnection, (transaction) =>
      transaction
        .model(courseModel)
        .exists({ _id: new Types.ObjectId() })
        .session(transaction.session)
        .setOptions(transaction.readOptions())
        .exec(),
    );

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    classroomsService = app.get(ClassroomsService);
    fixtureDb = connection.db;
    if (!fixtureDb) throw new Error('COURSE_LIFECYCLE_DATABASE_REQUIRED');
    console.info(
      JSON.stringify({
        stage: 'course-lifecycle-db-gate',
        defaultDatabase: fixtureDb.databaseName,
        transactionDatabase: transactionConnection.db?.databaseName,
        readbackDatabase: database().databaseName,
        transactionProbe: 'committed',
        namespace,
      }),
    );
    const users = app.get<Model<User>>(getModelToken(User.name));
    const passwordHash = await hashPassword(password);
    const httpServer = app.getHttpServer() as Server;
    const agents = [
      request.agent(httpServer),
      request.agent(httpServer),
      request.agent(httpServer),
    ];
    [teacherAgent, otherTeacherAgent, studentAgent] = agents;
    for (const [index, account] of accounts.entries()) {
      const email = emailFor(account);
      await createFixtureUser(users, {
        _id: account.id,
        email,
        passwordHash,
        roles: [account.role],
        status: UserStatus.Active,
        credentialVersion: 0,
        passwordResetRequestedAt: null,
      });
      await agents[index]
        .post('/api/auth/login')
        .timeout(httpTimeout)
        .send({ email, password })
        .expect(201);
    }
  });

  const cleanupFixtures = async () => {
    if (!connection || !fixtureDb) return;
    await assertAuthTestConnection(connection);
    assertAuthTestWritesConfirmed(fixtureDb);
    const readbackDb = database();
    const db = fixtureDb;
    const courseFilter = {
      createdBy: ownerId,
      code: { $in: [...courseCodes] },
    };
    const courses = await db
      .collection<CourseRow>('courses')
      .find(courseFilter, databaseRead())
      .toArray();
    for (const course of courses) courseIds.add(course._id.toHexString());
    const courseIdFilter = {
      $in: [...courseIds].map((id) => new Types.ObjectId(id)),
    };
    const classroomFilter = { courseId: courseIdFilter };
    const classrooms = await db
      .collection<ClassroomRow>('classrooms')
      .find(classroomFilter, databaseRead())
      .toArray();
    if (
      classrooms.some(
        ({ courseId, name, teacherId }) =>
          !classroomTargets.has(`${courseId.toHexString()}/${name}`) ||
          !accounts.some(({ id }) => id.equals(teacherId)),
      )
    ) {
      throw new Error('COURSE_LIFECYCLE_CLASSROOM_OWNERSHIP_MISMATCH');
    }
    const deletions: Record<string, () => Promise<void>> = {};
    for (const classroom of classrooms) {
      deletions[`classroom:${classroom._id.toHexString()}`] = () =>
        deleteFixtureRows(db, 'classrooms', {
          _id: classroom._id,
          courseId: classroom.courseId,
          name: classroom.name,
          teacherId: classroom.teacherId,
        });
    }
    for (const course of courses) {
      deletions[`course:${course._id.toHexString()}`] = () =>
        deleteFixtureRows(db, 'courses', {
          _id: course._id,
          createdBy: ownerId,
          code: course.code,
        });
    }
    const sessionFilter = { userId: { $in: accounts.map(({ id }) => id) } };
    deletions.sessions = () =>
      deleteFixtureRows(db, 'sessions', sessionFilter, 0);
    for (const account of accounts) {
      deletions[`user:${account.id.toHexString()}`] = () =>
        deleteFixtureRows(db, 'users', {
          _id: account.id,
          email: emailFor(account),
        });
    }
    const targets = {
      courses: courseFilter,
      classrooms: classroomFilter,
      sessions: sessionFilter,
      users: { _id: sessionFilter.userId },
    };
    await runFixtureDeletesAndVerify(db, deletions, async (deleted) => {
      const remaining = await readFixtureCounts(
        Object.fromEntries(
          Object.entries(targets).map(([collection, filter]) => [
            collection,
            [collection, filter] as const,
          ]),
        ),
        ([collection, filter]) =>
          readbackDb
            .collection(collection)
            .countDocuments(filter, databaseRead()),
      );
      console.info(
        JSON.stringify({
          stage: 'course-lifecycle-cleanup',
          namespace,
          remaining,
          ownResidual: Object.values(remaining).reduce(
            (sum, count) => sum + count,
            0,
          ),
        }),
      );
      if (deleted) {
        expect(remaining).toEqual({
          courses: 0,
          classrooms: 0,
          sessions: 0,
          users: 0,
        });
      }
    });
  };

  afterAll(async () => {
    await runFixtureSteps(
      {
        cleanup: cleanupFixtures,
        closeApp: () => (app ? app.close() : moduleFixture?.close()),
        closeDefault: async () => {
          if (connection?.readyState === STATES.connected)
            await connection.close();
        },
        closeReadback: async () => {
          if (readbackConnection?.readyState === STATES.connected)
            await readbackConnection.close();
        },
        restoreEnvironment: () => authTestEnvironment.restore(),
      },
      'serial',
    );
  });

  it('exposes the stored course version on create, list and detail without expanding classroom course summaries', async () => {
    const term = `${namespace}-list`;
    const start = await createCourse('list-course', { term });
    const other = await createCourse('list-other', { term });
    const initial = await get(start.id).expect(200);
    await expectStoredReceipt(initial, start);
    const edited = await patch(start, { name: 'Edited' }).expect(200);
    const current = courseVersion(edited);
    expect(current).toEqual({ id: start.id, version: 1 });
    const before = await expectStoredReceipt(edited, current);
    const created = await buildClassroom(start.id, 'after-edit').expect(201);
    expect(created.body).toMatchObject({
      version: 0,
      course: { id: start.id, name: 'Edited' },
    });
    for (const field of ['version', '__v', 'coordinationSeq']) {
      expect(created.body).not.toHaveProperty(`course.${field}`);
    }
    expect(await storedCourse(start.id)).toEqual({
      ...before,
      coordinationSeq: 1,
    });
    const list = await teacherAgent
      .get('/api/courses')
      .query({ term })
      .timeout(httpTimeout)
      .expect(200);
    const { items } = list.body as { items: CourseVersion[] };
    expect(items).toHaveLength(2);
    const otherDetail = await get(other.id).expect(200);
    await expectStoredReceipt(otherDetail, other);
    expect(items).toEqual(
      expect.arrayContaining([edited.body, otherDetail.body]),
    );
    expect((await get(start.id).expect(200)).body).toEqual(edited.body);
    const afterCoordination = await patch(current, { name: 'Next' }).expect(
      200,
    );
    const row = await expectStoredReceipt(afterCoordination, {
      id: start.id,
      version: 2,
    });
    expect(row).toMatchObject({ name: 'Next', coordinationSeq: 1 });
  });

  it('binds update and archive versions strictly in the body and delete versions in the query', async () => {
    const start = await createCourse('version-input');
    const path = `/api/courses/${start.id}`;
    const before = await storedCourse(start.id);
    const versionError = {
      message: 'expectedVersion must be a non-negative safe integer',
    };
    for (const fields of [
      {},
      ...[null, '0', true, -1, 0.5, [0], {}, Number.MAX_SAFE_INTEGER + 1].map(
        (expectedVersion) => ({ expectedVersion }),
      ),
    ]) {
      const update = await teacherAgent
        .patch(path)
        .timeout(httpTimeout)
        .send({ name: 'Invalid', ...fields })
        .expect(400);
      const action = await teacherAgent
        .post(`${path}/archive`)
        .timeout(httpTimeout)
        .send(fields)
        .expect(400);
      expect(update.body).toMatchObject(versionError);
      expect(action.body).toMatchObject(versionError);
    }
    for (const field of ['version', '__v', 'coordinationSeq']) {
      const body = { [field]: 0, expectedVersion: start.version };
      const unknownField = { message: `property ${field} should not exist` };
      const update = await patch(start, { [field]: 0 }).expect(400);
      const action = await teacherAgent
        .post(`${path}/archive`)
        .timeout(httpTimeout)
        .send(body)
        .expect(400);
      const deletion = await teacherAgent
        .delete(path)
        .timeout(httpTimeout)
        .query(body)
        .expect(400);
      for (const response of [update, action, deletion]) {
        expect(response.body).toMatchObject(unknownField);
      }
    }
    for (const url of [
      path,
      ...[
        '',
        '0&expectedVersion=0',
        '01',
        '-1',
        '%2B1',
        '%201',
        '1.5',
        '1e3',
        '9007199254740992',
      ].map((value) => `${path}?expectedVersion=${value}`),
    ]) {
      const rejected = await teacherAgent
        .delete(url)
        .timeout(httpTimeout)
        .expect(400);
      expect(rejected.body).toMatchObject(versionError);
    }
    const version = { expectedVersion: start.version };
    await teacherAgent
      .patch(path)
      .timeout(httpTimeout)
      .query(version)
      .send({ name: 'Invalid' })
      .expect(400);
    await teacherAgent
      .post(`${path}/archive`)
      .timeout(httpTimeout)
      .query(version)
      .expect(400);
    await teacherAgent
      .delete(path)
      .timeout(httpTimeout)
      .set('expectedVersion', String(start.version))
      .send(version)
      .expect(400);
    expect(await storedCourse(start.id)).toEqual(before);
  });

  it('allows deleting an empty course only once and returns the normalized id', async () => {
    const start = await createCourse('delete-empty');
    expectDeleted(
      await remove({ ...start, id: start.id.toUpperCase() }),
      start,
    );
    await remove(start).expect(404);
    await get(start.id).expect(404);
    expect(await storedCourse(start.id)).toBeNull();
  });

  it('rejects deleting a course with an active or archived classroom', async () => {
    const start = await createCourse('delete-nonempty');
    const created = await buildClassroom(start.id, 'nonempty').expect(201);
    const { id, version } = created.body as CreatedClassroomResponse;
    const before = await storedCourse(start.id);
    const children = await storedClassrooms(start.id);
    expect(children).toHaveLength(1);
    const active = await remove(start).expect(409);
    expect(active.body).toMatchObject(courseNotEmpty);
    expect(await storedCourse(start.id)).toEqual(before);
    expect(await storedClassrooms(start.id)).toEqual(children);

    const archived = await teacherAgent
      .post(`/api/classrooms/${id}/archive`)
      .timeout(httpTimeout)
      .send({ expectedVersion: version })
      .expect(201);
    expect(archived.body).toMatchObject({ status: 'ARCHIVED', version: 1 });
    const archivedChildren = await storedClassrooms(start.id);
    const nonempty = await remove(start).expect(409);
    expect(nonempty.body).toMatchObject(courseNotEmpty);
    expect(await storedCourse(start.id)).toEqual(before);
    expect(await storedClassrooms(start.id)).toEqual(archivedChildren);
  });

  it('archives course via PATCH status and permits classroom creation on it', async () => {
    const start = await createCourse('archive');
    const courseId = start.id;
    expect(await storedCourse(courseId)).toMatchObject({
      status: CourseStatus.Active,
    });
    const archived = await patch(start, { status: 'ARCHIVED' }).expect(200);
    expect(archived.body).toMatchObject({ status: 'ARCHIVED', version: 1 });
    const before = await expectStoredReceipt(archived, {
      id: start.id,
      version: 1,
    });
    expect(before).not.toHaveProperty('coordinationSeq');
    const created = await buildClassroom(courseId, 'archived-course').expect(
      201,
    );
    expect(created.body).toMatchObject({
      status: 'ACTIVE',
      course: { id: courseId, status: 'ARCHIVED' },
    });
    expect(created.body).not.toHaveProperty('coordinationSeq');
    expect(created.body).not.toHaveProperty('course.coordinationSeq');
    expect(await storedCourse(courseId)).toEqual({
      ...before,
      coordinationSeq: 1,
    });
    const detail = await get(courseId).expect(200);
    expect(detail.body).toEqual(archived.body);
    const { id } = created.body as CreatedClassroomResponse;
    expect(await storedClassrooms(courseId)).toEqual([
      expect.objectContaining({
        _id: new Types.ObjectId(id),
        status: 'ACTIVE',
      }),
    ]);
    const current = courseVersion(detail);
    const restored = await patch(current, {
      status: CourseStatus.Active,
    }).expect(200);
    expect(restored.body).toMatchObject({ status: 'ACTIVE', version: 2 });
    const edited = await patch(courseVersion(restored), {
      name: 'Restored',
    }).expect(200);
    const row = await expectStoredReceipt(edited, { id: start.id, version: 3 });
    expect(row).toMatchObject({
      name: 'Restored',
      status: 'ACTIVE',
      coordinationSeq: 1,
    });
    expectVersionConflict(await remove(current));
    expect(await storedCourse(courseId)).toEqual(row);
  });

  it('writes the explicit original course name despite a controlled stale default read', async () => {
    const start = await createCourse('primary-explicit-name', { name: 'A' });
    const courseId = start.id;
    const stale = await storedCourse(courseId);
    if (!stale) throw new Error('COURSE_LIFECYCLE_PARENT_MISSING');
    const edited = await patch(start, { name: 'B' }).expect(200);
    const current = courseVersion(edited);
    expect(current.version).toBe(1);
    expect(await storedCourse(courseId)).toMatchObject({ name: 'B' });

    const reads = observeResourceDecisionReads(
      courseModel.collection,
      stale._id,
      stale,
    );
    const write = jest.spyOn(courseModel.collection, 'findOneAndUpdate');
    try {
      const control = await get(courseId).expect(200);
      expect(control.body).toMatchObject({ name: 'A' });
      expect(write).not.toHaveBeenCalled();
      const receipt = await patch(current, { name: 'A' }).expect(200);
      expect(courseVersion(receipt).version).toBe(2);
      const final = await storedCourse(courseId);
      const expected = { name: 'A', status: CourseStatus.Active };
      expect(write).toHaveBeenCalledTimes(1);
      const result = write.mock.results[0];
      if (result.type !== 'return') {
        throw new Error('COURSE_WRITE_RECEIPT_MISSING');
      }
      expect(await result.value).toMatchObject(expected);
      expect(receipt.body).toMatchObject(expected);
      expect(final).toMatchObject({ ...expected, __v: 2 });
      expect(receipt.body).toHaveProperty(
        'updatedAt',
        final?.updatedAt.toISOString(),
      );
      expect(reads.reads).toEqual([
        {
          preference: 'default',
          simulated: true,
          name: 'A',
          status: CourseStatus.Active,
        },
        {
          preference: 'primary',
          simulated: false,
          name: 'B',
          status: CourseStatus.Active,
        },
      ]);
      console.info('Course #59 controlled default and real primary:', {
        reads: reads.reads,
        writes: write.mock.calls.length,
        patch: summarizeCourseResponse(receipt),
        mongo: final?.name,
      });
    } finally {
      write.mockRestore();
      reads.restore();
    }
  });

  it.each([
    { scenario: 'different targets', delayed: { name: 'C' } },
    { scenario: 'same target', delayed: { name: 'B' } },
    { scenario: 'different fields', delayed: { term: 'Next' } },
    { scenario: 'archive only', delayed: { status: CourseStatus.Archived } },
    {
      scenario: 'archive with original name',
      delayed: { status: CourseStatus.Archived, name: 'A' },
    },
  ])(
    'rejects the stale PATCH after a rename with $scenario',
    async ({ scenario, delayed }) => {
      const start = await createCourse(`edit-race-${scenario}`, { name: 'A' });
      const race = await raceCourseWrite(
        start,
        'update',
        () => patch(start, delayed),
        () => patch(start, { name: 'B' }),
      );
      expect(race.first.status).toBe(200);
      expectVersionConflict(race.delayed);
      expect(race.reads).toEqual(
        ['A', 'A', 'B'].map((name) => ({
          preference: 'primary',
          simulated: false,
          name,
          status: CourseStatus.Active,
        })),
      );
      const row = await expectStoredReceipt(race.first, {
        id: start.id,
        version: 1,
      });
      expect(row).toMatchObject({
        name: 'B',
        term: '2026-Spring',
        courseLabel: '通用编程',
        status: CourseStatus.Active,
      });
      expect((await get(start.id).expect(200)).body).toEqual(race.first.body);
    },
  );

  it('keeps an archive that wins before a competing rename', async () => {
    const start = await createCourse('archive-first', { name: 'A' });
    const { first, delayed, reads } = await raceCourseWrite(
      start,
      'update',
      () => patch(start, { name: 'B' }),
      () => archive(start),
    );
    expect(first.status).toBe(201);
    expect(delayed.status).toBe(400);
    expect(delayed.body).toMatchObject({
      message: 'Archived courses cannot be updated',
    });
    expect(reads.map(({ preference, status }) => [preference, status])).toEqual(
      [
        ['primary', CourseStatus.Active],
        ['primary', CourseStatus.Active],
        ['primary', CourseStatus.Archived],
      ],
    );
    const row = await expectStoredReceipt(first, { id: start.id, version: 1 });
    expect(row).toMatchObject({
      name: 'A',
      term: '2026-Spring',
      courseLabel: '通用编程',
      status: CourseStatus.Archived,
    });
    expect((await get(start.id).expect(200)).body).toEqual(first.body);
  });

  it.each([
    { scenario: 'explicit clear', changes: { courseLabel: null } },
    {
      scenario: 'clear during archive',
      changes: { courseLabel: null, status: CourseStatus.Archived },
    },
  ])(
    'does not erase a concurrent classification with $scenario',
    async ({ scenario, changes }) => {
      const start = await createCourse(`classification-${scenario}`, {
        courseLabel: 'status' in changes ? null : '通用编程',
      });
      if ('status' in changes)
        expect(await storedCourse(start.id)).not.toHaveProperty('courseLabel');
      const { first, delayed } = await raceCourseWrite(
        start,
        'update',
        () => patch(start, changes),
        () => patch(start, { courseLabel: 'Python 程序设计' }),
      );
      expect(first.status).toBe(200);
      expectVersionConflict(delayed);
      const row = await expectStoredReceipt(first, {
        id: start.id,
        version: 1,
      });
      expect(row).toMatchObject({
        status: CourseStatus.Active,
        courseLabel: 'Python 程序设计',
      });
      expect((await get(start.id).expect(200)).body).toEqual(first.body);
    },
  );

  it.each(['POST', 'PATCH'])(
    'preserves the winner timestamp when a delayed %s archive conflicts',
    async (method) => {
      const start = await createCourse(`concurrent-repeat-archive-${method}`);
      const firstTime = new Date('2040-01-01T00:00:01Z');
      const delayedTime = new Date('2040-01-01T00:00:02Z');
      const now = jest
        .spyOn(courseModel.base, 'now')
        .mockReturnValue(delayedTime);
      const patchStatus = () => patch(start, { status: CourseStatus.Archived });
      const { first, delayed, delayedUpdatedAt, reads } = await raceCourseWrite(
        start,
        'update',
        method === 'POST' ? () => archive(start) : patchStatus,
        () => {
          now.mockReturnValue(firstTime);
          return method === 'POST' ? patchStatus() : archive(start);
        },
      ).finally(() => now.mockRestore());
      expect(delayedUpdatedAt).toEqual(delayedTime);
      expect(
        reads.map(({ preference, status }) => [preference, status]),
      ).toEqual([
        ['primary', CourseStatus.Active],
        ['primary', CourseStatus.Active],
        ['primary', CourseStatus.Archived],
      ]);
      expect(first.status).toBe(method === 'POST' ? 200 : 201);
      expectVersionConflict(delayed);
      const row = await expectStoredReceipt(first, {
        id: start.id,
        version: 1,
      });
      expect(row).toMatchObject({
        status: CourseStatus.Archived,
        updatedAt: firstTime,
      });
      expect((await get(start.id).expect(200)).body).toEqual(first.body);
    },
  );

  it.each(['edit', 'archive', 'delete'] as const)(
    'returns 404 when deletion wins before a concurrent %s',
    async (operation) => {
      const start = await createCourse(`delete-before-${operation}`);
      const requests = {
        edit: () => patch(start, { name: 'Lost' }),
        archive: () => archive(start),
        delete: () => remove(start),
      };
      const { first, delayed, reads } = await raceCourseWrite(
        start,
        operation === 'delete' ? 'delete' : 'update',
        requests[operation],
        () => remove(start),
      );
      expectDeleted(first, start);
      expect(delayed.status).toBe(404);
      expect(delayed.body).toMatchObject({ message: 'Course not found' });
      if (operation !== 'delete') {
        expect(reads.map(({ preference }) => preference)).toEqual([
          'primary',
          'primary',
        ]);
        expect(reads.at(-1)).toMatchObject({ name: null, status: null });
      }
      await get(start.id).expect(404);
      expect(await storedCourse(start.id)).toBeNull();
      expect(await storedClassrooms(start.id)).toEqual([]);
    },
  );

  it('rejects the original delete version after a rename wins and a transaction retries', async () => {
    const start = await createCourse('edit-then-delete');
    const { first, delayed } = await raceCourseWrite(
      start,
      'delete',
      () => remove(start),
      () => patch(start, { name: 'Course saved first' }),
    );
    expect(first.status).toBe(200);
    expectVersionConflict(delayed);
    const current = courseVersion(first);
    expect(current).toEqual({ id: start.id, version: 1 });
    const row = await expectStoredReceipt(first, current);
    expect(row).toMatchObject({
      name: 'Course saved first',
      status: CourseStatus.Active,
    });
    expect((await get(start.id).expect(200)).body).toEqual(first.body);
    expectDeleted(await remove(current), current);
    const fetched = await get(start.id).expect(404);
    expect(fetched.body).toMatchObject({ message: 'Course not found' });
    expect(await storedCourse(start.id)).toBeNull();
  });

  it('rejects stale and future versions even when the course returns to the original name', async () => {
    const start = await createCourse('aba', { name: 'A' });
    const b = await patch(start, { name: 'B' }).expect(200);
    expect(courseVersion(b).version).toBe(1);
    const a = await patch(courseVersion(b), { name: 'A' }).expect(200);
    const current = courseVersion(a);
    expect(current).toEqual({ id: start.id, version: 2 });
    const before = await expectStoredReceipt(a, current);
    expect(before.name).toBe('A');
    const write = jest.spyOn(courseModel.collection, 'findOneAndUpdate');
    try {
      expectVersionConflict(await patch(start, { name: 'A' }));
      expectVersionConflict(await patch(start, { name: 'C' }));
      expectVersionConflict(await patch(start, {}));
      const future = { ...current, version: current.version + 1 };
      expectVersionConflict(await patch(future, { name: 'A' }));
      expectVersionConflict(await archive(future));
      expectVersionConflict(await remove(future));
      expect(write).not.toHaveBeenCalled();
      expect(await storedCourse(start.id)).toEqual(before);
    } finally {
      write.mockRestore();
    }
  });

  it('preserves timestamps for no-op PATCH and repeated archive and commits a mixed update once', async () => {
    const start = await createCourse('no-op-and-mixed');
    const before = await storedCourse(start.id);
    const write = jest.spyOn(courseModel.collection, 'findOneAndUpdate');
    try {
      const empty = await patch(start, {}).expect(200);
      const { name } = empty.body as CourseSummary;
      const same = await patch(start, {
        name,
        courseLabel: ' 通用编程 ',
      }).expect(200);
      expect(same.body).toEqual(empty.body);
      expect(await expectStoredReceipt(empty, start)).toEqual(before);
      expect(write).not.toHaveBeenCalled();

      const renamed = '  Renamed while archiving  ';
      const term = '  Next term  ';
      const mixed = await patch(start, {
        name: renamed,
        term,
        status: CourseStatus.Archived,
      }).expect(200);
      const current = courseVersion(mixed);
      expect(current).toEqual({ id: start.id, version: 1 });
      const archived = await expectStoredReceipt(mixed, current);
      expect(archived).toMatchObject({
        name: renamed,
        term,
        status: 'ARCHIVED',
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect((await archive(current).expect(201)).body).toEqual(mixed.body);
      expect(
        (await patch(current, { status: CourseStatus.Archived }).expect(200))
          .body,
      ).toEqual(mixed.body);
      expectVersionConflict(await archive(start));
      for (const body of [
        { name: renamed },
        { name: renamed, status: CourseStatus.Active },
      ]) {
        const rejected = await patch(current, body).expect(400);
        expect(rejected.body).toMatchObject({
          message: 'Archived courses cannot be updated',
        });
      }
      expect(write).toHaveBeenCalledTimes(1);
      expect(await storedCourse(start.id)).toEqual(archived);
    } finally {
      write.mockRestore();
    }
  });

  it.each(['missing', 'string', 'max'])(
    'checks %s persisted course versions without repairing the record',
    async (kind) => {
      const start = await createCourse(`boundary-${kind}`);
      const db = fixtureDb;
      if (!db) throw new Error('COURSE_LIFECYCLE_DATABASE_REQUIRED');
      const filter = { _id: new Types.ObjectId(start.id), createdBy: ownerId };
      const version = Number.MAX_SAFE_INTEGER;
      const update =
        kind === 'missing'
          ? { $unset: { __v: '' } }
          : { $set: { __v: kind === 'max' ? version : '0' } };
      const seeded = await runAuthTestWrite(
        db,
        { update: 'courses', updates: [{ q: filter, u: update }] },
        { collection: 'courses', filter },
      );
      expect(seeded.nModified).toBe(1);
      const before = await storedCourse(start.id);
      const errors: request.Response[] = [];
      if (kind === 'max') {
        const detail = await get(start.id).expect(200);
        const current = courseVersion(detail);
        expect(current.version).toBe(version);
        expect((await patch(current, {}).expect(200)).body).toEqual(
          detail.body,
        );
        errors.push(await patch(current, { name: 'Overflow' }).expect(500));
        errors.push(await archive(current).expect(500));
        expect(await storedCourse(start.id)).toEqual(before);
        expectDeleted(await remove(current), current);
        expect(await storedCourse(start.id)).toBeNull();
      } else {
        errors.push(await get(start.id).expect(500));
        errors.push(await patch(start, { name: 'Rejected' }).expect(500));
        errors.push(await remove(start).expect(500));
        expect(await storedCourse(start.id)).toEqual(before);
      }
      for (const response of errors) {
        expect(response.body).toEqual({
          statusCode: 500,
          message: 'Internal server error',
          path: expect.any(String) as unknown,
          timestamp: expect.any(String) as unknown,
        });
      }
    },
  );

  it.each([null, '', '   '])(
    'preserves an omitted course label and removes it for an explicit %p',
    async (value) => {
      const suffix = value === null ? 'null' : `blank-${value.length}`;
      const start = await createCourse(`label-clear-${suffix}`);
      const courseId = start.id;
      const renamed = await patch(start, {
        name: 'Keep classification',
      }).expect(200);
      expect(renamed.body).toMatchObject({ courseLabel: '通用编程' });
      expect((await storedCourse(courseId))?.courseLabel).toBe('通用编程');
      const cleared = await patch(courseVersion(renamed), {
        courseLabel: value,
      }).expect(200);
      expect(cleared.body).not.toHaveProperty('courseLabel');
      const stored = await expectStoredReceipt(cleared, {
        id: courseId,
        version: 2,
      });
      const repeated = await patch(courseVersion(cleared), {
        courseLabel: value,
      }).expect(200);
      expect(repeated.body).toEqual(cleared.body);
      expect(await storedCourse(courseId)).toEqual(stored);
      expect(stored).not.toHaveProperty('courseLabel');
      const [label] = await database()
        .collection('courses')
        .aggregate<{ type: string }>(
          [
            {
              $match: { _id: new Types.ObjectId(courseId), createdBy: ownerId },
            },
            { $project: { type: { $type: '$courseLabel' } } },
          ],
          databaseRead(),
        )
        .toArray();
      expect(label?.type).toBe('missing');
    },
  );

  it('retains code trimming, duplicate rejection, ownership and role checks', async () => {
    const start = await createCourse('patch-permissions');
    const courseId = start.id;
    const { id: duplicateId } = await createCourse('duplicate-code');
    const duplicate = await storedCourse(duplicateId);
    if (!duplicate) throw new Error('COURSE_LIFECYCLE_DUPLICATE_MISSING');
    const rejected = await patch(start, {
      code: ` ${duplicate.code} `,
    }).expect(400);
    expect(rejected.body).toMatchObject({
      message: 'Course code already exists',
    });
    await patch(start, { name: 'Unauthorized' }, studentAgent).expect(403);
    const forbidden = await patch(
      start,
      { name: 'Other teacher' },
      otherTeacherAgent,
    ).expect(404);
    expect(forbidden.body).toMatchObject({ message: 'Course not found' });
    await archive(start, studentAgent).expect(403);
    const hidden = await archive(start, otherTeacherAgent).expect(404);
    expect(hidden.body).toMatchObject({ message: 'Course not found' });
    const code = `${namespace}-trimmed-code`;
    courseCodes.add(code);
    const updated = await patch(start, {
      code: ` ${code} `,
      courseLabel: '  Python 程序设计  ',
    }).expect(200);
    expect(updated.body).toMatchObject({
      code,
      courseLabel: 'Python 程序设计',
    });
    expect(await storedCourse(courseId)).toMatchObject({
      code,
      courseLabel: 'Python 程序设计',
    });
    await expectStoredReceipt(updated, { id: courseId, version: 1 });
    const unclassified = await patch(courseVersion(updated), {
      courseLabel: '未分类',
    }).expect(200);
    expect(unclassified.body).toMatchObject({ courseLabel: '未分类' });
    expect(await storedCourse(courseId)).toMatchObject({
      courseLabel: '未分类',
      __v: 2,
    });
  });

  it('reports missing course status only in the authorized scope and preserves storage', async () => {
    const start = await createCourse('legacy-status');
    const courseId = start.id;
    const db = fixtureDb;
    if (!db) throw new Error('COURSE_LIFECYCLE_DATABASE_REQUIRED');
    const filter = { _id: new Types.ObjectId(courseId), createdBy: ownerId };
    const seeded = await runAuthTestWrite(
      db,
      {
        update: 'courses',
        updates: [{ q: filter, u: { $unset: { status: '' } } }],
      },
      { collection: 'courses', filter },
    );
    expect(seeded.nModified).toBe(1);
    const legacy = await storedCourse(courseId);
    expect(legacy).not.toBeNull();
    expect(legacy).not.toHaveProperty('status');

    const errors = [
      await patch(start, { name: 'Must not be saved' }).expect(500),
      await patch(start, { status: CourseStatus.Active }).expect(500),
      await archive(start).expect(500),
    ];
    for (const { body } of errors) {
      expect(body).toMatchObject({
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(body).not.toHaveProperty('code');
    }
    await patch(start, { name: 'Hidden' }, otherTeacherAgent).expect(404);
    await buildClassroom(
      courseId,
      'hidden-broken-course',
      otherTeacherAgent,
    ).expect(404);

    const beforeCreate = await storedCourse(courseId);
    expect(beforeCreate).toEqual(legacy);
    expect(beforeCreate).not.toHaveProperty('coordinationSeq');
    const rejected = await observeCourseCoordination(
      courseId,
      'without-course-status',
      500,
    );
    const error = rejected.body as Record<string, unknown>;
    expect(error).toMatchObject({
      statusCode: 500,
      message: 'Internal server error',
    });
    expect(Object.keys(error).sort()).toEqual([
      'message',
      'path',
      'statusCode',
      'timestamp',
    ]);

    const afterCreate = await storedCourse(courseId);
    const classrooms = await storedClassrooms(courseId);
    expect(afterCreate).toEqual(beforeCreate);
    expect(classrooms).toEqual([]);
    console.info(
      JSON.stringify({
        stage: 'course-lifecycle-reject-classroom-on-broken-course',
        status: rejected.status,
        versionBefore: beforeCreate?.__v,
        versionAfter: afterCreate?.__v,
        updatedAtBefore: beforeCreate?.updatedAt,
        updatedAtAfter: afterCreate?.updatedAt,
        newClassrooms: classrooms.length,
      }),
    );
  });

  it.each([
    { shape: 'space-padded enum', type: 'string', value: ' 通用编程 ' },
    { shape: 'enum array', type: 'array', value: ['通用编程'] },
  ])(
    'rejects $shape as a persisted course label and rolls back classroom creation',
    async ({ type, value }) => {
      const start = await createCourse(`label-${type}`);
      const courseId = start.id;
      await buildClassroom(courseId, `label-existing-${type}`).expect(201);
      const scope = { _id: new Types.ObjectId(courseId), createdBy: ownerId };
      const native = database().collection('courses');
      const readType = async () => {
        const [row] = await native
          .aggregate<{ type: string }>(
            [
              { $match: scope },
              { $project: { _id: 0, type: { $type: '$courseLabel' } } },
            ],
            databaseRead(),
          )
          .toArray();
        return row?.type;
      };
      expect(
        await native.updateOne(
          scope,
          { $set: { courseLabel: value } },
          databaseRead(),
        ),
      ).toMatchObject({
        matchedCount: 1,
        modifiedCount: 1,
      });
      expect(await readType()).toBe(type);
      const before = await storedCourse(courseId);
      const classroomsBefore = await storedClassrooms(courseId);
      expect(before?.coordinationSeq).toBe(1);
      const responses = [
        await patch(start, { name: 'Must not change' }).expect(500),
        await observeCourseCoordination(courseId, `label-blocked-${type}`, 500),
      ];
      for (const response of responses) {
        expect(response.body).toMatchObject({
          statusCode: 500,
          message: 'Internal server error',
        });
        expect(response.body).not.toHaveProperty('code');
      }
      expect(await readType()).toBe(type);
      expect(await storedCourse(courseId)).toEqual(before);
      expect(await storedClassrooms(courseId)).toEqual(classroomsBefore);
      const restored = await patch(start, {
        courseLabel: type === 'string' ? '未分类' : null,
      }).expect(200);
      const row = await expectStoredReceipt(restored, {
        id: courseId,
        version: 1,
      });
      if (type === 'string') expect(row.courseLabel).toBe('未分类');
      else expect(row).not.toHaveProperty('courseLabel');
    },
  );

  it('keeps role and course ownership checks for deletion and classroom creation', async () => {
    const start = await createCourse('authorization');
    const courseId = start.id;
    if (!app) throw new Error('COURSE_LIFECYCLE_APPLICATION_REQUIRED');
    const anonymous = request.agent(app.getHttpServer());
    const before = await storedCourse(courseId);
    for (const agent of [anonymous, teacherAgent]) {
      for (const send of [
        () => patch(start, { name: 'Unbound' }, agent),
        () => archive(start, agent),
        () => remove(start, agent),
      ]) {
        const write = send();
        if (agent === anonymous) {
          await write.expect(401);
        } else {
          const mismatch = await write
            .set('X-Expected-User-Id', accounts[1].id.toHexString())
            .expect(409);
          expect(mismatch.body).toMatchObject({
            code: 'PAGE_ACCOUNT_MISMATCH',
          });
        }
      }
    }
    expect(await storedCourse(courseId)).toEqual(before);
    await remove(start, studentAgent).expect(403);
    await buildClassroom(courseId, 'unauthorized', studentAgent).expect(403);
    await remove(start, otherTeacherAgent).expect(404);
    await buildClassroom(courseId, 'unauthorized', otherTeacherAgent).expect(
      404,
    );
    expect(await storedCourse(courseId)).not.toBeNull();
    expect(await storedClassrooms(courseId)).toEqual([]);
    expectDeleted(await remove(start), start);
    await buildClassroom(courseId, 'deleted-course').expect(404);
    expect(await storedCourse(courseId)).toBeNull();
    expect(await storedClassrooms(courseId)).toEqual([]);
  });

  it('retries a real joinCode index collision with a fresh transaction and another code', async () => {
    const start = await createCourse('join-code');
    const courseId = start.id;
    const initial = await storedCourse(courseId);
    expect(initial?.__v).toBe(0);
    expect(initial).not.toHaveProperty('coordinationSeq');
    const forbidden = await patch(start, { coordinationSeq: 1 }).expect(400);
    expect(forbidden.body).toMatchObject({
      message: 'property coordinationSeq should not exist',
    });
    expect(await storedCourse(courseId)).toEqual(initial);
    const firstResponse = await buildClassroom(courseId, 'first-code').expect(
      201,
    );
    const first = firstResponse.body as CreatedClassroomResponse;
    const nextCode = randomUUID().slice(0, 8).toUpperCase();
    const collection = database().collection<ClassroomRow>('classrooms');
    expect(
      await collection.findOne({ joinCode: nextCode }, databaseRead()),
    ).toBeNull();
    const before = await storedCourse(courseId);
    if (!before) throw new Error('COURSE_LIFECYCLE_PARENT_MISSING');
    expect(before).toEqual({ ...initial, coordinationSeq: 1 });
    const generator = jest
      .spyOn(
        classroomsService as unknown as { generateJoinCode(): string },
        'generateJoinCode',
      )
      .mockReturnValueOnce(first.joinCode)
      .mockReturnValueOnce(nextCode);
    try {
      const retried = await observeCourseCoordination(
        courseId,
        'next-code',
        201,
        2,
      );
      const second = retried.body as CreatedClassroomResponse;
      const rows = await storedClassrooms(courseId);
      expect(generator).toHaveBeenCalledTimes(2);
      expect(second.joinCode).toBe(nextCode);
      expect(
        rows.map((row) => ({
          id: row._id.toHexString(),
          joinCode: row.joinCode,
        })),
      ).toEqual(
        expect.arrayContaining([
          { id: first.id, joinCode: first.joinCode },
          { id: second.id, joinCode: nextCode },
        ]),
      );
      expect(rows).toHaveLength(2);
      expect(await storedCourse(courseId)).toEqual({
        ...before,
        coordinationSeq: 2,
      });
    } finally {
      generator.mockRestore();
    }
  });

  it.each(['delete', 'create'] as const)(
    'keeps consistent terminal state after MongoDB write contention when %s commits first',
    async (first) => {
      const start = await createCourse(`race-${first}`);
      const courseId = start.id;
      const before = await storedCourse(courseId);
      if (!before) throw new Error('COURSE_LIFECYCLE_PARENT_MISSING');
      expect(await storedClassrooms(courseId)).toEqual([]);
      const responses = await raceDeleteAndCreate(start, first);
      const course = await storedCourse(courseId);
      const classrooms = await storedClassrooms(courseId);
      const created = responses.create.body as CreatedClassroomResponse;
      const deleteBody = responses.delete.body as { code?: string };
      const joined = classrooms[0];

      if (first === 'delete') {
        expect(responses.delete.status).toBe(200);
        expectDeleted(responses.delete, start);
        expect(responses.create.status).toBe(404);
        expect(course).toBeNull();
        expect(classrooms).toEqual([]);
      } else {
        expect(responses.delete.status).toBe(409);
        expect(deleteBody).toMatchObject(courseNotEmpty);
        expect(responses.create.status).toBe(201);
        expect(course?.updatedAt).toEqual(before.updatedAt);
        expect(course).toEqual({ ...before, coordinationSeq: 1 });
        expect(classrooms).toHaveLength(1);
        expect(created).toMatchObject({
          id: joined._id.toHexString(),
          courseId,
          teacherId: ownerId.toHexString(),
          course: {
            id: courseId,
            code: before.code,
            name: before.name,
            term: before.term,
            status: 'ACTIVE',
            courseLabel: '通用编程',
          },
          joinCode: joined.joinCode,
        });
        expect(joined.courseId.toHexString()).toBe(courseId);
        expect(joined.joinCode).toMatch(/^[A-HJ-NP-Z0-9]{6,8}$/);
      }
      console.info(
        JSON.stringify({
          stage: 'course-classroom-write-contention',
          firstCommit: first,
          mongoWriteConflict: 112,
          deleteStatus: responses.delete.status,
          deleteCode: deleteBody.code ?? null,
          createStatus: responses.create.status,
          courseExists: course !== null,
          classrooms: classrooms.length,
          receiptMatchesMongo: joined
            ? created.id === joined._id.toHexString()
            : null,
          courseUpdatedAtUnchanged: course
            ? course.updatedAt.getTime() === before.updatedAt.getTime()
            : null,
        }),
      );
    },
  );
});

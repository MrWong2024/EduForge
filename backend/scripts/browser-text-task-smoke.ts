import 'reflect-metadata';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  unlinkSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { parse } from 'dotenv';
import mongoose, { type Connection, type mongo, Types } from 'mongoose';
import type { INestApplicationContext, Type } from '@nestjs/common';
import {
  createBrowserAcceptanceEnvironment,
  isLocalRootBrowserUri,
} from '../src/config/browser-acceptance-environment';
import {
  assertConnectedDatabaseMatchesPurpose,
  DatabaseGateError,
} from '../src/config/database-purpose';
import {
  isLocalSingleNodeReplicaSetPrimary,
  readLocalMongoPort,
} from '../src/config/local-mongo-replica-set';
import { runMongoWriteCommand } from '../src/lib/mongo-command';
import {
  User,
  UserSchema,
  UserStatus,
} from '../src/modules/users/schemas/user.schema';
import {
  validateNewPassword,
  hashPassword,
  comparePassword,
} from '../src/modules/users/password.utils';
import {
  Course,
  CourseSchema,
} from '../src/modules/courses/schemas/course.schema';
import {
  Classroom,
  ClassroomSchema,
} from '../src/modules/classrooms/schemas/classroom.schema';
import {
  Task,
  TaskSchema,
  TaskStatus,
} from '../src/modules/learning-tasks/schemas/task.schema';
import {
  Submission,
  SubmissionSchema,
} from '../src/modules/learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSchema,
  FeedbackSource,
} from '../src/modules/learning-tasks/schemas/feedback.schema';
import {
  ClassroomTask,
  ClassroomTaskSchema,
} from '../src/modules/classrooms/classroom-tasks/schemas/classroom-task.schema';
import {
  Enrollment,
  EnrollmentSchema,
} from '../src/modules/classrooms/enrollments/schemas/enrollment.schema';
import {
  AiFeedbackJob,
  AiFeedbackJobSchema,
  AiFeedbackJobStatus,
} from '../src/modules/learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import {
  createSmokeDeadline,
  readSmokePrimary,
  SMOKE_TOTAL_MS,
  SmokeDeadlineExpiredError,
  type SmokeDeadline,
} from './browser-smoke-deadline';

export const SYNTHETIC_PASSWORD = '12345678';
export const SMOKE_TASK_KEYS = [
  'EDIT',
  'AI_REQUEST',
  'TEACHER_REVIEW',
  'REVISION',
];

export function isSmokeTaskTitle(
  title: string,
  namespace: string,
  cleanupLegacy = false,
): boolean {
  // Old titles identify historical owned namespaces only during cleanup.
  const keys = cleanupLegacy
    ? [
        ...SMOKE_TASK_KEYS,
        'DISABLED',
        'TEACHER_ONLY',
        'MANUAL',
        'FIRST_SUBMISSION_AUTO',
      ]
    : SMOKE_TASK_KEYS;
  return keys.some((key) => title === namespace + ' ' + key);
}
export const SMOKE_MATERIALS = {
  A: {
    codeText:
      " \n// FILE: sum.js\nexport function sum(values) {\n  return values[0]; // version A\n}\n\n// FILE: main.js\nconst values = [1, 2, 3];\nconsole.log('🧪', sum(values));\n \n",
    submissionNote:
      ' \n版本 A：先验证输入与输出，尚未完成累加。🧪\n  保留独立说明、缩进与首尾空白。 \n',
  },
  B: {
    codeText:
      " \n// FILE: sum.js\nexport function sum(values) {\n  return values.reduce((total, value) => total + value, 0); // version B\n}\n\n// FILE: main.js\nconst values = [1, 2, 3];\nconsole.log('🧪 revision B', sum(values));\n \n",
    submissionNote:
      ' \n版本 B：根据教师反馈改为累加，并补充空数组思考。🧪\n  两份作品分别保留，不覆盖版本 A。 \n',
  },
} as const;

type SmokeRecord = {
  namespace: string;
  frontendPort: number;
  backendPort: number;
  teacherId: string;
  studentId: string;
  courseId?: string;
  classroomId?: string;
  taskIds: string[];
};
type DbRole = { db: string; role: string };
type IdRow = { _id: Types.ObjectId };
type UserRow = IdRow &
  Pick<User, 'email' | 'roles' | 'status' | 'passwordHash'>;
type CourseRow = IdRow & Pick<Course, 'createdBy' | 'code'>;
type TaskRow = IdRow &
  Pick<Task, 'createdBy' | 'title' | 'status' | 'visibility'>;
type ClassroomRow = IdRow &
  Pick<Classroom, 'courseId' | 'teacherId' | 'name' | 'joinCode'>;
type ClassroomTaskRow = IdRow &
  Pick<ClassroomTask, 'classroomId' | 'taskId' | 'createdBy' | 'status'>;
type SubmissionRow = IdRow &
  Pick<
    Submission,
    'studentId' | 'taskId' | 'classroomTaskId' | 'attemptNo' | 'content'
  >;
type JobRow = IdRow &
  Pick<
    AiFeedbackJob,
    | 'submissionId'
    | 'studentId'
    | 'classroomTaskId'
    | 'taskId'
    | 'status'
    | 'budgetVersion'
    | 'attempts'
    | 'provider'
    | 'requests'
  >;
type FeedbackRow = IdRow &
  Pick<Feedback, 'submissionId' | 'createdBy' | 'source' | 'message'>;

function fail(code: string): never {
  throw new DatabaseGateError(code);
}
export function assertNamespace(namespace: string): void {
  if (!/^b1-2-[a-z0-9-]{4,64}$/.test(namespace))
    fail('SMOKE_NAMESPACE_INVALID');
}
export function assertSmokeRole(
  roles: DbRole[],
  authentication: {
    mongoUri: string | undefined;
    authenticatedUsers: { user: string; db: string }[];
  },
): void {
  if (
    !isLocalRootBrowserUri(authentication.mongoUri) ||
    authentication.authenticatedUsers.length !== 1 ||
    authentication.authenticatedUsers[0].user !== 'root' ||
    authentication.authenticatedUsers[0].db !== 'admin' ||
    roles.length !== 1 ||
    roles[0].role !== 'root' ||
    roles[0].db !== 'admin'
  )
    fail('SMOKE_DATABASE_AUTHENTICATION_MISMATCH');
}
export function assertExclusiveJob(
  targetId: string,
  jobs: (Pick<JobRow, '_id' | 'status' | 'attempts'> & {
    budgetVersion?: unknown;
  })[],
): void {
  if (
    jobs.length !== 1 ||
    jobs[0]._id.toString() !== targetId ||
    jobs[0].status !== AiFeedbackJobStatus.Pending ||
    jobs[0].budgetVersion !== 1 ||
    jobs[0].attempts !== 0
  )
    fail('SMOKE_EXCLUSIVE_PENDING_JOB_REQUIRED');
}
export function assertTargetOwnership(
  record: SmokeRecord,
  job: JobRow,
  submission: SubmissionRow,
  classroomTask: ClassroomTaskRow,
): void {
  if (
    job.studentId.toString() !== record.studentId ||
    submission.studentId.toString() !== record.studentId ||
    job.submissionId.toString() !== submission._id.toString() ||
    job.classroomTaskId?.toString() !== classroomTask._id.toString() ||
    submission.classroomTaskId?.toString() !== classroomTask._id.toString() ||
    classroomTask.classroomId.toString() !== record.classroomId ||
    classroomTask.createdBy.toString() !== record.teacherId ||
    job.taskId.toString() !== classroomTask.taskId.toString() ||
    submission.taskId.toString() !== classroomTask.taskId.toString() ||
    !record.taskIds.includes(classroomTask.taskId.toString())
  )
    fail('SMOKE_TARGET_OWNERSHIP_MISMATCH');
}
export function assertEnrollmentOwnership(
  enrollments: Pick<Enrollment, 'classroomId' | 'userId'>[],
  studentId: Types.ObjectId,
  classroomIds: Types.ObjectId[],
): void {
  if (
    enrollments.some(
      (row) =>
        !row.userId.equals(studentId) ||
        !classroomIds.some((id) => id.equals(row.classroomId)),
    )
  )
    fail('SMOKE_ENROLLMENT_OWNERSHIP_MISMATCH');
}
export async function assertSyntheticAccount(
  user: UserRow | null,
  record: SmokeRecord,
  role: 'teacher' | 'student',
): Promise<void> {
  const id = role === 'teacher' ? record.teacherId : record.studentId;
  if (
    !user ||
    user._id.toString() !== id ||
    user.email !== record.namespace + '.' + role + '@example.invalid' ||
    user.status !== UserStatus.Active ||
    user.roles.length !== 1 ||
    user.roles[0] !== role ||
    !(await comparePassword(SYNTHETIC_PASSWORD, user.passwordHash))
  )
    fail('SMOKE_ACCOUNT_REQUIRES_EXPLICIT_REPLACE');
}
function statePath(namespace: string): string {
  assertNamespace(namespace);
  return resolve(
    __dirname,
    '..',
    '..',
    '.local',
    'deliverables',
    'browser-text-task-smoke',
    namespace + '.json',
  );
}
function saveRecord(record: SmokeRecord): void {
  const file = statePath(record.namespace);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(record, null, 2) + '\n', 'utf8');
}
function loadRecord(namespace: string): SmokeRecord {
  const raw: unknown = JSON.parse(readFileSync(statePath(namespace), 'utf8'));
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('namespace' in raw) ||
    raw.namespace !== namespace
  )
    fail('SMOKE_RECORD_INVALID');
  const value = raw as SmokeRecord;
  if (
    !Types.ObjectId.isValid(value.teacherId) ||
    !Types.ObjectId.isValid(value.studentId) ||
    !Array.isArray(value.taskIds) ||
    value.taskIds.some((id) => !Types.ObjectId.isValid(id)) ||
    !Number.isInteger(value.frontendPort) ||
    !Number.isInteger(value.backendPort)
  )
    fail('SMOKE_RECORD_INVALID');
  return value;
}
function readEnvironment(): {
  file: Record<string, string>;
  environment: NodeJS.ProcessEnv;
} {
  const file = parse(
    readFileSync(resolve(__dirname, '..', '.env.browser-acceptance')),
  );
  return {
    file,
    environment: createBrowserAcceptanceEnvironment(file, process.env),
  };
}
async function verifyConnection(
  connection: Connection,
  mongoUri: string | undefined,
  deadline: SmokeDeadline,
  processRole: 'ADMIN' | 'APP',
): Promise<void> {
  assertConnectedDatabaseMatchesPurpose({
    nodeEnv: 'test',
    purpose: 'browser_acceptance',
    databaseName: connection.db?.databaseName,
  });
  if (!connection.db) fail('SMOKE_DATABASE_NOT_CONNECTED');
  const primary = await readSmokePrimary(connection.db, deadline);
  // The normal APP connection does not enable command monitoring.
  const address =
    primary.connectedAddress ??
    (processRole === 'APP' ? readObject(primary.hello).me : undefined);
  if (
    typeof address !== 'string' ||
    readLocalMongoPort(address) !== primary.seedPort ||
    !isLocalSingleNodeReplicaSetPrimary(primary.hello, address)
  )
    fail('SMOKE_DATABASE_LOCAL_RS0_PRIMARY_REQUIRED');
  const { maxTimeMS, signal } = deadline.operation(5000);
  const status: unknown = await connection.db.command(
    { connectionStatus: 1, showPrivileges: false, maxTimeMS },
    { signal, readPreference: 'primary' },
  );
  const authInfo = readObject(readObject(status).authInfo);
  const rawRoles = authInfo.authenticatedUserRoles;
  if (!Array.isArray(rawRoles)) fail('SMOKE_DATABASE_ROLE_MISMATCH');
  const roles = rawRoles.map((entry: unknown) => ({
    db: stringField(entry, 'db'),
    role: stringField(entry, 'role'),
  }));
  const rawUsers = authInfo.authenticatedUsers;
  const authenticatedUsers = Array.isArray(rawUsers)
    ? rawUsers.map((entry: unknown) => ({
        user: stringField(entry, 'user'),
        db: stringField(entry, 'db'),
      }))
    : [];
  assertSmokeRole(roles, { mongoUri, authenticatedUsers });
}
function models(connection: Connection) {
  return {
    users: connection.model(User.name, UserSchema),
    courses: connection.model(Course.name, CourseSchema),
    classrooms: connection.model(Classroom.name, ClassroomSchema),
    tasks: connection.model(Task.name, TaskSchema),
    classroomTasks: connection.model(ClassroomTask.name, ClassroomTaskSchema),
    submissions: connection.model(Submission.name, SubmissionSchema),
    jobs: connection.model(AiFeedbackJob.name, AiFeedbackJobSchema),
    feedback: connection.model(Feedback.name, FeedbackSchema),
    enrollments: connection.model(Enrollment.name, EnrollmentSchema),
  };
}
function collections(connection: Connection) {
  const db = connection.db;
  if (!db) fail('SMOKE_DATABASE_NOT_CONNECTED');
  const m = models(connection);
  return {
    users: db.collection<UserRow>(m.users.collection.name),
    courses: db.collection<CourseRow>(m.courses.collection.name),
    classrooms: db.collection<ClassroomRow>(m.classrooms.collection.name),
    tasks: db.collection<TaskRow>(m.tasks.collection.name),
    classroomTasks: db.collection<ClassroomTaskRow>(
      m.classroomTasks.collection.name,
    ),
    submissions: db.collection<SubmissionRow>(m.submissions.collection.name),
    jobs: db.collection<JobRow>(m.jobs.collection.name),
    feedback: db.collection<FeedbackRow>(m.feedback.collection.name),
    enrollments: db.collection<
      IdRow & Pick<Enrollment, 'classroomId' | 'userId'>
    >(m.enrollments.collection.name),
  };
}

async function inventory(
  connection: Connection,
  record: SmokeRecord,
  deadline: SmokeDeadline,
  cleanupLegacy = false,
) {
  const store = collections(connection);
  const readOptions = () => ({
    ...deadline.operation(5000),
    readPreference: 'primary' as const,
  });
  const teacherId = new Types.ObjectId(record.teacherId);
  const studentId = new Types.ObjectId(record.studentId);
  const users = await store.users
    .find(
      { _id: { $in: [teacherId, studentId] } },
      {
        ...readOptions(),
        projection: { email: 1, roles: 1, status: 1, passwordHash: 1 },
      },
    )
    .toArray();
  for (const user of users) {
    const role = user._id.equals(teacherId) ? 'teacher' : 'student';
    if (user.email !== record.namespace + '.' + role + '@example.invalid')
      fail('SMOKE_USER_OWNERSHIP_MISMATCH');
  }
  const courses = await store.courses
    .find(
      { createdBy: teacherId },
      { ...readOptions(), projection: { createdBy: 1, code: 1 } },
    )
    .toArray();
  const tasks = await store.tasks
    .find(
      { createdBy: teacherId },
      {
        ...readOptions(),
        projection: { createdBy: 1, title: 1, status: 1, visibility: 1 },
      },
    )
    .toArray();
  const classrooms = await store.classrooms
    .find(
      { teacherId },
      {
        ...readOptions(),
        projection: { courseId: 1, teacherId: 1, name: 1, joinCode: 1 },
      },
    )
    .toArray();
  if (
    courses.some(
      (row) =>
        row.code !== record.namespace ||
        (record.courseId && row._id.toString() !== record.courseId),
    ) ||
    tasks.some(
      (row) => !isSmokeTaskTitle(row.title, record.namespace, cleanupLegacy),
    ) ||
    classrooms.some(
      (row) =>
        row.name !== record.namespace + ' 合成验收班' ||
        !courses.some((course) => course._id.equals(row.courseId)),
    )
  )
    fail('SMOKE_CONTAINER_OWNERSHIP_MISMATCH');
  const taskIds = tasks.map((row) => row._id);
  const classroomIds = classrooms.map((row) => row._id);
  const classroomTasks = await store.classroomTasks
    .find(
      {
        $or: [
          { classroomId: { $in: classroomIds } },
          { taskId: { $in: taskIds } },
        ],
      },
      {
        ...readOptions(),
        projection: { classroomId: 1, taskId: 1, createdBy: 1, status: 1 },
      },
    )
    .toArray();
  if (
    classroomTasks.some(
      (row) =>
        !row.createdBy.equals(teacherId) ||
        !classroomIds.some((id) => id.equals(row.classroomId)) ||
        !taskIds.some((id) => id.equals(row.taskId)),
    )
  )
    fail('SMOKE_CLASSROOM_TASK_OWNERSHIP_MISMATCH');
  const classroomTaskIds = classroomTasks.map((row) => row._id);
  const submissions = await store.submissions
    .find(
      {
        $or: [
          { studentId },
          { classroomTaskId: { $in: classroomTaskIds } },
          { taskId: { $in: taskIds } },
        ],
      },
      {
        ...readOptions(),
        projection: {
          studentId: 1,
          classroomTaskId: 1,
          taskId: 1,
          attemptNo: 1,
          content: 1,
        },
      },
    )
    .toArray();
  if (
    submissions.some(
      (row) =>
        !row.studentId.equals(studentId) ||
        !classroomTaskIds.some((id) => id.equals(row.classroomTaskId)) ||
        !taskIds.some((id) => id.equals(row.taskId)),
    )
  )
    fail('SMOKE_SUBMISSION_OWNERSHIP_MISMATCH');
  const submissionIds = submissions.map((row) => row._id);
  const jobs = await store.jobs
    .find(
      {
        $or: [
          { studentId },
          { submissionId: { $in: submissionIds } },
          { classroomTaskId: { $in: classroomTaskIds } },
        ],
      },
      readOptions(),
    )
    .toArray();
  const completeRecord = {
    ...record,
    classroomId: classrooms[0]?._id.toString(),
    taskIds: taskIds.map(String),
  };
  for (const job of jobs) {
    const submission = submissions.find((row) =>
      row._id.equals(job.submissionId),
    );
    const classroomTask = classroomTasks.find((row) =>
      row._id.equals(job.classroomTaskId),
    );
    if (!submission || !classroomTask) fail('SMOKE_JOB_ASSOCIATION_MISSING');
    assertTargetOwnership(completeRecord, job, submission, classroomTask);
  }
  const feedback = await store.feedback
    .find(
      { submissionId: { $in: submissionIds } },
      {
        ...readOptions(),
        projection: { submissionId: 1, createdBy: 1, source: 1, message: 1 },
      },
    )
    .toArray();
  if (feedback.some((row) => row.createdBy && !row.createdBy.equals(teacherId)))
    fail('SMOKE_FEEDBACK_OWNERSHIP_MISMATCH');
  const enrollments = await store.enrollments
    .find(
      {
        $or: [{ classroomId: { $in: classroomIds } }, { userId: studentId }],
      },
      { ...readOptions(), projection: { classroomId: 1, userId: 1 } },
    )
    .toArray();
  assertEnrollmentOwnership(enrollments, studentId, classroomIds);
  return {
    store,
    users,
    courses,
    tasks,
    classrooms,
    classroomTasks,
    submissions,
    jobs,
    feedback,
    enrollments,
  };
}
export function cleanupFilters(
  record: SmokeRecord,
  owned: {
    courseIds: string[];
    classroomIds: string[];
    taskIds: string[];
    classroomTaskIds: string[];
    submissionIds: string[];
    jobIds: string[];
    feedbackIds: string[];
    enrollmentIds: string[];
  },
) {
  const ids = (values: string[]) => ({
    $in: values.map((id) => new Types.ObjectId(id)),
  });
  return {
    feedback: {
      _id: ids(owned.feedbackIds),
      submissionId: ids(owned.submissionIds),
    },
    jobs: {
      _id: ids(owned.jobIds),
      studentId: new Types.ObjectId(record.studentId),
      submissionId: ids(owned.submissionIds),
    },
    submissions: {
      _id: ids(owned.submissionIds),
      studentId: new Types.ObjectId(record.studentId),
      classroomTaskId: ids(owned.classroomTaskIds),
    },
    classroomTasks: {
      _id: ids(owned.classroomTaskIds),
      classroomId: ids(owned.classroomIds),
      createdBy: new Types.ObjectId(record.teacherId),
    },
    tasks: {
      _id: ids(owned.taskIds),
      createdBy: new Types.ObjectId(record.teacherId),
    },
    enrollments: {
      _id: ids(owned.enrollmentIds),
      classroomId: ids(owned.classroomIds),
      userId: new Types.ObjectId(record.studentId),
    },
    classrooms: {
      _id: ids(owned.classroomIds),
      teacherId: new Types.ObjectId(record.teacherId),
    },
    courses: {
      _id: ids(owned.courseIds),
      createdBy: new Types.ObjectId(record.teacherId),
    },
    users: {
      _id: ids([record.teacherId, record.studentId]),
      email: {
        $in: [
          record.namespace + '.teacher@example.invalid',
          record.namespace + '.student@example.invalid',
        ],
      },
    },
    sessions: { userId: ids([record.teacherId, record.studentId]) },
  };
}
function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('SMOKE_HTTP_RESPONSE_INVALID');
  return value as Record<string, unknown>;
}
function stringField(value: unknown, key: string): string {
  const result = readObject(value)[key];
  if (typeof result !== 'string' || !result)
    fail('SMOKE_HTTP_RESPONSE_INVALID');
  return result;
}
async function prepare(
  connection: Connection,
  namespace: string,
  frontendPort: number,
  backendPort: number,
  deadline: SmokeDeadline,
): Promise<void> {
  if (existsSync(statePath(namespace)))
    fail('SMOKE_NAMESPACE_ALREADY_RECORDED_INSPECT_FIRST');
  const record: SmokeRecord = {
    namespace,
    frontendPort,
    backendPort,
    teacherId: new Types.ObjectId().toString(),
    studentId: new Types.ObjectId().toString(),
    taskIds: [],
  };
  saveRecord(record); // Ownership persists before the first possible write.
  const db = connection.db;
  if (!db) fail('SMOKE_DATABASE_NOT_CONNECTED');
  const m = models(connection);
  const existing = await db.collection(m.users.collection.name).countDocuments(
    {
      email: {
        $in: [
          namespace + '.teacher@example.invalid',
          namespace + '.student@example.invalid',
        ],
      },
    },
    { ...deadline.operation(5000), readPreference: 'primary' },
  );
  if (existing) fail('SMOKE_SYNTHETIC_EMAIL_ALREADY_EXISTS');
  const passwordHash = await hashPassword(
    validateNewPassword(SYNTHETIC_PASSWORD),
  );
  for (const role of ['teacher', 'student'] as const) {
    const id = role === 'teacher' ? record.teacherId : record.studentId;
    const now = new Date();
    const user = new m.users({
      _id: new Types.ObjectId(id),
      email: namespace + '.' + role + '@example.invalid',
      passwordHash,
      roles: [role],
      status: UserStatus.Active,
      name: '合成 ' + role,
      createdAt: now,
      updatedAt: now,
      __v: 0,
    });
    await user.validate();
    const remaining = deadline.remaining(5000);
    await runMongoWriteCommand(
      db,
      {
        insert: m.users.collection.name,
        documents: [user.toBSON()],
        writeConcern: { wtimeout: remaining },
      },
      remaining,
    );
  }
  let cookie = '';
  const origin = 'http://127.0.0.1:' + frontendPort;
  const request = async (
    path: string,
    body: Record<string, unknown>,
    expectedUserId?: string,
  ) => {
    const response = await fetch(origin + '/api/proxy/' + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(expectedUserId ? { 'X-Expected-User-Id': expectedUserId } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deadline.remaining(15000)),
    });
    if (!response.ok) fail('SMOKE_HTTP_' + response.status);
    if (path === 'auth/login') {
      const session = response.headers
        .getSetCookie()
        .find((header) => header.startsWith('ef_session='));
      if (!session) fail('SMOKE_LOGIN_COOKIE_MISSING');
      cookie = session.split(';')[0]; // Memory only: never persisted or logged.
    }
    return readObject(await response.json());
  };
  try {
    const teacher = await request('auth/login', {
      email: namespace + '.teacher@example.invalid',
      password: SYNTHETIC_PASSWORD,
    });
    if (stringField(teacher, 'id') !== record.teacherId)
      fail('SMOKE_LOGIN_ID_MISMATCH');
    const course = await request(
      'courses',
      {
        code: namespace,
        name: namespace + ' 合成编程验收',
        term: '2026 合成验收',
      },
      record.teacherId,
    );
    record.courseId = stringField(course, 'id');
    saveRecord(record);
    const classroom = await request(
      'classrooms',
      { courseId: record.courseId, name: namespace + ' 合成验收班' },
      record.teacherId,
    );
    record.classroomId = stringField(classroom, 'id');
    saveRecord(record);
    for (const fixtureKey of SMOKE_TASK_KEYS) {
      const task = await request(
        'learning-tasks/tasks',
        {
          title: namespace + ' ' + fixtureKey,
          description:
            '合成编程任务：将数组求和逻辑拆为 sum.js 与 main.js 两个 FILE 片段；提交独立说明并按教师意见修订。此材料仅用于工程验收。',
          knowledgeModule: '合成数组与函数',
          status: 'PUBLISHED',
          visibility: 'PRIVATE',
          rubric: {
            notes: '合成验收评阅标准：覆盖空数组及多个元素，并说明修改理由。',
          },
        },
        record.teacherId,
      );
      record.taskIds.push(stringField(task, 'id'));
      saveRecord(record);
    }
    await request('auth/logout', {}, record.teacherId);
    cookie = '';
    const student = await request('auth/login', {
      email: namespace + '.student@example.invalid',
      password: SYNTHETIC_PASSWORD,
    });
    if (stringField(student, 'id') !== record.studentId)
      fail('SMOKE_LOGIN_ID_MISMATCH');
    await request(
      'classrooms/join',
      { joinCode: stringField(classroom, 'joinCode') },
      record.studentId,
    );
    await request('auth/logout', {}, record.studentId);
    cookie = '';
  } finally {
    cookie = '';
  } // Never replay an uncertain write: inspect ownership first.
  await inspect(connection, record, deadline, true);
}
async function inspect(
  connection: Connection,
  record: SmokeRecord,
  deadline: SmokeDeadline,
  requirePrepared = false,
): Promise<void> {
  const owned = await inventory(connection, record, deadline);
  if (requirePrepared) {
    for (const role of ['teacher', 'student'] as const) {
      const id = role === 'teacher' ? record.teacherId : record.studentId;
      await assertSyntheticAccount(
        owned.users.find((row) => row._id.toString() === id) ?? null,
        record,
        role,
      );
    }
    if (
      owned.courses.length !== 1 ||
      owned.classrooms.length !== 1 ||
      owned.tasks.length !== SMOKE_TASK_KEYS.length ||
      owned.tasks.some(
        (task) =>
          task.status !== TaskStatus.Published || task.visibility !== 'PRIVATE',
      ) ||
      owned.enrollments.length !== 1 ||
      owned.classroomTasks.length ||
      owned.submissions.length ||
      owned.jobs.length
    )
      fail('SMOKE_PREPARED_SHAPE_MISMATCH');
  }
  console.log(
    JSON.stringify({
      ok: true,
      processRole: 'ADMIN',
      databaseName: connection.db?.databaseName,
      namespace: record.namespace,
      preparedVerified: requirePrepared,
      ids: {
        teacherId: record.teacherId,
        studentId: record.studentId,
        courses: owned.courses.map((row) => row._id.toString()),
        classrooms: owned.classrooms.map((row) => row._id.toString()),
        templates: owned.tasks.map((row) => ({
          id: row._id.toString(),
          title: row.title,
        })),
        classroomTasks: owned.classroomTasks.map((row) => ({
          id: row._id.toString(),
          status: row.status,
        })),
      },
      counts: {
        users: owned.users.length,
        courses: owned.courses.length,
        classrooms: owned.classrooms.length,
        tasks: owned.tasks.length,
        classroomTasks: owned.classroomTasks.length,
        submissions: owned.submissions.length,
        jobs: owned.jobs.length,
        feedback: owned.feedback.length,
        enrollments: owned.enrollments.length,
      },
      submissions: owned.submissions.map((row) => ({
        id: row._id.toString(),
        classroomTaskId: row.classroomTaskId?.toString(),
        attemptNo: row.attemptNo,
        exactVersion:
          Object.entries(SMOKE_MATERIALS).find(
            ([, material]) =>
              row.content.codeText === material.codeText &&
              row.content.submissionNote === material.submissionNote,
          )?.[0] ?? null,
      })),
      jobs: owned.jobs.map((row) => ({
        id: row._id.toString(),
        submissionId: row.submissionId.toString(),
        status: row.status,
        provider: row.provider,
        attempts: row.attempts,
      })),
      feedback: owned.feedback.map((row) => ({
        id: row._id.toString(),
        submissionId: row.submissionId.toString(),
        source: row.source,
      })),
    }),
  );
}
async function cleanup(
  connection: Connection,
  record: SmokeRecord,
  deadline: SmokeDeadline,
): Promise<void> {
  const owned = await inventory(connection, record, deadline, true);
  if (owned.jobs.some((job) => job.status === AiFeedbackJobStatus.Running))
    fail('SMOKE_IN_FLIGHT_JOB_REFUSES_CLEANUP');
  const strings = (rows: IdRow[]) => rows.map((row) => row._id.toString());
  const filters = cleanupFilters(record, {
    courseIds: strings(owned.courses),
    classroomIds: strings(owned.classrooms),
    taskIds: strings(owned.tasks),
    classroomTaskIds: strings(owned.classroomTasks),
    submissionIds: strings(owned.submissions),
    jobIds: strings(owned.jobs),
    feedbackIds: strings(owned.feedback),
    enrollmentIds: strings(owned.enrollments),
  });
  const db = connection.db;
  if (!db) fail('SMOKE_DATABASE_NOT_CONNECTED');
  const deleteOwned = async (collection: string, filter: mongo.Document) => {
    await runMongoWriteCommand(
      db,
      { delete: collection, deletes: [{ q: filter, limit: 0 }] },
      deadline.remaining(5000),
    );
  };
  for (const name of [
    'feedback',
    'jobs',
    'submissions',
    'classroomTasks',
    'tasks',
    'enrollments',
    'classrooms',
    'courses',
  ] as const)
    await deleteOwned(owned.store[name].collectionName, filters[name]);
  for (const name of ['sessions', 'passwordresettokens'])
    await deleteOwned(name, filters.sessions);
  await deleteOwned(owned.store.users.collectionName, filters.users);
  await inspect(connection, record, deadline);
  const residual = await inventory(connection, record, deadline, true);
  if (
    residual.users.length ||
    residual.courses.length ||
    residual.classrooms.length ||
    residual.tasks.length ||
    residual.classroomTasks.length ||
    residual.submissions.length ||
    residual.jobs.length ||
    residual.feedback.length ||
    residual.enrollments.length
  )
    fail('SMOKE_CLEANUP_RESIDUAL');
  for (const name of ['sessions', 'passwordresettokens'])
    if (
      await db.collection(name).countDocuments(filters.sessions, {
        ...deadline.operation(5000),
        readPreference: 'primary',
      })
    )
      fail('SMOKE_AUTH_RESIDUAL');
  console.log(
    JSON.stringify({
      ok: true,
      namespace: record.namespace,
      cleanup: 'completed',
      ownResidual: 0,
    }),
  );
}
async function processAi(
  record: SmokeRecord,
  jobId: string,
  deadline: SmokeDeadline,
): Promise<void> {
  if (!Types.ObjectId.isValid(jobId)) fail('SMOKE_JOB_ID_INVALID');
  process.env = readEnvironment().environment;
  const load = createRequire(__filename); // App imports follow the dedicated-file gate.
  const { NestFactory } = await import('@nestjs/core');
  const { ConfigService } = await import('@nestjs/config');
  const { getConnectionToken } = await import('@nestjs/mongoose');
  const { AppModule } = load('../src/app.module') as {
    AppModule: Type<unknown>;
  };
  const { AiFeedbackProcessor } = load(
    '../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service',
  ) as typeof import('../src/modules/learning-tasks/ai-feedback/services/ai-feedback-processor.service');
  let app: INestApplicationContext | undefined;
  try {
    app = await NestFactory.createApplicationContext(AppModule, {
      abortOnError: false,
      logger: false,
    });
    const config = app.get(ConfigService);
    if (
      config.get('AI_FEEDBACK_PROVIDER') !== 'stub' ||
      config.get('AI_FEEDBACK_WORKER_ENABLED') !== false ||
      config.get('AI_FEEDBACK_DEBUG_ENABLED') !== 'false' ||
      config.get('mongo.purpose') !== 'browser_acceptance'
    )
      fail('SMOKE_PROCESSOR_CONFIGURATION_MISMATCH');
    const connection = app.get<Connection>(getConnectionToken());
    await verifyConnection(
      connection,
      config.get<string>('mongo.uri'),
      deadline,
      'APP',
    );
    const owned = await inventory(connection, record, deadline);
    const job = owned.jobs.find((row) => row._id.toString() === jobId);
    if (!job) fail('SMOKE_TARGET_JOB_NOT_OWNED');
    // processOnce is global. The operator must serialize producers/consumers in
    // an exclusive acceptance window; the following query is not a lock.
    const pending = await owned.store.jobs
      .find(
        {
          status: {
            $in: [
              AiFeedbackJobStatus.Pending,
              AiFeedbackJobStatus.Failed,
              AiFeedbackJobStatus.Running,
            ],
          },
        },
        {
          ...deadline.operation(5000),
          readPreference: 'primary',
          projection: { status: 1, budgetVersion: 1, attempts: 1 },
        },
      )
      .toArray();
    assertExclusiveJob(jobId, pending);
    deadline.remaining(SMOKE_TOTAL_MS);
    const result = await app.get(AiFeedbackProcessor).processOnce(1);
    const actual = await owned.store.jobs.findOne(
      { _id: new Types.ObjectId(jobId) },
      {
        ...deadline.operation(5000),
        readPreference: 'primary',
        projection: { status: 1, provider: 1, attempts: 1, requests: 1 },
      },
    );
    const feedback = await owned.store.feedback.countDocuments(
      {
        submissionId: job.submissionId,
        source: FeedbackSource.AI,
      },
      { ...deadline.operation(5000), readPreference: 'primary' },
    );
    if (
      result.processed !== 1 ||
      result.succeeded !== 1 ||
      result.failed !== 0 ||
      result.dead !== 0 ||
      actual?.status !== AiFeedbackJobStatus.Succeeded ||
      actual.provider !== 'stub' ||
      actual.requests?.length ||
      feedback < 1
    )
      fail('SMOKE_PROCESSOR_RESULT_MISMATCH');
    console.log(
      JSON.stringify({
        ok: true,
        processRole: 'APP',
        databaseName: connection.db?.databaseName,
        namespace: record.namespace,
        targetJobId: jobId,
        nonterminalBefore: 1,
        result,
        status: actual.status,
        provider: actual.provider,
        realModelCalled: false,
        feedbackCount: feedback,
      }),
    );
  } finally {
    if (app) await app.close();
  }
}
async function main(deadline: SmokeDeadline): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || !command) {
    console.log(
      'browser:text-smoke prepare|replace|inspect|process-ai|cleanup --namespace b1-2-<unique> [--frontend-port 3100 --backend-port 5100] [--prepared] [--job-id <id> --confirm-exclusive <namespace>] [--confirm-namespace <namespace>]',
    );
    return;
  }
  const option = (name: string) => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const namespace = option('--namespace') ?? '';
  assertNamespace(namespace);
  if (
    !['prepare', 'replace', 'inspect', 'process-ai', 'cleanup'].includes(
      command,
    )
  )
    fail('SMOKE_COMMAND_INVALID');
  if (
    (command === 'cleanup' || command === 'replace') &&
    option('--confirm-namespace') !== namespace
  )
    fail('SMOKE_CLEANUP_CONFIRMATION_REQUIRED');
  if (command === 'process-ai') {
    if (option('--confirm-exclusive') !== namespace)
      fail('SMOKE_EXCLUSIVE_WINDOW_CONFIRMATION_REQUIRED');
    await processAi(loadRecord(namespace), option('--job-id') ?? '', deadline);
    return;
  }
  const { file, environment } = readEnvironment();
  process.env = environment;
  let connection: Connection | undefined;
  try {
    const connectTimeoutMS = deadline.remaining(5000);
    connection = mongoose.createConnection(file.MONGO_URI, {
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: connectTimeoutMS,
      connectTimeoutMS,
      socketTimeoutMS: deadline.remaining(10000),
      monitorCommands: true,
      retryReads: false,
      retryWrites: false,
    });
    await connection.asPromise();
    await verifyConnection(connection, file.MONGO_URI, deadline, 'ADMIN');
    if (command === 'prepare') {
      const frontendPort = Number(option('--frontend-port') ?? 3100);
      const backendPort = Number(option('--backend-port') ?? 5100);
      if (
        ![frontendPort, backendPort].every(
          (port) => Number.isInteger(port) && port > 1024 && port < 65536,
        ) ||
        frontendPort === backendPort ||
        [frontendPort, backendPort].some(
          (port) => port === 3000 || port === 5000,
        )
      )
        fail('SMOKE_PORT_INVALID');
      await prepare(connection, namespace, frontendPort, backendPort, deadline);
    } else if (command === 'replace') {
      const previous = loadRecord(namespace);
      await cleanup(connection, previous, deadline);
      unlinkSync(statePath(namespace));
      await prepare(
        connection,
        namespace,
        previous.frontendPort,
        previous.backendPort,
        deadline,
      );
    } else if (command === 'inspect')
      await inspect(
        connection,
        loadRecord(namespace),
        deadline,
        args.includes('--prepared'),
      );
    else await cleanup(connection, loadRecord(namespace), deadline);
  } finally {
    if (connection) await connection.close();
  }
}
if (require.main === module) {
  const deadline = createSmokeDeadline();
  const watchdog = setTimeout(() => {
    console.error(
      JSON.stringify({
        ok: false,
        code: 'SMOKE_TIMED_OUT_AUDIT_BEFORE_RETRY',
        sideEffects: 'unknown',
      }),
    );
    process.exit(124);
  }, SMOKE_TOTAL_MS);
  void main(deadline)
    .catch((error: unknown) => {
      console.error(
        JSON.stringify({
          ok: false,
          code:
            error instanceof SmokeDeadlineExpiredError
              ? 'SMOKE_TIMED_OUT_AUDIT_BEFORE_RETRY'
              : error instanceof DatabaseGateError
                ? error.code
                : 'SMOKE_COMMAND_FAILED_INSPECT_BEFORE_RETRY',
        }),
      );
      process.exitCode = error instanceof SmokeDeadlineExpiredError ? 124 : 1;
    })
    .finally(() => clearTimeout(watchdog));
}

import { InternalServerErrorException } from '@nestjs/common';
import { Model, PipelineStage, Types } from 'mongoose';
import type { Connection } from 'mongoose';
import { Classroom, ClassroomStatus } from '../schemas/classroom.schema';
import { ClassroomTask } from '../classroom-tasks/schemas/classroom-task.schema';
import {
  CLASSROOM_TASK_STATUS_ACTIVE,
  CLASSROOM_TASK_STATUS_CLOSED,
} from '../classroom-tasks/classroom-task-status.constants';
import { Submission } from '../../learning-tasks/schemas/submission.schema';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../../learning-tasks/schemas/feedback.schema';
import { TaskStatus } from '../../learning-tasks/schemas/task.schema';
import { AiFeedbackJobService } from '../../learning-tasks/ai-feedback/services/ai-feedback-job.service';
import { AiFeedbackStatus } from '../../learning-tasks/ai-feedback/interfaces/ai-feedback-status.enum';
import { EnrollmentService } from '../enrollments/services/enrollment.service';
import { StudentLearningDashboardService } from './student-learning-dashboard.service';
import { User } from '../../users/schemas/user.schema';
import { Course } from '../../courses/schemas/course.schema';

type ClassroomFixture = {
  _id: Types.ObjectId;
  name: string;
  courseId: Types.ObjectId;
  teacherId?: Types.ObjectId;
  status: string;
};

type TeacherFixture = {
  _id: Types.ObjectId;
  name?: string;
  employeeNo?: string;
};

type CourseFixture = {
  _id: Types.ObjectId;
  name?: string;
  term?: string;
  code?: string;
};

type ClassroomTaskFixture = {
  _id: Types.ObjectId;
  classroomId: Types.ObjectId;
  taskId: Types.ObjectId;
  status?: string;
  taskStatus?: string;
  title: string;
  publishedAt?: unknown;
  dueAt?: unknown;
};

type LatestSubmissionFixture = {
  _id: Types.ObjectId;
  attemptNo?: number | null;
  createdAt?: Date | null;
};

type SubmissionStatsFixture = {
  _id: Types.ObjectId;
  count: number;
  latest: LatestSubmissionFixture;
  hasInvalidCreatedAt?: boolean;
};

type FeedbackFixture = {
  submissionId: Types.ObjectId;
  source: FeedbackSource;
  severity: FeedbackSeverity;
};

type HarnessData = {
  studentId?: Types.ObjectId;
  classrooms?: ClassroomFixture[];
  classroomTasks?: ClassroomTaskFixture[];
  submissionStats?: SubmissionStatsFixture[];
  feedbacks?: FeedbackFixture[];
  users?: TeacherFixture[];
  courses?: CourseFixture[];
  studentRoles?: string[];
};

const objectId = () => new Types.ObjectId();
const DAY_MS = 24 * 60 * 60 * 1000;
const addDays = (days: number) => new Date(Date.now() + days * DAY_MS);

const makeQuery = <T>(result: T) => {
  const chain = {
    sort: jest.fn(),
    skip: jest.fn(),
    limit: jest.fn(),
    select: jest.fn(),
    session: jest.fn(),
    setOptions: jest.fn(),
    lean: jest.fn(),
    exec: jest.fn().mockResolvedValue(result),
  };
  chain.sort.mockReturnValue(chain);
  chain.skip.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  chain.select.mockReturnValue(chain);
  chain.session.mockReturnValue(chain);
  chain.setOptions.mockReturnValue(chain);
  chain.lean.mockReturnValue(chain);
  return chain;
};

const makeAggregate = <T>(result: T) => ({
  exec: jest.fn().mockResolvedValue(result),
});

const toIdSet = (values: Types.ObjectId[]) =>
  new Set(values.map((value) => value.toString()));

const submissionStatsFor = (
  submission: LatestSubmissionFixture & { classroomTaskId: Types.ObjectId },
  count = 1,
): SubmissionStatsFixture => ({
  _id: submission.classroomTaskId,
  count,
  latest: {
    _id: submission._id,
    attemptNo: submission.attemptNo,
    createdAt: submission.createdAt,
  },
});

const createHarness = (data: HarnessData = {}) => {
  const studentId = data.studentId ?? objectId();
  const classroomId =
    data.classrooms?.[0]?._id ??
    data.classroomTasks?.[0]?.classroomId ??
    objectId();
  const taskId = data.classroomTasks?.[0]?.taskId ?? objectId();
  const classroomTaskId =
    data.classroomTasks?.[0]?._id ??
    data.submissionStats?.[0]?._id ??
    objectId();
  const classroom: ClassroomFixture = {
    _id: classroomId,
    name: 'Class A',
    courseId: objectId(),
    teacherId: objectId(),
    status: ClassroomStatus.Active,
  };
  const classroomTask: ClassroomTaskFixture = {
    _id: classroomTaskId,
    classroomId,
    taskId,
    status: CLASSROOM_TASK_STATUS_ACTIVE,
    title: 'Task A',
    publishedAt: addDays(-1),
  };
  const classrooms = (data.classrooms ?? [classroom]).map((item) => ({
    ...item,
    teacherId: item.teacherId ?? objectId(),
  }));
  const users =
    data.users ??
    classrooms.map((item) => ({
      _id: item.teacherId,
      name: 'Teacher A',
      employeeNo: 'T-001',
    }));
  const courses =
    data.courses ??
    classrooms.map((item) => ({
      _id: item.courseId,
      name: 'Course A',
      term: '2026-Spring',
      code: 'CS101',
    }));
  const classroomTasks = (data.classroomTasks ?? [classroomTask]).map(
    (task) => ({
      ...task,
      status: Object.prototype.hasOwnProperty.call(task, 'status')
        ? task.status
        : CLASSROOM_TASK_STATUS_ACTIVE,
    }),
  );
  const feedbacks = data.feedbacks ?? [];
  const filterClassrooms = (filter: Record<string, unknown>) => {
    const idFilter = filter._id as { $in?: Types.ObjectId[] } | undefined;
    const status = (filter.status as { $eq?: string } | undefined)?.$eq;
    const ids = toIdSet(idFilter?.$in ?? []);
    return classrooms.filter(
      (item) =>
        (ids.size === 0 || ids.has(item._id.toString())) &&
        (!status || item.status === status),
    );
  };
  const filterUsers = (filter: Record<string, unknown>) => {
    const idFilter = filter._id as { $in?: Types.ObjectId[] } | undefined;
    const ids = toIdSet(idFilter?.$in ?? []);
    return users.filter(
      (item) => ids.size === 0 || ids.has(item._id.toString()),
    );
  };
  const filterCourses = (filter: Record<string, unknown>) => {
    const idFilter = filter._id as { $in?: Types.ObjectId[] } | undefined;
    const ids = toIdSet(idFilter?.$in ?? []);
    return courses.filter(
      (item) => ids.size === 0 || ids.has(item._id.toString()),
    );
  };
  const filterClassroomTasks = (pipeline: unknown[]) => {
    const firstStage = pipeline[0] as
      | {
          $match?: {
            classroomId?: { $in?: Types.ObjectId[] };
            status?: { $eq?: string };
          };
        }
      | undefined;
    const match = firstStage?.$match ?? {};
    const ids = toIdSet(match.classroomId?.$in ?? []);
    const taskStatusStage = pipeline.find((stage) => {
      const matchRecord = (stage as { $match?: Record<string, unknown> })
        .$match;
      return Boolean(matchRecord?.['task.status']);
    }) as { $match?: { 'task.status'?: string } } | undefined;
    const taskStatus = taskStatusStage?.$match?.['task.status'];
    return classroomTasks.filter(
      (task) =>
        (ids.size === 0 || ids.has(task.classroomId.toString())) &&
        (!match.status?.$eq || task.status === match.status.$eq) &&
        (!taskStatus ||
          (task.taskStatus ?? TaskStatus.Published) === taskStatus),
    );
  };
  const classroomModel = {
    modelName: Classroom.name,
    find: jest.fn((filter: Record<string, unknown>) =>
      makeQuery(filterClassrooms(filter)),
    ),
    countDocuments: jest
      .fn()
      .mockImplementation((filter: Record<string, unknown>) =>
        Promise.resolve(filterClassrooms(filter).length),
      ),
  };
  const classroomTaskModel = {
    modelName: ClassroomTask.name,
    aggregate: jest.fn<
      ReturnType<typeof makeAggregate<unknown[]>>,
      [unknown[], object?]
    >((pipeline) => {
      const matchedTasks = filterClassroomTasks(pipeline);
      const hasGroupStage = pipeline.some((stage) =>
        Boolean((stage as { $group?: unknown }).$group),
      );
      if (hasGroupStage) {
        const grouped = Array.from(
          new Map(
            matchedTasks.map((task) => [
              task.classroomId.toString(),
              { _id: task.classroomId },
            ]),
          ).values(),
        );
        return makeAggregate(grouped);
      }
      return makeAggregate(
        matchedTasks.map(
          ({ _id, classroomId, taskId, publishedAt, dueAt, title }) => ({
            _id,
            classroomId,
            taskId,
            publishedAt,
            dueAt,
            taskSnapshot: { title },
          }),
        ),
      );
    }),
  };
  const courseModel = {
    modelName: Course.name,
    find: jest.fn((filter: Record<string, unknown>) =>
      makeQuery(filterCourses(filter)),
    ),
  };
  const submissionModel = {
    modelName: Submission.name,
    aggregate: jest.fn<
      ReturnType<typeof makeAggregate<SubmissionStatsFixture[]>>,
      [PipelineStage[], object?]
    >(() =>
      makeAggregate(
        (data.submissionStats ?? []).map((row) => ({
          hasInvalidCreatedAt: false,
          ...row,
        })),
      ),
    ),
  };
  const userModel = {
    modelName: User.name,
    findById: jest.fn(() =>
      makeQuery({ roles: data.studentRoles ?? ['student'] }),
    ),
    find: jest.fn((filter: Record<string, unknown>) =>
      makeQuery(filterUsers(filter)),
    ),
  };
  const feedbackModel = {
    modelName: Feedback.name,
    find: jest.fn((filter: Record<string, unknown>) => {
      const submissionFilter = filter.submissionId as {
        $in?: Types.ObjectId[];
      };
      const sourceFilter = filter.source as { $in?: FeedbackSource[] };
      const submissionIds = new Set(
        (submissionFilter.$in ?? []).map((id) => id.toString()),
      );
      const sources = new Set(sourceFilter.$in ?? []);
      return makeQuery(
        feedbacks.filter(
          (feedback) =>
            submissionIds.has(feedback.submissionId.toString()) &&
            sources.has(feedback.source),
        ),
      );
    }),
  };
  const enrollmentService = {
    listActiveClassroomIdsByUser: jest
      .fn()
      .mockResolvedValue(classrooms.map((item) => item._id)),
  };
  const aiFeedbackJobService = {
    getStatusMapBySubmissionIds: jest.fn().mockResolvedValue(new Map()),
  };
  const transactionSession = {
    startTransaction: jest.fn(),
    inTransaction: jest.fn().mockReturnValue(true),
    abortTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    endSession: jest.fn().mockResolvedValue(undefined),
  };
  const transactionModels: Record<string, unknown> = {
    [Classroom.name]: classroomModel,
    [ClassroomTask.name]: classroomTaskModel,
    [Course.name]: courseModel,
    [Submission.name]: submissionModel,
    [User.name]: userModel,
    [Feedback.name]: feedbackModel,
  };
  const transactionConnection = {
    startSession: jest.fn().mockResolvedValue(transactionSession),
    models: transactionModels,
    model: jest.fn((name: string) => transactionModels[name]),
  };

  const service = new StudentLearningDashboardService(
    classroomModel as unknown as Model<Classroom>,
    courseModel as unknown as Model<Course>,
    classroomTaskModel as unknown as Model<ClassroomTask>,
    submissionModel as unknown as Model<Submission>,
    feedbackModel as unknown as Model<Feedback>,
    userModel as unknown as Model<User>,
    enrollmentService as unknown as EnrollmentService,
    aiFeedbackJobService as unknown as AiFeedbackJobService,
    transactionConnection as unknown as Connection,
  );

  return {
    service,
    classroomModel,
    courseModel,
    classroomTaskModel,
    submissionModel,
    feedbackModel,
    userModel,
    enrollmentService,
    aiFeedbackJobService,
    transactionSession,
    transactionConnection,
    ids: { studentId, classroomId, taskId, classroomTaskId },
  };
};

describe('StudentLearningDashboardService', () => {
  const getFirstTask = async (
    service: StudentLearningDashboardService,
    studentId: Types.ObjectId,
  ) => {
    const dashboard = await service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );
    return dashboard.items[0].tasks[0];
  };

  it('retains the student-role rejection before querying enrollment or tasks', async () => {
    const harness = createHarness({ studentRoles: ['teacher'] });
    await expect(
      harness.service.getMyLearningDashboard(
        {},
        harness.ids.studentId.toString(),
      ),
    ).rejects.toThrow('Not allowed to join classrooms');
    expect(
      harness.enrollmentService.listActiveClassroomIdsByUser,
    ).not.toHaveBeenCalled();
    expect(harness.classroomTaskModel.aggregate).not.toHaveBeenCalled();
  });

  it('rejects a visible task with a blank published title as a generic data error', async () => {
    const harness = createHarness({
      classroomTasks: [
        {
          _id: objectId(),
          classroomId: objectId(),
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: ' \t',
          publishedAt: addDays(-1),
        },
      ],
    });

    await expect(
      harness.service.getMyLearningDashboard(
        {},
        harness.ids.studentId.toString(),
      ),
    ).rejects.toMatchObject({
      status: 500,
      message: 'Internal Server Error',
    });
  });

  it('returns classroom course summary for each classroom item', async () => {
    const courseId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: objectId(),
          name: 'Class A',
          courseId,
          teacherId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      courses: [
        {
          _id: courseId,
          name: '程序设计基础',
          term: '2026 春',
          code: 'CS101',
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      harness.ids.studentId.toString(),
    );

    expect(dashboard.items[0].classroom).toMatchObject({
      id: harness.ids.classroomId.toString(),
      courseId: courseId.toString(),
      course: {
        id: courseId.toString(),
        name: '程序设计基础',
        term: '2026 春',
        code: 'CS101',
      },
    });
    const courseFilter = harness.courseModel.find.mock.calls[0][0] as {
      _id: { $in: Types.ObjectId[] };
    };
    expect(courseFilter._id.$in.map((id) => id.toString())).toEqual([
      courseId.toString(),
    ]);
  });

  it('keeps classroom items and returns null course fields when course record is missing', async () => {
    const existingCourseId = objectId();
    const missingCourseId = objectId();
    const firstClassroomId = objectId();
    const secondClassroomId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: firstClassroomId,
          name: 'Existing Course Class',
          courseId: existingCourseId,
          teacherId: objectId(),
          status: ClassroomStatus.Active,
        },
        {
          _id: secondClassroomId,
          name: 'Missing Course Class',
          courseId: missingCourseId,
          teacherId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: objectId(),
          classroomId: firstClassroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Task A',
          publishedAt: addDays(-1),
        },
        {
          _id: objectId(),
          classroomId: secondClassroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Task B',
          publishedAt: addDays(-1),
        },
      ],
      courses: [
        {
          _id: existingCourseId,
          name: 'Data Structures',
          term: '2026-Fall',
          code: 'CS201',
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      harness.ids.studentId.toString(),
    );
    const firstClassroom = dashboard.items[0].classroom;
    const secondClassroom = dashboard.items[1].classroom;

    expect(firstClassroom).toMatchObject({
      name: 'Existing Course Class',
      course: {
        id: existingCourseId.toString(),
        name: 'Data Structures',
        term: '2026-Fall',
        code: 'CS201',
      },
    });
    expect(secondClassroom).toMatchObject({
      name: 'Missing Course Class',
      course: {
        id: missingCourseId.toString(),
        name: null,
        term: null,
        code: null,
      },
    });
    const courseFilter = harness.courseModel.find.mock.calls[0][0] as {
      _id: { $in: Types.ObjectId[] };
    };
    expect(courseFilter._id.$in.map((id) => id.toString()).sort()).toEqual(
      [existingCourseId.toString(), missingCourseId.toString()].sort(),
    );
  });

  it('normalizes blank course fields to null', async () => {
    const courseId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: objectId(),
          name: 'Blank Course Fields Class',
          courseId,
          teacherId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      courses: [
        {
          _id: courseId,
          name: '   ',
          term: '',
          code: '  ',
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      harness.ids.studentId.toString(),
    );

    expect(dashboard.items[0].classroom).toMatchObject({
      course: {
        id: courseId.toString(),
        name: null,
        term: null,
        code: null,
      },
    });
  });

  it('returns classroom teacher summary for each classroom item', async () => {
    const teacherId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: objectId(),
          name: 'Class A',
          courseId: objectId(),
          teacherId,
          status: ClassroomStatus.Active,
        },
      ],
      users: [
        {
          _id: teacherId,
          name: '王老师',
          employeeNo: 'EMP-001',
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      harness.ids.studentId.toString(),
    );

    expect(dashboard.items[0].classroom).toMatchObject({
      id: harness.ids.classroomId.toString(),
      teacher: {
        id: teacherId.toString(),
        name: '王老师',
        employeeNo: 'EMP-001',
      },
    });
    const teacherFilter = harness.userModel.find.mock.calls[0][0] as {
      _id: { $in: Types.ObjectId[] };
    };
    expect(teacherFilter._id.$in.map((id) => id.toString())).toEqual([
      teacherId.toString(),
    ]);
  });

  it('keeps classroom items and returns null teacher fields when teacher user is missing or blank', async () => {
    const teacherId = objectId();
    const missingTeacherId = objectId();
    const firstClassroomId = objectId();
    const secondClassroomId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: firstClassroomId,
          name: 'Named Teacher Class',
          courseId: objectId(),
          teacherId,
          status: ClassroomStatus.Active,
        },
        {
          _id: secondClassroomId,
          name: 'Missing Teacher Class',
          courseId: objectId(),
          teacherId: missingTeacherId,
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: objectId(),
          classroomId: firstClassroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Task A',
          publishedAt: addDays(-1),
        },
        {
          _id: objectId(),
          classroomId: secondClassroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Task B',
          publishedAt: addDays(-1),
        },
      ],
      users: [
        {
          _id: teacherId,
          name: '   ',
          employeeNo: '',
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      harness.ids.studentId.toString(),
    );
    const firstClassroom = dashboard.items[0].classroom;
    const secondClassroom = dashboard.items[1].classroom;

    expect(firstClassroom).toMatchObject({
      name: 'Named Teacher Class',
      teacher: {
        id: teacherId.toString(),
        name: null,
        employeeNo: null,
      },
    });
    expect(secondClassroom).toMatchObject({
      name: 'Missing Teacher Class',
      teacher: {
        id: missingTeacherId.toString(),
        name: null,
        employeeNo: null,
      },
    });
    const teacherFilter = harness.userModel.find.mock.calls[0][0] as {
      _id: { $in: Types.ObjectId[] };
    };
    expect(teacherFilter._id.$in.map((id) => id.toString()).sort()).toEqual(
      [teacherId.toString(), missingTeacherId.toString()].sort(),
    );
  });

  it('returns NOT_SUBMITTED when the student has no submissions', async () => {
    const {
      service,
      feedbackModel,
      aiFeedbackJobService,
      transactionConnection,
      ids,
    } = createHarness();

    const task = await getFirstTask(service, ids.studentId);

    expect(task.myLatestSubmission).toBeNull();
    expect(task.mySubmissionsCount).toBe(0);
    expect(task.completionStatus).toEqual({
      status: 'NOT_SUBMITTED',
      severity: null,
      source: null,
      latestSubmissionId: null,
      teacherFeedbackCount: 0,
      aiFeedbackCount: 0,
      teacherWorstSeverity: null,
      aiWorstSeverity: null,
    });
    expect(feedbackModel.find).not.toHaveBeenCalled();
    expect(transactionConnection.startSession).toHaveBeenCalledTimes(1);
    expect(
      aiFeedbackJobService.getStatusMapBySubmissionIds,
    ).not.toHaveBeenCalled();
  });

  it.each([AiFeedbackStatus.NotRequested, AiFeedbackStatus.Succeeded])(
    'keeps %s with NO_FEEDBACK when feedback is empty',
    async (status) => {
      const submission = {
        _id: objectId(),
        classroomTaskId: objectId(),
        taskId: objectId(),
        studentId: objectId(),
        attemptNo: 1,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      };
      const harness = createHarness({
        studentId: submission.studentId,
        submissionStats: [submissionStatsFor(submission)],
      });
      if (status === AiFeedbackStatus.Succeeded) {
        harness.aiFeedbackJobService.getStatusMapBySubmissionIds.mockResolvedValue(
          new Map([[submission._id.toString(), status]]),
        );
      }

      const task = await getFirstTask(harness.service, harness.ids.studentId);

      expect(task.myLatestSubmission?.aiFeedbackStatus).toBe(status);
      expect(task.completionStatus).toMatchObject({
        status: 'NO_FEEDBACK',
        severity: null,
        source: null,
        latestSubmissionId: submission._id.toString(),
        aiFeedbackCount: 0,
      });
    },
  );

  it('scopes submission stats to the student and scalar classroom task IDs', async () => {
    const classroomTaskId = objectId();
    const studentId = objectId();
    const latestSubmission = {
      _id: objectId(),
      classroomTaskId,
      attemptNo: 2,
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
    };
    const harness = createHarness({
      studentId,
      submissionStats: [submissionStatsFor(latestSubmission, 2)],
      feedbacks: [
        {
          submissionId: latestSubmission._id,
          source: FeedbackSource.Teacher,
          severity: FeedbackSeverity.Info,
        },
      ],
    });

    const task = await getFirstTask(harness.service, studentId);

    expect(harness.submissionModel.aggregate).toHaveBeenCalledTimes(1);
    const session = harness.transactionSession;
    expect(
      harness.enrollmentService.listActiveClassroomIdsByUser,
    ).toHaveBeenCalledWith(
      studentId.toString(),
      expect.objectContaining({ session }),
    );
    const userRead = harness.userModel.findById.mock.results[0];
    const classroomRead = harness.classroomModel.find.mock.results[0];
    if (userRead?.type !== 'return' || classroomRead?.type !== 'return') {
      throw new Error('Expected a dashboard query');
    }
    expect(userRead.value.session).toHaveBeenCalledWith(session);
    expect(classroomRead.value.session).toHaveBeenCalledWith(session);
    expect(classroomRead.value.select).toHaveBeenCalledWith(
      '_id name courseId teacherId status',
    );
    expect(classroomRead.value.sort).toHaveBeenCalledWith({
      createdAt: -1,
      _id: 1,
    });
    expect(harness.classroomTaskModel.aggregate.mock.calls[0][1]).toMatchObject(
      { session },
    );
    expect(harness.submissionModel.aggregate.mock.calls[0][1]).toMatchObject({
      session,
    });
    expect(harness.submissionModel.aggregate.mock.calls[0][0][0]).toEqual({
      $match: {
        classroomTaskId: { $in: [classroomTaskId] },
        $expr: { $eq: [{ $type: '$classroomTaskId' }, 'objectId'] },
        studentId,
      },
    });
    expect(task.mySubmissionsCount).toBe(2);
    expect(task.myLatestSubmission?.submissionId).toBe(
      latestSubmission._id.toString(),
    );
    expect(task.completionStatus).toMatchObject({
      status: 'QUALIFIED',
      source: FeedbackSource.Teacher,
      latestSubmissionId: latestSubmission._id.toString(),
      teacherFeedbackCount: 1,
    });
    expect(
      harness.aiFeedbackJobService.getStatusMapBySubmissionIds,
    ).toHaveBeenCalledTimes(1);
    expect(
      harness.aiFeedbackJobService.getStatusMapBySubmissionIds,
    ).toHaveBeenCalledWith(
      [latestSubmission._id],
      'primary',
      expect.objectContaining({ session: harness.transactionSession }),
    );
    expect(harness.transactionConnection.startSession).toHaveBeenCalledTimes(1);
    const feedbackRead = harness.feedbackModel.find.mock.results[0];
    if (feedbackRead?.type !== 'return') {
      throw new Error('Expected a feedback query');
    }
    expect(feedbackRead.value.session).toHaveBeenCalledWith(
      harness.transactionSession,
    );
  });

  it('selects the top attempt with a date tie-breaker and preserves the original projected fields', async () => {
    const { service, submissionModel, ids } = createHarness();

    await getFirstTask(service, ids.studentId);

    const [, project, group] = submissionModel.aggregate.mock.calls[0][0];
    expect(project).toMatchObject({
      $project: {
        _id: 1,
        classroomTaskId: 1,
        attemptNo: 1,
        createdAt: 1,
        validCreatedAt: {
          $and: [
            { $eq: [{ $type: '$createdAt' }, 'date'] },
            { $gte: ['$createdAt', new Date(-8640000000000000)] },
            { $lte: ['$createdAt', new Date(8640000000000000)] },
          ],
        },
      },
    });
    expect(group).toEqual({
      $group: {
        _id: '$classroomTaskId',
        count: { $sum: 1 },
        hasInvalidCreatedAt: { $max: { $not: ['$validCreatedAt'] } },
        latest: {
          $top: {
            sortBy: {
              validAttemptNo: 1,
              attemptNo: -1,
              createdAt: -1,
            },
            output: {
              _id: '$_id',
              attemptNo: '$attemptNo',
              createdAt: '$createdAt',
            },
          },
        },
      },
    });
    if (
      !('$group' in group) ||
      !('latest' in group.$group) ||
      !('$top' in group.$group.latest)
    ) {
      throw new Error('Expected the latest submission accumulator');
    }
    expect(Object.keys(group.$group.latest.$top.sortBy)).toEqual([
      'validAttemptNo',
      'attemptNo',
      'createdAt',
    ]);
  });

  it.each([
    ['missing', {}],
    ['explicit null', { attemptNo: null }],
  ])(
    'rejects %s attemptNo in the dashboard selection',
    async (_label, fields) => {
      const { service, ids } = createHarness({
        submissionStats: [
          {
            _id: objectId(),
            count: 1,
            latest: { _id: objectId(), createdAt: new Date(0), ...fields },
          },
        ],
      });

      await expect(getFirstTask(service, ids.studentId)).rejects.toThrow(
        InternalServerErrorException,
      );
    },
  );

  it.each([false, true])(
    'preserves epoch dates and rejects an invalid losing candidate when the witness is %s',
    async (hasInvalidCreatedAt) => {
      const { service, ids } = createHarness({
        submissionStats: [
          {
            _id: objectId(),
            count: 2,
            hasInvalidCreatedAt,
            latest: { _id: objectId(), attemptNo: 2, createdAt: new Date(0) },
          },
        ],
      });

      const response = getFirstTask(service, ids.studentId);
      if (hasInvalidCreatedAt) {
        await expect(response).rejects.toThrow(InternalServerErrorException);
      } else {
        await expect(response).resolves.toMatchObject({
          myLatestSubmission: { createdAt: '1970-01-01T00:00:00.000Z' },
        });
      }
    },
  );

  it.each([
    [FeedbackSeverity.Info, 'QUALIFIED'],
    [FeedbackSeverity.Warn, 'QUALIFIED_WITH_WARNINGS'],
    [FeedbackSeverity.Error, 'UNQUALIFIED'],
  ])('maps latest AI %s feedback to %s', async (severity, expectedStatus) => {
    const submission = {
      _id: objectId(),
      classroomTaskId: objectId(),
      taskId: objectId(),
      studentId: objectId(),
      attemptNo: 1,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const harness = createHarness({
      studentId: submission.studentId,
      classroomTasks: [
        {
          _id: submission.classroomTaskId,
          classroomId: objectId(),
          taskId: submission.taskId,
          title: 'Task A',
          publishedAt: addDays(-1),
        },
      ],
      submissionStats: [submissionStatsFor(submission)],
      feedbacks: [
        {
          submissionId: submission._id,
          source: FeedbackSource.AI,
          severity,
        },
      ],
    });

    const task = await getFirstTask(harness.service, harness.ids.studentId);

    expect(task.completionStatus).toMatchObject({
      status: expectedStatus,
      severity,
      source: FeedbackSource.AI,
      aiFeedbackCount: 1,
      aiWorstSeverity: severity,
    });
  });

  it('lets teacher INFO override AI ERROR on the latest submission', async () => {
    const submission = {
      _id: objectId(),
      classroomTaskId: objectId(),
      taskId: objectId(),
      studentId: objectId(),
      attemptNo: 1,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const harness = createHarness({
      studentId: submission.studentId,
      classroomTasks: [
        {
          _id: submission.classroomTaskId,
          classroomId: objectId(),
          taskId: submission.taskId,
          title: 'Task A',
          publishedAt: addDays(-1),
        },
      ],
      submissionStats: [submissionStatsFor(submission)],
      feedbacks: [
        {
          submissionId: submission._id,
          source: FeedbackSource.AI,
          severity: FeedbackSeverity.Error,
        },
        {
          submissionId: submission._id,
          source: FeedbackSource.Teacher,
          severity: FeedbackSeverity.Info,
        },
      ],
    });

    const task = await getFirstTask(harness.service, harness.ids.studentId);

    expect(task.completionStatus).toMatchObject({
      status: 'QUALIFIED',
      severity: FeedbackSeverity.Info,
      source: FeedbackSource.Teacher,
      teacherFeedbackCount: 1,
      aiFeedbackCount: 1,
      teacherWorstSeverity: FeedbackSeverity.Info,
      aiWorstSeverity: FeedbackSeverity.Error,
    });
  });

  it('uses the worst teacher severity when multiple teacher feedback items exist', async () => {
    const submission = {
      _id: objectId(),
      classroomTaskId: objectId(),
      taskId: objectId(),
      studentId: objectId(),
      attemptNo: 1,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const harness = createHarness({
      studentId: submission.studentId,
      classroomTasks: [
        {
          _id: submission.classroomTaskId,
          classroomId: objectId(),
          taskId: submission.taskId,
          title: 'Task A',
          publishedAt: addDays(-1),
        },
      ],
      submissionStats: [submissionStatsFor(submission)],
      feedbacks: [
        {
          submissionId: submission._id,
          source: FeedbackSource.Teacher,
          severity: FeedbackSeverity.Info,
        },
        {
          submissionId: submission._id,
          source: FeedbackSource.Teacher,
          severity: FeedbackSeverity.Warn,
        },
        {
          submissionId: submission._id,
          source: FeedbackSource.Teacher,
          severity: FeedbackSeverity.Error,
        },
      ],
    });

    const task = await getFirstTask(harness.service, harness.ids.studentId);

    expect(task.completionStatus).toMatchObject({
      status: 'UNQUALIFIED',
      severity: FeedbackSeverity.Error,
      source: FeedbackSource.Teacher,
      teacherFeedbackCount: 3,
      teacherWorstSeverity: FeedbackSeverity.Error,
    });
  });

  it('uses earlier AI feedback even when the current job is running', async () => {
    const submission = {
      _id: objectId(),
      classroomTaskId: objectId(),
      taskId: objectId(),
      studentId: objectId(),
      attemptNo: 1,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const harness = createHarness({
      studentId: submission.studentId,
      classroomTasks: [
        {
          _id: submission.classroomTaskId,
          classroomId: objectId(),
          taskId: submission.taskId,
          title: 'Task A',
          publishedAt: addDays(-1),
        },
      ],
      submissionStats: [submissionStatsFor(submission)],
      feedbacks: [
        {
          submissionId: submission._id,
          source: FeedbackSource.AI,
          severity: FeedbackSeverity.Info,
        },
        {
          submissionId: submission._id,
          source: FeedbackSource.AI,
          severity: FeedbackSeverity.Warn,
        },
      ],
    });
    harness.aiFeedbackJobService.getStatusMapBySubmissionIds.mockResolvedValue(
      new Map([[submission._id.toString(), AiFeedbackStatus.Running]]),
    );

    const task = await getFirstTask(harness.service, harness.ids.studentId);

    expect(task.myLatestSubmission?.aiFeedbackStatus).toBe(
      AiFeedbackStatus.Running,
    );
    expect(task.completionStatus).toMatchObject({
      status: 'QUALIFIED_WITH_WARNINGS',
      severity: FeedbackSeverity.Warn,
      source: FeedbackSource.AI,
      aiFeedbackCount: 2,
      aiWorstSeverity: FeedbackSeverity.Warn,
    });
  });

  it('does not mix feedback from historical submissions or other submissions', async () => {
    const classroomTaskId = objectId();
    const taskId = objectId();
    const oldSubmission = {
      _id: objectId(),
      classroomTaskId,
      taskId,
      studentId: objectId(),
      attemptNo: 1,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const latestSubmission = {
      _id: objectId(),
      classroomTaskId,
      taskId,
      studentId: oldSubmission.studentId,
      attemptNo: 2,
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
    };
    const unrelatedSubmissionId = objectId();
    const harness = createHarness({
      studentId: oldSubmission.studentId,
      classroomTasks: [
        {
          _id: classroomTaskId,
          classroomId: objectId(),
          taskId,
          title: 'Task A',
          publishedAt: addDays(-1),
        },
      ],
      submissionStats: [submissionStatsFor(latestSubmission, 2)],
      feedbacks: [
        {
          submissionId: oldSubmission._id,
          source: FeedbackSource.AI,
          severity: FeedbackSeverity.Error,
        },
        {
          submissionId: unrelatedSubmissionId,
          source: FeedbackSource.Teacher,
          severity: FeedbackSeverity.Error,
        },
        {
          submissionId: latestSubmission._id,
          source: FeedbackSource.AI,
          severity: FeedbackSeverity.Info,
        },
      ],
    });
    harness.aiFeedbackJobService.getStatusMapBySubmissionIds.mockResolvedValue(
      new Map([[oldSubmission._id.toString(), AiFeedbackStatus.Succeeded]]),
    );

    const task = await getFirstTask(harness.service, oldSubmission.studentId);

    expect(
      harness.aiFeedbackJobService.getStatusMapBySubmissionIds,
    ).toHaveBeenCalledWith(
      [latestSubmission._id],
      'primary',
      expect.objectContaining({ session: harness.transactionSession }),
    );
    expect(task.myLatestSubmission?.aiFeedbackStatus).toBe(
      AiFeedbackStatus.NotRequested,
    );
    expect(task.completionStatus).toMatchObject({
      status: 'QUALIFIED',
      severity: FeedbackSeverity.Info,
      source: FeedbackSource.AI,
      latestSubmissionId: latestSubmission._id.toString(),
      aiFeedbackCount: 1,
    });
    const feedbackFilter = harness.feedbackModel.find.mock.calls[0][0] as {
      submissionId: { $in: Types.ObjectId[] };
    };
    expect(feedbackFilter.submissionId.$in.map((id) => id.toString())).toEqual([
      latestSubmission._id.toString(),
    ]);
  });

  it('returns only ACTIVE classroomTasks when a classroom also has CLOSED tasks', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const activeClassroomTaskId = objectId();
    const closedClassroomTaskId = objectId();
    const activeTaskId = objectId();
    const closedTaskId = objectId();
    const activeSubmission = {
      _id: objectId(),
      classroomTaskId: activeClassroomTaskId,
      taskId: activeTaskId,
      studentId,
      attemptNo: 1,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const closedSubmission = {
      _id: objectId(),
      classroomTaskId: closedClassroomTaskId,
      taskId: closedTaskId,
      studentId,
      attemptNo: 1,
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
    };
    const harness = createHarness({
      studentId,
      classrooms: [
        {
          _id: classroomId,
          name: 'Class A',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: activeClassroomTaskId,
          classroomId,
          taskId: activeTaskId,
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Active Task',
          publishedAt: addDays(-1),
        },
        {
          _id: closedClassroomTaskId,
          classroomId,
          taskId: closedTaskId,
          status: CLASSROOM_TASK_STATUS_CLOSED,
          title: 'Closed Task',
          publishedAt: addDays(-1),
        },
      ],
      submissionStats: [submissionStatsFor(activeSubmission)],
      feedbacks: [
        {
          submissionId: activeSubmission._id,
          source: FeedbackSource.AI,
          severity: FeedbackSeverity.Info,
        },
        {
          submissionId: closedSubmission._id,
          source: FeedbackSource.Teacher,
          severity: FeedbackSeverity.Error,
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );

    expect(dashboard.items).toHaveLength(1);
    expect(dashboard.items[0].tasks).toHaveLength(1);
    expect(dashboard.items[0].tasks[0]).toMatchObject({
      classroomTaskId: activeClassroomTaskId.toString(),
      title: 'Active Task',
      completionStatus: {
        status: 'QUALIFIED',
        source: FeedbackSource.AI,
      },
    });
    expect(harness.submissionModel.aggregate.mock.calls[0][0][0]).toEqual({
      $match: {
        classroomTaskId: { $in: [activeClassroomTaskId] },
        $expr: { $eq: [{ $type: '$classroomTaskId' }, 'objectId'] },
        studentId,
      },
    });
  });

  it('removes classrooms that only have CLOSED classroomTasks and counts final items', async () => {
    const classroomId = objectId();
    const closedClassroomTaskId = objectId();
    const closedTaskId = objectId();
    const studentId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Closed Only Class',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: closedClassroomTaskId,
          classroomId,
          taskId: closedTaskId,
          status: CLASSROOM_TASK_STATUS_CLOSED,
          title: 'Closed Task',
          publishedAt: addDays(-1),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );

    expect(dashboard.items).toEqual([]);
    expect(dashboard.total).toBe(0);
    expect(harness.submissionModel.aggregate).not.toHaveBeenCalled();
    expect(harness.feedbackModel.find).not.toHaveBeenCalled();
  });

  it('filters by classroomTask.status instead of task publication state', async () => {
    const classroomId = objectId();
    const closedClassroomTaskId = objectId();
    const closedTaskId = objectId();
    const studentId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Class A',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: closedClassroomTaskId,
          classroomId,
          taskId: closedTaskId,
          status: CLASSROOM_TASK_STATUS_CLOSED,
          title: 'Published Template But Closed Instance',
          publishedAt: addDays(-1),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );

    expect(dashboard.items).toEqual([]);
    const aggregateCalls = harness.classroomTaskModel.aggregate.mock
      .calls as unknown as Array<[unknown[]]>;
    const activeStatusMatched = (aggregateCalls[0]?.[0] ?? []).some((stage) => {
      const stageRecord = stage as Record<string, unknown>;
      const matchRecord = stageRecord.$match as
        Record<string, unknown> | undefined;
      const status = matchRecord?.status as { $eq?: string } | undefined;
      return status?.$eq === CLASSROOM_TASK_STATUS_ACTIVE;
    });
    expect(activeStatusMatched).toBe(true);
  });

  it('does not return classroomTasks with missing or unknown status', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const unknownStatusTaskId = objectId();
    const missingStatusTaskId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Class A',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: objectId(),
          classroomId,
          taskId: unknownStatusTaskId,
          status: 'UNKNOWN',
          title: 'Unknown Status Task',
          publishedAt: addDays(-1),
        },
        {
          _id: objectId(),
          classroomId,
          taskId: missingStatusTaskId,
          status: undefined,
          title: 'Missing Status Task',
          publishedAt: addDays(-1),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );

    expect(dashboard.items).toEqual([]);
    expect(dashboard.total).toBe(0);
  });

  it('returns current and recently expired tasks by default with visibility fields', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const currentTaskId = objectId();
    const recentTaskId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Class A',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: objectId(),
          classroomId,
          taskId: currentTaskId,
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Future Due Task',
          publishedAt: addDays(-1),
          dueAt: addDays(3),
        },
        {
          _id: objectId(),
          classroomId,
          taskId: recentTaskId,
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Recently Expired Task',
          publishedAt: addDays(-20),
          dueAt: addDays(-10),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );

    expect(dashboard.total).toBe(1);
    expect(dashboard.items[0].tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Future Due Task',
          studentVisibilityStatus: 'CURRENT',
          isHistorical: false,
        }),
        expect.objectContaining({
          title: 'Recently Expired Task',
          studentVisibilityStatus: 'RECENTLY_EXPIRED',
          isHistorical: false,
        }),
      ]),
    );
  });

  it('hides long-expired and stale no-due tasks before reading output-only dates or submissions', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const longExpiredClassroomTaskId = objectId();
    const staleNoDueClassroomTaskId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Historical Only Class',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: longExpiredClassroomTaskId,
          classroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Expired 31 Days Ago',
          publishedAt: addDays(-45).toISOString(),
          dueAt: addDays(-31),
        },
        {
          _id: staleNoDueClassroomTaskId,
          classroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'No Due Old Published',
          publishedAt: addDays(-91),
        },
      ],
      studentId,
      submissionStats: [
        submissionStatsFor({
          _id: objectId(),
          classroomTaskId: longExpiredClassroomTaskId,
          attemptNo: 1,
          createdAt: addDays(-30),
        }),
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );

    expect(dashboard.items).toEqual([]);
    expect(dashboard.total).toBe(0);
    expect(harness.submissionModel.aggregate).not.toHaveBeenCalled();
    expect(harness.feedbackModel.find).not.toHaveBeenCalled();
  });

  it('returns historical tasks when includeHistorical is true', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const longExpiredClassroomTaskId = objectId();
    const staleNoDueClassroomTaskId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Class A',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: longExpiredClassroomTaskId,
          classroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Expired 31 Days Ago',
          publishedAt: addDays(-45),
          dueAt: addDays(-31),
        },
        {
          _id: staleNoDueClassroomTaskId,
          classroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'No Due Old Published',
          publishedAt: addDays(-91),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
      true,
    );

    expect(dashboard.total).toBe(1);
    expect(dashboard.items[0].tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Expired 31 Days Ago',
          studentVisibilityStatus: 'HISTORICAL',
          isHistorical: true,
        }),
        expect.objectContaining({
          title: 'No Due Old Published',
          studentVisibilityStatus: 'HISTORICAL',
          isHistorical: true,
        }),
      ]),
    );
  });

  it('returns recent no-due tasks with a null public deadline', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Class A',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: objectId(),
          classroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'No Due Recent Published',
          publishedAt: addDays(-60),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
    );

    expect(dashboard.total).toBe(1);
    expect(dashboard.items[0].tasks).toEqual([
      expect.objectContaining({
        title: 'No Due Recent Published',
        dueAt: null,
        studentVisibilityStatus: 'CURRENT',
        isHistorical: false,
      }),
    ]);
  });

  it.each([
    ['string publication time', { publishedAt: '2026-01-01T00:00:00.000Z' }],
    ['missing publication time', { publishedAt: undefined }],
    ['false deadline', { dueAt: false }],
    ['null deadline', { dueAt: null }],
  ])('rejects a classroom task with %s in the dashboard', async (_, dates) => {
    const { ids, service } = createHarness({
      classroomTasks: [
        {
          _id: objectId(),
          classroomId: objectId(),
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Malformed Dates',
          publishedAt: addDays(-1),
          ...dates,
        },
      ],
    });

    await expect(
      service.getMyLearningDashboard({}, ids.studentId.toString()),
    ).rejects.toThrow(InternalServerErrorException);
  });

  it('does not return archived classrooms even when includeHistorical is true', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Archived Class',
          courseId: objectId(),
          status: ClassroomStatus.Archived,
        },
      ],
      classroomTasks: [
        {
          _id: objectId(),
          classroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          title: 'Active Task In Archived Class',
          publishedAt: addDays(-1),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
      true,
    );

    expect(dashboard.items).toEqual([]);
    expect(dashboard.total).toBe(0);
  });

  it('returns classroomTasks whose linked templates are archived', async () => {
    const classroomId = objectId();
    const studentId = objectId();
    const harness = createHarness({
      classrooms: [
        {
          _id: classroomId,
          name: 'Class A',
          courseId: objectId(),
          status: ClassroomStatus.Active,
        },
      ],
      classroomTasks: [
        {
          _id: objectId(),
          classroomId,
          taskId: objectId(),
          status: CLASSROOM_TASK_STATUS_ACTIVE,
          taskStatus: TaskStatus.Archived,
          title: 'Archived Template Task',
          publishedAt: addDays(-1),
        },
      ],
    });

    const dashboard = await harness.service.getMyLearningDashboard(
      {},
      studentId.toString(),
      true,
    );

    expect(dashboard.total).toBe(1);
    expect(dashboard.items[0].tasks).toEqual([
      expect.objectContaining({
        title: 'Archived Template Task',
      }),
    ]);
  });
});

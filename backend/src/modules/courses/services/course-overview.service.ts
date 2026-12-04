import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type Connection, Model, PipelineStage, Types } from 'mongoose';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
  type ClassroomReadSnapshot,
} from '../../../lib/classroom-task-transaction';
import { Course, isCourseStatus } from '../schemas/course.schema';
import {
  persistedCreationDateCountStage,
  persistedDateIsValidExpression,
  requireValidPersistedDateAggregate,
  type PersistedCreationDateCount,
} from '../../../common/persistence/persisted-date';
import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import { Classroom } from '../../classrooms/schemas/classroom.schema';
import { ClassroomTask } from '../../classrooms/classroom-tasks/schemas/classroom-task.schema';
import { Submission } from '../../learning-tasks/schemas/submission.schema';
import {
  assertSubmissionLatenessAggregate,
  hasInvalidSubmissionLateness,
  isLateSubmission,
} from '../../learning-tasks/submission-lateness-aggregation';
import { EnrollmentService } from '../../classrooms/enrollments/services/enrollment.service';
import {
  CourseOverviewSortField,
  CourseOverviewSortOrder,
  CourseOverviewWindow,
  COURSE_OVERVIEW_SORT_ORDERS,
  COURSE_OVERVIEW_SORT_FIELDS,
  COURSE_OVERVIEW_WINDOWS,
  QueryCourseOverviewDto,
} from '../dto/query-course-overview.dto';
import {
  AiFeedbackAggregatedJobMetrics,
  AiFeedbackMetricsAggregator,
} from '../../classrooms/classroom-tasks/services/ai-feedback-metrics-aggregator.service';
import { WithId } from '../../../common/types/with-id.type';
import { WithTimestamps } from '../../../common/types/with-timestamps.type';

type CourseLean = Course & WithId & WithTimestamps;
type ClassroomLean = Classroom & WithId & WithTimestamps;

type ClassroomTasksAgg = {
  _id: Types.ObjectId;
  publishedClassroomTasks: number;
  classroomTaskIds: Types.ObjectId[];
  hasInvalidCreatedAt?: boolean;
};

type SubmissionDistinctPairAgg = {
  _id: { classroomTaskId: Types.ObjectId; studentId: Types.ObjectId };
  hasInvalidIsLate: boolean;
  hasLate: number;
  lateSubmissionsCount: number;
  hasInvalidCreatedAt?: boolean;
};
type CourseOverviewItem = {
  classroomId: string;
  name: string;
  studentsCount: number;
  publishedClassroomTasks: number;
  distinctStudentsSubmitted: number;
  submissionRate: number;
  overallSubmissionCoverage: number;
  lateSubmissionsCount: number;
  lateStudentsCount: number;
  ai: {
    jobsTotal: number;
    pendingJobs: number;
    failedJobs: number;
    aiSuccessRate: number | null;
    topErrors: Array<{ code: string; count: number }>;
  };
};

@Injectable()
export class CourseOverviewService {
  private static readonly DEFAULT_WINDOW: CourseOverviewWindow = 'all';
  private static readonly DEFAULT_SORT: CourseOverviewSortField =
    'aiSuccessRate';
  private static readonly DEFAULT_ORDER: CourseOverviewSortOrder = 'desc';
  private static readonly DEFAULT_PAGE = 1;
  private static readonly DEFAULT_LIMIT = 20;
  private static readonly MAX_TOP_ERRORS = 5;
  private static readonly WINDOW_MS_MAP: Record<
    Exclude<CourseOverviewWindow, 'all'>,
    number
  > = {
    '1h': 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
  };

  constructor(
    @InjectModel(Course.name)
    private readonly courseModel: Model<Course>,
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Submission.name)
    private readonly submissionModel: Model<Submission>,
    private readonly enrollmentService: EnrollmentService,
    private readonly aiFeedbackMetricsAggregator: AiFeedbackMetricsAggregator,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly transactionConnection: Connection,
  ) {}

  async getCourseOverview(
    courseId: string,
    query: QueryCourseOverviewDto,
    teacherId: string,
  ) {
    return runClassroomReadSnapshot(this.transactionConnection, (snapshot) =>
      this.readCourseOverview(courseId, query, teacherId, snapshot),
    );
  }

  private async readCourseOverview(
    courseId: string,
    query: QueryCourseOverviewDto,
    teacherId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const courseObjectId = this.parseObjectId(courseId, 'courseId');
    const page = query.page ?? CourseOverviewService.DEFAULT_PAGE;
    const limit = query.limit ?? CourseOverviewService.DEFAULT_LIMIT;
    const sortField = COURSE_OVERVIEW_SORT_FIELDS.includes(
      query.sort as CourseOverviewSortField,
    )
      ? (query.sort as CourseOverviewSortField)
      : CourseOverviewService.DEFAULT_SORT;
    const sortOrder = COURSE_OVERVIEW_SORT_ORDERS.includes(
      query.order as CourseOverviewSortOrder,
    )
      ? (query.order as CourseOverviewSortOrder)
      : CourseOverviewService.DEFAULT_ORDER;
    const window = COURSE_OVERVIEW_WINDOWS.includes(
      query.window as CourseOverviewWindow,
    )
      ? (query.window as CourseOverviewWindow)
      : CourseOverviewService.DEFAULT_WINDOW;
    const lowerBound =
      window === 'all'
        ? null
        : new Date(
            snapshot.referenceTime.getTime() -
              CourseOverviewService.WINDOW_MS_MAP[window],
          );
    const generatedAt = snapshot.referenceTime.toISOString();

    const course = await snapshot
      .model(this.courseModel)
      .findOne({
        _id: courseObjectId,
        createdBy: new Types.ObjectId(teacherId),
      })
      .select('_id code name term courseLabel status')
      .lean<CourseLean>()
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .exec();
    if (!course) {
      throw new NotFoundException('Course not found');
    }
    const courseStatus = requirePersistedField(
      'Course.status',
      course.status,
      isCourseStatus,
    );

    const classroomFilter = {
      courseId: courseObjectId,
      teacherId: new Types.ObjectId(teacherId),
    };
    const classroomModel = snapshot.model(this.classroomModel);
    const [classroomCount] = await classroomModel
      .aggregate<PersistedCreationDateCount>([
        { $match: classroomFilter },
        persistedCreationDateCountStage,
      ])
      .session(snapshot.session)
      .option(snapshot.readOptions())
      .exec();
    requireValidPersistedDateAggregate(
      'Classroom.createdAt',
      classroomCount ? classroomCount.hasInvalidCreatedAt : false,
    );
    const total = classroomCount?.total ?? 0;
    const classrooms = await classroomModel
      .find(classroomFilter)
      .sort({ createdAt: -1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select('_id name')
      .lean<ClassroomLean[]>()
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .exec();

    const classroomIds = classrooms.map((classroom) => classroom._id);
    if (classroomIds.length === 0) {
      return {
        course: {
          id: course._id.toString(),
          code: course.code,
          name: course.name,
          term: course.term,
          courseLabel: this.toSanitizedCourseLabel(course.courseLabel),
          status: courseStatus,
        },
        window,
        generatedAt,
        page,
        limit,
        total,
        items: [],
      };
    }

    const activeStudentIdsByClassroomId =
      await this.enrollmentService.listActiveStudentIdsGroupedByClassroomIds(
        classroomIds,
        snapshot,
      );

    // AB metric contract:
    // Use createdAt as the single time-window field for classroomTasks/submissions/jobs.
    // This matches AA weekly-report semantics and keeps cross-endpoint comparisons stable.
    const classroomTaskMatch: Record<string, unknown> = {
      classroomId: { $in: classroomIds },
    };
    if (lowerBound) {
      classroomTaskMatch.createdAt = { $gte: lowerBound };
    }
    const windowDateEvidence = lowerBound
      ? {
          hasInvalidCreatedAt: {
            $max: { $not: [persistedDateIsValidExpression('$createdAt')] },
          },
        }
      : {};
    const classroomTaskAgg = await snapshot
      .model(this.classroomTaskModel)
      .aggregate<ClassroomTasksAgg>([
        {
          $match: classroomTaskMatch,
        },
        {
          $group: {
            _id: '$classroomId',
            publishedClassroomTasks: { $sum: 1 },
            classroomTaskIds: { $addToSet: '$_id' },
            ...windowDateEvidence,
          },
        },
      ] as PipelineStage[])
      .session(snapshot.session)
      .option(snapshot.readOptions())
      .exec();

    const publishedTasksMap = new Map<string, number>();
    const classroomIdByTaskId = new Map<string, string>();
    const classroomTaskIds: Types.ObjectId[] = [];

    for (const row of classroomTaskAgg) {
      if (lowerBound)
        requireValidPersistedDateAggregate(
          'ClassroomTask.createdAt',
          row.hasInvalidCreatedAt,
        );
      const classroomId = row._id.toString();
      publishedTasksMap.set(classroomId, row.publishedClassroomTasks);
      for (const taskId of row.classroomTaskIds) {
        classroomTaskIds.push(taskId);
        classroomIdByTaskId.set(taskId.toString(), classroomId);
      }
    }

    const submissionMatch: Record<string, unknown> = {
      classroomTaskId: { $in: classroomTaskIds },
    };
    if (lowerBound) {
      submissionMatch.createdAt = { $gte: lowerBound };
    }
    const submissionPairs =
      classroomTaskIds.length === 0
        ? []
        : await snapshot
            .model(this.submissionModel)
            .aggregate<SubmissionDistinctPairAgg>([
              {
                $match: submissionMatch,
              },
              {
                $group: {
                  _id: {
                    classroomTaskId: '$classroomTaskId',
                    studentId: '$studentId',
                  },
                  hasInvalidIsLate: { $max: hasInvalidSubmissionLateness },
                  ...windowDateEvidence,
                  hasLate: {
                    $max: {
                      $cond: [isLateSubmission, 1, 0],
                    },
                  },
                  lateSubmissionsCount: {
                    $sum: {
                      $cond: [isLateSubmission, 1, 0],
                    },
                  },
                },
              },
            ] as PipelineStage[])
            .session(snapshot.session)
            .option(snapshot.readOptions())
            .exec();

    const distinctStudentsMap = new Map<string, Set<string>>();
    const lateStudentsMap = new Map<string, Set<string>>();
    const lateSubmissionsCountMap = new Map<string, number>();
    const submittedTaskCoverageCountMap = new Map<string, number>();
    for (const pair of submissionPairs) {
      const classroomId = classroomIdByTaskId.get(
        pair._id.classroomTaskId.toString(),
      );
      const studentId = pair._id.studentId.toString();
      if (
        !classroomId ||
        !activeStudentIdsByClassroomId.get(classroomId)?.has(studentId)
      ) {
        continue;
      }
      assertSubmissionLatenessAggregate(pair.hasInvalidIsLate);
      if (lowerBound)
        requireValidPersistedDateAggregate(
          'Submission.createdAt',
          pair.hasInvalidCreatedAt,
        );
      const current = distinctStudentsMap.get(classroomId) ?? new Set<string>();
      current.add(studentId);
      distinctStudentsMap.set(classroomId, current);
      if (pair.hasLate > 0) {
        const lateStudents =
          lateStudentsMap.get(classroomId) ?? new Set<string>();
        lateStudents.add(studentId);
        lateStudentsMap.set(classroomId, lateStudents);
      }
      const lateSubmissionsCount =
        lateSubmissionsCountMap.get(classroomId) ?? 0;
      lateSubmissionsCountMap.set(
        classroomId,
        lateSubmissionsCount + (pair.lateSubmissionsCount ?? 0),
      );
      const submittedTaskCoverageCount =
        submittedTaskCoverageCountMap.get(classroomId) ?? 0;
      submittedTaskCoverageCountMap.set(
        classroomId,
        submittedTaskCoverageCount + 1,
      );
    }

    const aiByClassroomTaskId =
      await this.aiFeedbackMetricsAggregator.aggregateJobsGroupedByClassroomTaskIds(
        classroomTaskIds,
        lowerBound,
        'createdAt',
        undefined,
        snapshot,
      );

    const aiByClassroomId = new Map<
      string,
      {
        jobsTotal: number;
        pendingJobs: number;
        failedJobs: number;
        succeededJobs: number;
        errorCountMap: Map<string, number>;
      }
    >();

    for (const [taskId, metrics] of aiByClassroomTaskId.entries()) {
      const classroomId = classroomIdByTaskId.get(taskId);
      if (!classroomId) {
        continue;
      }
      const current = aiByClassroomId.get(classroomId) ?? {
        jobsTotal: 0,
        pendingJobs: 0,
        failedJobs: 0,
        succeededJobs: 0,
        errorCountMap: new Map<string, number>(),
      };
      this.mergeTaskAiMetrics(current, metrics);
      aiByClassroomId.set(classroomId, current);
    }

    const items = classrooms.map((classroom) => {
      const classroomId = classroom._id.toString();
      const studentsCount =
        activeStudentIdsByClassroomId.get(classroomId)?.size ?? 0;
      const distinctStudentsSubmitted =
        distinctStudentsMap.get(classroomId)?.size ?? 0;
      const ai = aiByClassroomId.get(classroomId) ?? {
        jobsTotal: 0,
        pendingJobs: 0,
        failedJobs: 0,
        succeededJobs: 0,
        errorCountMap: new Map<string, number>(),
      };
      const aiSuccessRate =
        ai.jobsTotal > 0 ? ai.succeededJobs / ai.jobsTotal : null;
      const publishedClassroomTasks = publishedTasksMap.get(classroomId) ?? 0;
      const submissionCoverageDenominator =
        studentsCount * publishedClassroomTasks;
      const overallSubmissionCoverage =
        submissionCoverageDenominator > 0
          ? (submittedTaskCoverageCountMap.get(classroomId) ?? 0) /
            submissionCoverageDenominator
          : 0;
      const submissionRate =
        studentsCount > 0 ? distinctStudentsSubmitted / studentsCount : 0;

      return {
        classroomId,
        name: classroom.name,
        studentsCount,
        publishedClassroomTasks,
        distinctStudentsSubmitted,
        submissionRate,
        overallSubmissionCoverage,
        lateSubmissionsCount: lateSubmissionsCountMap.get(classroomId) ?? 0,
        lateStudentsCount: lateStudentsMap.get(classroomId)?.size ?? 0,
        ai: {
          jobsTotal: ai.jobsTotal,
          pendingJobs: ai.pendingJobs,
          failedJobs: ai.failedJobs,
          aiSuccessRate,
          topErrors: this.toTopErrors(ai.errorCountMap),
        },
      };
    });

    items.sort((left, right) =>
      this.compareItems(left, right, sortField, sortOrder),
    );

    return {
      course: {
        id: course._id.toString(),
        code: course.code,
        name: course.name,
        term: course.term,
        courseLabel: this.toSanitizedCourseLabel(course.courseLabel),
        status: courseStatus,
      },
      window,
      generatedAt,
      page,
      limit,
      total,
      items,
    };
  }

  private mergeTaskAiMetrics(
    classroomRollup: {
      jobsTotal: number;
      pendingJobs: number;
      failedJobs: number;
      succeededJobs: number;
      errorCountMap: Map<string, number>;
    },
    taskMetrics: AiFeedbackAggregatedJobMetrics,
  ) {
    classroomRollup.jobsTotal += taskMetrics.jobs.total;
    classroomRollup.pendingJobs += taskMetrics.jobs.pending;
    classroomRollup.failedJobs += taskMetrics.jobs.failed;
    classroomRollup.succeededJobs += taskMetrics.jobs.succeeded;
    for (const error of taskMetrics.errors) {
      const count = classroomRollup.errorCountMap.get(error.code) ?? 0;
      classroomRollup.errorCountMap.set(error.code, count + error.count);
    }
  }

  private toTopErrors(errorCountMap: Map<string, number>) {
    return Array.from(errorCountMap.entries())
      .map(([code, count]) => ({ code, count }))
      .sort((left, right) =>
        left.count === right.count
          ? left.code.localeCompare(right.code)
          : right.count - left.count,
      )
      .slice(0, CourseOverviewService.MAX_TOP_ERRORS);
  }

  private compareItems(
    left: CourseOverviewItem,
    right: CourseOverviewItem,
    sortField: CourseOverviewSortField,
    sortOrder: CourseOverviewSortOrder,
  ) {
    const leftValue = this.toSortableValue(left, sortField);
    const rightValue = this.toSortableValue(right, sortField);
    if (leftValue !== rightValue) {
      const diff = leftValue - rightValue;
      return sortOrder === 'asc' ? diff : -diff;
    }
    return left.classroomId.localeCompare(right.classroomId);
  }

  private toSortableValue(
    item: CourseOverviewItem,
    sortField: CourseOverviewSortField,
  ) {
    if (sortField === 'studentsCount') {
      return item.studentsCount;
    }
    if (sortField === 'submissionRate') {
      return item.submissionRate;
    }
    if (sortField === 'overallSubmissionCoverage') {
      return item.overallSubmissionCoverage;
    }
    if (sortField === 'pendingJobs') {
      return item.ai.pendingJobs;
    }
    if (sortField === 'failedJobs') {
      return item.ai.failedJobs;
    }
    return item.ai.aiSuccessRate ?? -1;
  }

  private parseObjectId(value: string, fieldName: string) {
    if (!Types.ObjectId.isValid(value)) {
      throw new BadRequestException(`${fieldName} must be a valid ObjectId`);
    }
    return new Types.ObjectId(value);
  }

  private toSanitizedCourseLabel(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
}

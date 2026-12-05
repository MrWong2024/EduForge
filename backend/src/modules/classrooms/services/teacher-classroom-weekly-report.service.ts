import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, PipelineStage, Types } from 'mongoose';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
  type ClassroomReadSnapshot,
} from '../../../lib/classroom-task-transaction';
import { Classroom, isClassroomStatus } from '../schemas/classroom.schema';
import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import {
  persistedDateIsValidExpression,
  requirePersistedDate,
  requireValidPersistedDateAggregate,
} from '../../../common/persistence/persisted-date';
import {
  persistedClassroomTaskDueAtProjection,
  readClassroomTaskDueAt,
} from '../classroom-tasks/classroom-task-persisted-dates';
import { ClassroomTask } from '../classroom-tasks/schemas/classroom-task.schema';
import { Submission } from '../../learning-tasks/schemas/submission.schema';
import {
  assertSubmissionLatenessAggregate,
  hasInvalidSubmissionLateness,
  isLateSubmission,
} from '../../learning-tasks/submission-lateness-aggregation';
import { User } from '../../users/schemas/user.schema';
import {
  TEACHER_ROLES,
  hasAnyRole,
} from '../../users/schemas/user-roles.constants';
import { requireUserRoles } from '../../users/schemas/user-roles.persistence';
import {
  CLASSROOM_WEEKLY_REPORT_WINDOWS,
  ClassroomWeeklyReportWindow,
} from '../dto/query-classroom-weekly-report.dto';
import { AI_FEEDBACK_ERROR_CODES } from '../../learning-tasks/ai-feedback/interfaces/ai-feedback-provider.error-codes';
import { AiFeedbackMetricsAggregator } from '../classroom-tasks/services/ai-feedback-metrics-aggregator.service';
import { EnrollmentService } from '../enrollments/services/enrollment.service';
import { WithId } from '../../../common/types/with-id.type';

type WeeklyClassroomLean = Pick<Classroom, 'name' | 'courseId' | 'status'> &
  WithId;
type WeeklyTaskLean = WithId & { createdAt?: unknown; dueAt?: unknown };
type SubmittedStudentsAgg = {
  _id: null;
  studentIds: Types.ObjectId[];
  hasInvalidIsLate: boolean;
  hasInvalidCreatedAt?: boolean;
  lateSubmissionsCount: number;
  lateStudentIds: (Types.ObjectId | null)[];
};

@Injectable()
export class TeacherClassroomWeeklyReportService {
  private static readonly DEFAULT_WINDOW: ClassroomWeeklyReportWindow = 'all';
  private static readonly TOP_TAGS_LIMIT = 5;
  private static readonly SAMPLE_RISK_STUDENT_LIMIT = 10;
  private static readonly WINDOW_MS_MAP: Record<
    Exclude<ClassroomWeeklyReportWindow, 'all'>,
    number
  > = {
    '1h': 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  };

  constructor(
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly transactionConnection: Connection,
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Submission.name)
    private readonly submissionModel: Model<Submission>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly enrollmentService: EnrollmentService,
    private readonly aiFeedbackMetricsAggregator: AiFeedbackMetricsAggregator,
  ) {}

  async getWeeklyReport(
    classroomId: string,
    window: ClassroomWeeklyReportWindow | undefined,
    includeRiskStudentIdsQuery: string | undefined,
    teacherId: string,
  ) {
    return runClassroomReadSnapshot(
      this.transactionConnection,
      async (snapshot) => {
        const user = await snapshot
          .model(this.userModel)
          .findById(teacherId)
          .select('roles')
          .session(snapshot.session)
          .setOptions(snapshot.readOptions())
          .lean<{ roles?: unknown }>()
          .exec();
        if (!user) {
          throw new ForbiddenException('Not allowed');
        }
        if (!hasAnyRole(requireUserRoles(user.roles), TEACHER_ROLES)) {
          throw new ForbiddenException('Not allowed to manage classrooms');
        }
        const classroomObjectId = this.parseObjectId(
          classroomId,
          'classroomId',
        );
        const includeRiskStudentIds = this.parseIncludeRiskStudentIds(
          includeRiskStudentIdsQuery,
        );
        const { window: resolvedWindow, lowerBound } = this.resolveWindow(
          window,
          snapshot.referenceTime,
        );
        return this.buildWeeklyReport(
          classroomObjectId,
          lowerBound,
          resolvedWindow,
          includeRiskStudentIds,
          teacherId,
          snapshot,
        );
      },
    );
  }

  async getWeeklyReportByLowerBound(
    classroomId: string,
    lowerBound: Date,
    windowLabel: string,
    teacherId: string,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    return this.buildWeeklyReport(
      classroomObjectId,
      lowerBound,
      windowLabel,
      false,
      teacherId,
      snapshot,
    );
  }

  private async buildWeeklyReport(
    classroomObjectId: Types.ObjectId,
    lowerBound: Date | null,
    windowLabel: string,
    includeRiskStudentIds: boolean,
    teacherId: string,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const now = snapshot?.referenceTime ?? new Date();

    const classroomModel = snapshot
      ? snapshot.model(this.classroomModel)
      : this.classroomModel;
    const classroomQuery = classroomModel
      .findOne({
        _id: classroomObjectId,
        teacherId: new Types.ObjectId(teacherId),
      })
      .select('_id name courseId status')
      .lean<WeeklyClassroomLean>();
    if (snapshot) {
      classroomQuery
        .session(snapshot.session)
        .setOptions(snapshot.readOptions());
    }
    const classroom = await classroomQuery.exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    // Weekly report metric contract (AA):
    // 1) Time-window filtering uses createdAt consistently across tasks/submissions/jobs/feedback.
    //    createdAt is immutable and avoids reclassification when records are later updated.
    // 2) Task scope is strictly classroomId-constrained before any downstream aggregation.
    // 4) atRisk (v1) means students with zero submissions in-window across all in-window classroomTasks.
    // 5) The shared AI aggregator validates and counts persisted error codes once per Job.
    const classroomTaskMatch: Record<string, unknown> = {
      classroomId: classroomObjectId,
    };
    if (lowerBound) {
      classroomTaskMatch.createdAt = { $gte: lowerBound };
    }
    const classroomTaskModel = snapshot
      ? snapshot.model(this.classroomTaskModel)
      : this.classroomTaskModel;
    const classroomTaskQuery = classroomTaskModel
      .find(classroomTaskMatch)
      .select({
        _id: 1,
        createdAt: 1,
        ...persistedClassroomTaskDueAtProjection,
      })
      .lean<WeeklyTaskLean[]>();
    if (snapshot) {
      classroomTaskQuery
        .session(snapshot.session)
        .setOptions(snapshot.readOptions());
    }
    const classroomTasks = await classroomTaskQuery.exec();
    const classroomTaskIds = classroomTasks.map((task) => {
      if (lowerBound)
        requirePersistedDate(task.createdAt, 'ClassroomTask.createdAt');
      return task._id;
    });
    const dueClassroomTasks = classroomTasks.filter((task) => {
      const dueAt = readClassroomTaskDueAt(task.dueAt);
      return dueAt !== undefined && dueAt <= now;
    }).length;
    const classroomStudentIdsRaw = snapshot
      ? await this.enrollmentService.listActiveStudentIds(
          classroom._id,
          snapshot,
        )
      : await this.enrollmentService.listActiveStudentIds(classroom._id);
    const classroomStudentIds = [...classroomStudentIdsRaw].sort(
      (left, right) => left.localeCompare(right),
    );
    const studentsCount = classroomStudentIds.length;
    const classroomStudentObjectIds = classroomStudentIds.map(
      (studentId) => new Types.ObjectId(studentId),
    );
    const submissionStats = await this.getSubmissionStats(
      classroomTaskIds,
      classroomStudentObjectIds,
      lowerBound,
      snapshot,
    );
    const submittedStudentIdSet = submissionStats.submittedStudentIdSet;

    const distinctStudentsSubmitted = submittedStudentIdSet.size;
    // Global rule: when studentsCount is 0, submissionRate is 0.
    const submissionRate =
      studentsCount > 0 ? distinctStudentsSubmitted / studentsCount : 0;
    const riskStudentIds = classroomStudentIds.filter(
      (studentId) => !submittedStudentIdSet.has(studentId),
    );

    const readJobMetrics = () =>
      this.aiFeedbackMetricsAggregator.aggregateJobsByClassroomTaskIds(
        classroomTaskIds,
        lowerBound,
        'createdAt',
        snapshot,
      );
    const readTopTags = () =>
      this.aiFeedbackMetricsAggregator.aggregateTopTagsByClassroomTaskIds(
        classroomTaskIds,
        lowerBound,
        TeacherClassroomWeeklyReportService.TOP_TAGS_LIMIT,
        snapshot,
      );
    const [{ jobs, errors }, topTags] = snapshot
      ? ([await readJobMetrics(), await readTopTags()] as const)
      : await Promise.all([readJobMetrics(), readTopTags()]);

    const rateLimitErrorCount = errors
      .filter(
        (item) =>
          item.code === AI_FEEDBACK_ERROR_CODES.RATE_LIMIT_LOCAL ||
          item.code === AI_FEEDBACK_ERROR_CODES.RATE_LIMIT_UPSTREAM,
      )
      .reduce((sum, item) => sum + item.count, 0);
    const timeoutErrorCount = errors
      .filter((item) => item.code === AI_FEEDBACK_ERROR_CODES.TIMEOUT)
      .reduce((sum, item) => sum + item.count, 0);

    return {
      classroom: {
        id: classroom._id.toString(),
        name: classroom.name,
        courseId: classroom.courseId.toString(),
        status: requirePersistedField(
          'Classroom.status',
          classroom.status,
          isClassroomStatus,
        ),
      },
      window: windowLabel,
      generatedAt: now.toISOString(),
      progress: {
        studentsCount,
        publishedClassroomTasks: classroomTasks.length,
        dueClassroomTasks,
        distinctStudentsSubmitted,
        submissionRate,
        lateSubmissionsCount: submissionStats.lateSubmissionsCount,
        lateStudentsCount: submissionStats.lateStudentsCount,
      },
      atRisk: {
        notSubmittedStudentsCount: riskStudentIds.length,
        sampleStudentIds: includeRiskStudentIds
          ? riskStudentIds.slice(
              0,
              TeacherClassroomWeeklyReportService.SAMPLE_RISK_STUDENT_LIMIT,
            )
          : [],
      },
      aiHealth: {
        jobs,
        successRate: jobs.total > 0 ? jobs.succeeded / jobs.total : 0,
        rateLimitRatio: jobs.total > 0 ? rateLimitErrorCount / jobs.total : 0,
        timeoutRatio: jobs.total > 0 ? timeoutErrorCount / jobs.total : 0,
        errors,
      },
      topTags,
    };
  }

  private async getSubmissionStats(
    classroomTaskIds: Types.ObjectId[],
    classroomStudentObjectIds: Types.ObjectId[],
    lowerBound: Date | null,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const result = {
      submittedStudentIdSet: new Set<string>(),
      lateSubmissionsCount: 0,
      lateStudentsCount: 0,
    };
    if (
      classroomTaskIds.length === 0 ||
      classroomStudentObjectIds.length === 0
    ) {
      return result;
    }

    const submissionMatch: Record<string, unknown> = {
      classroomTaskId: { $in: classroomTaskIds },
      studentId: { $in: classroomStudentObjectIds },
    };
    if (lowerBound) {
      submissionMatch.createdAt = { $gte: lowerBound };
    }
    const pipeline: PipelineStage[] = [
      {
        $match: submissionMatch,
      },
      {
        $group: {
          _id: null,
          studentIds: { $addToSet: '$studentId' },
          hasInvalidIsLate: { $max: hasInvalidSubmissionLateness },
          ...(lowerBound && {
            hasInvalidCreatedAt: {
              $max: { $not: [persistedDateIsValidExpression('$createdAt')] },
            },
          }),
          lateSubmissionsCount: {
            $sum: {
              $cond: [isLateSubmission, 1, 0],
            },
          },
          lateStudentIds: {
            $addToSet: {
              $cond: [isLateSubmission, '$studentId', null],
            },
          },
        },
      },
    ];
    const model = snapshot
      ? snapshot.model(this.submissionModel)
      : this.submissionModel;
    const aggregation = model.aggregate<SubmittedStudentsAgg>(pipeline);
    if (snapshot) {
      aggregation.session(snapshot.session).option(snapshot.readOptions());
    }
    const [stats] = await aggregation.exec();
    if (!stats) return result;
    assertSubmissionLatenessAggregate(stats.hasInvalidIsLate);
    if (lowerBound) {
      requireValidPersistedDateAggregate(
        'Submission.createdAt',
        stats.hasInvalidCreatedAt,
      );
    }
    for (const studentId of stats.studentIds) {
      result.submittedStudentIdSet.add(studentId.toString());
    }
    result.lateSubmissionsCount = stats.lateSubmissionsCount;
    result.lateStudentsCount = new Set(
      stats.lateStudentIds
        .filter((studentId): studentId is Types.ObjectId => !!studentId)
        .map((studentId) => studentId.toString()),
    ).size;
    return result;
  }

  private parseObjectId(value: string, fieldName: string) {
    if (!Types.ObjectId.isValid(value)) {
      throw new BadRequestException(`${fieldName} must be a valid ObjectId`);
    }
    return new Types.ObjectId(value);
  }

  private parseIncludeRiskStudentIds(value: string | undefined) {
    if (value === undefined) {
      return false;
    }
    return value.toLowerCase() === 'true';
  }

  private resolveWindow(
    window: ClassroomWeeklyReportWindow | undefined,
    referenceTime: Date,
  ) {
    const resolved = CLASSROOM_WEEKLY_REPORT_WINDOWS.includes(
      window as ClassroomWeeklyReportWindow,
    )
      ? (window as ClassroomWeeklyReportWindow)
      : TeacherClassroomWeeklyReportService.DEFAULT_WINDOW;
    if (resolved === 'all') {
      return { window: resolved, lowerBound: null };
    }
    const lowerBound = new Date(
      referenceTime.getTime() -
        TeacherClassroomWeeklyReportService.WINDOW_MS_MAP[resolved],
    );
    return { window: resolved, lowerBound };
  }
}

import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type Connection, Model, PipelineStage, Types } from 'mongoose';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
  type ClassroomReadSnapshot,
} from '../../../lib/classroom-task-transaction';
import {
  Classroom,
  ClassroomStatus,
  isClassroomStatus,
} from '../schemas/classroom.schema';
import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import {
  persistedDateIsValidExpression,
  requirePersistedDate,
  requireValidPersistedDateAggregate,
} from '../../../common/persistence/persisted-date';
import {
  requireClassroomTaskSnapshotKnowledgeModule,
  requireClassroomTaskSnapshotTitle,
} from '../classroom-tasks/classroom-task-content';
import {
  persistedClassroomTaskDueAtProjection,
  readClassroomTaskDueAt,
  requireClassroomTaskPublishedAt,
} from '../classroom-tasks/classroom-task-persisted-dates';
import { ClassroomTask } from '../classroom-tasks/schemas/classroom-task.schema';
import {
  CLASSROOM_TASK_STATUS_ACTIVE,
  CLASSROOM_TASK_STATUS_CLOSED,
  isClassroomTaskStatus,
  type ClassroomTaskStatus,
} from '../classroom-tasks/classroom-task-status.constants';
import { Submission } from '../../learning-tasks/schemas/submission.schema';
import {
  assertSubmissionLatenessAggregate,
  hasInvalidSubmissionLateness,
  isLateSubmission,
} from '../../learning-tasks/submission-lateness-aggregation';
import {
  AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../../learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { requireAiJobStatus } from '../../learning-tasks/ai-feedback/lib/ai-job-persistence';
import {
  Feedback,
  FeedbackSource,
} from '../../learning-tasks/schemas/feedback.schema';
import { EnrollmentService } from '../enrollments/services/enrollment.service';
import { WithId } from '../../../common/types/with-id.type';
import { TaskStatus } from '../../learning-tasks/schemas/task.schema';
import { User } from '../../users/schemas/user.schema';

type ClassroomLean = Classroom & WithId & { createdAt?: unknown };

type ClassroomTaskDashboardRow = {
  _id: Types.ObjectId;
  taskId: Types.ObjectId;
  hasTaskTemplate: boolean;
  taskPublisherId?: Types.ObjectId | null;
  taskTemplateStatus?: TaskStatus | null;
  taskSnapshot?: unknown;
  publishedAt: Date;
  dueAt?: Date;
  classroomTaskStatus: ClassroomTaskStatus;
};

type ArchiveSuggestionReason =
  | 'NO_ACTIVE_TASKS'
  | 'NO_RECENT_SUBMISSIONS'
  | 'NO_ACTIVE_TASKS_AND_NO_RECENT_SUBMISSIONS';

type ArchiveSuggestion = {
  suggested: boolean;
  reason: ArchiveSuggestionReason | null;
  message: string | null;
  lastSubmissionAt: string | null;
  latestActiveTaskDueAt: string | null;
  inactiveDays: number | null;
};

type SubmissionStats = {
  _id: Types.ObjectId;
  countedSubmissionIds: Types.ObjectId[];
  distinctStudentsSubmitted: number;
  hasInvalidIsLate: boolean;
  lateSubmissionsCount: number;
  lateStudentIds: Types.ObjectId[];
  latestSubmissionAt: unknown;
  hasInvalidCreatedAt: boolean;
};

type AiFeedbackStats = {
  _id: { classroomTaskId: Types.ObjectId; status: unknown };
  count: number;
};

type TagStats = {
  _id: Types.ObjectId;
  tags: { tag: string; count: number }[];
};

type PublisherSummary = { id: string; name?: string };
type PublisherUserLean = Pick<User, 'name'> & WithId;

@Injectable()
export class TeacherClassroomDashboardService {
  private static readonly TOP_TAGS_LIMIT = 5;
  private static readonly DAY_MS = 24 * 60 * 60 * 1000;
  private static readonly ARCHIVE_SUGGESTION_RECENT_SUBMISSION_DAYS = 30;
  private static readonly ARCHIVE_SUGGESTION_DUE_GRACE_DAYS = 30;
  private static readonly ARCHIVE_SUGGESTION_NO_DUE_PUBLISHED_DAYS = 90;
  private static readonly ARCHIVE_SUGGESTION_NEW_CLASSROOM_GRACE_DAYS = 30;

  constructor(
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Submission.name)
    private readonly submissionModel: Model<Submission>,
    @InjectModel(Feedback.name) private readonly feedbackModel: Model<Feedback>,
    @InjectModel(AiFeedbackJob.name)
    private readonly aiFeedbackJobModel: Model<AiFeedbackJob>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly enrollmentService: EnrollmentService,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly transactionConnection: Connection,
  ) {}

  async getDashboard(id: string, userId: string, includeClosedTasks = false) {
    return runClassroomReadSnapshot(this.transactionConnection, (snapshot) =>
      this.readDashboard(id, userId, includeClosedTasks, snapshot),
    );
  }

  private async readDashboard(
    id: string,
    userId: string,
    includeClosedTasks: boolean,
    snapshot: ClassroomReadSnapshot,
  ) {
    const now = new Date();
    const classroom = await snapshot
      .model(this.classroomModel)
      .findOne({ _id: id, teacherId: new Types.ObjectId(userId) })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<ClassroomLean>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    requirePersistedField(
      'Classroom.status',
      classroom.status,
      isClassroomStatus,
    );

    const classroomObjectId = new Types.ObjectId(id);
    const visibleStatuses =
      this.getVisibleClassroomTaskStatuses(includeClosedTasks);
    const classroomTaskPipeline: PipelineStage[] = [
      { $match: { classroomId: classroomObjectId } },
      {
        $lookup: {
          from: 'tasks',
          localField: 'taskId',
          foreignField: '_id',
          as: 'task',
        },
      },
      { $unwind: { path: '$task', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          taskId: 1,
          hasTaskTemplate: {
            $ne: [{ $ifNull: ['$task._id', null] }, null],
          },
          taskPublisherId: '$task.createdBy',
          classroomTaskStatus: '$status',
          publishedAt: 1,
          ...persistedClassroomTaskDueAtProjection,
          taskTemplateStatus: '$task.status',
          'taskSnapshot.title': 1,
          'taskSnapshot.knowledgeModule': 1,
        },
      },
      { $sort: { publishedAt: -1 } },
    ];
    const classroomTasks = await snapshot
      .model(this.classroomTaskModel)
      .aggregate<ClassroomTaskDashboardRow>(classroomTaskPipeline, {
        session: snapshot.session,
        ...snapshot.readOptions(),
      })
      .exec();
    for (const task of classroomTasks) {
      requirePersistedField(
        'ClassroomTask.status',
        task.classroomTaskStatus,
        isClassroomTaskStatus,
      );
    }
    const visibleStatusSet = new Set<string>(visibleStatuses);
    const visibleClassroomTasks = classroomTasks
      .filter(
        (task) =>
          task.hasTaskTemplate &&
          visibleStatusSet.has(task.classroomTaskStatus),
      )
      .map((task) => ({
        ...task,
        publishedAt: requireClassroomTaskPublishedAt(task.publishedAt),
        dueAt: readClassroomTaskDueAt(task.dueAt),
      }));

    const classroomTaskIds = visibleClassroomTasks.map((task) => task._id);
    const activeStudentIds = await this.enrollmentService.listActiveStudentIds(
      classroom._id.toString(),
      snapshot,
    );
    const publisherMap = await this.getPublisherSummaryMap(
      visibleClassroomTasks.map((task) => task.taskPublisherId),
      snapshot,
    );
    const studentsCount = activeStudentIds.length;
    const activeStudentObjectIds = activeStudentIds.map(
      (studentId) => new Types.ObjectId(studentId),
    );
    const submissionStats =
      classroomTasks.length > 0
        ? await this.readSubmissionStats(
            classroomTasks.map((task) => task._id),
            classroomTaskIds,
            activeStudentObjectIds,
            snapshot,
          )
        : [];
    for (const row of submissionStats) {
      assertSubmissionLatenessAggregate(row.hasInvalidIsLate);
    }
    const lastSubmissionAt = submissionStats.reduce<Date | null>(
      (latest, stat) => {
        requireValidPersistedDateAggregate(
          'Submission.createdAt',
          stat.hasInvalidCreatedAt,
        );
        const candidate = requirePersistedDate(
          stat.latestSubmissionAt,
          'Submission.createdAt',
        );
        return !latest || candidate > latest ? candidate : latest;
      },
      null,
    );
    const archiveSuggestion = this.buildArchiveSuggestion(
      classroom,
      visibleClassroomTasks,
      lastSubmissionAt,
      now,
    );
    if (classroomTaskIds.length === 0) {
      return {
        classroom: {
          id: classroom._id.toString(),
          name: classroom.name,
          courseId: classroom.courseId.toString(),
          status: classroom.status,
          joinCode: classroom.joinCode,
        },
        summary: {
          studentsCount,
          publishedTasksCount: 0,
          lateSubmissionsTotal: 0,
          lateStudentsTotal: 0,
        },
        archiveSuggestion,
        tasks: [],
      };
    }

    const activeSubmissionIds = submissionStats.flatMap(
      (stat) => stat.countedSubmissionIds,
    );
    const aiFeedbackStatsPipeline: PipelineStage[] = [
      {
        $match:
          activeSubmissionIds.length === 0
            ? { _id: null }
            : {
                classroomTaskId: { $in: classroomTaskIds },
                submissionId: { $in: activeSubmissionIds },
              },
      },
      {
        $group: {
          _id: { classroomTaskId: '$classroomTaskId', status: '$status' },
          count: { $sum: 1 },
        },
      },
    ];
    const tagStatsPipeline: PipelineStage[] = [
      {
        $match: {
          ...(activeSubmissionIds.length === 0
            ? { _id: null }
            : { submissionId: { $in: activeSubmissionIds } }),
          source: FeedbackSource.AI,
          tags: { $exists: true, $ne: [] },
        },
      },
      {
        $lookup: {
          from: 'submissions',
          localField: 'submissionId',
          foreignField: '_id',
          as: 'submission',
        },
      },
      { $unwind: '$submission' },
      { $unwind: '$tags' },
      {
        $group: {
          _id: { classroomTaskId: '$submission.classroomTaskId', tag: '$tags' },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
      {
        $group: {
          _id: '$_id.classroomTaskId',
          tags: { $push: { tag: '$_id.tag', count: '$count' } },
        },
      },
      {
        $project: {
          tags: {
            $slice: ['$tags', TeacherClassroomDashboardService.TOP_TAGS_LIMIT],
          },
        },
      },
    ];

    const aiFeedbackStats = await snapshot
      .model(this.aiFeedbackJobModel)
      .aggregate<AiFeedbackStats>(aiFeedbackStatsPipeline, {
        session: snapshot.session,
        ...snapshot.readOptions(),
        collation: { locale: 'simple' },
      })
      .exec();
    const tagStats = await snapshot
      .model(this.feedbackModel)
      .aggregate<TagStats>(tagStatsPipeline, {
        session: snapshot.session,
        ...snapshot.readOptions(),
      })
      .exec();

    const submissionStatsMap = new Map<string, SubmissionStats>();
    for (const stat of submissionStats) {
      submissionStatsMap.set(stat._id.toString(), stat);
    }

    const aiFeedbackMap = new Map<
      string,
      {
        pending: number;
        running: number;
        succeeded: number;
        failed: number;
        dead: number;
      }
    >();
    for (const stat of aiFeedbackStats) {
      const classroomTaskId = stat._id.classroomTaskId.toString();
      const status = requireAiJobStatus(stat._id.status);
      const current = aiFeedbackMap.get(classroomTaskId) ?? {
        pending: 0,
        running: 0,
        succeeded: 0,
        failed: 0,
        dead: 0,
      };
      if (status === AiFeedbackJobStatus.Pending) {
        current.pending += stat.count;
      } else if (status === AiFeedbackJobStatus.Running) {
        current.running += stat.count;
      } else if (status === AiFeedbackJobStatus.Succeeded) {
        current.succeeded += stat.count;
      } else if (status === AiFeedbackJobStatus.Failed) {
        current.failed += stat.count;
      } else if (status === AiFeedbackJobStatus.Dead) {
        current.dead += stat.count;
      }
      aiFeedbackMap.set(classroomTaskId, current);
    }

    const tagStatsMap = new Map<string, TagStats>();
    for (const stat of tagStats) {
      tagStatsMap.set(stat._id.toString(), stat);
    }

    return {
      classroom: {
        id: classroom._id.toString(),
        name: classroom.name,
        courseId: classroom.courseId.toString(),
        status: classroom.status,
        joinCode: classroom.joinCode,
      },
      summary: {
        studentsCount,
        publishedTasksCount: visibleClassroomTasks.length,
        lateSubmissionsTotal: visibleClassroomTasks.reduce((sum, task) => {
          const stat = submissionStatsMap.get(task._id.toString());
          return sum + (stat?.lateSubmissionsCount ?? 0);
        }, 0),
        lateStudentsTotal: (() => {
          const lateStudentSet = new Set<string>();
          for (const stat of submissionStatsMap.values()) {
            for (const studentId of stat.lateStudentIds ?? []) {
              lateStudentSet.add(studentId.toString());
            }
          }
          return lateStudentSet.size;
        })(),
      },
      archiveSuggestion,
      tasks: visibleClassroomTasks.map((task) => {
        const key = task._id.toString();
        const submissions = submissionStatsMap.get(key);
        const submissionsCount = submissions?.countedSubmissionIds.length ?? 0;
        const lateSubmissionsCount = submissions?.lateSubmissionsCount ?? 0;
        const lateDistinctStudentsCount =
          submissions?.lateStudentIds.length ?? 0;
        const aiFeedbackCounts = aiFeedbackMap.get(key) ?? {
          pending: 0,
          running: 0,
          succeeded: 0,
          failed: 0,
          dead: 0,
        };
        const totalRequested =
          aiFeedbackCounts.pending +
          aiFeedbackCounts.running +
          aiFeedbackCounts.succeeded +
          aiFeedbackCounts.failed +
          aiFeedbackCounts.dead;
        const rawNotRequested = submissionsCount - totalRequested;
        const notRequested = rawNotRequested > 0 ? rawNotRequested : 0;
        return {
          classroomTaskId: task._id.toString(),
          classroomTaskStatus: task.classroomTaskStatus,
          taskId: task.taskId.toString(),
          taskPublisher: this.getPublisherSummaryFromMap(
            task.taskPublisherId,
            publisherMap,
          ),
          taskTemplateStatus: task.taskTemplateStatus ?? null,
          title: requireClassroomTaskSnapshotTitle(task.taskSnapshot),
          knowledgeModule: requireClassroomTaskSnapshotKnowledgeModule(
            task.taskSnapshot,
          ),
          publishedAt: task.publishedAt.toISOString(),
          dueAt: task.dueAt?.toISOString() ?? null,
          submissionsCount,
          distinctStudentsSubmitted:
            submissions?.distinctStudentsSubmitted ?? 0,
          lateSubmissionsCount,
          lateDistinctStudentsCount,
          aiFeedback: {
            ...aiFeedbackCounts,
            notRequested,
          },
          topTags: tagStatsMap.get(key)?.tags ?? [],
        };
      }),
    };
  }

  private readSubmissionStats(
    allClassroomTaskIds: Types.ObjectId[],
    visibleClassroomTaskIds: Types.ObjectId[],
    activeStudentIds: Types.ObjectId[],
    snapshot: ClassroomReadSnapshot,
  ) {
    // The maximum spans the entire class. Only eligible rows contribute to task counters.
    const countedLate = { $and: ['$countsTowardTask', isLateSubmission] };
    const pipeline: PipelineStage[] = [
      { $match: { classroomTaskId: { $in: allClassroomTaskIds } } },
      {
        $project: {
          classroomTaskId: 1,
          createdAt: 1,
          studentId: 1,
          isLate: 1,
          countsTowardTask: {
            $and: [
              { $in: ['$classroomTaskId', visibleClassroomTaskIds] },
              { $in: ['$studentId', activeStudentIds] },
            ],
          },
        },
      },
      {
        $group: {
          _id: '$classroomTaskId',
          latestSubmissionAt: { $max: '$createdAt' },
          hasInvalidCreatedAt: {
            $max: { $not: [persistedDateIsValidExpression('$createdAt')] },
          },
          countedSubmissionIds: {
            $addToSet: { $cond: ['$countsTowardTask', '$_id', null] },
          },
          studentIds: {
            $addToSet: { $cond: ['$countsTowardTask', '$studentId', null] },
          },
          hasInvalidIsLate: {
            $max: {
              $and: ['$countsTowardTask', hasInvalidSubmissionLateness],
            },
          },
          lateSubmissionsCount: { $sum: { $cond: [countedLate, 1, 0] } },
          lateStudentIdsRaw: {
            $addToSet: { $cond: [countedLate, '$studentId', null] },
          },
        },
      },
      {
        $project: {
          latestSubmissionAt: 1,
          hasInvalidCreatedAt: 1,
          countedSubmissionIds: {
            $setDifference: ['$countedSubmissionIds', [null]],
          },
          distinctStudentsSubmitted: {
            $size: { $setDifference: ['$studentIds', [null]] },
          },
          hasInvalidIsLate: 1,
          lateSubmissionsCount: 1,
          lateStudentIds: { $setDifference: ['$lateStudentIdsRaw', [null]] },
        },
      },
    ];
    return snapshot
      .model(this.submissionModel)
      .aggregate<SubmissionStats>(pipeline, {
        session: snapshot.session,
        ...snapshot.readOptions(),
      })
      .exec();
  }

  private getVisibleClassroomTaskStatuses(includeClosedTasks: boolean) {
    return includeClosedTasks
      ? [CLASSROOM_TASK_STATUS_ACTIVE, CLASSROOM_TASK_STATUS_CLOSED]
      : [CLASSROOM_TASK_STATUS_ACTIVE];
  }

  private async getPublisherSummaryMap(
    userIds: Array<Types.ObjectId | string | null | undefined>,
    snapshot: ClassroomReadSnapshot,
  ) {
    const idStrings = Array.from(
      new Set(
        userIds
          .map((userId) => this.normalizeObjectId(userId))
          .filter((userId): userId is string => Boolean(userId)),
      ),
    );
    if (idStrings.length === 0) {
      return new Map<string, PublisherSummary>();
    }

    const users = await snapshot
      .model(this.userModel)
      .find({ _id: { $in: idStrings.map((id) => new Types.ObjectId(id)) } })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id name')
      .lean<PublisherUserLean[]>()
      .exec();
    const publisherMap = new Map<string, PublisherSummary>();
    for (const user of users) {
      const summary = this.toPublisherSummary(user._id, user);
      if (summary) {
        publisherMap.set(summary.id, summary);
      }
    }
    return publisherMap;
  }

  private getPublisherSummaryFromMap(
    userId: Types.ObjectId | string | null | undefined,
    publisherMap: Map<string, PublisherSummary>,
  ) {
    const id = this.normalizeObjectId(userId);
    if (!id) {
      return null;
    }
    return publisherMap.get(id) ?? { id };
  }

  private toPublisherSummary(
    userId: Types.ObjectId | string | null | undefined,
    user: PublisherUserLean | null | undefined,
  ): PublisherSummary | null {
    const id = this.normalizeObjectId(user?._id ?? userId);
    if (!id) {
      return null;
    }
    const name = this.toOptionalName(user?.name);
    return name ? { id, name } : { id };
  }

  private normalizeObjectId(value: unknown) {
    if (value instanceof Types.ObjectId) {
      return value.toString();
    }
    if (typeof value === 'string' && Types.ObjectId.isValid(value)) {
      return new Types.ObjectId(value).toString();
    }
    return null;
  }

  private toOptionalName(value: unknown) {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private buildArchiveSuggestion(
    classroom: ClassroomLean,
    candidates: ClassroomTaskDashboardRow[],
    lastSubmissionAt: Date | null,
    now: Date,
  ): ArchiveSuggestion {
    const activeTasks = candidates.filter((candidate) =>
      this.isCurrentActiveTask(candidate, now),
    );
    const latestActiveTaskDueAt = this.pickLatestDueAt(activeTasks);
    const inactiveDays = this.calculateInactiveDays(
      now,
      lastSubmissionAt,
      latestActiveTaskDueAt,
    );
    const base = {
      lastSubmissionAt: this.toIsoOrNull(lastSubmissionAt),
      latestActiveTaskDueAt: this.toIsoOrNull(latestActiveTaskDueAt),
      inactiveDays,
    };

    if (classroom.status !== ClassroomStatus.Active) {
      return { suggested: false, reason: null, message: null, ...base };
    }
    if (activeTasks.length > 0) {
      return { suggested: false, reason: null, message: null, ...base };
    }
    if (this.hasRecentSubmission(lastSubmissionAt, now)) {
      return { suggested: false, reason: null, message: null, ...base };
    }
    if (this.isNewClassroomProtected(classroom, now)) {
      return { suggested: false, reason: null, message: null, ...base };
    }

    return {
      suggested: true,
      reason: 'NO_ACTIVE_TASKS_AND_NO_RECENT_SUBMISSIONS',
      message: '该班级近期无活跃任务和学生提交，建议归档。',
      ...base,
    };
  }

  private isCurrentActiveTask(candidate: ClassroomTaskDashboardRow, now: Date) {
    if (
      candidate.classroomTaskStatus !== CLASSROOM_TASK_STATUS_ACTIVE ||
      candidate.taskTemplateStatus !== TaskStatus.Published
    ) {
      return false;
    }

    const { dueAt, publishedAt } = candidate;
    if (dueAt) {
      return (
        dueAt.getTime() >=
        this.addDays(
          now,
          -TeacherClassroomDashboardService.ARCHIVE_SUGGESTION_DUE_GRACE_DAYS,
        ).getTime()
      );
    }

    return (
      publishedAt.getTime() >=
      this.addDays(
        now,
        -TeacherClassroomDashboardService.ARCHIVE_SUGGESTION_NO_DUE_PUBLISHED_DAYS,
      ).getTime()
    );
  }

  private isNewClassroomProtected(classroom: ClassroomLean, now: Date) {
    const threshold = this.addDays(
      now,
      -TeacherClassroomDashboardService.ARCHIVE_SUGGESTION_NEW_CLASSROOM_GRACE_DAYS,
    );
    const classroomCreatedAt = requirePersistedDate(
      classroom.createdAt,
      'Classroom.createdAt',
    );
    return classroomCreatedAt.getTime() >= threshold.getTime();
  }

  private hasRecentSubmission(lastSubmissionAt: Date | null, now: Date) {
    if (!lastSubmissionAt) {
      return false;
    }
    return (
      lastSubmissionAt.getTime() >=
      this.addDays(
        now,
        -TeacherClassroomDashboardService.ARCHIVE_SUGGESTION_RECENT_SUBMISSION_DAYS,
      ).getTime()
    );
  }

  private pickLatestDueAt(candidates: ClassroomTaskDashboardRow[]) {
    const dueDates = candidates
      .map((candidate) => candidate.dueAt)
      .filter((date): date is Date => date !== undefined);
    if (dueDates.length === 0) {
      return null;
    }
    return dueDates.reduce((latest, date) =>
      date.getTime() > latest.getTime() ? date : latest,
    );
  }

  private calculateInactiveDays(
    now: Date,
    lastSubmissionAt: Date | null,
    latestActiveTaskDueAt: Date | null,
  ) {
    const references = [lastSubmissionAt, latestActiveTaskDueAt].filter(
      (date): date is Date => Boolean(date),
    );
    if (references.length === 0) {
      return null;
    }
    const latestReference = references.reduce((latest, date) =>
      date.getTime() > latest.getTime() ? date : latest,
    );
    const diff = now.getTime() - latestReference.getTime();
    return Math.max(
      0,
      Math.floor(diff / TeacherClassroomDashboardService.DAY_MS),
    );
  }

  private toIsoOrNull(value: Date | null) {
    return value ? value.toISOString() : null;
  }

  private addDays(date: Date, days: number) {
    return new Date(
      date.getTime() + days * TeacherClassroomDashboardService.DAY_MS,
    );
  }
}

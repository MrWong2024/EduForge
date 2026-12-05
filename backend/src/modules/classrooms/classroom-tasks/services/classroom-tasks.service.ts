import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import {
  persistedDateIsValidExpression,
  persistedCreationDateCountStage,
  requirePersistedDate,
  requireValidPersistedDateAggregate,
  type PersistedCreationDateCount,
} from '../../../../common/persistence/persisted-date';
import {
  persistedClassroomTaskDueAtIsValidExpression,
  persistedClassroomTaskDueAtProjection,
  readClassroomTaskDueAt,
  requireClassroomTaskPublishedAt,
} from '../classroom-task-persisted-dates';
import {
  persistedClassroomTaskSettingsAreValidExpression,
  persistedClassroomTaskSettingsProjection,
  readPersistedClassroomTaskSettings,
} from '../classroom-task-persisted-settings';
import { AiContextReaderService } from '../../../learning-tasks/ai-context/ai-context-reader.service';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Model, mongo, PipelineStage, Types } from 'mongoose';
import type { Connection } from 'mongoose';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
  runClassroomTaskTransaction,
  type ClassroomReadSnapshot,
} from '../../../../lib/classroom-task-transaction';
import { Classroom } from '../../schemas/classroom.schema';
import { Course } from '../../../courses/schemas/course.schema';
import {
  persistedCourseLabelProjection,
  requireCourseLabel,
} from '../../../courses/course-persisted-label';
import {
  publicTaskContent,
  requireClassroomTaskSnapshot,
  snapshotTask,
} from '../classroom-task-content';
import { ClassroomTask } from '../schemas/classroom-task.schema';
import { CreateClassroomTaskDto } from '../dto/create-classroom-task.dto';
import { QueryClassroomTaskDto } from '../dto/query-classroom-task.dto';
import { QueryMyTaskDetailDto } from '../dto/query-my-task-detail.dto';
import { QueryClassroomTaskSubmissionsDto } from '../dto/query-classroom-task-submissions.dto';
import { QueryPublishableTaskTemplateDto } from '../dto/query-publishable-task-template.dto';
import { UpdateClassroomTaskDto } from '../dto/update-classroom-task.dto';
import { UpdateClassroomTaskStatusDto } from '../dto/update-classroom-task-status.dto';
import {
  LEARNING_TRAJECTORY_SORT_FIELDS,
  LEARNING_TRAJECTORY_SORT_ORDERS,
  LEARNING_TRAJECTORY_WINDOWS,
  LearningTrajectorySortField,
  LearningTrajectorySortOrder,
  LearningTrajectoryWindow,
  QueryLearningTrajectoryDto,
} from '../dto/query-learning-trajectory.dto';
import { ClassroomTaskResponseDto } from '../dto/classroom-task-response.dto';
import {
  PublishableTaskTemplateItemResponseDto,
  PublishableTaskTemplateListResponseDto,
} from '../dto/publishable-task-template-response.dto';
import { CreateSubmissionDto } from '../../../learning-tasks/dto/create-submission.dto';
import { Task, TaskStatus } from '../../../learning-tasks/schemas/task.schema';
import {
  requireTaskCourseLabel,
  requireTaskDescription,
  taskCourseLabelFilter,
} from '../../../learning-tasks/task-template-fields';
import { TASK_DIFFICULTY_WRITE_VALUES } from '../../../learning-tasks/task-difficulty-filter.constants';
import {
  readTaskVisibility,
  SHARED_TASK_VISIBILITY_FILTER,
  TASK_VISIBILITY_SHARED,
} from '../../../learning-tasks/task-template-visibility.constants';
import {
  Feedback,
  FeedbackSeverity,
  FeedbackSource,
} from '../../../learning-tasks/schemas/feedback.schema';
import { Submission } from '../../../learning-tasks/schemas/submission.schema';
import {
  requireSubmissionFirstFacts,
  requireSubmissionFirstLateness,
} from '../../../learning-tasks/submission-first-facts';
import { requireSubmissionAttemptNo } from '../../../learning-tasks/submission-persisted-fields';
import { User } from '../../../users/schemas/user.schema';
import {
  ClassroomStatus,
  isClassroomStatus,
} from '../../schemas/classroom.schema';
import { requirePersistedField } from '../../../../common/persistence/require-persisted-field';
import { LearningTasksService } from '../../../learning-tasks/services/learning-tasks.service';
import { AiFeedbackJob } from '../../../learning-tasks/ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackJobService } from '../../../learning-tasks/ai-feedback/services/ai-feedback-job.service';
import { AiFeedbackStatus } from '../../../learning-tasks/ai-feedback/interfaces/ai-feedback-status.enum';
import { EnrollmentService } from '../../enrollments/services/enrollment.service';
import {
  STUDENT_ROLES,
  TEACHER_ROLES,
  hasAnyRole,
  type UserRole,
} from '../../../users/schemas/user-roles.constants';
import { requireUserRoles } from '../../../users/schemas/user-roles.persistence';
import { WithId } from '../../../../common/types/with-id.type';
import { WithTimestamps } from '../../../../common/types/with-timestamps.type';
import {
  CLASSROOM_TASK_STATUS_ACTIVE,
  CLASSROOM_TASK_STATUS_CLOSED,
  CLASSROOM_TASK_STATUS_RECALLED,
  isClassroomTaskStatus,
  type ClassroomTaskStatus,
} from '../classroom-task-status.constants';
import {
  CompletionFeedback,
  buildCompletionStatus,
  buildNotSubmittedCompletionStatus,
} from '../../services/student-task-completion-status';

type ClassroomTaskDates = { publishedAt?: unknown; dueAt?: unknown };
type ClassroomTaskWithMeta = Omit<ClassroomTask, 'publishedAt' | 'dueAt'> &
  ClassroomTaskDates &
  WithId &
  WithTimestamps;
type StudentTaskDetailLean = Pick<
  ClassroomTaskWithMeta,
  '_id' | 'classroomId' | 'taskId' | 'taskSnapshot' | 'status' | 'settings'
> &
  ClassroomTaskDates;
type ClassroomTaskTemplateMetadata = Pick<Task, 'createdBy' | 'status'>;
type ClassroomTaskWithTask = ClassroomTaskWithMeta & {
  task: ClassroomTaskTemplateMetadata;
};
type ClassroomWithMeta = Classroom & WithId & WithTimestamps;
type ClassroomWithCourseLean = Pick<Classroom, 'courseId'> & WithId;
type CourseWithLabelLean = WithId & { courseLabel?: unknown };
type ClassroomOwnerLean = Pick<Classroom, 'teacherId'> & WithId;
type ClassroomTaskOwnerLean = Pick<ClassroomTask, 'classroomId'> & WithId;
type PublisherSummary = { id: string; name?: string };
type PublisherUserLean = Pick<User, 'name'> & WithId;
type TaskWithMeta = Task & WithId & WithTimestamps;
type PublishableTaskTemplateAgg = TaskWithMeta & {
  __courseLabelPriority?: number;
};
type TemplateListCounts = PersistedCreationDateCount & {
  hasInvalidUpdatedAt: boolean;
};
type StudentTaskSubmissionLean = WithId &
  Pick<WithTimestamps, 'createdAt'> & { attemptNo?: unknown };
type ClassroomTaskSubmissionLean = Pick<
  Submission,
  | 'taskId'
  | 'classroomTaskId'
  | 'studentId'
  | 'submittedAt'
  | 'isLate'
  | 'lateBySeconds'
  | 'status'
> &
  WithId & { attemptNo?: unknown };
type SubmissionStudentLean = Pick<
  User,
  'email' | 'status' | 'name' | 'studentNo' | 'employeeNo'
> &
  WithId & { roles?: unknown };
type ClassroomTaskSubmissionListItem = {
  id: string;
  taskId: string;
  classroomTaskId: string;
  student: {
    id: string;
    email: string;
    roles: UserRole[];
    status: string;
    name: string | null;
    studentNo: string | null;
    employeeNo: string | null;
  };
  attemptNo: number;
  submittedAt: Date;
  isLate: boolean;
  lateBySeconds: number;
  status: Submission['status'];
  aiFeedbackStatus: AiFeedbackStatus;
  feedbackCount: number;
};
type ListClassroomTaskSubmissionsResponse = {
  items: ClassroomTaskSubmissionListItem[];
  total: number;
  page: number;
  limit: number;
};
type FeedbackSummarySeverityAgg = {
  _id: { submissionId: Types.ObjectId; severity: FeedbackSeverity };
  count: number;
};
type FeedbackSummaryTagAgg = {
  _id: { submissionId: Types.ObjectId; tag: string };
  count: number;
};
type FeedbackCountAgg = {
  _id: Types.ObjectId;
  count: number;
};
type SubmissionFeedbackSummary = {
  totalItems: number;
  topTags: Array<{ tag: string; count: number }>;
  severityBreakdown: { INFO: number; WARN: number; ERROR: number };
};
type SubmissionDetailItem = {
  id: string;
  attemptNo: number;
  createdAt: Date;
  aiFeedbackStatus: AiFeedbackStatus;
  feedbackSummary: SubmissionFeedbackSummary;
  feedbackItems?: Array<{
    source: FeedbackSource;
    type: string;
    severity: FeedbackSeverity;
    message: string;
    suggestion?: string;
    tags?: string[];
  }>;
};
type LatestSubmissionFeedback = CompletionFeedback &
  Pick<Feedback, 'type' | 'message' | 'suggestion' | 'tags'>;
type OrderedSubmissionFeedback = LatestSubmissionFeedback &
  Pick<WithTimestamps, 'createdAt'>;
const classroomTaskResponseProjection = {
  _id: 1,
  classroomId: 1,
  taskId: 1,
  taskSnapshot: 1,
  status: 1,
  publishedAt: 1,
  ...persistedClassroomTaskDueAtProjection,
  createdBy: 1,
  createdAt: 1,
  updatedAt: 1,
  ...persistedClassroomTaskSettingsProjection,
};
type HistoricalSubmissionFeedback = {
  summaryMap: Map<string, SubmissionFeedbackSummary>;
  itemsMap?: Map<string, NonNullable<SubmissionDetailItem['feedbackItems']>>;
};
type LearningTrajectorySubmissionRow = Pick<
  Submission,
  'studentId' | 'isLate' | 'lateBySeconds'
> &
  WithId &
  Pick<WithTimestamps, 'createdAt'> & { attemptNo?: unknown };
type LearningTrajectorySubmission = LearningTrajectorySubmissionRow & {
  attemptNo: number;
  createdAt: Date;
};
type LearningTrajectoryStudentLean = Pick<
  User,
  'email' | 'name' | 'studentNo'
> &
  WithId;
type LearningTrajectoryStudentPublic = {
  id: string;
  name: string | null;
  studentNo: string | null;
  email: string | null;
};
type LearningTrajectoryTrend = {
  errorCountFirst: number | null;
  errorCountLatest: number | null;
  errorDelta: number | null;
  topTagsFirst: Array<{ tag: string; count: number }>;
  topTagsLatest: Array<{ tag: string; count: number }>;
};
type LearningTrajectoryAttempt = {
  submissionId: string;
  attemptNo: number;
  createdAt: string;
  isLate: boolean;
  lateBySeconds: number;
  aiFeedbackStatus: AiFeedbackStatus;
  feedbackCount: number;
  feedbackSummary: SubmissionFeedbackSummary;
};
type LearningTrajectoryItem = {
  studentId: string;
  studentName: string | null;
  student: LearningTrajectoryStudentPublic;
  attemptsCount: number;
  latestAttemptAt: string | null;
  latestAiFeedbackStatus: AiFeedbackStatus | null;
  trend: LearningTrajectoryTrend;
  attempts: LearningTrajectoryAttempt[];
};
type LearningTrajectoryResponse = {
  classroomId: string;
  classroomTaskId: string;
  window: LearningTrajectoryWindow;
  generatedAt: string;
  page: number;
  limit: number;
  total: number;
  items: LearningTrajectoryItem[];
};
type StudentTaskParticipationReason =
  'ACTIVE' | 'CLASSROOM_NOT_ACTIVE' | 'CLASSROOM_TASK_NOT_ACTIVE';
type StudentTaskParticipationStatus = {
  readOnly: boolean;
  canSubmit: boolean;
  canRequestAiFeedback: boolean;
  reason: StudentTaskParticipationReason;
  message: string | null;
};

@Injectable()
export class ClassroomTasksService {
  private static readonly DEFAULT_TRAJECTORY_WINDOW: LearningTrajectoryWindow =
    'all';
  private static readonly DEFAULT_TRAJECTORY_PAGE = 1;
  private static readonly DEFAULT_TRAJECTORY_LIMIT = 20;
  private static readonly MAX_TRAJECTORY_LIMIT = 100;
  private static readonly DEFAULT_TRAJECTORY_SORT: LearningTrajectorySortField =
    'latestAttemptAt';
  private static readonly DEFAULT_TRAJECTORY_ORDER: LearningTrajectorySortOrder =
    'desc';
  private static readonly TRAJECTORY_WINDOW_MS_MAP: Record<
    Exclude<LearningTrajectoryWindow, 'all'>,
    number
  > = {
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  };
  constructor(
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(Course.name)
    private readonly courseModel: Model<Course>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Task.name) private readonly taskModel: Model<Task>,
    @InjectModel(Submission.name)
    private readonly submissionModel: Model<Submission>,
    @InjectModel(AiFeedbackJob.name)
    private readonly aiFeedbackJobModel: Model<AiFeedbackJob>,
    @InjectModel(Feedback.name) private readonly feedbackModel: Model<Feedback>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly enrollmentService: EnrollmentService,
    private readonly aiFeedbackJobService: AiFeedbackJobService,
    private readonly learningTasksService: LearningTasksService,
    private readonly aiContextReader: AiContextReaderService,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly classroomTaskTransactionConnection: Connection,
  ) {}

  async createClassroomTask(
    classroomId: string,
    dto: CreateClassroomTaskDto,
    userId: string,
  ) {
    await this.ensureTeacher(userId);
    const teacherId = new Types.ObjectId(userId);
    const { task, candidateSnapshot } = await runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      async (snapshot) => {
        const classroom = await snapshot
          .model(this.classroomModel)
          .findOne({ _id: classroomId, teacherId })
          .select('status')
          .session(snapshot.session)
          .setOptions(snapshot.readOptions())
          .lean<Pick<Classroom, 'status'>>()
          .exec();
        if (!classroom) throw new NotFoundException('Classroom not found');
        if (
          requirePersistedField(
            'Classroom.status',
            classroom.status,
            isClassroomStatus,
          ) !== ClassroomStatus.Active
        ) {
          throw new BadRequestException(
            'Archived classrooms cannot publish tasks',
          );
        }

        const task = await snapshot
          .model(this.taskModel)
          .findById(dto.taskId)
          .session(snapshot.session)
          .setOptions(snapshot.readOptions())
          .lean<TaskWithMeta>()
          .exec();
        if (
          !task ||
          (task.createdBy.toString() !== userId &&
            task.visibility !== TASK_VISIBILITY_SHARED)
        ) {
          throw new NotFoundException('Task not found');
        }
        readTaskVisibility(task.visibility);
        if (task.status !== TaskStatus.Published) {
          throw new BadRequestException('Task must be published');
        }
        if (
          task.difficulty !== undefined &&
          !TASK_DIFFICULTY_WRITE_VALUES.some(
            (value) => value === task.difficulty,
          )
        ) {
          throw new BadRequestException('请先修改模板难度，再发布课堂任务。');
        }
        return { task, candidateSnapshot: snapshotTask(task) };
      },
    );
    await this.aiContextReader.validateForSave(candidateSnapshot.aiContextRefs);
    const publishedAt = new Date();
    const dueAt = dto.dueAt ? new Date(dto.dueAt) : undefined;
    const settings = {
      allowLate: dto.settings?.allowLate ?? true,
    };

    const classroomObjectId = new Types.ObjectId(classroomId);
    const taskObjectId = new Types.ObjectId(dto.taskId);
    const classroomTask = await runClassroomTaskTransaction(
      this.classroomTaskTransactionConnection,
      async (transaction) => {
        const { session } = transaction;
        // Hold a write on the same parent that classroom deletion removes.
        const currentClassroom = await transaction
          .model(this.classroomModel)
          .findOneAndUpdate(
            { _id: classroomObjectId, teacherId },
            { $inc: { __v: 1 } },
            {
              session,
              maxTimeMS: transaction.remainingMs(),
              timestamps: false,
              returnDocument: 'after',
            },
          )
          .select('status')
          .lean<Pick<Classroom, 'status'>>()
          .exec();
        if (!currentClassroom) {
          throw new NotFoundException('Classroom not found');
        }
        if (
          requirePersistedField(
            'Classroom.status',
            currentClassroom.status,
            isClassroomStatus,
          ) !== ClassroomStatus.Active
        ) {
          throw new BadRequestException(
            'Archived classrooms cannot publish tasks',
          );
        }

        const classroomTaskModel = transaction.model(this.classroomTaskModel);
        transaction.remainingMs();
        try {
          const [instance] = await classroomTaskModel.create(
            [
              {
                classroomId: classroomObjectId,
                taskId: taskObjectId,
                taskSnapshot: candidateSnapshot,
                status: CLASSROOM_TASK_STATUS_ACTIVE,
                publishedAt,
                dueAt,
                settings,
                createdBy: teacherId,
              },
            ],
            { session },
          );
          return instance.toObject<ClassroomTaskWithMeta>();
        } catch (error) {
          if (this.isClassroomTaskPublishCollision(error)) {
            throw new BadRequestException(
              'Task already published to classroom',
            );
          }
          throw error;
        }
      },
    );
    return this.toClassroomTaskResponse(classroomTask, task);
  }

  private isClassroomTaskPublishCollision(error: unknown): boolean {
    if (
      !(error instanceof mongo.MongoServerError) ||
      error.code !== 11000 ||
      error.hasErrorLabel(
        mongo.MongoErrorLabel.UnknownTransactionCommitResult,
      ) ||
      error.writeConcernError !== undefined
    ) {
      return false;
    }
    const pattern: unknown = error.keyPattern;
    return (
      pattern !== null &&
      typeof pattern === 'object' &&
      isDeepStrictEqual(Object.entries(pattern), [
        ['classroomId', 1],
        ['taskId', 1],
      ])
    );
  }

  async deleteClassroomTask(
    classroomId: string,
    classroomTaskId: string,
    teacherId: string,
  ) {
    await this.ensureTeacher(teacherId);
    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const classroomTaskObjectId = this.parseObjectId(
      classroomTaskId,
      'classroomTaskId',
    );
    const ownedClassroom = await this.classroomModel
      .exists({
        _id: classroomObjectId,
        teacherId: new Types.ObjectId(teacherId),
      })
      .exec();
    if (!ownedClassroom) {
      throw new NotFoundException('Classroom not found');
    }

    return runClassroomTaskTransaction(
      this.classroomTaskTransactionConnection,
      async (transaction) => {
        const { session } = transaction;
        // Deleting the parent competes with the parent write made by submission.
        const { deletedCount } = await transaction
          .model(this.classroomTaskModel)
          .deleteOne(
            { _id: classroomTaskObjectId, classroomId: classroomObjectId },
            { session, maxTimeMS: transaction.remainingMs() },
          )
          .exec();
        if (deletedCount === 0) {
          throw new NotFoundException('Classroom task not found');
        }

        const scope = { classroomTaskId: classroomTaskObjectId };
        const submission = await transaction
          .model(this.submissionModel)
          .exists(scope)
          .session(session)
          .setOptions(transaction.readOptions())
          .exec();
        const aiFeedbackJob = await transaction
          .model(this.aiFeedbackJobModel)
          .exists(scope)
          .session(session)
          .setOptions(transaction.readOptions())
          .exec();
        if (submission || aiFeedbackJob) {
          throw new ConflictException({
            statusCode: 409,
            code: 'CLASSROOM_TASK_NOT_EMPTY',
            message: '课堂任务已有作品或 AI 反馈任务，不能删除。',
          });
        }

        return { ok: true };
      },
    );
  }

  async updateClassroomTask(
    classroomId: string,
    classroomTaskId: string,
    dto: UpdateClassroomTaskDto,
    teacherId: string,
  ) {
    await this.ensureTeacher(teacherId);

    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const classroomTaskObjectId = this.parseObjectId(
      classroomTaskId,
      'classroomTaskId',
    );
    const teacherObjectId = new Types.ObjectId(teacherId);

    const classroom = await this.classroomModel
      .findOne({ _id: classroomObjectId, teacherId: teacherObjectId })
      .select('_id')
      .lean<ClassroomOwnerLean>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    const scope = {
      _id: classroomTaskObjectId,
      classroomId: classroomObjectId,
    };
    const classroomTask = await this.classroomTaskModel
      .findOne(scope)
      .select(classroomTaskResponseProjection)
      .lean<ClassroomTaskWithMeta>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }

    this.assertSettingsEditable(this.readTaskStatus(classroomTask.status));

    const hasDueAt = dto.dueAt !== undefined;
    const hasAllowLate = dto.allowLate !== undefined;
    if (!hasDueAt && !hasAllowLate) {
      throw new BadRequestException('At least one updatable field is required');
    }
    const taskSnapshot = requireClassroomTaskSnapshot(
      classroomTask.taskSnapshot,
    );
    this.requireTaskPatchFields(classroomTask, {
      includeAllowLate: !hasAllowLate,
      includeDueAt: !hasDueAt,
    });

    const setPatch: Record<string, unknown> = {};
    const unsetPatch: Record<string, 1> = {};

    if (hasDueAt) {
      if (dto.dueAt === null || dto.dueAt === undefined) {
        unsetPatch.dueAt = 1;
      } else {
        setPatch.dueAt = new Date(dto.dueAt);
      }
    }
    if (hasAllowLate) {
      setPatch['settings.allowLate'] = dto.allowLate;
    }

    const updatePatch: {
      $set?: Record<string, unknown>;
      $unset?: Record<string, 1>;
    } = {};
    if (Object.keys(setPatch).length > 0) {
      updatePatch.$set = setPatch;
    }
    if (Object.keys(unsetPatch).length > 0) {
      updatePatch.$unset = unsetPatch;
    }

    const updatedClassroomTask = await this.classroomTaskModel
      .findOneAndUpdate(
        {
          ...scope,
          $expr: {
            $and: [
              {
                $in: [
                  '$status',
                  [CLASSROOM_TASK_STATUS_ACTIVE, CLASSROOM_TASK_STATUS_CLOSED],
                ],
              },
              { $eq: ['$taskSnapshot', { $literal: taskSnapshot }] },
              persistedDateIsValidExpression('$createdAt'),
              persistedDateIsValidExpression('$publishedAt'),
              ...(hasDueAt
                ? []
                : [persistedClassroomTaskDueAtIsValidExpression('$dueAt')]),
              persistedClassroomTaskSettingsAreValidExpression('$settings', {
                includeAllowLate: !hasAllowLate,
              }),
            ],
          },
        },
        updatePatch,
        { returnDocument: 'after' },
      )
      .select(classroomTaskResponseProjection)
      .lean<ClassroomTaskWithMeta>()
      .exec();
    if (!updatedClassroomTask) {
      const current = await this.readAfterTaskWriteMiss(scope);
      this.assertSettingsEditable(this.readTaskStatus(current.status));
      this.requireTaskPatchFields(current, {
        includeAllowLate: !hasAllowLate,
        includeDueAt: !hasDueAt,
      });
      throw new ConflictException('课堂任务状态已变化，请刷新后再操作。');
    }

    const task = await this.taskModel
      .findById(updatedClassroomTask.taskId)
      .select('createdBy status')
      .lean<ClassroomTaskTemplateMetadata>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }

    return this.toClassroomTaskResponse(updatedClassroomTask, task);
  }

  async updateClassroomTaskStatus(
    classroomId: string,
    classroomTaskId: string,
    dto: UpdateClassroomTaskStatusDto,
    teacherId: string,
  ) {
    await this.ensureTeacher(teacherId);

    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const classroomTaskObjectId = this.parseObjectId(
      classroomTaskId,
      'classroomTaskId',
    );
    const teacherObjectId = new Types.ObjectId(teacherId);

    const classroom = await this.classroomModel
      .findOne({
        _id: classroomObjectId,
        teacherId: teacherObjectId,
      })
      .select('_id')
      .lean<ClassroomOwnerLean>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    const scope = {
      _id: classroomTaskObjectId,
      classroomId: classroomObjectId,
    };
    const classroomTask = await this.classroomTaskModel
      .findOne(scope)
      .select(classroomTaskResponseProjection)
      .lean<ClassroomTaskWithMeta>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }

    const currentStatus = this.readTaskStatus(classroomTask.status);
    const targetStatus = dto.status;
    this.assertStatusTransition(currentStatus, targetStatus);
    const taskSnapshot = requireClassroomTaskSnapshot(
      classroomTask.taskSnapshot,
    );
    this.requireTaskPatchFields(classroomTask);

    const updatedClassroomTask = await this.classroomTaskModel
      .findOneAndUpdate(
        {
          ...scope,
          $expr: {
            $and: [
              { $eq: ['$status', currentStatus] },
              { $eq: ['$taskSnapshot', { $literal: taskSnapshot }] },
              persistedDateIsValidExpression('$createdAt'),
              persistedDateIsValidExpression('$publishedAt'),
              persistedClassroomTaskDueAtIsValidExpression('$dueAt'),
              persistedClassroomTaskSettingsAreValidExpression('$settings'),
            ],
          },
        },
        { $set: { status: targetStatus } },
        { returnDocument: 'after' },
      )
      .select(classroomTaskResponseProjection)
      .lean<ClassroomTaskWithMeta>()
      .exec();
    if (!updatedClassroomTask) {
      const current = await this.readAfterTaskWriteMiss(scope);
      this.assertStatusTransition(
        this.readTaskStatus(current.status),
        targetStatus,
      );
      this.requireTaskPatchFields(current);
      throw new ConflictException('课堂任务状态已变化，请刷新后再操作。');
    }

    const task = await this.taskModel
      .findById(updatedClassroomTask.taskId)
      .select('createdBy status')
      .lean<ClassroomTaskTemplateMetadata>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }

    return this.toClassroomTaskResponse(updatedClassroomTask, task);
  }

  private async readAfterTaskWriteMiss(scope: {
    _id: Types.ObjectId;
    classroomId: Types.ObjectId;
  }) {
    const task = await this.classroomTaskModel
      .findOne(scope)
      .read('primary')
      .select({
        status: 1,
        taskSnapshot: 1,
        createdAt: 1,
        publishedAt: 1,
        ...persistedClassroomTaskDueAtProjection,
        ...persistedClassroomTaskSettingsProjection,
      })
      .lean<
        Pick<ClassroomTask, 'status' | 'taskSnapshot' | 'settings'> &
          Pick<WithTimestamps, 'createdAt'> &
          ClassroomTaskDates
      >()
      .exec();
    if (!task) throw new NotFoundException('Classroom task not found');
    requireClassroomTaskSnapshot(task.taskSnapshot);
    return task;
  }

  private requireTaskPatchFields(
    task: Pick<ClassroomTask, 'settings'> &
      Pick<WithTimestamps, 'createdAt'> &
      ClassroomTaskDates,
    { includeAllowLate = true, includeDueAt = true } = {},
  ): void {
    requirePersistedDate(task.createdAt, 'ClassroomTask.createdAt');
    requireClassroomTaskPublishedAt(task.publishedAt);
    if (includeDueAt) readClassroomTaskDueAt(task.dueAt);
    readPersistedClassroomTaskSettings(task, { includeAllowLate });
  }

  private readTaskStatus(status: unknown): ClassroomTaskStatus {
    return requirePersistedField(
      'ClassroomTask.status',
      status,
      isClassroomTaskStatus,
    );
  }

  private assertSettingsEditable(status: ClassroomTaskStatus): void {
    if (status === CLASSROOM_TASK_STATUS_RECALLED) {
      throw new BadRequestException(
        'Recalled classroom tasks cannot be updated',
      );
    }
  }

  private assertStatusTransition(
    currentStatus: ClassroomTaskStatus,
    targetStatus: ClassroomTaskStatus,
  ): void {
    if (targetStatus === currentStatus) {
      throw new BadRequestException(
        `Classroom task status is already ${currentStatus}`,
      );
    }
    if (currentStatus === CLASSROOM_TASK_STATUS_RECALLED) {
      throw new BadRequestException(
        'Recalled classroom tasks cannot be reopened or closed',
      );
    }
    const allowed =
      targetStatus === CLASSROOM_TASK_STATUS_RECALLED ||
      (currentStatus === CLASSROOM_TASK_STATUS_ACTIVE
        ? targetStatus === CLASSROOM_TASK_STATUS_CLOSED
        : targetStatus === CLASSROOM_TASK_STATUS_ACTIVE);
    if (!allowed) {
      throw new BadRequestException(
        `Transition from ${currentStatus} to ${targetStatus} is not allowed`,
      );
    }
  }

  async listPublishableTaskTemplates(
    classroomId: string,
    query: QueryPublishableTaskTemplateDto,
    teacherId: string,
  ): Promise<PublishableTaskTemplateListResponseDto> {
    await this.ensureTeacher(teacherId);

    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const teacherObjectId = new Types.ObjectId(teacherId);
    const classroom = await this.classroomModel
      .findOne({ _id: classroomObjectId, teacherId: teacherObjectId })
      .select('_id courseId')
      .lean<ClassroomWithCourseLean>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    const [course, publishedTaskIds] = await Promise.all([
      query.courseLabel === undefined
        ? this.courseModel
            .findById(classroom.courseId)
            .select(persistedCourseLabelProjection)
            .lean<CourseWithLabelLean>()
            .exec()
        : null,
      this.classroomTaskModel
        .distinct('taskId', { classroomId: classroom._id })
        .exec(),
    ]);

    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const andFilters: Record<string, unknown>[] = [];
    const baseFilter: Record<string, unknown> = {
      status: TaskStatus.Published,
    };
    if (publishedTaskIds.length > 0) {
      baseFilter._id = { $nin: publishedTaskIds };
    }
    if (query.knowledgeModule) {
      baseFilter.knowledgeModule = query.knowledgeModule;
    }
    if (query.difficulty !== undefined) {
      baseFilter.difficulty = query.difficulty;
    }
    if (query.onlyMine === true) {
      baseFilter.createdBy = teacherObjectId;
    } else {
      andFilters.push({
        $or: [{ createdBy: teacherObjectId }, SHARED_TASK_VISIBILITY_FILTER],
      });
    }
    if (query.courseLabel) {
      andFilters.push(taskCourseLabelFilter(query.courseLabel));
    }
    andFilters.unshift(baseFilter);
    const filter =
      andFilters.length === 1 ? andFilters[0] : { $and: andFilters };

    const classroomCourseLabel = requireCourseLabel(course?.courseLabel);
    const shouldPrioritizeCourseLabel = classroomCourseLabel !== undefined;
    const addFieldsStage: PipelineStage[] = shouldPrioritizeCourseLabel
      ? [
          {
            $addFields: {
              __courseLabelPriority: {
                $cond: [{ $eq: ['$courseLabel', classroomCourseLabel] }, 0, 1],
              },
            },
          },
        ]
      : [];
    const sortStage: PipelineStage.Sort['$sort'] = shouldPrioritizeCourseLabel
      ? { __courseLabelPriority: 1, updatedAt: -1, createdAt: -1, _id: -1 }
      : { updatedAt: -1, createdAt: -1, _id: -1 };
    const itemsPipeline: PipelineStage[] = [
      { $match: filter },
      ...addFieldsStage,
      { $sort: sortStage },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      { $project: { aiContextRefs: 0 } },
    ];

    const [items, totals] = await Promise.all([
      this.taskModel
        .aggregate<PublishableTaskTemplateAgg>(itemsPipeline)
        .exec(),
      this.taskModel
        .aggregate<TemplateListCounts>([
          { $match: filter },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              hasInvalidCreatedAt: {
                $max: { $not: [persistedDateIsValidExpression('$createdAt')] },
              },
              hasInvalidUpdatedAt: {
                $max: { $not: [persistedDateIsValidExpression('$updatedAt')] },
              },
            },
          },
        ])
        .exec(),
    ]);
    const counts = totals[0];
    if (counts) {
      requireValidPersistedDateAggregate(
        'Task.createdAt',
        counts.hasInvalidCreatedAt,
      );
      requireValidPersistedDateAggregate(
        'Task.updatedAt',
        counts.hasInvalidUpdatedAt,
      );
    }
    const publisherMap = await this.getPublisherSummaryMap(
      items.map((task) => task.createdBy),
    );

    return {
      items: items.map((task) =>
        this.toPublishableTaskTemplateItemResponse(
          task,
          this.getPublisherSummaryFromMap(task.createdBy, publisherMap),
        ),
      ),
      total: counts?.total ?? 0,
      page,
      limit,
    };
  }

  async listClassroomTasks(
    classroomId: string,
    query: QueryClassroomTaskDto,
    userId: string,
  ) {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) =>
        this.readClassroomTasks(classroomId, query, userId, snapshot),
    );
  }

  private async readClassroomTasks(
    classroomId: string,
    query: QueryClassroomTaskDto,
    userId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const classroom = await snapshot
      .model(this.classroomModel)
      .findById(classroomId)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<ClassroomWithMeta>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    await this.ensureClassroomAccess(classroom, userId, snapshot);

    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const match = { classroomId: new Types.ObjectId(classroomId) };
    const basePipeline: PipelineStage[] = [
      { $match: match },
      {
        $lookup: {
          from: 'tasks',
          localField: 'taskId',
          foreignField: '_id',
          as: 'task',
          pipeline: [{ $project: { createdBy: 1, status: 1 } }],
        },
      },
      { $unwind: '$task' },
    ];
    const statusPipeline: PipelineStage[] = query.status
      ? [{ $match: { 'task.status': query.status } }]
      : [];
    const itemsPipeline: PipelineStage[] = [
      ...basePipeline,
      ...statusPipeline,
      { $sort: { createdAt: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      { $project: { ...classroomTaskResponseProjection, task: 1 } },
    ];
    const totalPipeline: PipelineStage[] = [
      ...basePipeline,
      ...statusPipeline,
      persistedCreationDateCountStage,
    ];

    const classroomTaskModel = snapshot.model(this.classroomTaskModel);
    const items = await classroomTaskModel
      .aggregate<ClassroomTaskWithTask>(itemsPipeline, {
        session: snapshot.session,
        ...snapshot.readOptions(),
      })
      .exec();
    const totalResult = await classroomTaskModel
      .aggregate<PersistedCreationDateCount>(totalPipeline, {
        session: snapshot.session,
        ...snapshot.readOptions(),
      })
      .exec();
    const counts = totalResult[0];
    if (counts) {
      requireValidPersistedDateAggregate(
        'ClassroomTask.createdAt',
        counts.hasInvalidCreatedAt,
      );
    }
    const publisherMap = await this.getPublisherSummaryMap(
      items.map((item) => item.task.createdBy),
      snapshot,
    );

    return {
      items: items.map((item) =>
        this.toClassroomTaskResponse(
          item,
          item.task,
          this.getPublisherSummaryFromMap(item.task.createdBy, publisherMap),
        ),
      ),
      total: counts?.total ?? 0,
      page,
      limit,
    };
  }

  async getClassroomTask(
    classroomId: string,
    classroomTaskId: string,
    userId: string,
  ) {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) =>
        this.readClassroomTask(classroomId, classroomTaskId, userId, snapshot),
    );
  }

  private async readClassroomTask(
    classroomId: string,
    classroomTaskId: string,
    userId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const classroomTask = await snapshot
      .model(this.classroomTaskModel)
      .findOne({
        _id: classroomTaskId,
        classroomId: new Types.ObjectId(classroomId),
      })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select(classroomTaskResponseProjection)
      .lean<ClassroomTaskWithMeta>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }

    const classroom = await snapshot
      .model(this.classroomModel)
      .findById(classroomId)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    await this.ensureClassroomAccess(classroom, userId, snapshot);

    const task = await snapshot
      .model(this.taskModel)
      .findById(classroomTask.taskId)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('createdBy status')
      .lean<ClassroomTaskTemplateMetadata>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }

    const taskPublisher = await this.getPublisherSummaryById(
      task.createdBy,
      snapshot,
    );
    return this.toClassroomTaskResponse(classroomTask, task, taskPublisher);
  }

  async createClassroomTaskSubmission(
    classroomId: string,
    classroomTaskId: string,
    dto: CreateSubmissionDto,
    userId: string,
  ) {
    await this.ensureStudent(userId);
    const classroom = await this.classroomModel
      .findById(classroomId)
      .lean<ClassroomWithMeta>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    const isMember = await this.enrollmentService.isStudentActiveInClassroom(
      classroom._id,
      userId,
    );
    if (!isMember) {
      throw new ForbiddenException('Not allowed to submit classroom tasks');
    }

    const classroomTask = await this.classroomTaskModel
      .findOne({
        _id: classroomTaskId,
        classroomId: new Types.ObjectId(classroomId),
      })
      .lean<ClassroomTaskWithMeta>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }
    if (
      requirePersistedField(
        'Classroom.status',
        classroom.status,
        isClassroomStatus,
      ) !== ClassroomStatus.Active
    ) {
      throw new ConflictException('班级已归档，不能继续提交该任务。');
    }
    const taskStatus = this.readTaskStatus(classroomTask.status);
    if (taskStatus !== CLASSROOM_TASK_STATUS_ACTIVE) {
      throw new ConflictException('课堂任务已关闭，不能继续提交。');
    }

    const task = await this.taskModel
      .findById(classroomTask.taskId)
      .select('_id')
      .lean<WithId>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }

    return this.learningTasksService.createSubmissionForClassroomTask(
      classroomTask.taskId.toString(),
      classroomTaskId,
      dto,
      userId,
    );
  }

  async listClassroomTaskSubmissions(
    classroomId: string,
    classroomTaskId: string,
    query: QueryClassroomTaskSubmissionsDto,
    teacherId: string,
  ): Promise<ListClassroomTaskSubmissionsResponse> {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) =>
        this.readClassroomTaskSubmissions(
          classroomId,
          classroomTaskId,
          query,
          teacherId,
          snapshot,
        ),
    );
  }

  private async readClassroomTaskSubmissions(
    classroomId: string,
    classroomTaskId: string,
    query: QueryClassroomTaskSubmissionsDto,
    teacherId: string,
    snapshot: ClassroomReadSnapshot,
  ): Promise<ListClassroomTaskSubmissionsResponse> {
    await this.ensureTeacher(teacherId, snapshot);

    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const classroomTaskObjectId = this.parseObjectId(
      classroomTaskId,
      'classroomTaskId',
    );

    const classroom = await snapshot
      .model(this.classroomModel)
      .findOne({
        _id: classroomObjectId,
        teacherId: new Types.ObjectId(teacherId),
      })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id teacherId')
      .lean<ClassroomOwnerLean>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    const classroomTask = await snapshot
      .model(this.classroomTaskModel)
      .findOne({ _id: classroomTaskObjectId, classroomId: classroom._id })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id classroomId')
      .lean<ClassroomTaskOwnerLean>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }

    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const activeStudentIds = await this.enrollmentService.listActiveStudentIds(
      classroomObjectId,
      snapshot,
    );
    if (activeStudentIds.length === 0) {
      return { items: [], total: 0, page, limit };
    }
    const activeStudentObjectIds = activeStudentIds.map(
      (studentId) => new Types.ObjectId(studentId),
    );
    const filter = {
      classroomTaskId: classroomTask._id,
      studentId: { $in: activeStudentObjectIds },
    };
    const submissionModel = snapshot.model(this.submissionModel);
    const submissions = await submissionModel
      .find(filter)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .sort({ submittedAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select(
        'taskId classroomTaskId studentId attemptNo submittedAt isLate lateBySeconds status',
      )
      .lean<ClassroomTaskSubmissionLean[]>()
      .exec();
    const total = await submissionModel
      .countDocuments(filter)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .exec();
    if (submissions.length === 0) {
      return { items: [], total, page, limit };
    }
    const submissionIds = submissions.map((submission) => submission._id);
    const statusMap =
      await this.aiFeedbackJobService.getStatusMapBySubmissionIds(
        submissionIds,
        'primary',
        snapshot,
      );
    const feedbackCountMap = await this.getFeedbackCountsBySubmissionIds(
      submissionIds,
      snapshot,
    );

    const studentIds = Array.from(
      new Map(
        submissions.map((submission) => [
          submission.studentId.toString(),
          submission.studentId,
        ]),
      ).values(),
    );
    const students = await snapshot
      .model(this.userModel)
      .find({ _id: { $in: studentIds } })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('email roles status name studentNo employeeNo')
      .lean<SubmissionStudentLean[]>()
      .exec();
    const studentMap = new Map<string, SubmissionStudentLean>();
    for (const student of students) {
      studentMap.set(student._id.toString(), student);
    }

    const items = submissions.map((submission) =>
      this.toClassroomTaskSubmissionListItem(
        submission,
        studentMap.get(submission.studentId.toString()),
        statusMap.get(submission._id.toString()) ??
          AiFeedbackStatus.NotRequested,
        feedbackCountMap.get(submission._id.toString()) ?? 0,
        classroomTaskObjectId,
      ),
    );

    return { items, total, page, limit };
  }

  async getLearningTrajectory(
    classroomId: string,
    classroomTaskId: string,
    query: QueryLearningTrajectoryDto,
    teacherId: string,
  ): Promise<LearningTrajectoryResponse> {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) =>
        this.readLearningTrajectory(
          classroomId,
          classroomTaskId,
          query,
          teacherId,
          snapshot,
        ),
    );
  }

  private async readLearningTrajectory(
    classroomId: string,
    classroomTaskId: string,
    query: QueryLearningTrajectoryDto,
    teacherId: string,
    snapshot: ClassroomReadSnapshot,
  ): Promise<LearningTrajectoryResponse> {
    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const classroomTaskObjectId = this.parseObjectId(
      classroomTaskId,
      'classroomTaskId',
    );
    const page = query.page ?? ClassroomTasksService.DEFAULT_TRAJECTORY_PAGE;
    const limit = Math.min(
      query.limit ?? ClassroomTasksService.DEFAULT_TRAJECTORY_LIMIT,
      ClassroomTasksService.MAX_TRAJECTORY_LIMIT,
    );
    const sort = LEARNING_TRAJECTORY_SORT_FIELDS.includes(
      query.sort as LearningTrajectorySortField,
    )
      ? (query.sort as LearningTrajectorySortField)
      : ClassroomTasksService.DEFAULT_TRAJECTORY_SORT;
    const order = LEARNING_TRAJECTORY_SORT_ORDERS.includes(
      query.order as LearningTrajectorySortOrder,
    )
      ? (query.order as LearningTrajectorySortOrder)
      : ClassroomTasksService.DEFAULT_TRAJECTORY_ORDER;
    const window = LEARNING_TRAJECTORY_WINDOWS.includes(
      query.window as LearningTrajectoryWindow,
    )
      ? (query.window as LearningTrajectoryWindow)
      : ClassroomTasksService.DEFAULT_TRAJECTORY_WINDOW;
    const includeAttempts = this.parseBooleanQuery(query.includeAttempts, true);
    const includeTagDetails = this.parseBooleanQuery(
      query.includeTagDetails,
      true,
    );
    const lowerBound =
      window === 'all'
        ? null
        : new Date(
            Date.now() - ClassroomTasksService.TRAJECTORY_WINDOW_MS_MAP[window],
          );

    // Z4 metric contract:
    // 1) submissions are isolated by classroomTaskId and filtered by submissions.createdAt window.
    // 2) Students are sourced from Enrollment ACTIVE only (STUDENT role).
    // 3) sort is applied within the paged enrollment slice (page-local sort), not globally.
    // 4) errorRate(v1) sorts by latest AI ERROR count, with unknown counts last.
    const classroom = await snapshot
      .model(this.classroomModel)
      .findOne({
        _id: classroomObjectId,
        teacherId: new Types.ObjectId(teacherId),
      })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id')
      .lean<WithId>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    const classroomTask = await snapshot
      .model(this.classroomTaskModel)
      .findOne({ _id: classroomTaskObjectId, classroomId: classroomObjectId })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id')
      .lean<WithId>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }

    const total = await this.enrollmentService.countStudents(
      classroomObjectId.toString(),
      false,
      snapshot,
    );
    const studentIds =
      await this.enrollmentService.listActiveStudentIdsByClassroomPage(
        classroomObjectId,
        page,
        limit,
        snapshot,
      );

    if (studentIds.length === 0) {
      return {
        classroomId,
        classroomTaskId,
        window,
        generatedAt: new Date().toISOString(),
        page,
        limit,
        total,
        items: [],
      };
    }

    const studentObjectIds = studentIds.map(
      (studentId) => new Types.ObjectId(studentId),
    );
    const submissionMatch: Record<string, unknown> = {
      classroomTaskId: classroomTaskObjectId,
      studentId: { $in: studentObjectIds },
    };
    if (lowerBound) {
      submissionMatch.createdAt = { $gte: lowerBound };
    }
    const students = await snapshot
      .model(this.userModel)
      .find({ _id: { $in: studentObjectIds } })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('name studentNo email')
      .lean<LearningTrajectoryStudentLean[]>()
      .exec();
    const submissions = await snapshot
      .model(this.submissionModel)
      .find(submissionMatch)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id studentId attemptNo createdAt isLate lateBySeconds')
      .sort({ studentId: 1, attemptNo: 1, createdAt: 1 })
      .lean<LearningTrajectorySubmissionRow[]>()
      .exec();
    const studentPublicMap = new Map<string, LearningTrajectoryStudentLean>();
    for (const student of students) {
      studentPublicMap.set(student._id.toString(), student);
    }

    const submissionIds = submissions.map((submission) => submission._id);
    const statusMap =
      submissionIds.length === 0
        ? new Map<string, AiFeedbackStatus>()
        : await this.aiFeedbackJobService.getStatusMapBySubmissionIds(
            submissionIds,
            'primary',
            snapshot,
          );
    const { summaryMap: feedbackSummaryMap, countMap } =
      submissionIds.length === 0
        ? {
            summaryMap: new Map<string, SubmissionFeedbackSummary>(),
            countMap: new Map<string, number>(),
          }
        : await this.getFeedbackStatsBySubmissionIds(
            submissionIds,
            snapshot,
            includeTagDetails,
            includeAttempts,
          );

    const submissionsByStudentId = new Map<
      string,
      LearningTrajectorySubmission[]
    >();
    for (const submission of submissions) {
      const studentId = submission.studentId.toString();
      const bucket = submissionsByStudentId.get(studentId) ?? [];
      bucket.push({
        ...submission,
        attemptNo: requireSubmissionAttemptNo(submission.attemptNo),
        createdAt: requirePersistedDate(
          submission.createdAt,
          'Submission.createdAt',
        ),
      });
      submissionsByStudentId.set(studentId, bucket);
    }

    const items = studentIds.map((studentId) => {
      const studentPublic = this.toLearningTrajectoryStudentPublic(
        studentId,
        studentPublicMap.get(studentId),
      );
      const studentSubmissions = submissionsByStudentId.get(studentId) ?? [];
      if (studentSubmissions.length === 0) {
        return {
          studentId,
          studentName: studentPublic.name,
          student: studentPublic,
          attemptsCount: 0,
          latestAttemptAt: null,
          latestAiFeedbackStatus: null,
          trend: {
            errorCountFirst: null,
            errorCountLatest: null,
            errorDelta: null,
            topTagsFirst: [],
            topTagsLatest: [],
          },
          attempts: [],
        };
      }

      const firstSubmission =
        this.findFirstAttemptSubmission(studentSubmissions);
      const latestSubmission =
        this.findLatestAttemptSubmission(studentSubmissions);
      const firstSummary = feedbackSummaryMap.get(
        firstSubmission._id.toString(),
      );
      const latestSummary = feedbackSummaryMap.get(
        latestSubmission._id.toString(),
      );
      const errorCountFirst = firstSummary?.severityBreakdown.ERROR ?? null;
      const errorCountLatest = latestSummary?.severityBreakdown.ERROR ?? null;
      const latestAiFeedbackStatus =
        statusMap.get(latestSubmission._id.toString()) ??
        AiFeedbackStatus.NotRequested;

      const attempts = includeAttempts
        ? studentSubmissions.map((submission) => {
            const feedbackSummary =
              feedbackSummaryMap.get(submission._id.toString()) ??
              this.getEmptyFeedbackSummary();
            return {
              submissionId: submission._id.toString(),
              attemptNo: submission.attemptNo,
              createdAt: submission.createdAt.toISOString(),
              ...requireSubmissionFirstLateness(submission),
              aiFeedbackStatus:
                statusMap.get(submission._id.toString()) ??
                AiFeedbackStatus.NotRequested,
              feedbackCount: countMap.get(submission._id.toString()) ?? 0,
              feedbackSummary,
            };
          })
        : [];

      return {
        studentId,
        studentName: studentPublic.name,
        student: studentPublic,
        attemptsCount: studentSubmissions.length,
        latestAttemptAt: latestSubmission.createdAt.toISOString(),
        latestAiFeedbackStatus,
        trend: {
          errorCountFirst,
          errorCountLatest,
          errorDelta:
            !firstSubmission._id.equals(latestSubmission._id) &&
            errorCountFirst !== null &&
            errorCountLatest !== null
              ? errorCountLatest - errorCountFirst
              : null,
          topTagsFirst: firstSummary?.topTags ?? [],
          topTagsLatest: latestSummary?.topTags ?? [],
        },
        attempts,
      };
    });

    items.sort((left, right) =>
      this.compareTrajectoryItems(left, right, sort, order),
    );

    return {
      classroomId,
      classroomTaskId,
      window,
      generatedAt: new Date().toISOString(),
      page,
      limit,
      total,
      items,
    };
  }

  async getMyTaskDetail(
    classroomId: string,
    classroomTaskId: string,
    query: QueryMyTaskDetailDto,
    userId: string,
  ) {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) =>
        this.readMyTaskDetail(
          classroomId,
          classroomTaskId,
          query,
          userId,
          snapshot,
        ),
    );
  }

  private async readMyTaskDetail(
    classroomId: string,
    classroomTaskId: string,
    query: QueryMyTaskDetailDto,
    userId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    await this.ensureStudent(userId, snapshot);
    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const classroomTaskObjectId = this.parseObjectId(
      classroomTaskId,
      'classroomTaskId',
    );
    const studentObjectId = new Types.ObjectId(userId);
    const includeFeedbackItems = this.parseIncludeFeedbackItems(
      query.includeFeedbackItems,
    );
    const feedbackLimit = query.feedbackLimit ?? 5;

    const classroom = await snapshot
      .model(this.classroomModel)
      .findById(classroomObjectId)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id name courseId status')
      .lean<ClassroomWithMeta>()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    const isMember = await this.enrollmentService.isStudentActiveInClassroom(
      classroom._id,
      studentObjectId,
      snapshot,
    );
    if (!isMember) {
      throw new ForbiddenException('Not allowed to view classroom tasks');
    }

    const classroomTask = await snapshot
      .model(this.classroomTaskModel)
      .findOne({ _id: classroomTaskObjectId, classroomId: classroomObjectId })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select({
        classroomId: 1,
        taskId: 1,
        taskSnapshot: 1,
        status: 1,
        publishedAt: 1,
        ...persistedClassroomTaskDueAtProjection,
        ...persistedClassroomTaskSettingsProjection,
      })
      .lean<StudentTaskDetailLean>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }

    const task = await snapshot
      .model(this.taskModel)
      .findById(classroomTask.taskId)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('status')
      .lean<Pick<Task, 'status'> & WithId>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    const teachingContent = requireClassroomTaskSnapshot(
      classroomTask.taskSnapshot,
    );

    const submissions = await snapshot
      .model(this.submissionModel)
      .find({
        classroomTaskId: classroomTaskObjectId,
        studentId: studentObjectId,
      })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .select('_id attemptNo createdAt')
      .sort({ attemptNo: 1, createdAt: 1 })
      .lean<StudentTaskSubmissionLean[]>()
      .exec();

    const submissionIds = submissions.map((submission) => submission._id);
    const latestSubmissionId = submissionIds.at(-1);
    const statusMap = latestSubmissionId
      ? await this.aiFeedbackJobService.getStatusMapBySubmissionIds(
          submissionIds,
          'primary',
          snapshot,
        )
      : new Map<string, AiFeedbackStatus>();
    const historicalFeedback = latestSubmissionId
      ? await this.getHistoricalFeedbackBySubmissionIds(
          submissionIds.slice(0, -1),
          includeFeedbackItems ? feedbackLimit : undefined,
          snapshot,
        )
      : {
          summaryMap: new Map<string, SubmissionFeedbackSummary>(),
          itemsMap: undefined,
        };
    const latestFeedbacks = latestSubmissionId
      ? await this.getCompletionFeedbacksBySubmissionId(
          latestSubmissionId,
          snapshot,
        )
      : [];
    const latestAiFeedbacks = latestFeedbacks.filter((feedback) => {
      if (feedback.source !== FeedbackSource.AI) return false;
      requirePersistedDate(feedback.createdAt, 'Feedback.createdAt');
      return true;
    });

    const submissionItems = submissions.map((submission) => {
      const submissionId = submission._id.toString();
      const isLatest = submission._id.equals(latestSubmissionId);
      const base: SubmissionDetailItem = {
        id: submissionId,
        attemptNo: requireSubmissionAttemptNo(submission.attemptNo),
        createdAt: requirePersistedDate(
          submission.createdAt,
          'Submission.createdAt',
        ),
        aiFeedbackStatus:
          statusMap.get(submissionId) ?? AiFeedbackStatus.NotRequested,
        feedbackSummary: isLatest
          ? this.summarizeLatestAiFeedback(latestAiFeedbacks)
          : (historicalFeedback.summaryMap.get(submissionId) ??
            this.getEmptyFeedbackSummary()),
      };
      if (includeFeedbackItems) {
        base.feedbackItems = isLatest
          ? latestAiFeedbacks
              .slice(0, feedbackLimit)
              .map(({ source, type, severity, message, suggestion, tags }) => ({
                source,
                type,
                severity,
                message,
                suggestion,
                tags,
              }))
          : (historicalFeedback.itemsMap?.get(submissionId) ?? []);
      }
      return base;
    });

    const latestSubmission = submissionItems.at(-1);
    const completionStatus = latestSubmission
      ? buildCompletionStatus(latestSubmission.id, latestFeedbacks)
      : buildNotSubmittedCompletionStatus();
    const classroomStatus = requirePersistedField(
      'Classroom.status',
      classroom.status,
      isClassroomStatus,
    );
    const classroomTaskStatus = this.readTaskStatus(classroomTask.status);
    const participationStatus = this.buildStudentTaskParticipationStatus(
      classroomStatus,
      classroomTaskStatus,
    );

    return {
      classroom: {
        id: classroom._id.toString(),
        name: classroom.name,
        courseId: classroom.courseId.toString(),
        status: classroomStatus,
      },
      classroomTask: {
        id: classroomTask._id.toString(),
        classroomId: classroomTask.classroomId.toString(),
        taskId: classroomTask.taskId.toString(),
        status: classroomTaskStatus,
        publishedAt: requireClassroomTaskPublishedAt(classroomTask.publishedAt),
        dueAt: readClassroomTaskDueAt(classroomTask.dueAt),
        settings: {
          allowLate:
            readPersistedClassroomTaskSettings(classroomTask)?.allowLate,
        },
      },
      task: {
        id: task._id.toString(),
        ...publicTaskContent(teachingContent),
        status: task.status,
      },
      me: { studentId: studentObjectId.toString() },
      submissions: submissionItems,
      completionStatus,
      participationStatus,
      latest: latestSubmission
        ? {
            submissionId: latestSubmission.id,
            attemptNo: latestSubmission.attemptNo,
            aiFeedbackStatus: latestSubmission.aiFeedbackStatus,
            feedbackSummary: latestSubmission.feedbackSummary,
            ...(includeFeedbackItems
              ? { feedbackItems: latestSubmission.feedbackItems ?? [] }
              : {}),
          }
        : null,
    };
  }

  private async ensureTeacher(
    userId: string,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const roles = await this.getUserRoles(userId, snapshot);
    if (!hasAnyRole(roles, TEACHER_ROLES)) {
      throw new ForbiddenException('Not allowed to manage classroom tasks');
    }
  }

  private async ensureStudent(
    userId: string,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const roles = await this.getUserRoles(userId, snapshot);
    if (!hasAnyRole(roles, STUDENT_ROLES)) {
      throw new ForbiddenException('Not allowed to submit classroom tasks');
    }
  }

  private async ensureClassroomAccess(
    classroom: Classroom & { _id: Types.ObjectId },
    userId: string,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const roles = await this.getUserRoles(userId, snapshot);
    const isTeacher = hasAnyRole(roles, TEACHER_ROLES);
    const isStudent = hasAnyRole(roles, STUDENT_ROLES);
    const isOwner = classroom.teacherId.toString() === userId;
    if (isTeacher && isOwner) {
      return;
    }
    if (isStudent) {
      const isMember = await this.enrollmentService.isStudentActiveInClassroom(
        classroom._id,
        userId,
        snapshot,
      );
      if (!isMember) {
        throw new ForbiddenException('Not allowed to view classroom tasks');
      }
      return;
    }
    throw new ForbiddenException('Not allowed to view classroom tasks');
  }

  private async getUserRoles(userId: string, snapshot?: ClassroomReadSnapshot) {
    const model = snapshot ? snapshot.model(this.userModel) : this.userModel;
    const query = model
      .findById(userId)
      .select('roles')
      .lean<{ roles?: unknown }>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const user = await query.exec();
    if (!user) {
      throw new ForbiddenException('Not allowed');
    }
    return requireUserRoles(user.roles);
  }

  private buildStudentTaskParticipationStatus(
    classroomStatus: ClassroomStatus,
    classroomTaskStatus: ClassroomTaskStatus,
  ): StudentTaskParticipationStatus {
    if (classroomStatus !== ClassroomStatus.Active) {
      return {
        readOnly: true,
        canSubmit: false,
        canRequestAiFeedback: false,
        reason: 'CLASSROOM_NOT_ACTIVE',
        message: '班级已归档或不可参与，仅可查看历史提交与反馈。',
      };
    }
    if (classroomTaskStatus !== CLASSROOM_TASK_STATUS_ACTIVE) {
      return {
        readOnly: true,
        canSubmit: false,
        canRequestAiFeedback: false,
        reason: 'CLASSROOM_TASK_NOT_ACTIVE',
        message: '课堂任务已关闭或不可参与，仅可查看历史提交与反馈。',
      };
    }
    return {
      readOnly: false,
      canSubmit: true,
      canRequestAiFeedback: true,
      reason: 'ACTIVE',
      message: null,
    };
  }

  private parseObjectId(value: string, fieldName: string) {
    if (!Types.ObjectId.isValid(value)) {
      throw new BadRequestException(`${fieldName} must be a valid ObjectId`);
    }
    return new Types.ObjectId(value);
  }

  private parseIncludeFeedbackItems(includeFeedbackItems?: string) {
    return this.parseBooleanQuery(includeFeedbackItems, false);
  }

  private getEmptyFeedbackSummary(): SubmissionFeedbackSummary {
    return {
      totalItems: 0,
      topTags: [],
      severityBreakdown: { INFO: 0, WARN: 0, ERROR: 0 },
    };
  }

  private summarizeLatestAiFeedback(feedbacks: LatestSubmissionFeedback[]) {
    const summary = this.getEmptyFeedbackSummary();
    const tagCounts = new Map<string, number>();
    for (const feedback of feedbacks) {
      this.addAiFeedbackToSummary(summary, tagCounts, feedback);
    }
    summary.topTags = this.topFeedbackTags(tagCounts);
    return summary;
  }

  private addAiFeedbackToSummary(
    summary: SubmissionFeedbackSummary,
    tagCounts: Map<string, number>,
    { severity, tags }: Pick<LatestSubmissionFeedback, 'severity' | 'tags'>,
  ) {
    summary.totalItems += 1;
    if (
      severity === FeedbackSeverity.Info ||
      severity === FeedbackSeverity.Warn ||
      severity === FeedbackSeverity.Error
    ) {
      summary.severityBreakdown[severity] += 1;
    }
    for (const tag of tags ?? []) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  private topFeedbackTags(tagCounts: Map<string, number>) {
    return [...tagCounts]
      .sort(([, left], [, right]) => right - left)
      .slice(0, 5)
      .map(([tag, count]) => ({ tag, count }));
  }

  private async getFeedbackStatsBySubmissionIds(
    ids: Types.ObjectId[],
    snapshot: ClassroomReadSnapshot,
    includeTagDetails = true,
    includeAllSourceCounts = false,
  ) {
    const summaryMap = new Map<string, SubmissionFeedbackSummary>();
    const countMap = new Map<string, number>();
    if (ids.length === 0) {
      return { summaryMap, countMap };
    }

    type FeedbackSummaryFacetResult = {
      totals: Array<{ _id: Types.ObjectId; totalItems: number }>;
      severities: FeedbackSummarySeverityAgg[];
      tags?: FeedbackSummaryTagAgg[];
      allCounts?: FeedbackCountAgg[];
    };

    const aiMatchStages: PipelineStage.FacetPipelineStage[] =
      includeAllSourceCounts ? [{ $match: { source: FeedbackSource.AI } }] : [];
    const facet: PipelineStage.Facet['$facet'] = {
      totals: [
        ...aiMatchStages,
        { $group: { _id: '$submissionId', totalItems: { $sum: 1 } } },
      ],
      severities: [
        ...aiMatchStages,
        {
          $group: {
            _id: {
              submissionId: '$submissionId',
              severity: '$severity',
            },
            count: { $sum: 1 },
          },
        },
      ],
    };
    if (includeAllSourceCounts) {
      facet.allCounts = [
        { $group: { _id: '$submissionId', count: { $sum: 1 } } },
      ];
    }
    if (includeTagDetails) {
      facet.tags = [
        ...aiMatchStages,
        { $match: { tags: { $exists: true, $ne: [] } } },
        { $unwind: '$tags' },
        {
          $group: {
            _id: {
              submissionId: '$submissionId',
              tag: '$tags',
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { '_id.submissionId': 1, count: -1 } },
      ];
    }

    const result = await snapshot
      .model(this.feedbackModel)
      .aggregate<FeedbackSummaryFacetResult>([
        {
          $match: {
            submissionId: { $in: ids },
            ...(includeAllSourceCounts ? {} : { source: FeedbackSource.AI }),
          },
        },
        { $facet: facet },
      ])
      .session(snapshot.session)
      .option(snapshot.readOptions())
      .exec();

    const aggregate = result[0] ?? { totals: [], severities: [], tags: [] };
    for (const row of aggregate.allCounts ?? []) {
      countMap.set(row._id.toString(), row.count);
    }

    for (const total of aggregate.totals) {
      summaryMap.set(total._id.toString(), {
        ...this.getEmptyFeedbackSummary(),
        totalItems: total.totalItems,
      });
    }

    for (const severity of aggregate.severities) {
      const submissionId = severity._id.submissionId.toString();
      const current =
        summaryMap.get(submissionId) ?? this.getEmptyFeedbackSummary();
      if (severity._id.severity === FeedbackSeverity.Info) {
        current.severityBreakdown.INFO = severity.count;
      }
      if (severity._id.severity === FeedbackSeverity.Warn) {
        current.severityBreakdown.WARN = severity.count;
      }
      if (severity._id.severity === FeedbackSeverity.Error) {
        current.severityBreakdown.ERROR = severity.count;
      }
      summaryMap.set(submissionId, current);
    }

    if (includeTagDetails) {
      for (const tag of aggregate.tags ?? []) {
        const submissionId = tag._id.submissionId.toString();
        const current =
          summaryMap.get(submissionId) ?? this.getEmptyFeedbackSummary();
        if (current.topTags.length < 5) {
          current.topTags.push({ tag: tag._id.tag, count: tag.count });
        }
        summaryMap.set(submissionId, current);
      }
    }

    return { summaryMap, countMap };
  }

  private findFirstAttemptSubmission(
    submissions: LearningTrajectorySubmission[],
  ) {
    let first = submissions[0];
    for (const submission of submissions) {
      if (submission.attemptNo < first.attemptNo) {
        first = submission;
        continue;
      }
      if (submission.attemptNo === first.attemptNo) {
        const submissionTime = submission.createdAt.getTime();
        const firstTime = first.createdAt.getTime();
        if (submissionTime < firstTime) {
          first = submission;
        }
      }
    }
    return first;
  }

  private findLatestAttemptSubmission(
    submissions: LearningTrajectorySubmission[],
  ) {
    let latest = submissions[0];
    for (const submission of submissions) {
      const submissionTime = submission.createdAt.getTime();
      const latestTime = latest.createdAt.getTime();
      if (submissionTime > latestTime) {
        latest = submission;
        continue;
      }
      if (
        submissionTime === latestTime &&
        submission.attemptNo > latest.attemptNo
      ) {
        latest = submission;
      }
    }
    return latest;
  }

  private compareTrajectoryItems(
    left: LearningTrajectoryItem,
    right: LearningTrajectoryItem,
    sort: LearningTrajectorySortField,
    order: LearningTrajectorySortOrder,
  ) {
    if (sort === 'notSubmitted') {
      const leftNotSubmitted = left.attemptsCount === 0 ? 1 : 0;
      const rightNotSubmitted = right.attemptsCount === 0 ? 1 : 0;
      if (leftNotSubmitted !== rightNotSubmitted) {
        return rightNotSubmitted - leftNotSubmitted;
      }
      return left.studentId.localeCompare(right.studentId);
    }

    if (sort === 'latestAttemptAt') {
      const leftValue = left.latestAttemptAt
        ? new Date(left.latestAttemptAt).getTime()
        : null;
      const rightValue = right.latestAttemptAt
        ? new Date(right.latestAttemptAt).getTime()
        : null;
      if (leftValue === null || rightValue === null) {
        if (leftValue === null && rightValue === null) {
          return left.studentId.localeCompare(right.studentId);
        }
        if (order === 'asc') {
          return leftValue === null ? -1 : 1;
        }
        return leftValue === null ? 1 : -1;
      }
      if (leftValue !== rightValue) {
        const diff = leftValue - rightValue;
        return order === 'asc' ? diff : -diff;
      }
      return left.studentId.localeCompare(right.studentId);
    }

    const leftValue =
      sort === 'attemptsCount'
        ? left.attemptsCount
        : left.trend.errorCountLatest;
    const rightValue =
      sort === 'attemptsCount'
        ? right.attemptsCount
        : right.trend.errorCountLatest;
    if (leftValue === rightValue) {
      return left.studentId.localeCompare(right.studentId);
    }
    if (leftValue === null) return 1;
    if (rightValue === null) return -1;
    const diff = leftValue - rightValue;
    return order === 'asc' ? diff : -diff;
  }

  private parseBooleanQuery(value: string | undefined, defaultValue: boolean) {
    if (value === undefined) {
      return defaultValue;
    }
    return value.toLowerCase() === 'true';
  }

  private toLearningTrajectoryStudentPublic(
    studentId: string,
    student: LearningTrajectoryStudentLean | undefined,
  ): LearningTrajectoryStudentPublic {
    const name =
      typeof student?.name === 'string' && student.name.trim()
        ? student.name.trim()
        : null;
    const studentNo =
      typeof student?.studentNo === 'string' && student.studentNo.trim()
        ? student.studentNo.trim()
        : null;
    const email =
      typeof student?.email === 'string' && student.email.trim()
        ? student.email.trim()
        : null;
    return {
      id: studentId,
      name,
      studentNo,
      email,
    };
  }

  private toClassroomTaskSubmissionListItem(
    submission: ClassroomTaskSubmissionLean,
    student: SubmissionStudentLean | undefined,
    aiFeedbackStatus: AiFeedbackStatus,
    feedbackCount: number,
    classroomTaskId: Types.ObjectId,
  ): ClassroomTaskSubmissionListItem {
    return {
      id: submission._id.toString(),
      taskId: submission.taskId.toString(),
      classroomTaskId: (
        submission.classroomTaskId ?? classroomTaskId
      ).toString(),
      student: {
        id: submission.studentId.toString(),
        email: student?.email ?? '',
        roles: student ? requireUserRoles(student.roles) : [],
        status: student?.status ?? '',
        name: student?.name ?? null,
        studentNo: student?.studentNo ?? null,
        employeeNo: student?.employeeNo ?? null,
      },
      attemptNo: requireSubmissionAttemptNo(submission.attemptNo),
      ...requireSubmissionFirstFacts(submission),
      status: submission.status,
      aiFeedbackStatus,
      feedbackCount,
    };
  }

  private async getFeedbackCountsBySubmissionIds(
    ids: Types.ObjectId[],
    snapshot: ClassroomReadSnapshot,
  ) {
    const countMap = new Map<string, number>();
    const rows = await snapshot
      .model(this.feedbackModel)
      .aggregate<FeedbackCountAgg>([
        { $match: { submissionId: { $in: ids } } },
        { $group: { _id: '$submissionId', count: { $sum: 1 } } },
      ])
      .session(snapshot.session)
      .option(snapshot.readOptions())
      .exec();
    for (const row of rows) {
      countMap.set(row._id.toString(), row.count);
    }
    return countMap;
  }

  private async getCompletionFeedbacksBySubmissionId(
    id: Types.ObjectId,
    snapshot: ClassroomReadSnapshot,
  ) {
    return snapshot
      .model(this.feedbackModel)
      .find({
        submissionId: id,
        source: { $in: [FeedbackSource.Teacher, FeedbackSource.AI] },
      })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .sort({ createdAt: -1 })
      .select(
        '-_id submissionId source severity type message suggestion tags createdAt',
      )
      .lean<OrderedSubmissionFeedback[]>()
      .exec();
  }

  private async getHistoricalFeedbackBySubmissionIds(
    ids: Types.ObjectId[],
    feedbackLimit: number | undefined,
    snapshot: ClassroomReadSnapshot,
  ): Promise<HistoricalSubmissionFeedback> {
    if (feedbackLimit === undefined) {
      return this.getFeedbackStatsBySubmissionIds(ids, snapshot);
    }
    const summaryMap = new Map<string, SubmissionFeedbackSummary>();
    const itemsMap = new Map<
      string,
      NonNullable<SubmissionDetailItem['feedbackItems']>
    >();
    if (ids.length === 0) {
      return { summaryMap, itemsMap };
    }
    const feedbackBySubmission = new Map<
      string,
      {
        summary: SubmissionFeedbackSummary;
        tagCounts: Map<string, number>;
        items: NonNullable<SubmissionDetailItem['feedbackItems']>;
      }
    >();
    const cursor = snapshot
      .model(this.feedbackModel)
      .find({ submissionId: { $in: ids }, source: FeedbackSource.AI })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .sort({ createdAt: -1 })
      .select(
        '-_id submissionId source severity type message suggestion tags createdAt',
      )
      .lean<OrderedSubmissionFeedback[]>()
      .cursor();
    try {
      // Retain each feedback in the summary, and cap only its preview.
      for await (const { submissionId, createdAt, ...item } of cursor) {
        requirePersistedDate(createdAt, 'Feedback.createdAt');
        const id = submissionId.toString();
        let group = feedbackBySubmission.get(id);
        if (!group) {
          group = {
            summary: this.getEmptyFeedbackSummary(),
            tagCounts: new Map(),
            items: [],
          };
          feedbackBySubmission.set(id, group);
        }
        this.addAiFeedbackToSummary(group.summary, group.tagCounts, item);
        if (group.items.length < feedbackLimit) {
          group.items.push(item);
        }
      }
    } catch (error) {
      await cursor.close().catch(() => undefined);
      throw error;
    }
    await cursor.close();

    for (const [id, { summary, tagCounts, items }] of feedbackBySubmission) {
      summary.topTags = this.topFeedbackTags(tagCounts);
      summaryMap.set(id, summary);
      itemsMap.set(id, items);
    }
    return { summaryMap, itemsMap };
  }

  private toPublishableTaskTemplateItemResponse(
    task: TaskWithMeta,
    publisher?: PublisherSummary | null,
  ): PublishableTaskTemplateItemResponseDto {
    const createdById = task.createdBy.toString();
    return {
      id: task._id.toString(),
      title: task.title,
      description: requireTaskDescription(task.description),
      knowledgeModule: task.knowledgeModule,
      courseLabel: requireTaskCourseLabel(task.courseLabel),
      visibility: readTaskVisibility(task.visibility),
      difficulty: task.difficulty,
      status: task.status,
      createdBy: createdById,
      createdById,
      publisher: publisher ?? this.toPublisherSummary(task.createdBy, null),
      createdAt: requirePersistedDate(task.createdAt, 'Task.createdAt'),
      updatedAt: requirePersistedDate(task.updatedAt, 'Task.updatedAt'),
      publishedAt: task.publishedAt,
    };
  }

  private toClassroomTaskResponse(
    classroomTask: ClassroomTaskWithMeta,
    task: ClassroomTaskTemplateMetadata,
    taskPublisher?: PublisherSummary | null,
  ) {
    const teachingContent = requireClassroomTaskSnapshot(
      classroomTask.taskSnapshot,
    );
    return {
      id: classroomTask._id.toString(),
      classroomId: classroomTask.classroomId.toString(),
      taskId: classroomTask.taskId.toString(),
      status: this.readTaskStatus(classroomTask.status),
      publishedAt: requireClassroomTaskPublishedAt(classroomTask.publishedAt),
      dueAt: readClassroomTaskDueAt(classroomTask.dueAt),
      settings: {
        allowLate: readPersistedClassroomTaskSettings(classroomTask)?.allowLate,
      },
      createdBy: classroomTask.createdBy.toString(),
      createdAt: requirePersistedDate(
        classroomTask.createdAt,
        'ClassroomTask.createdAt',
      ),
      updatedAt: requirePersistedDate(
        classroomTask.updatedAt,
        'ClassroomTask.updatedAt',
      ),
      taskPublisher:
        taskPublisher ?? this.toPublisherSummary(task.createdBy, null),
      task: {
        ...publicTaskContent(teachingContent),
        status: task.status,
      },
    } as ClassroomTaskResponseDto;
  }

  private async getPublisherSummaryById(
    userId: Types.ObjectId | string | null | undefined,
    snapshot: ClassroomReadSnapshot,
  ) {
    const publisherMap = await this.getPublisherSummaryMap([userId], snapshot);
    return this.getPublisherSummaryFromMap(userId, publisherMap);
  }

  private async getPublisherSummaryMap(
    userIds: Array<Types.ObjectId | string | null | undefined>,
    snapshot?: ClassroomReadSnapshot,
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

    const model = snapshot ? snapshot.model(this.userModel) : this.userModel;
    const query = model
      .find({ _id: { $in: idStrings.map((id) => new Types.ObjectId(id)) } })
      .select('_id name')
      .lean<PublisherUserLean[]>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const users = await query.exec();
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
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AiContextReaderService } from '../ai-context/ai-context-reader.service';
import { ConfigService } from '@nestjs/config';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Model, mongo, Types } from 'mongoose';
import type { Connection, Query, QueryFilter, UpdateQuery } from 'mongoose';
import { isDeepStrictEqual } from 'node:util';
import { requirePersistedDate } from '../../../common/persistence/persisted-date';
import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
  runClassroomTaskTransaction,
  type ClassroomReadSnapshot,
  type ClassroomTaskTransaction,
} from '../../../lib/classroom-task-transaction';
import {
  classroomTaskSnapshotProjection,
  requireClassroomTaskSnapshotTitle,
  requireProjectedClassroomTaskSnapshot,
} from '../../classrooms/classroom-tasks/classroom-task-content';
import {
  persistedClassroomTaskDueAtProjection,
  readClassroomTaskDueAt,
} from '../../classrooms/classroom-tasks/classroom-task-persisted-dates';
import {
  persistedClassroomTaskSettingsProjection,
  readPersistedClassroomTaskSettings,
} from '../../classrooms/classroom-tasks/classroom-task-persisted-settings';
import {
  Enrollment,
  EnrollmentRole,
  EnrollmentStatus,
} from '../../classrooms/enrollments/schemas/enrollment.schema';
import {
  aggregateScopedSubmissionCounts,
  teacherSubmissionScope,
} from './teacher-submission-scope';
import { Task, TaskStatus } from '../schemas/task.schema';
import {
  restoreProjectedRubric,
  taskTemplateRubricProjection,
  type WithProjectedRubric,
} from '../rubric-projection';
import {
  isSubmissionContentRevision,
  Submission,
  SubmissionStatus,
} from '../schemas/submission.schema';
import {
  requireSubmissionFirstFacts,
  requireSubmissionSubmittedAt,
} from '../submission-first-facts';
import {
  requireSubmissionAttemptNo,
  requireSubmissionText,
  submissionTextProjection,
} from '../submission-persisted-fields';
import { Feedback, FeedbackSource } from '../schemas/feedback.schema';
import { ClassroomTask } from '../../classrooms/classroom-tasks/schemas/classroom-task.schema';
import {
  Classroom,
  ClassroomStatus,
  isClassroomStatus,
} from '../../classrooms/schemas/classroom.schema';
import { User } from '../../users/schemas/user.schema';
import { CreateTaskDto } from '../dto/create-task.dto';
import { UpdateTaskDto } from '../dto/update-task.dto';
import { QueryTaskDto } from '../dto/query-task.dto';
import { CreateSubmissionDto } from '../dto/create-submission.dto';
import { UpdateSubmissionDto } from '../dto/update-submission.dto';
import { CreateFeedbackDto } from '../dto/create-feedback.dto';
import { UpdateFeedbackDto } from '../dto/update-feedback.dto';
import { RequestAiFeedbackDto } from '../dto/request-ai-feedback.dto';
import { TaskResponseDto } from '../dto/task-response.dto';
import {
  SubmissionEditing,
  SubmissionResponseDto,
} from '../dto/submission-response.dto';
import { FeedbackResponseDto } from '../dto/feedback-response.dto';
import { SubmissionDetailResponseDto } from '../dto/submission-detail-response.dto';
import { SubmissionWithFeedbackResponseDto } from '../dto/submission-with-feedback-response.dto';
import {
  readTaskAiContextRefs,
  requireTaskAiContextRefs,
  requireTaskCourseLabel,
  taskCourseLabelFilter,
  VALID_TASK_COURSE_LABEL_FILTER,
} from '../task-template-fields';
import type { AiContextRef } from '../ai-context/ai-context.types';
import type { TaskCourseLabel } from '../task-course-labels.constants';
import {
  readTaskVisibility,
  SHARED_TASK_VISIBILITY_FILTER,
  TASK_TEMPLATE_SCOPE_ALL,
  TASK_TEMPLATE_SCOPE_DEFAULT,
  TASK_TEMPLATE_SCOPE_MINE,
  TASK_TEMPLATE_SCOPE_SHARED,
  TASK_VISIBILITY_PRIVATE,
  TASK_VISIBILITY_SHARED,
  VALID_TASK_VISIBILITY_FILTER,
} from '../task-template-visibility.constants';
import type {
  TaskTemplateScope,
  TaskVisibility,
} from '../task-template-visibility.constants';
import {
  buildAiReviewSummary,
  AiReviewJob,
  AiReviewSummary,
} from '../ai-feedback/lib/ai-review-summary';
import { requireAiJobStatus } from '../ai-feedback/lib/ai-job-persistence';
import { AiFeedbackJobService } from '../ai-feedback/services/ai-feedback-job.service';
import { AiFeedbackJobStatus } from '../ai-feedback/schemas/ai-feedback-job.schema';
import { AiFeedbackStatus } from '../ai-feedback/interfaces/ai-feedback-status.enum';
import {
  cleanFeedbackTag,
  getFeedbackTags,
} from '../ai-feedback/lib/feedback-normalizer';
import {
  STUDENT_ROLES,
  TEACHER_ROLES,
  hasAnyRole,
} from '../../users/schemas/user-roles.constants';
import type { AuthenticatedUser } from '../../../common/types/authenticated-user.type';
import { WithId } from '../../../common/types/with-id.type';
import { WithTimestamps } from '../../../common/types/with-timestamps.type';
import {
  CLASSROOM_TASK_STATUS_ACTIVE,
  isClassroomTaskStatus,
} from '../../classrooms/classroom-tasks/classroom-task-status.constants';

type TagStat = {
  _id: string;
  count: number;
};
type TaskWithMeta = Task & WithId & WithTimestamps;
type TaskWriteRow = TaskWithMeta & { createdAt: Date };
type ProjectedTaskWithMeta = WithProjectedRubric<TaskWriteRow>;
type TaskResponseRow = Omit<TaskWithMeta, 'courseLabel'> &
  Required<WithTimestamps> & { courseLabel?: TaskCourseLabel };
type TaskReadRow = WithProjectedRubric<
  Omit<TaskResponseRow, 'aiContextRefs'>
> & {
  aiContextRefs?: unknown;
};
const TASK_CONTENT_FIELDS = ['description', 'rubric', 'aiContextRefs'] as const;
type TaskContentField = (typeof TASK_CONTENT_FIELDS)[number];
type SubmissionWithMeta = Submission & WithId & WithTimestamps;
type SubmissionReadRow = SubmissionWithMeta & Required<WithTimestamps>;
type SubmissionReviewState = Pick<Submission, 'status' | 'reviewStartedAt'>;
type SubmissionEditState = SubmissionReviewState &
  Pick<Submission, 'lastEditedAt' | 'lastEditIsLate'>;
type SubmissionRevision = Pick<Submission, 'contentRevision'>;
type SubmissionConflictRow = WithId & SubmissionEditState;
const submissionResponseProjection = {
  _id: 1,
  taskId: 1,
  classroomTaskId: 1,
  studentId: 1,
  attemptNo: 1,
  submittedAt: 1,
  isLate: 1,
  lateBySeconds: 1,
  contentRevision: 1,
  lastEditedAt: 1,
  lastEditIsLate: 1,
  reviewStartedAt: 1,
  meta: 1,
  status: 1,
  createdAt: 1,
  updatedAt: 1,
  ...submissionTextProjection,
};
type SubmissionViewer = Pick<AuthenticatedUser, 'id' | 'roles'>;
type FeedbackWithMeta = Feedback & WithId & WithTimestamps;
type FeedbackReadRow = Omit<FeedbackWithMeta, 'source' | 'createdBy'> &
  Required<WithTimestamps> &
  (
    | { source: FeedbackSource.Teacher; createdBy: Types.ObjectId }
    | { source: FeedbackSource.AI; createdBy?: unknown }
  );
type ClassroomTaskDeadlineConfig = Pick<
  ClassroomTask,
  'classroomId' | 'taskId' | 'status' | 'settings' | 'dueAt'
> &
  WithId & { taskSnapshot?: unknown };
const classroomTaskDeadlineProjection = {
  _id: 1,
  classroomId: 1,
  taskId: 1,
  status: 1,
  ...persistedClassroomTaskDueAtProjection,
  ...persistedClassroomTaskSettingsProjection,
} as const;
const classroomTaskTitleProjection = {
  ...classroomTaskDeadlineProjection,
  'taskSnapshot.title': 1,
} as const;
type SubmissionDetailStudentLean = Pick<User, 'name'> & WithId;
type SubmissionDetailClassroomLean = Pick<Classroom, 'teacherId' | 'status'> &
  WithId;
type ParticipationClassroomLean = Pick<Classroom, 'status'> & WithId;
type SubmissionAuthContext = {
  classroomTask: ClassroomTaskDeadlineConfig;
  classroom: SubmissionDetailClassroomLean;
};
const classroomTaskRubricProjection = {
  ...classroomTaskDeadlineProjection,
  taskSnapshot: classroomTaskSnapshotProjection,
};
type SubmissionSnapshotFacts = SubmissionAuthContext & {
  hasActiveEnrollment: boolean;
  hasFeedback: boolean;
  referenceTime?: Date;
  beforeSnapshot?: Date;
};
type SubmissionEligibilityMode = 'read' | 'write';
type AiRequestEligibilityContext =
  | { mode: 'write'; snapshot: ClassroomReadSnapshot }
  | { mode: SubmissionEligibilityMode; facts: SubmissionSnapshotFacts };
type SubmissionReceiptReadBudget = Pick<
  ClassroomTaskTransaction,
  'readOptions'
>;
type PublisherSummary = { id: string; name?: string };
type PublisherUserLean = Pick<User, 'name'> & WithId;
type SubmissionCooldownSource = { submittedAt?: unknown } & WithId;
type SubmissionAttemptScope = {
  classroomTaskId: Types.ObjectId;
  studentId: Types.ObjectId;
};
class SubmissionAdmissionTimeBoundary extends Error {}

const retrySubmissionAdmission = (error: unknown) =>
  error instanceof SubmissionAdmissionTimeBoundary;

class SubmissionAttemptCollision extends Error {
  constructor(cause: mongo.MongoServerError) {
    super('Classroom submission attempt number collision', { cause });
  }
}

@Injectable()
export class LearningTasksService {
  private static readonly TOP_TAGS_LIMIT = 5;
  private static readonly CREATE_ARCHIVED_TASK_TEMPLATE_MESSAGE =
    'Task templates cannot be created as archived';
  private static readonly TASK_TEMPLATE_STATUS_ACTION_REQUIRED_MESSAGE =
    'Task template status must be changed through lifecycle actions';
  private static readonly ARCHIVED_TASK_TEMPLATE_PUBLISH_MESSAGE =
    'Archived task templates cannot be published';
  private static readonly ONLY_PUBLISHED_TASK_TEMPLATE_ARCHIVE_MESSAGE =
    'Only published task templates can be archived';
  private static readonly TASK_TEMPLATE_WRITE_CONFLICT_MESSAGE =
    '任务模板已变化，请刷新后再操作。';
  private static readonly LATE_SUBMISSION_NOT_ALLOWED_CODE =
    'LATE_SUBMISSION_NOT_ALLOWED';
  private static readonly INVALID_FEEDBACK_TAGS_MESSAGE =
    'Invalid tag(s), please select from predefined tags';
  private static readonly FEEDBACK_TAGS = new Set<string>(getFeedbackTags());
  private static readonly SUBMISSION_COOLDOWN_ACTIVE_CODE =
    'SUBMISSION_COOLDOWN_ACTIVE';
  private static readonly DEFAULT_SUBMISSION_COOLDOWN_MS = 300000;
  private static readonly MAX_SUBMISSION_INSERT_ATTEMPTS = 3;
  private readonly logger = new Logger(LearningTasksService.name);

  constructor(
    private readonly configService: ConfigService,
    @InjectModel(Task.name) private readonly taskModel: Model<Task>,
    @InjectModel(Submission.name)
    private readonly submissionModel: Model<Submission>,
    @InjectModel(Feedback.name) private readonly feedbackModel: Model<Feedback>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly aiFeedbackJobService: AiFeedbackJobService,
    @InjectModel(Enrollment.name)
    private readonly enrollmentModel: Model<Enrollment>,
    private readonly aiContextReader: AiContextReaderService,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly classroomTaskTransactionConnection: Connection,
  ) {}

  async createTask(dto: CreateTaskDto, userId: string) {
    const now = new Date();
    const courseLabel = this.toSanitizedCourseLabel(dto.courseLabel);
    const visibility =
      this.toSanitizedTaskVisibility(dto.visibility) ?? TASK_VISIBILITY_PRIVATE;
    const initialStatus = dto.status ?? TaskStatus.Draft;
    if (initialStatus === TaskStatus.Archived) {
      throw new BadRequestException(
        LearningTasksService.CREATE_ARCHIVED_TASK_TEMPLATE_MESSAGE,
      );
    }
    await this.aiContextReader.validateForSave(dto.aiContextRefs);
    const task = await this.taskModel.create({
      ...dto,
      courseLabel,
      visibility,
      status: initialStatus,
      createdBy: new Types.ObjectId(userId),
      publishedAt: initialStatus === TaskStatus.Published ? now : undefined,
    });
    const created: TaskWithMeta = task.toObject();
    return this.toTaskWriteResponse({
      ...created,
      createdAt: requirePersistedDate(created.createdAt, 'Task.createdAt'),
    });
  }

  async updateTask(id: string, dto: UpdateTaskDto, userId: string) {
    const scope = {
      _id: id,
      createdBy: new Types.ObjectId(userId),
    };
    const task = restoreProjectedRubric(
      await this.readTaskTemplateForWrite(scope),
    );
    this.assertTaskTemplateEditable(task, dto);
    requirePersistedDate(task.createdAt, 'Task.createdAt');
    const protectedFields = TASK_CONTENT_FIELDS.filter(
      (field) =>
        dto[field] !== undefined && dto.expected?.[field] !== undefined,
    );
    this.assertTaskTemplateExpectedContent(task, dto, protectedFields);
    const usesStoredReferences = dto.aiContextRefs === undefined;
    const references = usesStoredReferences
      ? task.aiContextRefs
      : dto.aiContextRefs;
    await this.aiContextReader.validateForSave(references);

    const courseLabel = this.toSanitizedCourseLabel(dto.courseLabel);
    const fields = {
      title: dto.title,
      description: dto.description,
      knowledgeModule: dto.knowledgeModule,
      difficulty: dto.difficulty,
      rubric: dto.rubric,
      visibility: this.toSanitizedTaskVisibility(dto.visibility),
      courseLabel,
      aiContextRefs: dto.aiContextRefs,
    };
    const set = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    );
    const clearsCourseLabel =
      dto.courseLabel !== undefined && courseLabel === undefined;
    const hasSetFields = Object.keys(set).length > 0;
    const hasWrite = hasSetFields || clearsCourseLabel;
    if (hasWrite) {
      // Use the persisted values after verifying the request's literals so that
      // Mongo compares the original document representation and array order.
      const expectedContent = protectedFields.map((field) =>
        this.taskTemplateContentCondition(field, task[field]),
      );
      const updated = await this.writeTaskTemplate(
        {
          ...scope,
          status: dto.status ?? {
            $in: [TaskStatus.Draft, TaskStatus.Published],
          },
          ...(usesStoredReferences &&
            this.taskTemplateContentCondition('aiContextRefs', references)),
          ...(expectedContent.length > 0 && { $and: expectedContent }),
        },
        {
          ...(hasSetFields && { $set: set }),
          ...(clearsCourseLabel && { $unset: { courseLabel: 1 } }),
        },
      );
      if (updated) return this.toTaskWriteResponse(updated);
    }

    const current = restoreProjectedRubric(
      await this.readTaskTemplateForWrite(scope),
    );
    this.assertTaskTemplateEditable(current, dto);
    requirePersistedDate(current.createdAt, 'Task.createdAt');
    this.assertTaskTemplateExpectedContent(current, dto, protectedFields);
    if (!hasWrite && isDeepStrictEqual(current.aiContextRefs, references)) {
      return this.toTaskWriteResponse(current);
    }
    throw new ConflictException(
      LearningTasksService.TASK_TEMPLATE_WRITE_CONFLICT_MESSAGE,
    );
  }

  async publishTask(id: string, userId: string) {
    const scope = { _id: id, createdBy: new Types.ObjectId(userId) };
    const task = restoreProjectedRubric(
      await this.readTaskTemplateForWrite(scope),
    );
    this.assertTaskTemplatePublishable(task);
    requirePersistedDate(task.createdAt, 'Task.createdAt');
    if (task.status === TaskStatus.Published)
      return this.toTaskWriteResponse(task);

    await this.aiContextReader.validateForSave(task.aiContextRefs);
    const published = await this.writeTaskTemplate(
      {
        ...scope,
        status: TaskStatus.Draft,
        ...this.taskTemplateContentCondition(
          'aiContextRefs',
          task.aiContextRefs,
        ),
      },
      { $set: { status: TaskStatus.Published, publishedAt: new Date() } },
    );
    if (published) return this.toTaskWriteResponse(published);

    const current = restoreProjectedRubric(
      await this.readTaskTemplateForWrite(scope),
    );
    this.assertTaskTemplatePublishable(current);
    requirePersistedDate(current.createdAt, 'Task.createdAt');
    if (current.status === TaskStatus.Published)
      return this.toTaskWriteResponse(current);
    throw new ConflictException(
      LearningTasksService.TASK_TEMPLATE_WRITE_CONFLICT_MESSAGE,
    );
  }

  async archiveTask(id: string, teacherId: string) {
    const task = await this.readArchivableTaskTemplate(id, teacherId);
    const archived = await this.writeTaskTemplate(
      {
        _id: id,
        createdBy: new Types.ObjectId(teacherId),
        status: TaskStatus.Published,
        ...this.taskTemplateContentCondition(
          'aiContextRefs',
          task.aiContextRefs,
        ),
      },
      { $set: { status: TaskStatus.Archived } },
    );
    if (archived) return this.toTaskWriteResponse(archived);

    await this.readArchivableTaskTemplate(id, teacherId);
    throw new ConflictException(
      LearningTasksService.TASK_TEMPLATE_WRITE_CONFLICT_MESSAGE,
    );
  }

  private async readArchivableTaskTemplate(id: string, teacherId: string) {
    const task = await this.readTaskTemplateForWrite({ _id: id });
    if (task.createdBy.toString() !== teacherId) {
      throw new ForbiddenException('Not allowed to archive task');
    }
    const current = restoreProjectedRubric(task);
    readTaskVisibility(current.visibility);
    if (current.status !== TaskStatus.Published) {
      throw new BadRequestException(
        LearningTasksService.ONLY_PUBLISHED_TASK_TEMPLATE_ARCHIVE_MESSAGE,
      );
    }
    this.requireTaskTemplateFields(current);
    requirePersistedDate(current.createdAt, 'Task.createdAt');
    return current;
  }

  private async readTaskTemplateForWrite(filter: {
    _id: string;
    createdBy?: Types.ObjectId;
  }): Promise<ProjectedTaskWithMeta> {
    const task = await this.taskModel
      .findOne(filter)
      .select(taskTemplateRubricProjection)
      .read('primary')
      .lean<ProjectedTaskWithMeta>()
      .exec();
    if (!task) throw new NotFoundException('Task not found');
    return task;
  }

  private async writeTaskTemplate(
    { $and, ...filter }: QueryFilter<Task>,
    update: UpdateQuery<Task>,
  ) {
    const task = await this.taskModel
      .findOneAndUpdate(
        {
          ...filter,
          ...VALID_TASK_VISIBILITY_FILTER,
          $and: [VALID_TASK_COURSE_LABEL_FILTER, ...($and ?? [])],
        },
        update,
        { returnDocument: 'after', runValidators: true },
      )
      .select(taskTemplateRubricProjection)
      .lean<ProjectedTaskWithMeta>()
      .exec();
    return task && restoreProjectedRubric(task);
  }

  private taskTemplateContentCondition(
    field: TaskContentField,
    value: Task[TaskContentField],
  ): QueryFilter<Task> {
    if (value === undefined) return { [field]: { $exists: false } };
    if (value === null) {
      return { $expr: { $eq: [{ $type: `$${field}` }, 'null'] } };
    }
    return {
      $expr: {
        $eq: [{ $ifNull: [`$${field}`, null] }, { $literal: value }],
      },
    };
  }

  private assertTaskTemplateExpectedContent(
    task: TaskWithMeta,
    dto: UpdateTaskDto,
    protectedFields: TaskContentField[],
  ): void {
    if (
      protectedFields.some((field) =>
        field === 'aiContextRefs'
          ? !this.taskReferencesEqual(
              task.aiContextRefs,
              dto.expected?.aiContextRefs?.value,
            )
          : !isDeepStrictEqual(task[field], dto.expected?.[field]?.value),
      )
    ) {
      throw new ConflictException({
        code: 'TASK_TEMPLATE_CONTENT_CONFLICT',
        message: '任务模板内容已被修改，请核对当前保存的内容后再保存。',
      });
    }
  }

  private taskReferencesEqual(
    stored: AiContextRef[] | undefined,
    expected: AiContextRef[] | undefined,
  ): boolean {
    if (stored === undefined || expected === undefined)
      return stored === expected;
    return (
      stored.length === expected.length &&
      stored.every(
        (reference, index) =>
          reference.archivePath === expected[index].archivePath &&
          isDeepStrictEqual(reference.entryPaths, expected[index].entryPaths),
      )
    );
  }

  private requireTaskTemplateFields(
    task: Task,
    validateStoredReferences = true,
  ): void {
    requireTaskCourseLabel(task.courseLabel);
    if (validateStoredReferences) requireTaskAiContextRefs(task.aiContextRefs);
  }

  private assertTaskTemplateEditable(task: Task, dto: UpdateTaskDto): void {
    const { status, visibility } = task;
    readTaskVisibility(visibility);
    if (status === TaskStatus.Archived) {
      throw new BadRequestException('Archived tasks cannot be updated');
    }
    if (dto.status !== undefined && dto.status !== status) {
      throw new BadRequestException(
        LearningTasksService.TASK_TEMPLATE_STATUS_ACTION_REQUIRED_MESSAGE,
      );
    }
    this.requireTaskTemplateFields(
      task,
      dto.aiContextRefs === undefined ||
        dto.expected?.aiContextRefs !== undefined,
    );
  }

  private assertTaskTemplatePublishable(task: Task): void {
    const { status, visibility } = task;
    readTaskVisibility(visibility);
    if (status === TaskStatus.Archived) {
      throw new BadRequestException(
        LearningTasksService.ARCHIVED_TASK_TEMPLATE_PUBLISH_MESSAGE,
      );
    }
    if (status !== TaskStatus.Draft && status !== TaskStatus.Published) {
      throw new BadRequestException(
        'Only draft task templates can be published',
      );
    }
    this.requireTaskTemplateFields(task);
  }

  async listTasks(query: QueryTaskDto, userId: string) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const userObjectId = new Types.ObjectId(userId);
    const scope = this.resolveTaskTemplateScope(query.scope);
    const andFilters: Record<string, unknown>[] = [];
    const baseFilter: Record<string, unknown> = {};
    if (query.status) {
      baseFilter.status = query.status;
    }
    if (query.knowledgeModule) {
      baseFilter.knowledgeModule = query.knowledgeModule;
    }
    if (query.difficulty !== undefined) {
      baseFilter.difficulty = query.difficulty;
    }
    if (query.courseLabel) {
      andFilters.push(taskCourseLabelFilter(query.courseLabel));
    }
    if (scope === TASK_TEMPLATE_SCOPE_MINE) {
      baseFilter.createdBy = userObjectId;
    } else if (scope === TASK_TEMPLATE_SCOPE_SHARED) {
      Object.assign(baseFilter, SHARED_TASK_VISIBILITY_FILTER);
    } else if (scope === TASK_TEMPLATE_SCOPE_ALL) {
      andFilters.push({
        $or: [{ createdBy: userObjectId }, SHARED_TASK_VISIBILITY_FILTER],
      });
    }

    if (Object.keys(baseFilter).length > 0) {
      andFilters.unshift(baseFilter);
    }
    const filter =
      andFilters.length === 0
        ? {}
        : andFilters.length === 1
          ? andFilters[0]
          : { $and: andFilters };

    const [items, [count]] = await Promise.all([
      this.taskModel
        .find(filter)
        .select(taskTemplateRubricProjection)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean<TaskReadRow[]>()
        .exec(),
      this.taskModel
        .aggregate<{ total: number }>([{ $match: filter }, { $count: 'total' }])
        .exec(),
    ]);

    const publisherMap = await this.getPublisherSummaryMap(
      items.map((task) => task.createdBy),
    );

    return {
      items: items.map((task) =>
        this.toTaskReadResponse(
          task,
          this.getPublisherSummaryFromMap(task.createdBy, publisherMap),
        ),
      ),
      total: count?.total ?? 0,
      page,
      limit,
    };
  }

  async getTask(id: string, userId: string) {
    const task = await this.taskModel
      .findById(id)
      .select(taskTemplateRubricProjection)
      .lean<TaskReadRow>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    const isOwner = task.createdBy.toString() === userId;
    if (!isOwner && task.visibility !== TASK_VISIBILITY_SHARED) {
      throw new NotFoundException('Task not found');
    }
    const publisher = await this.getPublisherSummaryById(task.createdBy);
    return this.toTaskReadResponse(task, publisher);
  }

  async createSubmissionForClassroomTask(
    taskId: string,
    classroomTaskId: string,
    dto: CreateSubmissionDto,
    userId: string,
  ) {
    return this.createSubmissionInternal(taskId, dto, userId, classroomTaskId);
  }

  async requestAiFeedback(
    submissionId: string,
    user: SubmissionViewer,
    dto: RequestAiFeedbackDto,
  ) {
    const { submission, existingJob } = await runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      async (snapshot) => {
        const candidate = await snapshot
          .model(this.submissionModel)
          .findById(submissionId)
          .session(snapshot.session)
          .setOptions(snapshot.readOptions())
          .lean<SubmissionWithMeta>()
          .exec();
        if (!candidate) throw new NotFoundException('Submission not found');
        const classroomTask = await this.ensureCanRequestAiFeedback(
          candidate,
          user,
          { mode: 'write', snapshot },
        );
        requireProjectedClassroomTaskSnapshot(classroomTask.taskSnapshot);
        this.assertSubmissionReviewAdmission(candidate, dto.expectedRevision);
        const existingJob =
          await this.aiFeedbackJobService.findJobBySubmissionId(
            candidate._id,
            snapshot,
          );
        return { submission: candidate, existingJob };
      },
    );
    const pinned = await this.acceptSubmissionReview(
      submission,
      dto.expectedRevision,
    );
    const ensured =
      existingJob ??
      (await this.aiFeedbackJobService.ensureJobForSubmission(pinned));

    if (dto.reason) {
      this.logger.debug(
        `Manual AI feedback request accepted: submissionId=${submission._id.toString()}, userId=${user.id}, reason=${dto.reason}`,
      );
    }

    return {
      submissionId: submission._id.toString(),
      jobId: ensured.jobId,
      status: ensured.status,
      aiFeedbackStatus: this.toAiFeedbackStatus(ensured.status),
    };
  }

  async updateSubmission(
    submissionId: string,
    dto: UpdateSubmissionDto,
    user: SubmissionViewer,
  ): Promise<SubmissionDetailResponseDto> {
    const { submission, taskTitle, lastEditedAt, lastEditIsLate } =
      await runClassroomReadSnapshot(
        this.classroomTaskTransactionConnection,
        (snapshot) =>
          this.admitSubmissionEdit(
            submissionId,
            dto.expectedRevision,
            user,
            snapshot,
          ),
        retrySubmissionAdmission,
      );
    try {
      const receipt = await runClassroomTaskTransaction(
        this.classroomTaskTransactionConnection,
        async (transaction) => {
          const updated = await transaction
            .model(this.submissionModel)
            .findOneAndUpdate(
              {
                _id: submission._id,
                $and: [
                  this.submissionRevisionFilter(dto.expectedRevision),
                  { reviewStartedAt: { $exists: false } },
                ],
                status: SubmissionStatus.Submitted,
              },
              {
                $set: {
                  content: {
                    language: dto.content.language,
                    codeText: dto.content.codeText,
                    submissionNote: dto.content.submissionNote ?? '',
                  },
                  lastEditedAt,
                  lastEditIsLate,
                },
                $inc: { contentRevision: 1 },
              },
              {
                session: transaction.session,
                maxTimeMS: transaction.remainingMs(),
                returnDocument: 'after',
              },
            )
            .lean<SubmissionWithMeta>()
            .exec();
          return updated
            ? this.readSubmissionSaveReceipt(
                user,
                updated,
                taskTitle,
                transaction,
              )
            : null;
        },
        { snapshot: true, retryTransient: false },
      );
      if (receipt) return receipt;
    } catch (error) {
      if (
        !(error instanceof mongo.MongoServerError) ||
        error.code !== 112 ||
        !error.hasErrorLabel(mongo.MongoErrorLabel.TransientTransactionError)
      ) {
        throw error;
      }
      // A concurrent write can abort the transaction before the CAS returns.
    }
    return this.throwCurrentSubmissionConflict(submission._id);
  }

  private async admitSubmissionEdit(
    submissionId: string,
    expectedRevision: number,
    user: SubmissionViewer,
    snapshot: ClassroomReadSnapshot,
  ) {
    const beforeSnapshot = new Date();
    const submission = await snapshot
      .model(this.submissionModel)
      .findById(submissionId)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<SubmissionWithMeta>()
      .exec();
    if (!submission) throw new NotFoundException('Submission not found');
    if (
      !hasAnyRole(user.roles, STUDENT_ROLES) ||
      submission.studentId.toString() !== user.id
    ) {
      throw new ForbiddenException(
        'Only the student who submitted may edit this submission',
      );
    }
    this.assertExpectedRevision(expectedRevision);
    const context = await this.loadSubmissionAuthContext(
      submission,
      snapshot,
      undefined,
      classroomTaskRubricProjection,
    );
    const hasActiveEnrollment = await this.hasActiveSubmissionEnrollment(
      context.classroomTask,
      submission.studentId,
      snapshot,
    );
    const hasFeedback = await this.hasSubmissionFeedback(
      submission._id,
      snapshot,
    );
    const job = await this.aiFeedbackJobService.getReviewJob(
      submission._id,
      snapshot,
    );
    const lastEditedAt = new Date();
    const editing = await this.getSubmissionEditing(
      submission,
      user,
      'write',
      context.classroomTask,
      Boolean(job),
      {
        ...context,
        hasActiveEnrollment,
        hasFeedback,
        referenceTime: lastEditedAt,
        beforeSnapshot,
      },
    );
    if (!editing.canEdit) {
      if (editing.reason === 'REVIEW_STARTED')
        this.throwSubmissionConflict('SUBMISSION_REVIEW_STARTED');
      if (editing.reason === 'INVALID_STATE')
        this.throwSubmissionConflict('SUBMISSION_INVALID_STATE');
      throw new ForbiddenException({
        statusCode: 403,
        code: 'SUBMISSION_EDIT_NOT_ALLOWED',
        reason: editing.reason,
        message: editing.message,
      });
    }
    if (this.requireSubmissionRevision(submission) !== expectedRevision)
      this.throwSubmissionConflict('SUBMISSION_REVISION_CONFLICT');
    const { title: taskTitle } = requireProjectedClassroomTaskSnapshot(
      context.classroomTask.taskSnapshot,
    );
    const dueAt = readClassroomTaskDueAt(context.classroomTask.dueAt);
    return {
      submission,
      taskTitle,
      lastEditedAt,
      lastEditIsLate: dueAt !== undefined && lastEditedAt > dueAt,
    };
  }

  async listMySubmissions(taskId: string, userId: string) {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      async (snapshot) => {
        const task = await snapshot
          .model(this.taskModel)
          .findById(taskId)
          .select('_id')
          .session(snapshot.session)
          .setOptions(snapshot.readOptions())
          .lean<WithId>()
          .exec();
        if (!task) throw new NotFoundException('Task not found');
        const submissions = await snapshot
          .model(this.submissionModel)
          .find({
            taskId: new Types.ObjectId(taskId),
            studentId: new Types.ObjectId(userId),
            $expr: { $eq: [{ $type: '$classroomTaskId' }, 'objectId'] },
          })
          .select(submissionResponseProjection)
          .sort({ attemptNo: 1 })
          .session(snapshot.session)
          .setOptions(snapshot.readOptions())
          .lean<SubmissionReadRow[]>()
          .exec();
        return this.projectSubmissionList(submissions, snapshot);
      },
    );
  }

  async listTaskSubmissions(
    taskId: string,
    userId: string,
    page = 1,
    limit = 20,
  ) {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) =>
        this.readTaskSubmissions(taskId, userId, page, limit, snapshot),
    );
  }

  private async readTaskSubmissions(
    taskId: string,
    userId: string,
    page: number,
    limit: number,
    snapshot: ClassroomReadSnapshot,
  ) {
    const task = await snapshot
      .model(this.taskModel)
      .findById(taskId)
      .select('createdBy')
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<Pick<Task, 'createdBy'>>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    if (task.createdBy.toString() !== userId) {
      throw new ForbiddenException('Not allowed to view submissions');
    }

    const safeLimit = Math.min(limit, 100);
    const filter = await teacherSubmissionScope(
      taskId,
      userId,
      this.classroomModel,
      this.classroomTaskModel,
      snapshot,
    );
    const submissions = snapshot.model(this.submissionModel);
    const items = await submissions
      .find(filter)
      .select(submissionResponseProjection)
      .sort({ createdAt: -1 })
      .skip((page - 1) * safeLimit)
      .limit(safeLimit)
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<SubmissionReadRow[]>()
      .exec();
    const [count] = await submissions
      .aggregate<{ total: number }>([{ $match: filter }, { $count: 'total' }])
      .session(snapshot.session)
      .option(snapshot.readOptions())
      .exec();

    return {
      items: await this.projectSubmissionList(items, snapshot),
      total: count?.total ?? 0,
      page,
      limit: safeLimit,
    };
  }

  private async projectSubmissionList(
    submissions: SubmissionReadRow[],
    snapshot: ClassroomReadSnapshot,
  ) {
    const statusMap =
      await this.aiFeedbackJobService.getStatusMapBySubmissionIds(
        submissions.map((submission) => submission._id),
        undefined,
        snapshot,
      );
    return submissions.map((submission) =>
      this.toSubmissionResponse(
        submission,
        submission,
        statusMap.get(submission._id.toString()) ??
          AiFeedbackStatus.NotRequested,
      ),
    );
  }

  async createFeedback(
    submissionId: string,
    dto: CreateFeedbackDto,
    userId: string,
  ) {
    const submission = await this.submissionModel
      .findById(submissionId)
      .lean<SubmissionWithMeta>()
      .exec();
    if (!submission) {
      throw new NotFoundException('Submission not found');
    }
    const { classroom } = await this.loadSubmissionAuthContext(submission);
    this.ensureTeacherCanManageSubmission(
      classroom,
      userId,
      'Not allowed to add feedback',
    );

    if (dto.source !== FeedbackSource.Teacher) {
      throw new BadRequestException('Only TEACHER feedback can be created');
    }
    if (typeof dto.message !== 'string' || dto.message.length === 0) {
      throw new BadRequestException('message should not be empty');
    }
    const normalizedTags = this.normalizeTeacherFeedbackTags(dto.tags);
    const payload = {
      submissionId: new Types.ObjectId(submissionId),
      source: FeedbackSource.Teacher,
      type: dto.type,
      severity: dto.severity,
      message: dto.message,
      suggestion: dto.suggestion ?? undefined,
      scoreHint: dto.scoreHint ?? undefined,
      createdBy: new Types.ObjectId(userId),
      tags: normalizedTags,
    };
    let insertError: unknown;
    try {
      return await runClassroomTaskTransaction(
        this.classroomTaskTransactionConnection,
        async (transaction) => {
          insertError = undefined;
          await this.acceptSubmissionReview(
            submission,
            dto.expectedRevision,
            transaction,
          );
          transaction.remainingMs();
          const feedback = await transaction
            .model(this.feedbackModel)
            .create([payload], { session: transaction.session })
            .catch((error: unknown) => {
              insertError = error;
              throw error;
            });
          const created: FeedbackWithMeta = feedback[0];
          return this.toFeedbackWriteResponse(
            created,
            requirePersistedDate(created.createdAt, 'Feedback.createdAt'),
          );
        },
        { snapshot: true, distinguishUnconfirmedCommit: true },
      );
    } catch (error) {
      // The transaction has aborted if it rethrows the original insert error.
      // Other transaction outcomes must not start another write.
      if (error !== insertError) throw error;
      if (!this.isFeedbackUniqueKeyViolation(error)) {
        await this.acceptSubmissionReview(submission, dto.expectedRevision);
        throw error;
      }
      const receipt = await runClassroomTaskTransaction(
        this.classroomTaskTransactionConnection,
        async (transaction) => {
          const existing = await transaction
            .model(this.feedbackModel)
            .findOne({
              submissionId: payload.submissionId,
              source: payload.source,
              type: payload.type,
              severity: payload.severity,
              message: payload.message,
            })
            .session(transaction.session)
            .setOptions(transaction.readOptions())
            .lean<FeedbackWithMeta>()
            .exec();
          await this.acceptSubmissionReview(
            submission,
            dto.expectedRevision,
            transaction,
          );
          if (
            !existing ||
            !this.readTeacherFeedbackAuthor(existing).equals(userId) ||
            (existing.suggestion ?? null) !== (payload.suggestion ?? null) ||
            (existing.scoreHint ?? null) !== (payload.scoreHint ?? null) ||
            JSON.stringify([...(existing.tags ?? [])].sort()) !==
              JSON.stringify([...payload.tags].sort())
          )
            return null;
          return this.toFeedbackWriteResponse(
            existing,
            requirePersistedDate(existing.createdAt, 'Feedback.createdAt'),
          );
        },
        { snapshot: true },
      );
      if (!receipt) {
        throw new ConflictException({
          statusCode: 409,
          code: 'FEEDBACK_PAYLOAD_CONFLICT',
          message: '已有反馈与本次内容不同，请核对反馈列表后再继续。',
        });
      }
      return receipt;
    }
  }

  async updateFeedback(
    submissionId: string,
    feedbackId: string,
    dto: UpdateFeedbackDto,
    userId: string,
  ) {
    if (!this.hasFeedbackUpdateFields(dto)) {
      throw new BadRequestException('At least one feedback field is required');
    }
    if (dto.message !== undefined && dto.message.length === 0) {
      throw new BadRequestException('message should not be empty');
    }

    const submission = await this.submissionModel
      .findById(submissionId)
      .lean<SubmissionWithMeta>()
      .exec();
    if (!submission) {
      throw new NotFoundException('Submission not found');
    }

    const feedback = await this.feedbackModel
      .findById(feedbackId)
      .lean<FeedbackWithMeta>()
      .exec();
    if (!feedback) {
      throw new NotFoundException('Feedback not found');
    }
    if (feedback.submissionId.toString() !== submissionId) {
      throw new NotFoundException('Feedback not found');
    }

    const { classroom } = await this.loadSubmissionAuthContext(submission);
    this.ensureTeacherCanManageSubmission(
      classroom,
      userId,
      'Not allowed to update feedback',
    );

    if (feedback.source !== FeedbackSource.Teacher) {
      throw new ForbiddenException('Only teacher feedback can be updated');
    }
    const authorId = this.readTeacherFeedbackAuthor(feedback);
    if (!authorId.equals(userId)) {
      throw new ForbiddenException('Not allowed to update feedback');
    }
    requirePersistedDate(feedback.createdAt, 'Feedback.createdAt');

    const expectedText: NonNullable<UpdateFeedbackDto['expected']> = {};
    const fields: Partial<Feedback> = {};
    if (dto.type !== undefined) {
      fields.type = dto.type;
    }
    if (dto.severity !== undefined) {
      fields.severity = dto.severity;
    }
    if (dto.message !== undefined) {
      fields.message = dto.message;
      if (dto.expected?.message !== undefined) {
        expectedText.message = dto.expected.message;
      }
    }
    if (dto.suggestion !== undefined) {
      fields.suggestion = dto.suggestion;
      if (dto.expected?.suggestion !== undefined) {
        expectedText.suggestion = dto.expected.suggestion;
      }
    }
    if (dto.tags !== undefined) {
      fields.tags = this.normalizeTeacherFeedbackTags(dto.tags);
    }
    if (dto.scoreHint !== undefined) {
      fields.scoreHint = dto.scoreHint;
    }
    let updated: (FeedbackWithMeta & { createdAt: Date }) | null;
    try {
      updated = await this.feedbackModel
        .findOneAndUpdate(
          {
            _id: feedback._id,
            submissionId: feedback.submissionId,
            source: FeedbackSource.Teacher,
            createdBy: { $eq: authorId, $not: { $type: 'array' } },
            ...expectedText,
          },
          { $set: fields },
          { returnDocument: 'after', runValidators: true },
        )
        .lean<FeedbackWithMeta & { createdAt: Date }>()
        .exec();
    } catch (error) {
      if (this.isFeedbackUniqueKeyViolation(error)) {
        throw new ConflictException(
          '该作品已有相同类型、严重程度和正文的教师反馈，请核对后修改本条反馈。',
        );
      }
      throw error;
    }

    if (!updated) {
      const current = await this.feedbackModel
        .findById(feedbackId)
        .read('primary')
        .lean<FeedbackWithMeta>()
        .exec();
      if (!current || current.submissionId.toString() !== submissionId) {
        throw new NotFoundException('Feedback not found');
      }
      if (current.source !== FeedbackSource.Teacher) {
        throw new ForbiddenException('Only teacher feedback can be updated');
      }
      if (!this.readTeacherFeedbackAuthor(current).equals(userId)) {
        throw new ForbiddenException('Not allowed to update feedback');
      }
      if (
        expectedText.message !== undefined ||
        expectedText.suggestion !== undefined
      ) {
        throw new ConflictException({
          code: 'TEACHER_FEEDBACK_TEXT_CONFLICT',
          message: '这条教师反馈的正文或建议已被修改，请核对最新内容后再保存。',
        });
      }
      throw new ForbiddenException('Not allowed to update feedback');
    }
    return this.toFeedbackWriteResponse(updated, updated.createdAt);
  }

  async listFeedback(submissionId: string, user: SubmissionViewer) {
    const submission = await this.submissionModel
      .findById(submissionId)
      .lean<SubmissionWithMeta>()
      .exec();
    if (!submission) {
      throw new NotFoundException('Submission not found');
    }
    const isOwner = submission.studentId.toString() === user.id;
    if (!isOwner && !hasAnyRole(user.roles, TEACHER_ROLES)) {
      throw new ForbiddenException('Not allowed to view feedback');
    }
    const { classroom } = await this.loadSubmissionAuthContext(submission);
    if (!isOwner) {
      this.ensureTeacherCanManageSubmission(
        classroom,
        user.id,
        'Not allowed to view feedback',
      );
    }

    return this.readSubmissionFeedback(submission._id);
  }

  private async readSubmissionFeedback(
    submissionId: Types.ObjectId,
    snapshot?: ClassroomReadSnapshot,
  ): Promise<FeedbackResponseDto[]> {
    const query = (snapshot?.model(this.feedbackModel) ?? this.feedbackModel)
      .find({ submissionId })
      .sort({ createdAt: 1 })
      .lean<FeedbackReadRow[]>();
    if (snapshot) {
      query.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const feedback = await query.exec();
    return feedback.map((item) => this.toFeedbackResponse(item));
  }

  async getSubmissionDetail(
    submissionId: string,
    user: SubmissionViewer,
  ): Promise<SubmissionDetailResponseDto> {
    return (await this.readSubmissionSnapshot(submissionId, user, false))
      .detail;
  }

  async getSubmissionWithFeedback(
    submissionId: string,
    user: SubmissionViewer,
  ): Promise<SubmissionWithFeedbackResponseDto> {
    return this.readSubmissionSnapshot(submissionId, user, true);
  }

  private async hasSubmissionFeedback(
    submissionId: Types.ObjectId,
    snapshot: ClassroomReadSnapshot,
  ) {
    const row = await snapshot
      .model(this.feedbackModel)
      .exists({ submissionId })
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .exec();
    return Boolean(row);
  }

  private async readSubmissionSnapshot(
    submissionId: string,
    user: SubmissionViewer,
    includeFeedback: boolean,
  ): Promise<SubmissionWithFeedbackResponseDto> {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      async (snapshot) => {
        const { submission, context, student, isStudentOwner } =
          await this.readAuthorizedSubmissionDetail(
            submissionId,
            user,
            snapshot,
          );
        const taskTitle = requireClassroomTaskSnapshotTitle(
          context.classroomTask.taskSnapshot,
        );
        const job = await this.aiFeedbackJobService.getReviewJob(
          submission._id,
          snapshot,
        );
        const feedback = includeFeedback
          ? await this.readSubmissionFeedback(submission._id, snapshot)
          : [];
        const facts = {
          ...context,
          hasActiveEnrollment:
            isStudentOwner &&
            (await this.hasActiveSubmissionEnrollment(
              context.classroomTask,
              submission.studentId,
              snapshot,
            )),
          hasFeedback: includeFeedback
            ? feedback.length > 0
            : await this.hasSubmissionFeedback(submission._id, snapshot),
          referenceTime: snapshot.referenceTime,
        };
        const reason = await this.aiRequestBlockReason(
          submission,
          user,
          facts,
          'read',
        );
        const editing = await this.getSubmissionEditing(
          submission,
          user,
          'read',
          context.classroomTask,
          Boolean(job),
          facts,
        );
        return {
          detail: this.buildSubmissionDetail(
            submission,
            taskTitle,
            student,
            job,
            reason,
            editing,
          ),
          feedback,
        };
      },
    );
  }

  private async readAuthorizedSubmissionDetail(
    submissionId: string,
    user: SubmissionViewer,
    snapshot?: ClassroomReadSnapshot,
  ) {
    const submissionQuery = (
      snapshot?.model(this.submissionModel) ?? this.submissionModel
    )
      .findById(submissionId)
      .lean<SubmissionWithMeta>();
    if (snapshot) {
      submissionQuery
        .select(submissionResponseProjection)
        .session(snapshot.session)
        .setOptions(snapshot.readOptions());
    }
    const submission = await submissionQuery.exec();
    if (!submission) {
      throw new NotFoundException('Submission not found');
    }
    return this.readAuthorizedSubmissionFacts(submission, user, snapshot);
  }

  private async readAuthorizedSubmissionFacts(
    submission: SubmissionWithMeta,
    user: SubmissionViewer,
    snapshot?: ClassroomReadSnapshot,
    receiptBudget?: SubmissionReceiptReadBudget,
  ) {
    const isStudentOwner =
      hasAnyRole(user.roles, STUDENT_ROLES) &&
      submission.studentId.toString() === user.id;
    if (!isStudentOwner && !hasAnyRole(user.roles, TEACHER_ROLES)) {
      throw new ForbiddenException('Not allowed to view submission detail');
    }
    const context = await this.loadSubmissionAuthContext(
      submission,
      snapshot,
      receiptBudget,
      receiptBudget
        ? classroomTaskDeadlineProjection
        : classroomTaskTitleProjection,
    );
    if (!isStudentOwner) {
      this.ensureTeacherCanManageSubmission(
        context.classroom,
        user.id,
        'Not allowed to view submission detail',
      );
    }
    const studentQuery = (snapshot?.model(this.userModel) ?? this.userModel)
      .findById(submission.studentId)
      .select('_id name')
      .lean<SubmissionDetailStudentLean>();
    if (snapshot) {
      studentQuery.session(snapshot.session).setOptions(snapshot.readOptions());
    }
    const student = await this.execSubmissionRead(studentQuery, receiptBudget);
    return { submission, context, student, isStudentOwner };
  }

  private async readSubmissionSaveReceipt(
    user: SubmissionViewer,
    savedSubmission: SubmissionWithMeta,
    taskTitle: string,
    receiptBudget: SubmissionReceiptReadBudget,
  ): Promise<SubmissionDetailResponseDto> {
    // The tentative write holds the submission until commit. Read the other
    // documents outside its snapshot to see settings committed since admission.
    const { context, student } = await this.readAuthorizedSubmissionFacts(
      savedSubmission,
      user,
      undefined,
      receiptBudget,
    );
    this.requireSubmissionReceiptFields(savedSubmission);
    const job = await this.aiFeedbackJobService.getReviewJob(
      savedSubmission._id,
      undefined,
      receiptBudget,
    );
    const hasActiveEnrollment = await this.hasActiveSubmissionEnrollment(
      context.classroomTask,
      savedSubmission.studentId,
      undefined,
      receiptBudget,
    );
    const feedback = await this.execSubmissionRead(
      this.feedbackModel.exists({ submissionId: savedSubmission._id }),
      receiptBudget,
    );
    const facts = {
      ...context,
      hasActiveEnrollment,
      hasFeedback: Boolean(feedback),
    };
    const reason = await this.aiRequestBlockReason(
      savedSubmission,
      user,
      facts,
      'write',
    );
    const editing = await this.getSubmissionEditing(
      savedSubmission,
      user,
      'write',
      context.classroomTask,
      Boolean(job),
      facts,
    );
    return this.buildSubmissionDetail(
      savedSubmission,
      taskTitle,
      student,
      job,
      reason,
      editing,
    );
  }

  private buildSubmissionDetail(
    submission: SubmissionWithMeta,
    taskTitle: string,
    student: SubmissionDetailStudentLean | null,
    job: AiReviewJob | null,
    reason: string | null,
    editing: SubmissionEditing,
  ): SubmissionDetailResponseDto {
    const worker = this.configService.get<boolean | string>(
      'AI_FEEDBACK_WORKER_ENABLED',
    );
    const review = buildAiReviewSummary(
      job,
      reason,
      worker === true || worker === 'true',
    );
    return this.toSubmissionDetailResponse(
      submission,
      taskTitle,
      student,
      job ? this.toAiFeedbackStatus(job.status) : AiFeedbackStatus.NotRequested,
      review,
      editing,
    );
  }

  async getStats(taskId: string, userId: string) {
    return runClassroomReadSnapshot(
      this.classroomTaskTransactionConnection,
      (snapshot) => this.readStats(taskId, userId, snapshot),
    );
  }

  private async readStats(
    taskId: string,
    userId: string,
    snapshot: ClassroomReadSnapshot,
  ) {
    const task = await snapshot
      .model(this.taskModel)
      .findById(taskId)
      .select('createdBy')
      .session(snapshot.session)
      .setOptions(snapshot.readOptions())
      .lean<Pick<Task, 'createdBy'>>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    if (task.createdBy.toString() !== userId) {
      throw new ForbiddenException('Not allowed to view stats');
    }

    const filter = await teacherSubmissionScope(
      taskId,
      userId,
      this.classroomModel,
      this.classroomTaskModel,
      snapshot,
    );
    const counts = await aggregateScopedSubmissionCounts(
      this.submissionModel,
      filter,
      snapshot,
    );
    const tagStats = await snapshot
      .model(this.submissionModel)
      .aggregate<TagStat>([
        { $match: filter },
        { $project: { _id: 1 } },
        {
          $lookup: {
            from: this.feedbackModel.collection.name,
            localField: '_id',
            foreignField: 'submissionId',
            pipeline: [{ $project: { _id: 0, tags: 1 } }],
            as: 'feedback',
          },
        },
        { $unwind: '$feedback' },
        { $unwind: '$feedback.tags' },
        { $group: { _id: '$feedback.tags', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: LearningTasksService.TOP_TAGS_LIMIT },
      ])
      .option({ session: snapshot.session, ...snapshot.readOptions() })
      .exec();

    return {
      ...counts,
      topTags: tagStats.map((tag) => tag._id),
    };
  }

  private toTaskReadResponse(
    task: TaskReadRow,
    publisher?: PublisherSummary | null,
  ): TaskResponseDto {
    return this.toTaskResponse(
      {
        ...restoreProjectedRubric(task),
        aiContextRefs: readTaskAiContextRefs(task.aiContextRefs),
      },
      publisher,
    );
  }

  private toTaskResponse(
    task: TaskResponseRow,
    publisher?: PublisherSummary | null,
  ): TaskResponseDto {
    return {
      id: task._id.toString(),
      title: task.title,
      description: task.description,
      knowledgeModule: task.knowledgeModule,
      courseLabel: task.courseLabel,
      visibility: task.visibility,
      difficulty: task.difficulty,
      rubric: task.rubric,
      aiContextRefs: task.aiContextRefs?.map((ref) => ({
        archivePath: ref.archivePath,
        entryPaths: [...ref.entryPaths],
      })),
      status: task.status,
      createdBy: task.createdBy.toString(),
      publisher: publisher ?? this.toPublisherSummary(task.createdBy, null),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      publishedAt: task.publishedAt,
    };
  }

  private toTaskWriteResponse(task: TaskWriteRow): TaskResponseDto {
    return this.toTaskResponse({
      ...task,
      courseLabel: requireTaskCourseLabel(task.courseLabel),
      visibility: readTaskVisibility(task.visibility),
      updatedAt: requirePersistedDate(task.updatedAt, 'Task.updatedAt'),
      aiContextRefs: requireTaskAiContextRefs(task.aiContextRefs),
    });
  }

  private async getPublisherSummaryById(
    userId: Types.ObjectId | string | null | undefined,
  ) {
    const publisherMap = await this.getPublisherSummaryMap([userId]);
    return this.getPublisherSummaryFromMap(userId, publisherMap);
  }

  private async getPublisherSummaryMap(
    userIds: Array<Types.ObjectId | string | null | undefined>,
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

    const users = await this.userModel
      .find({ _id: { $in: idStrings.map((id) => new Types.ObjectId(id)) } })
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

  private resolveTaskTemplateScope(scope: unknown): TaskTemplateScope {
    if (scope === TASK_TEMPLATE_SCOPE_SHARED) {
      return TASK_TEMPLATE_SCOPE_SHARED;
    }
    if (scope === TASK_TEMPLATE_SCOPE_ALL) {
      return TASK_TEMPLATE_SCOPE_ALL;
    }
    return TASK_TEMPLATE_SCOPE_DEFAULT;
  }

  private toSubmissionResponse(
    submission: SubmissionWithMeta,
    { createdAt, updatedAt }: Required<WithTimestamps>,
    aiFeedbackStatus: AiFeedbackStatus = AiFeedbackStatus.NotRequested,
    editing: SubmissionEditing = {
      canEdit: false,
      reason: 'UNAVAILABLE',
      message: '请打开提交详情核对当前修改资格。',
    },
  ): SubmissionResponseDto {
    return {
      id: submission._id.toString(),
      taskId: submission.taskId.toString(),
      classroomTaskId:
        this.requireSubmissionClassroomTaskId(submission).toString(),
      studentId: submission.studentId.toString(),
      attemptNo: submission.attemptNo,
      ...this.submissionVersionFields(submission),
      editing,
      content: {
        codeText: submission.content.codeText,
        language: submission.content.language,
        submissionNote: submission.content.submissionNote ?? '',
      },
      meta: submission.meta
        ? { aiUsageDeclaration: submission.meta.aiUsageDeclaration }
        : undefined,
      status: submission.status,
      aiFeedbackStatus,
      submittedAt: submission.submittedAt,
      isLate: submission.isLate,
      lateBySeconds: submission.lateBySeconds,
      createdAt,
      updatedAt,
    };
  }

  private toSubmissionDetailResponse(
    submission: SubmissionWithMeta,
    taskTitle: string,
    student: SubmissionDetailStudentLean | null,
    aiFeedbackStatus: AiFeedbackStatus,
    aiReview: AiReviewSummary,
    editing: SubmissionEditing,
  ): SubmissionDetailResponseDto {
    const { language } = submission.content;
    return {
      id: submission._id.toString(),
      taskId: submission.taskId.toString(),
      classroomTaskId:
        this.requireSubmissionClassroomTaskId(submission).toString(),
      studentId: submission.studentId.toString(),
      studentName: student?.name ?? null,
      taskTitle,
      meta: submission.meta
        ? { aiUsageDeclaration: submission.meta.aiUsageDeclaration }
        : undefined,
      language,
      content: {
        language,
        codeText: submission.content.codeText,
        submissionNote: submission.content.submissionNote ?? '',
      },
      submittedAt: submission.submittedAt,
      isLate: submission.isLate,
      lateBySeconds: submission.lateBySeconds,
      attemptNo: submission.attemptNo,
      ...this.submissionVersionFields(submission),
      editing,
      aiFeedbackStatus,
      aiReview,
    };
  }

  private async createSubmissionInternal(
    taskId: string,
    dto: CreateSubmissionDto,
    userId: string,
    classroomTaskId: string,
  ) {
    const task = await this.taskModel
      .findById(taskId)
      .select('_id')
      .lean<WithId>()
      .exec();
    if (!task) {
      throw new NotFoundException('Task not found');
    }

    const taskObjectId = new Types.ObjectId(taskId);
    const studentObjectId = new Types.ObjectId(userId);
    if (
      typeof classroomTaskId !== 'string' ||
      !Types.ObjectId.isValid(classroomTaskId)
    ) {
      throw new ConflictException('Submission has no valid classroom task');
    }
    const classroomTaskObjectId = new Types.ObjectId(classroomTaskId);
    const cooldownMs = this.getSubmissionCooldownMs();
    const attemptScope: SubmissionAttemptScope = {
      classroomTaskId: classroomTaskObjectId,
      studentId: studentObjectId,
    };

    for (
      let round = 0;
      round < LearningTasksService.MAX_SUBMISSION_INSERT_ATTEMPTS;
      round += 1
    ) {
      let receipt: SubmissionResponseDto;
      try {
        receipt = await runClassroomTaskTransaction(
          this.classroomTaskTransactionConnection,
          async (transaction) => {
            const { session } = transaction;
            const submissionModel = transaction.model(this.submissionModel);
            const beforeSnapshot = new Date();
            const classroomTask = await this.loadClassroomTaskForSubmission(
              classroomTaskObjectId,
              taskObjectId,
              studentObjectId,
              transaction,
            );
            const highestAttempt = await submissionModel
              .findOne(attemptScope)
              .session(session)
              .read('primary')
              .sort({ attemptNo: -1 })
              .select('attemptNo')
              .lean<{ attemptNo?: unknown }>()
              .setOptions(transaction.readOptions())
              .exec();
            const timing = await this.getSubmissionTiming(
              attemptScope,
              classroomTask,
              cooldownMs,
              transaction,
              beforeSnapshot,
            );
            const attemptNo = highestAttempt
              ? requireSubmissionAttemptNo(
                  requireSubmissionAttemptNo(highestAttempt.attemptNo) + 1,
                )
              : 1;
            transaction.remainingMs();
            const [submission] = await submissionModel
              .create(
                [
                  {
                    taskId: taskObjectId,
                    ...attemptScope,
                    attemptNo,
                    contentRevision: 0,
                    ...timing,
                    content: dto.content,
                    meta: dto.meta,
                    status: SubmissionStatus.Submitted,
                  },
                ],
                { session },
              )
              .catch((error: unknown) => {
                if (this.isSubmissionAttemptCollision(error)) {
                  throw new SubmissionAttemptCollision(error);
                }
                throw error;
              });
            const editing = await this.getSubmissionEditing(
              submission,
              { id: userId, roles: [...STUDENT_ROLES] },
              'write',
              classroomTask,
              false,
              undefined,
              transaction,
            );
            const stored: SubmissionWithMeta = submission;
            this.requireSubmissionReceiptFields(stored);
            return this.toSubmissionResponse(
              stored,
              {
                createdAt: requirePersistedDate(
                  stored.createdAt,
                  'Submission.createdAt',
                ),
                updatedAt: requirePersistedDate(
                  stored.updatedAt,
                  'Submission.updatedAt',
                ),
              },
              AiFeedbackStatus.NotRequested,
              editing,
            );
          },
          { snapshot: true, retrySnapshotOn: retrySubmissionAdmission },
        );
      } catch (error) {
        if (!(error instanceof SubmissionAttemptCollision)) throw error;
        continue;
      }

      return receipt;
    }

    const classroomTask = await this.loadClassroomTaskForSubmission(
      classroomTaskObjectId,
      taskObjectId,
      studentObjectId,
    );
    await this.getSubmissionTiming(attemptScope, classroomTask, cooldownMs);
    throw new ConflictException('提交编号分配冲突，请刷新提交记录后重试。');
  }

  private async loadClassroomTaskForSubmission(
    classroomTaskId: Types.ObjectId,
    taskId: Types.ObjectId,
    studentId: Types.ObjectId,
    transaction?: ClassroomTaskTransaction,
  ): Promise<ClassroomTaskDeadlineConfig> {
    // Hold a write on the same document that the teacher deletes until the
    // submission commits. The version key also works on documents lacking it.
    const query = transaction
      ? transaction.model(this.classroomTaskModel).findOneAndUpdate(
          { _id: classroomTaskId },
          { $inc: { __v: 1 } },
          {
            session: transaction.session,
            maxTimeMS: transaction.remainingMs(),
            timestamps: false,
            returnDocument: 'after',
          },
        )
      : this.classroomTaskModel.findById(classroomTaskId);
    const classroomTask = await query
      .select(classroomTaskRubricProjection)
      .lean<ClassroomTaskDeadlineConfig>()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }
    if (classroomTask.taskId.toString() !== taskId.toString()) {
      throw new ConflictException('Classroom task does not match task');
    }
    if (
      !(await this.hasActiveSubmissionEnrollment(
        classroomTask,
        studentId,
        transaction,
      ))
    )
      throw new ForbiddenException('Not allowed to submit classroom tasks');
    await this.ensureStudentParticipationContextIsActive(
      classroomTask,
      transaction,
    );
    requireProjectedClassroomTaskSnapshot(classroomTask.taskSnapshot);
    return classroomTask;
  }

  private isSubmissionAttemptCollision(
    error: unknown,
  ): error is mongo.MongoServerError {
    if (
      !(error instanceof mongo.MongoServerError) ||
      error.code !== 11000 ||
      error.hasErrorLabel('UnknownTransactionCommitResult') ||
      error.writeConcernError !== undefined
    ) {
      return false;
    }
    const pattern: unknown = error.keyPattern;
    return (
      pattern !== null &&
      typeof pattern === 'object' &&
      isDeepStrictEqual(Object.entries(pattern), [
        ['classroomTaskId', 1],
        ['studentId', 1],
        ['attemptNo', 1],
      ])
    );
  }

  private isValidDate(value: unknown): value is Date {
    return value instanceof Date && Number.isFinite(value.getTime());
  }

  private requireSubmissionReceiptFields(submission: SubmissionWithMeta): void {
    this.requireSubmissionRevision(submission);
    requireSubmissionAttemptNo(submission.attemptNo);
    requireSubmissionText(submission.content?.codeText, 'content.codeText');
    requireSubmissionText(submission.content?.language, 'content.language');
    requireSubmissionFirstFacts(submission);
  }

  private requireSubmissionRevision(submission: SubmissionRevision): number {
    return requirePersistedField(
      'Submission.contentRevision',
      submission.contentRevision,
      isSubmissionContentRevision,
    );
  }

  private hasValidSubmissionReviewState(
    submission: SubmissionReviewState,
  ): boolean {
    if (
      submission.reviewStartedAt !== undefined &&
      !this.isValidDate(submission.reviewStartedAt)
    )
      return false;
    return (
      submission.status === SubmissionStatus.Submitted ||
      submission.status === SubmissionStatus.Evaluated
    );
  }

  private hasValidSubmissionEditState(
    submission: SubmissionEditState,
  ): boolean {
    return (
      this.hasValidSubmissionReviewState(submission) &&
      (submission.lastEditedAt === undefined
        ? submission.lastEditIsLate === undefined
        : this.isValidDate(submission.lastEditedAt) &&
          typeof submission.lastEditIsLate === 'boolean')
    );
  }

  private submissionVersionFields(submission: SubmissionWithMeta) {
    return {
      contentRevision: submission.contentRevision,
      lastEditedAt: submission.lastEditedAt ?? null,
      lastEditIsLate:
        typeof submission.lastEditIsLate === 'boolean'
          ? submission.lastEditIsLate
          : null,
      reviewStartedAt: submission.reviewStartedAt ?? null,
    };
  }

  private assertExpectedRevision(expectedRevision: number) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new BadRequestException(
        'expectedRevision must be a non-negative integer',
      );
    }
  }

  private submissionRevisionFilter(
    expectedRevision: number,
  ): QueryFilter<Submission> {
    // Compare the stored value as a whole. Field equality can match array elements.
    return {
      $expr: { $eq: ['$contentRevision', expectedRevision] },
    };
  }

  private throwSubmissionConflict(
    code:
      | 'SUBMISSION_REVISION_CONFLICT'
      | 'SUBMISSION_REVIEW_STARTED'
      | 'SUBMISSION_INVALID_STATE',
  ): never {
    const messages = {
      SUBMISSION_REVISION_CONFLICT:
        '作品内容已变化，请查看最新提交并核对草稿后明确继续。',
      SUBMISSION_REVIEW_STARTED:
        '本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。',
      SUBMISSION_INVALID_STATE:
        '提交的版本或评阅状态无效，当前操作已停止，请联系教师核对。',
    };
    throw new ConflictException({
      statusCode: 409,
      code,
      message: messages[code],
    });
  }

  private async throwCurrentSubmissionConflict(
    submissionId: Types.ObjectId,
  ): Promise<never> {
    const current = await this.submissionModel
      .findById(submissionId)
      .read('primary')
      .select('_id status reviewStartedAt lastEditedAt lastEditIsLate')
      .lean<SubmissionConflictRow>()
      .exec();
    if (current && !this.hasValidSubmissionEditState(current))
      this.throwSubmissionConflict('SUBMISSION_INVALID_STATE');
    if (
      current &&
      (current.reviewStartedAt !== undefined ||
        current.status === SubmissionStatus.Evaluated)
    )
      this.throwSubmissionConflict('SUBMISSION_REVIEW_STARTED');
    this.throwSubmissionConflict('SUBMISSION_REVISION_CONFLICT');
  }

  private assertSubmissionReviewAdmission(
    submission: SubmissionReviewState & SubmissionRevision,
    expectedRevision: number,
  ): void {
    this.assertExpectedRevision(expectedRevision);
    const revision = this.requireSubmissionRevision(submission);
    if (!this.hasValidSubmissionReviewState(submission))
      this.throwSubmissionConflict('SUBMISSION_INVALID_STATE');
    if (revision !== expectedRevision)
      this.throwSubmissionConflict('SUBMISSION_REVISION_CONFLICT');
  }

  private async acceptSubmissionReview(
    submission: SubmissionWithMeta,
    expectedRevision: number,
    transaction?: ClassroomTaskTransaction,
  ): Promise<SubmissionWithMeta> {
    this.assertSubmissionReviewAdmission(submission, expectedRevision);
    // This single-document update competes with content PATCH. Existing valid
    // review dates are preserved so retrying the same revision cannot unlock or
    // replace the original acceptance time.
    const submissions =
      transaction?.model(this.submissionModel) ?? this.submissionModel;
    const pinned = await submissions
      .findOneAndUpdate(
        {
          _id: submission._id,
          $and: [
            this.submissionRevisionFilter(expectedRevision),
            {
              $or: [
                { reviewStartedAt: { $exists: false } },
                { reviewStartedAt: { $type: 'date' } },
              ],
            },
          ],
          status: {
            $in: [SubmissionStatus.Submitted, SubmissionStatus.Evaluated],
          },
        },
        [
          {
            $set: {
              reviewStartedAt: {
                $cond: [
                  { $eq: [{ $type: '$reviewStartedAt' }, 'missing'] },
                  new Date(),
                  '$reviewStartedAt',
                ],
              },
            },
          },
        ],
        {
          returnDocument: 'after',
          updatePipeline: true,
          ...(transaction && {
            session: transaction.session,
            maxTimeMS: transaction.remainingMs(),
          }),
        },
      )
      .lean<SubmissionWithMeta>()
      .exec();
    if (!pinned) {
      // Do not replace the caller's revision with the newly read revision.
      const query = submissions
        .findById(submission._id)
        .select('_id status reviewStartedAt')
        .lean<SubmissionReviewState>();
      if (transaction)
        query
          .session(transaction.session)
          .setOptions(transaction.readOptions());
      const current = await query.exec();
      if (current && !this.hasValidSubmissionReviewState(current))
        this.throwSubmissionConflict('SUBMISSION_INVALID_STATE');
      this.throwSubmissionConflict('SUBMISSION_REVISION_CONFLICT');
    }
    return pinned;
  }

  private async getSubmissionEditing(
    submission: SubmissionWithMeta,
    user: SubmissionViewer,
    mode: SubmissionEligibilityMode,
    knownClassroomTask?: ClassroomTaskDeadlineConfig | null,
    knownHasJob?: boolean,
    facts?: SubmissionSnapshotFacts,
    receiptBudget?: SubmissionReceiptReadBudget,
  ): Promise<SubmissionEditing> {
    const blocked = (reason: string, message: string): SubmissionEditing => ({
      canEdit: false,
      reason,
      message,
    });
    if (
      !this.hasValidSubmissionEditState(submission) ||
      submission.contentRevision === Number.MAX_SAFE_INTEGER
    )
      return blocked(
        'INVALID_STATE',
        '提交的版本或评阅状态无效，暂时不能修改。',
      );
    if (
      submission.reviewStartedAt !== undefined ||
      submission.status === SubmissionStatus.Evaluated
    )
      return blocked('REVIEW_STARTED', '本次提交已进入评阅，不能修改作品。');
    const feedback =
      facts?.hasFeedback ??
      Boolean(
        await this.execSubmissionRead(
          this.feedbackModel.exists({ submissionId: submission._id }),
          receiptBudget,
        ),
      );
    const hasJob =
      knownHasJob ??
      (!facts &&
        Boolean(
          await this.aiFeedbackJobService.getReviewJob(
            submission._id,
            undefined,
            receiptBudget,
          ),
        ));
    if (feedback || hasJob)
      return blocked('REVIEW_STARTED', '本次提交已有评阅记录，不能修改作品。');
    if (
      !hasAnyRole(user.roles, STUDENT_ROLES) ||
      submission.studentId.toString() !== user.id
    )
      return blocked('NOT_OWNER', '仅提交的学生本人可以修改作品。');
    if (!(submission.classroomTaskId instanceof Types.ObjectId))
      return blocked(
        'CLASSROOM_TASK_REQUIRED',
        '本次提交没有有效的课堂任务，不能修改。',
      );
    const classroomTask =
      knownClassroomTask === undefined
        ? await this.execSubmissionRead(
            this.classroomTaskModel
              .findById(submission.classroomTaskId)
              .select(classroomTaskDeadlineProjection)
              .lean<ClassroomTaskDeadlineConfig>(),
            receiptBudget,
          )
        : knownClassroomTask;
    if (!classroomTask)
      return blocked(
        'CLASSROOM_TASK_UNAVAILABLE',
        '关联课堂任务不存在，不能修改。',
      );
    if (classroomTask.taskId.toString() !== submission.taskId.toString())
      return blocked('TASK_MISMATCH', '提交与课堂任务不匹配，不能修改。');
    const member =
      facts?.hasActiveEnrollment ??
      (await this.hasActiveSubmissionEnrollment(
        classroomTask,
        submission.studentId,
        undefined,
        receiptBudget,
      ));
    if (!member)
      return blocked(
        'ENROLLMENT_INACTIVE',
        '当前已不具备该班级的参与资格，不能修改。',
      );
    const classroom =
      facts?.classroom ??
      (await this.execSubmissionRead(
        this.classroomModel
          .findById(classroomTask.classroomId)
          .select('_id status')
          .lean<ParticipationClassroomLean>(),
        receiptBudget,
      ));
    if (!classroom)
      return blocked('CLASSROOM_UNAVAILABLE', '关联班级不存在，不能修改。');
    if (!this.isSubmissionClassroomActive(classroom, mode))
      return blocked('CLASSROOM_ARCHIVED', '班级已归档，不能修改本次提交。');
    if (!this.isSubmissionClassroomTaskActive(classroomTask, mode))
      return blocked(
        'CLASSROOM_TASK_CLOSED',
        '课堂任务已关闭，不能修改本次提交。',
      );
    const dueAt =
      mode === 'read'
        ? classroomTask.dueAt
        : readClassroomTaskDueAt(classroomTask.dueAt);
    const isLate =
      dueAt !== undefined &&
      (facts?.referenceTime?.getTime() ?? Date.now()) > dueAt.getTime();
    // Admission must classify both times against the same snapshot deadline.
    if (
      facts?.beforeSnapshot &&
      dueAt !== undefined &&
      facts.beforeSnapshot > dueAt !== isLate
    ) {
      throw new SubmissionAdmissionTimeBoundary();
    }
    if (
      isLate &&
      readPersistedClassroomTaskSettings(classroomTask)?.allowLate === false
    )
      return blocked(
        'DEADLINE_PASSED',
        '已超过截止时间，当前课堂任务不允许迟交或修改。',
      );
    return { canEdit: true, reason: null, message: null };
  }

  private normalizeTeacherFeedbackTags(tags?: string[]) {
    if (!tags || tags.length === 0) {
      return ['other'];
    }

    const normalized = new Set<string>();
    for (const tag of tags) {
      const cleaned = cleanFeedbackTag(tag);
      if (!cleaned) {
        continue;
      }
      if (!LearningTasksService.FEEDBACK_TAGS.has(cleaned)) {
        throw new BadRequestException(
          LearningTasksService.INVALID_FEEDBACK_TAGS_MESSAGE,
        );
      }
      normalized.add(cleaned);
    }

    return normalized.size > 0 ? Array.from(normalized) : ['other'];
  }

  private getSubmissionCooldownMs() {
    const value = this.configService.get<unknown>(
      'LEARNING_TASK_SUBMISSION_COOLDOWN_MS',
    );
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value < 0) {
        return LearningTasksService.DEFAULT_SUBMISSION_COOLDOWN_MS;
      }
      return Math.floor(value);
    }
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return LearningTasksService.DEFAULT_SUBMISSION_COOLDOWN_MS;
      }
      return Math.floor(parsed);
    }
    return LearningTasksService.DEFAULT_SUBMISSION_COOLDOWN_MS;
  }

  private async getSubmissionTiming(
    attemptScope: SubmissionAttemptScope,
    classroomTask: ClassroomTaskDeadlineConfig,
    cooldownMs: number,
    transaction?: ClassroomTaskTransaction,
    beforeSnapshot?: Date,
  ) {
    const submissionModel = transaction
      ? transaction.model(this.submissionModel)
      : this.submissionModel;
    const latestQuery =
      cooldownMs > 0
        ? submissionModel
            .findOne(attemptScope)
            .session(transaction?.session ?? null)
            .read('primary')
            .sort({ submittedAt: -1, _id: -1 })
            .select('_id submittedAt')
            .lean<SubmissionCooldownSource>()
        : null;
    if (transaction) latestQuery?.setOptions(transaction.readOptions());
    const latestSubmission = await latestQuery?.exec();
    const submittedAt = new Date();
    const dueAt = readClassroomTaskDueAt(classroomTask.dueAt);
    const isLate = dueAt !== undefined && submittedAt > dueAt;
    if (
      beforeSnapshot &&
      dueAt !== undefined &&
      beforeSnapshot > dueAt !== isLate
    ) {
      throw new SubmissionAdmissionTimeBoundary();
    }
    if (
      isLate &&
      readPersistedClassroomTaskSettings(classroomTask)?.allowLate === false
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        code: LearningTasksService.LATE_SUBMISSION_NOT_ALLOWED_CODE,
        message: 'Late submission is not allowed for this classroom task',
      });
    }
    const latestSubmittedAt = latestSubmission
      ? requireSubmissionSubmittedAt(latestSubmission.submittedAt)
      : null;
    const elapsedMs = latestSubmittedAt
      ? submittedAt.getTime() - latestSubmittedAt.getTime()
      : null;
    const coolingDown = elapsedMs !== null && elapsedMs < cooldownMs;
    if (beforeSnapshot) {
      const previouslyCoolingDown =
        latestSubmittedAt != null &&
        beforeSnapshot.getTime() - latestSubmittedAt.getTime() < cooldownMs;
      // An elapsed cooldown from after the snapshot cannot authorize a write
      // using membership and classroom status from before it elapsed.
      if (previouslyCoolingDown !== coolingDown) {
        throw new SubmissionAdmissionTimeBoundary();
      }
    }
    if (coolingDown) {
      this.rejectSubmissionCooldown(cooldownMs, elapsedMs);
    }
    const lateBySeconds =
      dueAt !== undefined && isLate
        ? Math.floor((submittedAt.getTime() - dueAt.getTime()) / 1000)
        : 0;
    return { submittedAt, isLate, lateBySeconds };
  }

  private rejectSubmissionCooldown(
    cooldownMs: number,
    elapsedMs: number,
  ): never {
    const retryAfterMs = cooldownMs - Math.max(0, elapsedMs);
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
    const cooldownSeconds = Math.ceil(cooldownMs / 1000);
    throw new HttpException(
      {
        statusCode: 429,
        code: LearningTasksService.SUBMISSION_COOLDOWN_ACTIVE_CODE,
        message: `提交过于频繁。当前设置的提交冷却时间为 ${cooldownSeconds} 秒，请约 ${retryAfterSeconds} 秒后再试。`,
        cooldownMs,
        cooldownSeconds,
        retryAfterMs,
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async aiRequestBlockReason(
    submission: SubmissionWithMeta,
    user: SubmissionViewer,
    facts: SubmissionSnapshotFacts,
    mode: SubmissionEligibilityMode,
  ): Promise<string | null> {
    try {
      await this.ensureCanRequestAiFeedback(submission, user, { facts, mode });
      return null;
    } catch (error) {
      // Only the existing eligibility exceptions are public blocking reasons.
      // Unknown DB/config/programming failures still propagate as server errors.
      if (error instanceof ForbiddenException)
        return '当前用户无权申请该提交的 AI 反馈。';
      if (error instanceof ConflictException) {
        if (
          error.message === '班级已归档，不能请求 AI 反馈。' ||
          error.message === '课堂任务已关闭，不能请求 AI 反馈。'
        )
          return error.message;
        return '提交与课堂任务不匹配，不能申请 AI 反馈。';
      }
      if (error instanceof NotFoundException)
        return '关联课堂任务或班级不存在，不能申请 AI 反馈。';
      throw error;
    }
  }

  private async ensureCanRequestAiFeedback(
    submission: SubmissionWithMeta,
    user: SubmissionViewer,
    context: AiRequestEligibilityContext,
  ) {
    const teacher = hasAnyRole(user.roles, TEACHER_ROLES);
    const student = hasAnyRole(user.roles, STUDENT_ROLES);
    if (!teacher && !(student && submission.studentId.toString() === user.id)) {
      throw new ForbiddenException('Not allowed to request AI feedback');
    }
    const facts = 'facts' in context ? context.facts : undefined;
    const snapshot = 'snapshot' in context ? context.snapshot : undefined;
    const { classroomTask, classroom } =
      facts ??
      (await this.loadSubmissionAuthContext(
        submission,
        snapshot,
        undefined,
        classroomTaskRubricProjection,
      ));
    if (teacher) {
      if (classroom.teacherId.toString() !== user.id)
        throw new ForbiddenException('Not allowed to request AI feedback');
    } else {
      const member =
        facts?.hasActiveEnrollment ??
        (await this.hasActiveSubmissionEnrollment(
          classroomTask,
          submission.studentId,
          snapshot,
        ));
      if (!member)
        throw new ForbiddenException('Not allowed to request AI feedback');
      this.assertStudentParticipationContextIsActive(
        classroom,
        classroomTask,
        'requestAi',
        context.mode,
      );
    }
    return classroomTask;
  }

  private async hasActiveSubmissionEnrollment(
    classroomTask: ClassroomTaskDeadlineConfig,
    studentId: Types.ObjectId,
    transaction?: ClassroomTaskTransaction,
    receiptBudget?: SubmissionReceiptReadBudget,
  ): Promise<boolean> {
    const query = (
      transaction?.model(this.enrollmentModel) ?? this.enrollmentModel
    ).exists({
      classroomId: classroomTask.classroomId,
      userId: studentId,
      role: EnrollmentRole.Student,
      status: EnrollmentStatus.Active,
    });
    if (transaction) {
      return Boolean(
        await query
          .session(transaction.session)
          .setOptions(transaction.readOptions())
          .exec(),
      );
    }
    if (receiptBudget)
      return Boolean(await this.execSubmissionRead(query, receiptBudget));
    return Boolean(await query);
  }

  private async ensureStudentParticipationContextIsActive(
    classroomTask: ClassroomTaskDeadlineConfig,
    transaction?: ClassroomTaskTransaction,
  ) {
    const classroomModel = transaction
      ? transaction.model(this.classroomModel)
      : this.classroomModel;
    const classroomQuery = classroomModel
      .findById(classroomTask.classroomId)
      .select('_id status')
      .lean<ParticipationClassroomLean>();
    if (transaction) {
      classroomQuery
        .session(transaction.session)
        .setOptions(transaction.readOptions());
    }
    const classroom = await classroomQuery.exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    this.assertStudentParticipationContextIsActive(
      classroom,
      classroomTask,
      'submit',
      'write',
    );
  }

  private assertStudentParticipationContextIsActive(
    classroom: ParticipationClassroomLean,
    classroomTask: ClassroomTaskDeadlineConfig,
    operation: 'submit' | 'requestAi',
    mode: SubmissionEligibilityMode,
  ) {
    if (!this.isSubmissionClassroomActive(classroom, mode)) {
      throw new ConflictException(
        operation === 'submit'
          ? '班级已归档，不能继续提交该任务。'
          : '班级已归档，不能请求 AI 反馈。',
      );
    }
    if (!this.isSubmissionClassroomTaskActive(classroomTask, mode)) {
      throw new ConflictException(
        operation === 'submit'
          ? '课堂任务已关闭，不能继续提交。'
          : '课堂任务已关闭，不能请求 AI 反馈。',
      );
    }
  }

  private isSubmissionClassroomActive(
    classroom: ParticipationClassroomLean,
    mode: SubmissionEligibilityMode,
  ): boolean {
    const { status } = classroom;
    return (
      (mode === 'read'
        ? status
        : requirePersistedField(
            'Classroom.status',
            status,
            isClassroomStatus,
          )) === ClassroomStatus.Active
    );
  }

  private isSubmissionClassroomTaskActive(
    classroomTask: ClassroomTaskDeadlineConfig,
    mode: SubmissionEligibilityMode,
  ): boolean {
    const { status } = classroomTask;
    return (
      (mode === 'read'
        ? status
        : requirePersistedField(
            'ClassroomTask.status',
            status,
            isClassroomTaskStatus,
          )) === CLASSROOM_TASK_STATUS_ACTIVE
    );
  }

  private ensureTeacherCanManageSubmission(
    classroom: SubmissionDetailClassroomLean,
    userId: string,
    deniedMessage: string,
  ) {
    if (classroom.teacherId.toString() !== userId) {
      throw new ForbiddenException(deniedMessage);
    }
  }

  private requireSubmissionClassroomTaskId(
    submission: SubmissionWithMeta,
  ): Types.ObjectId {
    if (!(submission.classroomTaskId instanceof Types.ObjectId)) {
      throw new ConflictException('Submission has no valid classroom task');
    }
    return submission.classroomTaskId;
  }

  private async loadSubmissionAuthContext(
    submission: SubmissionWithMeta,
    snapshot?: ClassroomReadSnapshot,
    receiptBudget?: SubmissionReceiptReadBudget,
    projection:
      | typeof classroomTaskDeadlineProjection
      | typeof classroomTaskRubricProjection
      | typeof classroomTaskTitleProjection = classroomTaskDeadlineProjection,
  ): Promise<SubmissionAuthContext> {
    const classroomTaskId = this.requireSubmissionClassroomTaskId(submission);
    const taskQuery = (snapshot?.model(this.taskModel) ?? this.taskModel)
      .findById(submission.taskId)
      .select('_id')
      .lean<WithId>();
    const classroomTaskQuery = (
      snapshot?.model(this.classroomTaskModel) ?? this.classroomTaskModel
    )
      .findById(classroomTaskId)
      .select(projection)
      .lean<ClassroomTaskDeadlineConfig>();
    if (snapshot) {
      taskQuery.session(snapshot.session).setOptions(snapshot.readOptions());
      classroomTaskQuery
        .session(snapshot.session)
        .setOptions(snapshot.readOptions());
    }
    const [task, classroomTask] =
      snapshot || receiptBudget
        ? ([
            await this.execSubmissionRead(taskQuery, receiptBudget),
            await this.execSubmissionRead(classroomTaskQuery, receiptBudget),
          ] as const)
        : await Promise.all([taskQuery.exec(), classroomTaskQuery.exec()]);
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }
    if (
      !(classroomTask.taskId instanceof Types.ObjectId) ||
      !classroomTask.taskId.equals(submission.taskId)
    ) {
      throw new ConflictException('Submission does not match classroom task');
    }
    if (!(classroomTask.classroomId instanceof Types.ObjectId)) {
      throw new NotFoundException('Classroom not found');
    }
    const classroomQuery = (
      snapshot?.model(this.classroomModel) ?? this.classroomModel
    )
      .findById(classroomTask.classroomId)
      .select('_id teacherId status')
      .lean<SubmissionDetailClassroomLean>();
    if (snapshot) {
      classroomQuery
        .session(snapshot.session)
        .setOptions(snapshot.readOptions());
    }
    const classroom = await this.execSubmissionRead(
      classroomQuery,
      receiptBudget,
    );
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }
    return { classroomTask, classroom };
  }

  private execSubmissionRead<T>(
    query: Pick<Query<T, unknown>, 'read' | 'setOptions' | 'exec'>,
    receiptBudget?: SubmissionReceiptReadBudget,
  ): Promise<T> {
    if (receiptBudget)
      query.read('primary').setOptions(receiptBudget.readOptions());
    return query.exec();
  }

  private hasFeedbackUpdateFields(dto: UpdateFeedbackDto) {
    return (
      dto.type !== undefined ||
      dto.severity !== undefined ||
      dto.message !== undefined ||
      dto.suggestion !== undefined ||
      dto.tags !== undefined ||
      dto.scoreHint !== undefined
    );
  }

  private isFeedbackUniqueKeyViolation(error: unknown): boolean {
    if (
      typeof error !== 'object' ||
      error === null ||
      !('code' in error) ||
      error.code !== 11000 ||
      !('keyPattern' in error)
    ) {
      return false;
    }

    const { keyPattern } = error;
    return (
      typeof keyPattern === 'object' &&
      keyPattern !== null &&
      isDeepStrictEqual(
        { ...keyPattern },
        { submissionId: 1, source: 1, type: 1, severity: 1, message: 1 },
      )
    );
  }

  private toAiFeedbackStatus(status: unknown) {
    const mapped = {
      [AiFeedbackJobStatus.Pending]: AiFeedbackStatus.Pending,
      [AiFeedbackJobStatus.Running]: AiFeedbackStatus.Running,
      [AiFeedbackJobStatus.Succeeded]: AiFeedbackStatus.Succeeded,
      [AiFeedbackJobStatus.Failed]: AiFeedbackStatus.Failed,
      [AiFeedbackJobStatus.Dead]: AiFeedbackStatus.Dead,
    }[requireAiJobStatus(status)];
    return mapped;
  }

  private readTeacherFeedbackAuthor(
    feedback: FeedbackWithMeta,
  ): Types.ObjectId {
    return requirePersistedField(
      'Feedback.createdBy',
      feedback.createdBy,
      (value): value is Types.ObjectId => value instanceof Types.ObjectId,
    );
  }

  private feedbackResponseFields(
    feedback: Omit<FeedbackWithMeta, 'createdBy'>,
  ) {
    return {
      id: feedback._id.toString(),
      submissionId: feedback.submissionId.toString(),
      type: feedback.type,
      severity: feedback.severity,
      message: feedback.message,
      suggestion: feedback.suggestion,
      tags: feedback.tags,
      scoreHint: feedback.scoreHint,
    };
  }

  private toFeedbackResponse(feedback: FeedbackReadRow): FeedbackResponseDto {
    const fields = {
      ...this.feedbackResponseFields(feedback),
      createdAt: feedback.createdAt,
      updatedAt: feedback.updatedAt,
    };
    if (feedback.source === FeedbackSource.Teacher) {
      return {
        ...fields,
        source: feedback.source,
        createdBy: feedback.createdBy.toHexString(),
      };
    }
    return {
      ...fields,
      source: feedback.source,
      createdBy:
        feedback.createdBy instanceof Types.ObjectId
          ? feedback.createdBy.toHexString()
          : undefined,
    };
  }

  private toFeedbackWriteResponse(
    feedback: FeedbackWithMeta,
    createdAt: Date,
  ): FeedbackResponseDto {
    const fields = {
      ...this.feedbackResponseFields(feedback),
      createdAt,
      updatedAt: requirePersistedDate(feedback.updatedAt, 'Feedback.updatedAt'),
    };
    if (feedback.source === FeedbackSource.Teacher) {
      return {
        ...fields,
        source: feedback.source,
        createdBy: this.readTeacherFeedbackAuthor(feedback).toHexString(),
      };
    }
    return {
      ...fields,
      source: feedback.source,
      createdBy:
        feedback.createdBy instanceof Types.ObjectId
          ? feedback.createdBy.toHexString()
          : undefined,
    };
  }

  private toSanitizedCourseLabel(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }

  private toSanitizedTaskVisibility(
    value: unknown,
  ): TaskVisibility | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim().toUpperCase();
    if (!trimmed) {
      return undefined;
    }
    if (trimmed === TASK_VISIBILITY_PRIVATE) {
      return TASK_VISIBILITY_PRIVATE;
    }
    if (trimmed === TASK_VISIBILITY_SHARED) {
      return TASK_VISIBILITY_SHARED;
    }
    return undefined;
  }
}

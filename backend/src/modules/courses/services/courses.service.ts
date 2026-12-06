import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Model, Types, type QueryFilter } from 'mongoose';
import type { Connection } from 'mongoose';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomTaskTransaction,
} from '../../../lib/classroom-task-transaction';
import { Course, CourseStatus, isCourseStatus } from '../schemas/course.schema';
import {
  courseSummaryProjection,
  persistedCourseLabelDiffersExpression,
  persistedCourseLabelIsValidExpression,
  requireCourseLabel,
} from '../course-persisted-label';
import {
  persistedDateIsValidExpression,
  requirePersistedDate,
} from '../../../common/persistence/persisted-date';
import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import { Classroom } from '../../classrooms/schemas/classroom.schema';
import { CreateCourseDto } from '../dto/create-course.dto';
import { UpdateCourseDto } from '../dto/update-course.dto';
import { QueryCourseDto } from '../dto/query-course.dto';
import { CourseResponseDto } from '../dto/course-response.dto';
import { User } from '../../users/schemas/user.schema';
import { WithId } from '../../../common/types/with-id.type';
import { WithTimestamps } from '../../../common/types/with-timestamps.type';
import {
  TEACHER_ROLES,
  hasAnyRole,
} from '../../users/schemas/user-roles.constants';
import { requireUserRoles } from '../../users/schemas/user-roles.persistence';

type CourseWithMeta = Course & WithId & WithTimestamps;
type CourseRead = CourseWithMeta & Required<WithTimestamps>;

const courseResponseProjection = {
  ...courseSummaryProjection,
  createdBy: 1,
  createdAt: 1,
  updatedAt: 1,
};

@Injectable()
export class CoursesService {
  private static readonly COURSE_NOT_EMPTY_CODE = 'COURSE_NOT_EMPTY';
  private static readonly COURSE_NOT_EMPTY_MESSAGE =
    '该课程下已有班级记录，不能删除，只能归档';

  constructor(
    @InjectModel(Course.name) private readonly courseModel: Model<Course>,
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly classroomTaskTransactionConnection: Connection,
  ) {}

  async createCourse(dto: CreateCourseDto, userId: string) {
    await this.ensureTeacher(userId);
    const courseLabel = this.toSanitizedCourseLabel(dto.courseLabel);
    try {
      const course = await this.courseModel.create({
        ...dto,
        courseLabel,
        status: CourseStatus.Active,
        createdBy: new Types.ObjectId(userId),
      });
      return this.toCourseWriteResponse(course);
    } catch (error) {
      const mongoError = error as { code?: number };
      if (mongoError.code === 11000) {
        throw new BadRequestException('Course code already exists');
      }
      throw error;
    }
  }

  async updateCourse(id: string, dto: UpdateCourseDto, userId: string) {
    await this.ensureTeacher(userId);
    const scope = { _id: id, createdBy: new Types.ObjectId(userId) };
    const { name, term, status } = dto;
    const code = dto.code?.trim();
    const courseLabel = this.toSanitizedCourseLabel(dto.courseLabel);
    const hasCourseLabel = dto.courseLabel !== undefined;
    const hasBaseFieldUpdate =
      code !== undefined ||
      name !== undefined ||
      term !== undefined ||
      hasCourseLabel;
    const clearCourseLabel = hasCourseLabel && courseLabel === undefined;
    const $set = {
      ...(code !== undefined && { code }),
      ...(name !== undefined && { name }),
      ...(term !== undefined && { term }),
      ...(status !== undefined && { status }),
      ...(courseLabel !== undefined && { courseLabel }),
    };
    const differences: QueryFilter<Course>[] = Object.entries($set).map(
      ([field, value]) =>
        field === 'courseLabel' && courseLabel !== undefined
          ? { $expr: persistedCourseLabelDiffersExpression(courseLabel) }
          : { [field]: { $ne: value } },
    );
    if (clearCourseLabel) {
      differences.push({ courseLabel: { $exists: true } });
    }

    const readCourse = async () => {
      const course = await this.courseModel
        .findOne(scope)
        .select(courseResponseProjection)
        .read('primary')
        .lean<CourseWithMeta>()
        .exec();
      if (!course) {
        throw new NotFoundException('Course not found');
      }
      requirePersistedField('Course.status', course.status, isCourseStatus);
      if (course.status === CourseStatus.Archived && hasBaseFieldUpdate) {
        throw new BadRequestException('Archived courses cannot be updated');
      }
      requirePersistedDate(course.createdAt, 'Course.createdAt');
      if (!hasCourseLabel) requireCourseLabel(course.courseLabel);
      return course;
    };
    const isSatisfied = (course: CourseWithMeta) =>
      (code === undefined || course.code === code) &&
      (name === undefined || course.name === name) &&
      (term === undefined || course.term === term) &&
      (status === undefined || course.status === status) &&
      (courseLabel === undefined || course.courseLabel === courseLabel) &&
      (!clearCourseLabel || course.courseLabel === undefined);

    try {
      const course = await readCourse();
      if (isSatisfied(course)) return this.toCourseWriteResponse(course);

      const updated = await this.courseModel
        .findOneAndUpdate(
          {
            ...scope,
            status: {
              $in: hasBaseFieldUpdate
                ? [CourseStatus.Active]
                : [CourseStatus.Active, CourseStatus.Archived],
              $not: { $type: 'array' },
            },
            $or: differences,
            $expr: {
              $and: [
                persistedDateIsValidExpression('$createdAt'),
                ...(!hasCourseLabel
                  ? [persistedCourseLabelIsValidExpression]
                  : []),
              ],
            },
          },
          { $set, ...(clearCourseLabel && { $unset: { courseLabel: 1 } }) },
          { returnDocument: 'after', runValidators: true },
        )
        .select(courseResponseProjection)
        .lean<CourseWithMeta>()
        .exec();
      if (updated) return this.toCourseWriteResponse(updated);

      const current = await readCourse();
      if (isSatisfied(current)) return this.toCourseWriteResponse(current);
      throw new ConflictException();
    } catch (error) {
      const mongoError = error as { code?: number };
      if (mongoError.code === 11000) {
        throw new BadRequestException('Course code already exists');
      }
      throw error;
    }
  }

  async listCourses(query: QueryCourseDto, userId: string) {
    await this.ensureTeacher(userId);
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const filter: Record<string, unknown> = {
      createdBy: new Types.ObjectId(userId),
    };
    if (query.term) {
      filter.term = query.term;
    }
    if (query.status) {
      filter.status = query.status;
    }

    const [items, [count]] = await Promise.all([
      this.courseModel
        .find(filter)
        .select(courseResponseProjection)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean<CourseRead[]>()
        .exec(),
      this.courseModel
        .aggregate<{ total: number }>([{ $match: filter }, { $count: 'total' }])
        .exec(),
    ]);

    return {
      items: items.map((course) => this.toCourseResponse(course, course)),
      total: count?.total ?? 0,
      page,
      limit,
    };
  }

  async getCourse(id: string, userId: string) {
    await this.ensureTeacher(userId);
    const course = await this.courseModel
      .findOne({ _id: id, createdBy: new Types.ObjectId(userId) })
      .select(courseResponseProjection)
      .lean<CourseRead>()
      .exec();
    if (!course) {
      throw new NotFoundException('Course not found');
    }
    return this.toCourseResponse(course, course);
  }

  async archiveCourse(id: string, userId: string) {
    return this.updateCourse(id, { status: CourseStatus.Archived }, userId);
  }

  async deleteCourse(id: string, userId: string) {
    await this.ensureTeacher(userId);
    return runClassroomTaskTransaction(
      this.classroomTaskTransactionConnection,
      async (transaction) => {
        const { session } = transaction;
        // Coordinate with the Course write held by classroom creation.
        const { deletedCount } = await transaction
          .model(this.courseModel)
          .deleteOne(
            { _id: id, createdBy: new Types.ObjectId(userId) },
            { session, maxTimeMS: transaction.remainingMs() },
          )
          .exec();
        if (deletedCount === 0) {
          throw new NotFoundException('Course not found');
        }

        const classroom = await transaction
          .model(this.classroomModel)
          .exists({ courseId: new Types.ObjectId(id) })
          .session(session)
          .setOptions(transaction.readOptions())
          .exec();
        if (classroom) {
          throw new ConflictException({
            statusCode: 409,
            code: CoursesService.COURSE_NOT_EMPTY_CODE,
            message: CoursesService.COURSE_NOT_EMPTY_MESSAGE,
          });
        }
        return { ok: true };
      },
    );
  }

  private async ensureTeacher(userId: string) {
    const user = await this.userModel
      .findById(userId)
      .select('roles')
      .lean<{ roles?: unknown }>()
      .exec();
    if (!user || !hasAnyRole(requireUserRoles(user.roles), TEACHER_ROLES)) {
      throw new ForbiddenException('Not allowed to manage courses');
    }
  }

  private toCourseWriteResponse(course: CourseWithMeta) {
    return this.toCourseResponse(course, {
      courseLabel: requireCourseLabel(course.courseLabel),
      status: requirePersistedField(
        'Course.status',
        course.status,
        isCourseStatus,
      ),
      createdAt: requirePersistedDate(course.createdAt, 'Course.createdAt'),
      updatedAt: requirePersistedDate(course.updatedAt, 'Course.updatedAt'),
    });
  }

  private toCourseResponse(
    course: CourseWithMeta,
    {
      courseLabel,
      status,
      createdAt,
      updatedAt,
    }: Pick<
      CourseResponseDto,
      'courseLabel' | 'status' | 'createdAt' | 'updatedAt'
    >,
  ): CourseResponseDto {
    return {
      id: course._id.toString(),
      code: course.code,
      name: course.name,
      term: course.term,
      courseLabel,
      status,
      createdBy: course.createdBy.toString(),
      createdAt,
      updatedAt,
    };
  }

  private toSanitizedCourseLabel(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
}

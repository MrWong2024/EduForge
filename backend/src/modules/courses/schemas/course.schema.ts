import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { User } from '../../users/schemas/user.schema';
import { TASK_COURSE_LABELS } from '../../learning-tasks/task-course-labels.constants';

export type CourseDocument = HydratedDocument<Course>;

export enum CourseStatus {
  Active = 'ACTIVE',
  Archived = 'ARCHIVED',
}

export function isCourseStatus(value: unknown): value is CourseStatus {
  return value === CourseStatus.Active || value === CourseStatus.Archived;
}

@Schema({ timestamps: true })
export class Course {
  @Prop({ required: true, trim: true })
  code!: string;

  @Prop({ required: true })
  name!: string;

  @Prop({ required: true })
  term!: string;

  @Prop({ trim: true, enum: TASK_COURSE_LABELS })
  courseLabel?: string;

  @Prop({
    type: String,
    required: true,
    enum: CourseStatus,
  })
  status!: CourseStatus;

  @Prop({ type: Types.ObjectId, ref: User.name, required: true })
  createdBy!: Types.ObjectId;

  @Prop({ type: Number, select: false })
  coordinationSeq?: number;
}

export const CourseSchema = SchemaFactory.createForClass(Course);
// Unique per teacher to allow the same code across different teachers.
CourseSchema.index({ createdBy: 1, code: 1 }, { unique: true });

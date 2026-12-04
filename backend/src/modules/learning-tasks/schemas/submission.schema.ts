import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { Task } from './task.schema';
import { ClassroomTask } from '../../classrooms/classroom-tasks/schemas/classroom-task.schema';
import { User } from '../../users/schemas/user.schema';
import {
  isSubmissionDate,
  isSubmissionLateBySeconds,
} from '../submission-first-facts';
import {
  isSubmissionAttemptNo,
  isSubmissionText,
} from '../submission-persisted-fields';

export type SubmissionDocument = HydratedDocument<Submission>;

export enum SubmissionStatus {
  Submitted = 'SUBMITTED',
  Evaluated = 'EVALUATED',
}

export const isSubmissionContentRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

@Schema({ _id: false })
export class SubmissionContent {
  @Prop({
    required: true,
    type: String,
    cast: false,
    validate: isSubmissionText,
  })
  codeText!: string;

  @Prop({
    required: true,
    type: String,
    cast: false,
    validate: isSubmissionText,
  })
  language!: string;

  @Prop({ type: String, default: '' })
  submissionNote?: string;
}

export const SubmissionContentSchema =
  SchemaFactory.createForClass(SubmissionContent);

@Schema({ _id: false })
export class SubmissionMeta {
  @Prop()
  aiUsageDeclaration?: string;
}

export const SubmissionMetaSchema =
  SchemaFactory.createForClass(SubmissionMeta);

@Schema({ timestamps: true })
export class Submission {
  @Prop({ type: Types.ObjectId, ref: Task.name, required: true })
  taskId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: ClassroomTask.name, required: true })
  classroomTaskId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: User.name, required: true })
  studentId!: Types.ObjectId;

  @Prop({
    required: true,
    type: Number,
    cast: false,
    validate: isSubmissionAttemptNo,
  })
  attemptNo!: number;

  @Prop({ required: true, type: Date, cast: false, validate: isSubmissionDate })
  submittedAt!: Date;

  @Prop({ required: true, type: Boolean, cast: false })
  isLate!: boolean;

  @Prop({
    required: true,
    type: Number,
    cast: false,
    validate(this: Submission, value: unknown) {
      return (
        isSubmissionLateBySeconds(value) &&
        (this.isLate !== false || value === 0)
      );
    },
  })
  lateBySeconds!: number;

  @Prop({ required: true, type: SubmissionContentSchema })
  content!: SubmissionContent;

  // New submissions explicitly write revision zero. Reads must see missing
  // persisted values as invalid.
  @Prop({
    type: Number,
    required: true,
    validate: isSubmissionContentRevision,
  })
  contentRevision!: number;

  @Prop({ type: Date })
  lastEditedAt?: Date;

  @Prop({ type: Boolean })
  lastEditIsLate?: boolean;

  @Prop({ type: Date })
  reviewStartedAt?: Date;

  @Prop({ type: SubmissionMetaSchema })
  meta?: SubmissionMeta;

  @Prop({ type: String, required: true, enum: SubmissionStatus })
  status!: SubmissionStatus;
}

export const SubmissionSchema = SchemaFactory.createForClass(Submission);
SubmissionSchema.index(
  { classroomTaskId: 1, studentId: 1, attemptNo: 1 },
  {
    unique: true,
    partialFilterExpression: { classroomTaskId: { $type: 'objectId' } },
  },
);
SubmissionSchema.index({ taskId: 1, studentId: 1 });
// Supports teacher list/stats queries on taskId with createdAt sort; adds write overhead.
SubmissionSchema.index({ taskId: 1, createdAt: -1 });
// Supports classroom dashboard queries scoped by classroomTaskId and student.
SubmissionSchema.index({ classroomTaskId: 1, studentId: 1, createdAt: -1 });
// Supports classroom dashboard queries scoped by classroomTaskId with time order.
SubmissionSchema.index({ classroomTaskId: 1, createdAt: -1 });
// Supports lookup pipelines constrained by classroomTaskId and _id.
SubmissionSchema.index({ classroomTaskId: 1, _id: 1 });
// Supports deadline-aware student attempt timelines by classroomTask and submittedAt.
SubmissionSchema.index({ classroomTaskId: 1, studentId: 1, submittedAt: -1 });
// Supports late-submission aggregations in classroomTask scope.
SubmissionSchema.index({ classroomTaskId: 1, isLate: 1, submittedAt: -1 });

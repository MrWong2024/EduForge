import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import type { AiTokenUsage } from '../interfaces/ai-feedback-provider.interface';
import { AiFeedbackJobStatus } from '../interfaces/ai-feedback-status.enum';
import {
  isAiJobAttempts,
  isAiJobClaimNo,
  isAiJobMaxAttempts,
  isAiJobRequestLedger,
  isStoredAiJobUsage,
  isTerminalAiJobStatus,
} from '../lib/ai-job-persistence';
import type { AiReviewFailureCode } from '../lib/ai-review-summary';
import { Submission } from '../../schemas/submission.schema';
import { Task } from '../../schemas/task.schema';
import { User } from '../../../users/schemas/user.schema';
import { ClassroomTask } from '../../../classrooms/classroom-tasks/schemas/classroom-task.schema';

export type AiFeedbackJobDocument = HydratedDocument<AiFeedbackJob>;

export { AiFeedbackJobStatus } from '../interfaces/ai-feedback-status.enum';

@Schema({ _id: false })
export class AiRequestRecord {
  @Prop({ type: Number, cast: false, required: true, validate: isAiJobClaimNo })
  claimNo!: number;
  @Prop({ type: String, enum: ['bailian'], required: true })
  provider!: 'bailian';
  @Prop({ type: String, required: true })
  model!: string;
  @Prop({ type: Number, required: true })
  inputBytes!: number;
  @Prop({ type: Number, required: true })
  maxOutputTokens!: number;
  @Prop({ type: Date, required: true })
  reservedAt!: Date;
  @Prop({ type: Object, validate: isStoredAiJobUsage })
  usage!: AiTokenUsage | null;
}
const AiRequestRecordSchema = SchemaFactory.createForClass(AiRequestRecord);
AiRequestRecordSchema.pre('validate', function () {
  if (this.usage === undefined) this.invalidate('usage', 'Usage is required');
});

@Schema({ timestamps: true })
export class AiFeedbackJob {
  // Don't coerce a nonnumeric version or default a missing ledger.
  @Prop({ type: Number, cast: false })
  budgetVersion!: 1 | null;
  @Prop({ type: String, enum: ['bailian', 'stub'] })
  provider?: 'bailian' | 'stub';
  @Prop({ type: String })
  failureCode?: AiReviewFailureCode | null;
  @Prop({
    type: [AiRequestRecordSchema],
    default: undefined,
    castNonArrays: false,
    validate: (records: unknown) =>
      records === null || isAiJobRequestLedger(records),
  })
  requests!: AiRequestRecord[] | null;
  @Prop({ type: Types.ObjectId, ref: Submission.name, required: true })
  submissionId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: Task.name, required: true })
  taskId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: ClassroomTask.name, required: true })
  classroomTaskId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: User.name, required: true })
  studentId!: Types.ObjectId;

  @Prop({
    type: String,
    cast: false,
    required: true,
    enum: AiFeedbackJobStatus,
  })
  status!: AiFeedbackJobStatus;

  @Prop({
    type: Number,
    cast: false,
    required: true,
    validate(this: AiFeedbackJob, value: unknown) {
      return isAiJobAttempts(value, this.budgetVersion);
    },
  })
  attempts!: number;

  @Prop({
    type: Number,
    cast: false,
    required: true,
    validate(this: AiFeedbackJob, value: unknown) {
      return isAiJobMaxAttempts(value, this.budgetVersion);
    },
  })
  maxAttempts!: number;

  @Prop()
  notBefore?: Date;

  @Prop()
  lockedAt?: Date;

  @Prop()
  lockOwner?: string;

  @Prop({ type: String })
  lastError?: string | null;
}

export const AiFeedbackJobSchema = SchemaFactory.createForClass(AiFeedbackJob);
AiFeedbackJobSchema.pre('validate', function () {
  const valid =
    this.budgetVersion === 1
      ? Array.isArray(this.requests)
      : this.budgetVersion === null &&
        this.requests === null &&
        isTerminalAiJobStatus(this.status);
  if (!valid) this.invalidate('requests', 'Invalid AI Job ledger');
});
AiFeedbackJobSchema.index({ submissionId: 1 }, { unique: true });
// Indexes below optimize job polling/listing; add write overhead on job writes.
AiFeedbackJobSchema.index({ createdAt: -1 });
AiFeedbackJobSchema.index({ status: 1, createdAt: -1 });
AiFeedbackJobSchema.index({
  status: 1,
  notBefore: 1,
  lockedAt: 1,
  createdAt: 1,
});
// Supports dashboard aggregation scoped by classroomTaskId with status and scheduling.
AiFeedbackJobSchema.index({ classroomTaskId: 1, status: 1, notBefore: 1 });
// Supports dashboard aggregation scoped by classroomTaskId with time order.
AiFeedbackJobSchema.index({ classroomTaskId: 1, createdAt: -1 });
// Supports dashboard aggregation scoped by classroomTaskId with update-time windows.
AiFeedbackJobSchema.index({ classroomTaskId: 1, updatedAt: -1 });

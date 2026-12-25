import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { Classroom } from '../../schemas/classroom.schema';
import { Task } from '../../../learning-tasks/schemas/task.schema';
import type { TaskSnapshot } from '../classroom-task-content';
import { User } from '../../../users/schemas/user.schema';
import {
  CLASSROOM_TASK_STATUSES,
  CLASSROOM_TASK_STATUS_ACTIVE,
  type ClassroomTaskStatus,
} from '../classroom-task-status.constants';

export type ClassroomTaskDocument = HydratedDocument<ClassroomTask>;

// Preserve empty rubric objects in the immutable snapshot.
@Schema({ timestamps: true, minimize: false })
export class ClassroomTask {
  @Prop({ type: Types.ObjectId, ref: Classroom.name, required: true })
  classroomId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: Task.name, required: true })
  taskId!: Types.ObjectId;

  @Prop({ type: Object, required: true, immutable: true })
  taskSnapshot!: TaskSnapshot;

  @Prop({
    type: String,
    required: true,
    enum: CLASSROOM_TASK_STATUSES,
    default: function (this: { $isNew?: boolean } | undefined) {
      return this?.$isNew ? CLASSROOM_TASK_STATUS_ACTIVE : undefined;
    },
  })
  status!: ClassroomTaskStatus;

  @Prop({ required: true })
  publishedAt!: Date;

  @Prop()
  dueAt?: Date;

  @Prop({ type: Object, default: () => ({ allowLate: true }) })
  settings?: {
    allowLate?: boolean;
  };

  @Prop({ type: Types.ObjectId, ref: User.name, required: true })
  createdBy!: Types.ObjectId;

  @Prop({ type: Number, select: false })
  coordinationSeq?: number;
}

export const ClassroomTaskSchema = SchemaFactory.createForClass(ClassroomTask);
// Prevent duplicate publishes of the same task into the same classroom.
ClassroomTaskSchema.index({ classroomId: 1, taskId: 1 }, { unique: true });
// Supports listing by classroom with time order.
ClassroomTaskSchema.index({ classroomId: 1, createdAt: -1 });

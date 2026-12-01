import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { User } from '../../users/schemas/user.schema';
import { TASK_COURSE_LABELS } from '../task-course-labels.constants';
import {
  TASK_VISIBILITIES,
  TASK_VISIBILITY_PRIVATE,
  type TaskVisibility,
} from '../task-template-visibility.constants';

import type { AiContextRef } from '../ai-context/ai-context.types';
import { TASK_DIFFICULTY_WRITE_VALUES } from '../task-difficulty-filter.constants';

@Schema({ _id: false })
class TaskAiContextRef {
  @Prop({ required: true })
  archivePath!: string;

  @Prop({ type: [String], required: true })
  entryPaths!: string[];
}
const TaskAiContextRefSchema = SchemaFactory.createForClass(TaskAiContextRef);

export type TaskDocument = HydratedDocument<Task>;

export enum TaskStatus {
  Draft = 'DRAFT',
  Published = 'PUBLISHED',
  Archived = 'ARCHIVED',
}

@Schema({ timestamps: true })
export class Task {
  @Prop({ required: true, trim: true })
  title!: string;

  @Prop({ required: true })
  description!: string;

  @Prop({ required: true, trim: true })
  knowledgeModule!: string;

  @Prop({ trim: true, enum: TASK_COURSE_LABELS })
  courseLabel?: string;

  @Prop({
    type: String,
    required: true,
    trim: true,
    enum: TASK_VISIBILITIES,
    default: TASK_VISIBILITY_PRIVATE,
  })
  visibility!: TaskVisibility;

  @Prop({
    type: String,
    cast: false,
    enum: TASK_DIFFICULTY_WRITE_VALUES,
    validate: {
      validator: (value: unknown) => value !== null,
      message: 'Task difficulty cannot be null',
    },
  })
  difficulty?: string;

  @Prop({ type: [TaskAiContextRefSchema], default: undefined })
  aiContextRefs?: AiContextRef[];

  @Prop({ type: Object })
  rubric?: Record<string, unknown>;

  @Prop({ type: String, required: true, enum: TaskStatus })
  status!: TaskStatus;

  @Prop({ type: Types.ObjectId, ref: User.name, required: true })
  createdBy!: Types.ObjectId;

  @Prop()
  publishedAt?: Date;
}

export const TaskSchema = SchemaFactory.createForClass(Task);
// Indexes below optimize list filters/sorts; add write overhead on task writes.
TaskSchema.index({ createdBy: 1, createdAt: -1 });
// Supports listTasks composite filters (status/knowledgeModule) with createdAt sort.
TaskSchema.index({ status: 1, knowledgeModule: 1, createdAt: -1 });
// Supports listTasks filtering by status + courseLabel with createdAt sort.
TaskSchema.index({ status: 1, courseLabel: 1, createdAt: -1 });
// Supports scope=shared queries sorted by createdAt.
TaskSchema.index({ visibility: 1, createdAt: -1 });
// Supports publish-candidate query when onlyMine=true with common filters/sorts.
TaskSchema.index({
  createdBy: 1,
  status: 1,
  courseLabel: 1,
  knowledgeModule: 1,
  updatedAt: -1,
  createdAt: -1,
});
// Supports publish-candidate query for shared-visible branch with common filters/sorts.
TaskSchema.index({
  visibility: 1,
  status: 1,
  courseLabel: 1,
  knowledgeModule: 1,
  updatedAt: -1,
  createdAt: -1,
});

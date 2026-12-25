import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema } from 'mongoose';
import { isUserRoles, type UserRole } from './user-roles.constants';

export type UserDocument = HydratedDocument<User>;

export enum UserStatus {
  Active = 'active',
  Suspended = 'suspended',
}

@Schema({ timestamps: true })
export class User {
  @Prop({
    required: true,
    unique: true,
    index: true,
    lowercase: true,
    trim: true,
  })
  email!: string;

  @Prop({ required: true, select: false })
  passwordHash!: string;

  @Prop({
    type: Number,
    required: true,
    min: 0,
    validate: Number.isInteger,
    default: 0,
  })
  credentialVersion!: number;

  @Prop({ type: Date, default: null })
  passwordResetRequestedAt!: Date | null;

  // Array casting during hydration can turn a persisted scalar into an array.
  @Prop({
    type: MongooseSchema.Types.Mixed,
    required: true,
    validate: isUserRoles,
  })
  roles!: UserRole[];

  @Prop({ type: String, default: UserStatus.Active })
  status!: UserStatus;

  @Prop({ type: String, trim: true })
  name?: string;

  @Prop({ type: String, trim: true })
  studentNo?: string;

  @Prop({ type: String, trim: true })
  employeeNo?: string;

  @Prop({ type: Number, select: false })
  coordinationSeq?: number;
}

export const UserSchema = SchemaFactory.createForClass(User);

import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { UpdateProfileDto } from '../dto/update-profile.dto';
import { ChangePasswordDto } from '../dto/change-password.dto';
import { User, UserStatus } from '../schemas/user.schema';
import type { UserRole } from '../schemas/user-roles.constants';
import { requireUserRoles } from '../schemas/user-roles.persistence';
import { AuthenticatedUser } from '../../../common/types/authenticated-user.type';
import {
  assertRecordVersion,
  nextRecordVersion,
  recordVersionFilter,
  requirePersistedRecordVersion,
} from '../../../common/persistence/record-version';
import {
  comparePassword,
  hashPassword,
  validateCurrentPassword,
  validateNewPassword,
} from '../password.utils';
import { SessionService } from '../../auth/services/session.service';
import { PasswordResetToken } from '../../auth/schemas/password-reset-token.schema';

type PublicUserProfileLean = Pick<User, 'email' | 'status'> & {
  _id: Types.ObjectId;
  __v?: unknown;
  roles?: unknown;
  name?: string | null;
  studentNo?: string | null;
  employeeNo?: string | null;
  createdAt?: Date;
};
type UserWithPassword = Pick<
  User,
  'passwordHash' | 'status' | 'credentialVersion'
> & { _id: Types.ObjectId; __v?: unknown };
type PublicUserProfile = {
  id: string;
  version: number;
  email: string;
  roles: UserRole[];
  status: string;
  name?: string | null;
  studentNo?: string | null;
  employeeNo?: string | null;
  createdAt?: Date;
};

@Injectable()
export class UsersService {
  private readonly publicUserProjection =
    'email roles status name studentNo employeeNo createdAt __v';

  constructor(
    private readonly sessionService: SessionService,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(PasswordResetToken.name)
    private readonly passwordResetTokenModel: Model<PasswordResetToken>,
  ) {}

  async getMe(userId: string): Promise<PublicUserProfile> {
    const user = await this.userModel
      .findById(userId)
      .select(this.publicUserProjection)
      .read('primary')
      .lean<PublicUserProfileLean>()
      .exec();
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return this.toPublicUserProfile(user);
  }

  private async readEditableProfile(
    userId: string,
    credentialVersion: number,
    expectedVersion: number,
  ): Promise<PublicUserProfile> {
    const user = await this.userModel
      .findById(userId)
      .select(this.publicUserProjection + ' credentialVersion')
      .read('primary')
      .lean<PublicUserProfileLean & Pick<User, 'credentialVersion'>>()
      .exec();
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (
      user.status !== UserStatus.Active ||
      user.credentialVersion !== credentialVersion
    ) {
      throw new UnauthorizedException('Unauthorized');
    }
    const profile = this.toPublicUserProfile(user);
    assertRecordVersion(profile.version, expectedVersion);
    return profile;
  }

  async updateMe(
    userId: string,
    dto: UpdateProfileDto,
    credentialVersion: number,
  ): Promise<PublicUserProfile> {
    const { expectedVersion } = dto;
    const current = await this.readEditableProfile(
      userId,
      credentialVersion,
      expectedVersion,
    );
    const updatePayload: Pick<
      UpdateProfileDto,
      'name' | 'studentNo' | 'employeeNo'
    > = {};
    for (const field of ['name', 'studentNo', 'employeeNo'] as const) {
      const value = dto[field];
      if (value === undefined) continue;
      const target = value === null ? null : value.trim();
      if (target !== current[field]) updatePayload[field] = target;
    }
    if (Object.keys(updatePayload).length === 0) {
      return current;
    }

    nextRecordVersion(current.version);
    const user = await this.userModel
      .findOneAndUpdate(
        {
          _id: userId,
          status: UserStatus.Active,
          credentialVersion,
          ...recordVersionFilter(expectedVersion),
        },
        {
          $set: updatePayload,
          $inc: { __v: 1 },
          $currentDate: { updatedAt: true },
        },
        {
          returnDocument: 'after',
          timestamps: false,
        },
      )
      .select(this.publicUserProjection)
      .lean<PublicUserProfileLean>()
      .exec();
    if (!user) {
      await this.readEditableProfile(
        userId,
        credentialVersion,
        expectedVersion,
      );
      throw new InternalServerErrorException();
    }
    return this.toPublicUserProfile(user);
  }

  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    context: Pick<AuthenticatedUser, 'sessionId' | 'credentialVersion'>,
  ): Promise<{ ok: true }> {
    const currentPassword = validateCurrentPassword(dto.currentPassword);
    const nextPassword = validateNewPassword(dto.newPassword);
    const user = await this.userModel
      .findById(userId)
      .select('status credentialVersion __v +passwordHash')
      .read('primary')
      .lean<UserWithPassword>()
      .exec();
    if (
      !user ||
      user.status !== UserStatus.Active ||
      user.credentialVersion !== context.credentialVersion
    ) {
      throw new UnauthorizedException('Unauthorized');
    }

    const isCurrentPasswordValid = await comparePassword(
      currentPassword,
      user.passwordHash,
    );
    if (!isCurrentPasswordValid) {
      throw new UnauthorizedException('Unauthorized');
    }

    const isSameAsCurrent = await comparePassword(
      nextPassword,
      user.passwordHash,
    );
    if (isSameAsCurrent) {
      throw new BadRequestException(
        'New password must be different from current password',
      );
    }

    const expectedVersion = requirePersistedRecordVersion(user.__v);
    nextRecordVersion(expectedVersion);
    const nextPasswordHash = await hashPassword(nextPassword);
    const updatedUser = await this.userModel
      .updateOne(
        {
          _id: user._id,
          status: UserStatus.Active,
          credentialVersion: context.credentialVersion,
          ...recordVersionFilter(expectedVersion),
        },
        {
          $set: { passwordHash: nextPasswordHash },
          $inc: { credentialVersion: 1, __v: 1 },
        },
      )
      .exec();
    if (updatedUser.acknowledged && updatedUser.matchedCount === 0) {
      const current = await this.userModel
        .findById(user._id)
        .select('status credentialVersion __v')
        .read('primary')
        .lean<Pick<UserWithPassword, 'status' | 'credentialVersion' | '__v'>>()
        .exec();
      if (
        !current ||
        current.status !== UserStatus.Active ||
        current.credentialVersion !== context.credentialVersion
      ) {
        throw new UnauthorizedException('Unauthorized');
      }
      assertRecordVersion(
        requirePersistedRecordVersion(current.__v),
        expectedVersion,
      );
    }
    if (
      !updatedUser.acknowledged ||
      updatedUser.matchedCount !== 1 ||
      updatedUser.modifiedCount !== 1
    ) {
      throw new InternalServerErrorException();
    }

    const nextVersion = context.credentialVersion + 1;
    const promoted = await this.sessionService.promoteCurrentSession(
      user._id.toString(),
      context.sessionId,
      context.credentialVersion,
      nextVersion,
    );
    if (!promoted) {
      throw new UnauthorizedException('Unauthorized');
    }
    await this.sessionService.clearUserSessionsBeforeVersion(
      user._id.toString(),
      nextVersion,
    );
    await this.passwordResetTokenModel
      .updateMany(
        {
          userId: user._id,
          credentialVersion: { $lt: nextVersion },
          usedAt: null,
        },
        { $set: { usedAt: new Date() } },
      )
      .exec();
    return { ok: true };
  }

  private toPublicUserProfile(user: PublicUserProfileLean): PublicUserProfile {
    return {
      id: user._id.toString(),
      version: requirePersistedRecordVersion(user.__v),
      email: user.email,
      roles: requireUserRoles(user.roles),
      status: user.status,
      name: user.name,
      studentNo: user.studentNo,
      employeeNo: user.employeeNo,
      createdAt: user.createdAt,
    };
  }
}

import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { LoginDto } from '../dto/login.dto';
import { Session } from '../schemas/session.schema';
import { User, UserStatus } from '../../users/schemas/user.schema';
import {
  comparePassword,
  validateLoginPassword,
} from '../../users/password.utils';
import { WithId } from '../../../common/types/with-id.type';
import { WithTimestamps } from '../../../common/types/with-timestamps.type';
import {
  AUTHENTICATED_ROLES,
  USER_ROLE_USER,
  UserRole,
} from '../../users/schemas/user-roles.constants';
import { AuthenticatedUser } from '../../../common/types/authenticated-user.type';
import {
  hashSessionToken,
  isSessionToken,
  SessionService,
} from './session.service';

type UserWithMeta = User & WithId & WithTimestamps & { passwordHash?: string };
type SessionAuthentication = WithId &
  Pick<Session, 'credentialVersion' | 'expiresAt'> & {
    user?: WithId & Pick<User, 'credentialVersion'> & { roles?: string[] };
  };

@Injectable()
export class AuthService {
  constructor(
    private readonly sessionService: SessionService,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Session.name) private readonly sessionModel: Model<Session>,
  ) {}

  async login(dto: LoginDto) {
    const email = dto.email.trim().toLowerCase();
    const password = validateLoginPassword(dto.password);
    const user = (await this.userModel
      .findOne({ email, status: UserStatus.Active })
      .select('+passwordHash')
      .exec()) as UserWithMeta | null;
    if (!user || !user.passwordHash) {
      throw new UnauthorizedException('Unauthorized');
    }

    const isValid = await comparePassword(password, user.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException('Unauthorized');
    }

    const sessionToken = await this.sessionService.createUserSession(
      user._id,
      user.credentialVersion,
    );
    if (!sessionToken) {
      throw new UnauthorizedException('Unauthorized');
    }

    return {
      sessionToken,
      user: {
        id: user._id.toString(),
        email: user.email,
        roles: user.roles,
        status: user.status,
        createdAt: user.createdAt,
      },
    };
  }

  async logout(token: unknown) {
    await this.sessionService.deleteSession(token);
  }

  async validateSession(token: unknown): Promise<AuthenticatedUser | null> {
    if (!isSessionToken(token)) {
      return null;
    }
    // The indexed session match and account lookup share a single read point.
    // Authenticate with one command, without starting a transaction per request.
    const [session] = await this.sessionModel
      .aggregate<SessionAuthentication>([
        { $match: { tokenHash: hashSessionToken(token) } },
        { $limit: 1 },
        {
          $lookup: {
            from: this.userModel.collection.name,
            localField: 'userId',
            foreignField: '_id',
            pipeline: [
              { $match: { status: UserStatus.Active } },
              { $project: { roles: 1, credentialVersion: 1 } },
            ],
            as: 'user',
          },
        },
        {
          $project: {
            credentialVersion: 1,
            expiresAt: 1,
            user: { $first: '$user' },
          },
        },
      ])
      .read('primary')
      .readConcern('snapshot')
      .option({ maxTimeMS: 10000, signal: AbortSignal.timeout(10000) })
      .exec();
    if (!session) {
      return null;
    }
    const now = new Date();
    if (session.expiresAt.getTime() <= now.getTime()) {
      await this.sessionModel
        .deleteOne({ _id: session._id, expiresAt: { $lte: now } })
        .exec();
      return null;
    }
    const { user } = session;
    if (
      !user ||
      !Number.isInteger(session.credentialVersion) ||
      user.credentialVersion !== session.credentialVersion
    ) {
      return null;
    }
    const roles = user.roles === undefined ? [USER_ROLE_USER] : user.roles;
    const userRoles = Array.isArray(roles) ? roles : [];
    const normalizedRoles = userRoles.filter((role): role is UserRole =>
      AUTHENTICATED_ROLES.includes(role as UserRole),
    );
    return {
      id: user._id.toString(),
      roles: normalizedRoles,
      sessionId: session._id.toString(),
      credentialVersion: session.credentialVersion,
    };
  }
}

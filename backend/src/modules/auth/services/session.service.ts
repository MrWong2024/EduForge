import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, type mongo, Types } from 'mongoose';
import { createHash, randomBytes } from 'crypto';
import { Session } from '../schemas/session.schema';
import { SESSION_TTL_MS } from '../auth.constants';
import { User, UserStatus } from '../../users/schemas/user.schema';
import type { UserRole } from '../../users/schemas/user-roles.constants';
import { requireUserRoles } from '../../users/schemas/user-roles.persistence';
import {
  runMongoTransaction,
  type MongoTransaction,
} from '../../../lib/mongo-transaction';

type SessionId = { _id: Types.ObjectId };
type QuotaAccountLean = { _id: Types.ObjectId; roles?: unknown };
type AdmittedUserSession = { sessionToken: string; roles: UserRole[] };

export const isSessionToken = (token: unknown): token is string =>
  typeof token === 'string' &&
  token.length === 64 &&
  /^[a-f0-9]{64}$/.test(token);

export const hashSessionToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

@Injectable()
export class SessionService {
  private readonly maxSessionsPerUser = 5;

  constructor(
    @InjectModel(Session.name) private readonly sessionModel: Model<Session>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
  ) {}

  async createUserSession(
    userId: Types.ObjectId,
    credentialVersion: number,
  ): Promise<AdmittedUserSession | null> {
    const sessionToken = randomBytes(32).toString('hex');
    const sessionId = new Types.ObjectId();
    const tokenHash = hashSessionToken(sessionToken);
    return runMongoTransaction(
      this.sessionModel.db,
      async (transaction) => {
        const account = await this.coordinateQuota(
          userId,
          credentialVersion,
          transaction,
          'roles',
        );
        if (!account) return null;
        const roles = requireUserRoles(account.roles);
        const insertOptions = {
          session: transaction.session,
          timeoutMS: transaction.remainingMs(),
        } satisfies mongo.BulkWriteOptions;
        await this.sessionModel.insertMany(
          [
            {
              _id: sessionId,
              userId,
              tokenHash,
              credentialVersion,
              expiresAt: new Date(Date.now() + SESSION_TTL_MS),
            },
          ],
          insertOptions,
        );
        await this.pruneUserSessions(userId, credentialVersion, transaction);
        return { sessionToken, roles };
      },
      { snapshot: true },
    );
  }

  private async coordinateQuota(
    userId: Types.ObjectId,
    credentialVersion: number,
    transaction: MongoTransaction,
    projection: '_id' | 'roles',
  ): Promise<QuotaAccountLean | null> {
    // A real write to the User serializes quota changes and conflicts with
    // credential changes, without changing the account's business timestamp.
    return this.userModel
      .findOneAndUpdate(
        { _id: userId, status: UserStatus.Active, credentialVersion },
        { $inc: { __v: 1 } },
        {
          session: transaction.session,
          timeoutMS: transaction.remainingMs(),
          timestamps: false,
          returnDocument: 'after',
        },
      )
      .select(projection)
      .lean<QuotaAccountLean>()
      .exec();
  }

  private async pruneUserSessions(
    userId: Types.ObjectId,
    credentialVersion: number,
    transaction: MongoTransaction,
  ): Promise<void> {
    const scope = {
      userId,
      credentialVersion,
      expiresAt: { $gt: new Date(Date.now()) },
    };
    // A promotion wins ties with new sessions created in the same millisecond
    // even if its original ObjectId is older.
    const staleSessions = await this.sessionModel
      .aggregate<SessionId>([
        { $match: scope },
        {
          $project: {
            admittedAt: { $ifNull: ['$updatedAt', '$createdAt'] },
            wasPromoted: {
              $ne: [
                { $ifNull: ['$updatedAt', '$createdAt', null] },
                { $ifNull: ['$createdAt', null] },
              ],
            },
          },
        },
        { $sort: { admittedAt: -1, wasPromoted: -1, _id: -1 } },
        { $skip: this.maxSessionsPerUser },
        { $project: { _id: 1 } },
      ])
      .read('primary')
      .session(transaction.session)
      .option(transaction.readOptions())
      .exec();
    if (staleSessions.length > 0) {
      await this.sessionModel
        .deleteMany(
          {
            ...scope,
            _id: { $in: staleSessions.map((session) => session._id) },
          },
          {
            session: transaction.session,
            timeoutMS: transaction.remainingMs(),
          },
        )
        .exec();
    }
  }

  async deleteSession(token: unknown): Promise<void> {
    if (!isSessionToken(token)) {
      return;
    }
    await this.sessionModel
      .deleteOne({ tokenHash: hashSessionToken(token) })
      .exec();
  }

  async clearUserSessionsBeforeVersion(
    userId: Types.ObjectId | string,
    newVersion: number,
  ): Promise<void> {
    const normalizedUserId =
      typeof userId === 'string' ? new Types.ObjectId(userId) : userId;
    await this.sessionModel
      .deleteMany({
        userId: normalizedUserId,
        credentialVersion: { $lt: newVersion },
      })
      .exec();
  }

  async promoteCurrentSession(
    userId: Types.ObjectId | string,
    sessionId: string,
    oldVersion: number,
    newVersion: number,
  ): Promise<boolean> {
    const normalizedUserId =
      typeof userId === 'string' ? new Types.ObjectId(userId) : userId;
    return runMongoTransaction(
      this.sessionModel.db,
      async (transaction) => {
        if (
          !(await this.coordinateQuota(
            normalizedUserId,
            newVersion,
            transaction,
            '_id',
          ))
        ) {
          return false;
        }
        const result = await this.sessionModel
          .updateOne(
            {
              _id: sessionId,
              userId: normalizedUserId,
              credentialVersion: oldVersion,
              expiresAt: { $gt: new Date() },
            },
            { $set: { credentialVersion: newVersion } },
            {
              session: transaction.session,
              timeoutMS: transaction.remainingMs(),
              upsert: false,
            },
          )
          .exec();
        if (result.matchedCount !== 1) return false;
        await this.pruneUserSessions(normalizedUserId, newVersion, transaction);
        return true;
      },
      { snapshot: true },
    );
  }
}

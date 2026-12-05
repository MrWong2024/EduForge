import { InternalServerErrorException, Logger } from '@nestjs/common';
import { Model, mongo, Types } from 'mongoose';
import { User, UserStatus } from '../../users/schemas/user.schema';
import { Session } from '../schemas/session.schema';
import { hashSessionToken, SessionService } from './session.service';

type Row = Pick<Session, 'userId' | 'credentialVersion' | 'expiresAt'> & {
  _id: Types.ObjectId;
  tokenHash: string;
  createdAt?: unknown;
  updatedAt?: unknown;
};

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

function fixture() {
  const userId = new Types.ObjectId();
  const otherAccount = new Types.ObjectId();
  const version = 3;
  const expires = new Date(Date.now() + 60_000);
  const row = (
    userId: Types.ObjectId,
    version: number,
    expiresAt: Date,
    at = new Date(0),
  ): Row => ({
    _id: new Types.ObjectId(),
    userId,
    credentialVersion: version,
    expiresAt,
    tokenHash: '',
    createdAt: at,
    updatedAt: at,
  });
  const original = Array.from({ length: 5 }, (_, index) =>
    row(userId, version, expires, new Date(index)),
  );
  const excluded = [
    row(otherAccount, version, expires),
    row(userId, version - 1, expires),
    row(userId, version, new Date(0)),
  ];
  const committed = [...original, ...excluded];
  const observed: Array<Types.ObjectId[]> = [];

  function actor(
    roles: unknown = ['student', 'teacher'],
    expectedProjection: '_id' | 'roles' = 'roles',
  ) {
    const inserts: Row[] = [];
    let deletes: Types.ObjectId[] = [];
    let pending: Row | undefined;
    const end = barrier();
    const session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(async () => {
        for (const id of deletes) {
          const index = committed.findIndex((doc) => doc._id.equals(id));
          if (index >= 0) committed.splice(index, 1);
        }
        if (pending) committed.push(pending);
        pending = undefined;
        deletes = [];
        await Promise.resolve();
      }),
      abortTransaction: jest.fn(() => {
        pending = undefined;
        deletes = [];
        return Promise.resolve();
      }),
      inTransaction: () => true,
      endSession: jest.fn(() => {
        pending = undefined;
        end.release();
        return Promise.resolve();
      }),
    };
    const acquire = jest.fn(() => Promise.resolve());
    const beforeAggregate = jest.fn(() => Promise.resolve());
    const findOneAndUpdate = jest.fn(
      (
        filter: {
          _id: Types.ObjectId;
          status: UserStatus;
          credentialVersion: number;
        },
        update: object,
        options: object,
      ) => ({
        select: (projection: string) => ({
          lean: () => ({
            exec: async () => {
              expect(projection).toBe(expectedProjection);
              expect(update).toEqual({ $inc: { __v: 1 } });
              expect(options).toMatchObject({
                session,
                timestamps: false,
                returnDocument: 'after',
              });
              await acquire();
              const matched =
                filter._id.equals(userId) &&
                filter.status === UserStatus.Active &&
                filter.credentialVersion === version;
              return matched ? { _id: userId, roles } : null;
            },
          }),
        }),
      }),
    );
    const insertMany = jest.fn(([candidate]: Row[], options: object) => {
      expect(options).toMatchObject({ session });
      const at = new Date();
      pending = { ...candidate, createdAt: at, updatedAt: at };
      inserts.push(pending);
      return Promise.resolve();
    });
    const updateOne = jest.fn(() => ({
      exec: () => Promise.resolve({ matchedCount: 0, modifiedCount: 0 }),
    }));
    const aggregate = jest.fn((pipeline: unknown[]) => {
      const query = {
        read: jest.fn().mockReturnThis(),
        session: (actual: unknown) => {
          expect(actual).toBe(session);
          return query;
        },
        option: jest.fn().mockReturnThis(),
        exec: async () => {
          expect(pipeline).toEqual([
            {
              $match: {
                userId,
                credentialVersion: version,
                expiresAt: { $gt: expect.any(Date) as unknown },
              },
            },
            { $project: { _id: 1, createdAt: 1, updatedAt: 1 } },
          ]);
          const visible = [
            ...committed.filter(
              (doc) =>
                doc.userId.equals(userId) &&
                doc.credentialVersion === version &&
                doc.expiresAt.getTime() > Date.now(),
            ),
            ...(pending ? [pending] : []),
          ];
          observed.push(visible.map((doc) => doc._id));
          await beforeAggregate();
          return visible.map(({ _id, createdAt, updatedAt }) => ({
            _id,
            createdAt,
            updatedAt,
          }));
        },
      };
      return query;
    });
    const deleteMany = jest.fn(
      (filter: { _id: { $in: Types.ObjectId[] } }, options: object) => {
        expect(options).toMatchObject({ session });
        deletes = filter._id.$in;
        return { exec: () => Promise.resolve() };
      },
    );
    const service = new SessionService(
      {
        db: { startSession: () => Promise.resolve(session) },
        insertMany,
        updateOne,
        aggregate,
        deleteMany,
      } as unknown as Model<Session>,
      { findOneAndUpdate } as unknown as Model<User>,
    );
    return {
      service,
      session,
      inserts,
      insertMany,
      updateOne,
      aggregate,
      deleteMany,
      acquire,
      beforeAggregate,
      end,
    };
  }

  return { userId, version, original, excluded, committed, observed, actor };
}

describe('SessionService quota admission', () => {
  it.each([0, 1])(
    'promotes by atomic match count %i even when modifiedCount is zero',
    async (matchedCount) => {
      const data = fixture();
      const attempt = data.actor(undefined, '_id');
      const source = data.excluded[1];
      attempt.updateOne.mockReturnValueOnce({
        exec: () => Promise.resolve({ matchedCount, modifiedCount: 0 }),
      });

      await expect(
        attempt.service.promoteCurrentSession(
          data.userId.toHexString(),
          source._id.toHexString(),
          source.credentialVersion,
          data.version,
        ),
      ).resolves.toBe(matchedCount === 1);

      expect(attempt.updateOne).toHaveBeenCalledTimes(1);
      expect(attempt.updateOne).toHaveBeenCalledWith(
        {
          _id: source._id.toHexString(),
          userId: data.userId,
          credentialVersion: source.credentialVersion,
          expiresAt: { $gt: expect.any(Date) as unknown },
        },
        { $set: { credentialVersion: data.version } },
        {
          session: attempt.session,
          timeoutMS: expect.any(Number) as unknown,
          upsert: false,
        },
      );
      expect(attempt.aggregate).toHaveBeenCalledTimes(matchedCount);
      expect(attempt.session.commitTransaction).toHaveBeenCalledTimes(1);
    },
  );

  it('does not create or evict any exact session IDs after the credential check fails', async () => {
    const data = fixture();
    const attempt = data.actor();
    const originalIds = data.committed.map((doc) => doc._id);

    await expect(
      attempt.service.createUserSession(data.userId, data.version - 1),
    ).resolves.toBeNull();

    expect(data.committed.map((doc) => doc._id)).toEqual(originalIds);
    expect(attempt.insertMany).not.toHaveBeenCalled();
    expect(attempt.aggregate).not.toHaveBeenCalled();
    expect(attempt.deleteMany).not.toHaveBeenCalled();
  });

  it('aborts quota coordination before creating or evicting sessions when roles are invalid', async () => {
    const data = fixture();
    const attempt = data.actor(['teacher', 'unknown']);
    const original = [...data.committed];
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      await expect(
        attempt.service.createUserSession(data.userId, data.version),
      ).rejects.toThrow(InternalServerErrorException);
      expect(log.mock.calls).toEqual([['User.roles']]);
      expect(attempt.session.abortTransaction).toHaveBeenCalledTimes(1);
      expect(attempt.session.commitTransaction).not.toHaveBeenCalled();
      expect(data.committed).toEqual(original);
      expect(attempt.insertMany).not.toHaveBeenCalled();
      expect(attempt.aggregate).not.toHaveBeenCalled();
      expect(attempt.deleteMany).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['missing createdAt', 'createdAt', undefined],
    ['missing updatedAt', 'updatedAt', undefined],
    ['null', 'createdAt', null],
    ['date-like string', 'updatedAt', '2026-01-01T00:00:00.000Z'],
    ['array', 'updatedAt', [new Date(2)]],
    ['invalid Date', 'createdAt', new Date(NaN)],
    ['reversed dates', 'updatedAt', new Date(-1)],
  ] as const)(
    'aborts admission for %s even below the session limit',
    async (_label, field, value) => {
      const data = fixture();
      const existing = data.original[0];
      if (value === undefined) delete existing[field];
      else existing[field] = value;
      data.committed.splice(1, data.original.length - 1);
      const before = [...data.committed];
      const attempt = data.actor();
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      try {
        await expect(
          attempt.service.createUserSession(data.userId, data.version),
        ).rejects.toThrow(InternalServerErrorException);
        expect(log.mock.calls).toEqual([[`Session.${field}`]]);
        expect(attempt.aggregate).toHaveBeenCalledTimes(1);
        expect(attempt.session.abortTransaction).toHaveBeenCalledTimes(1);
        expect(attempt.session.commitTransaction).not.toHaveBeenCalled();
        expect(attempt.deleteMany).not.toHaveBeenCalled();
        expect(data.committed).toEqual(before);
      } finally {
        log.mockRestore();
      }
    },
  );

  it('accepts equal creation and update timestamps below the session limit', async () => {
    const data = fixture();
    data.committed.splice(1, data.original.length - 1);
    const attempt = data.actor();

    await expect(
      attempt.service.createUserSession(data.userId, data.version),
    ).resolves.not.toBeNull();
    expect(attempt.aggregate).toHaveBeenCalledTimes(1);
    expect(attempt.deleteMany).not.toHaveBeenCalled();
    expect(data.committed).toEqual([
      data.original[0],
      ...data.excluded,
      attempt.inserts[0],
    ]);
  });

  it('preserves exact committed sessions while one candidate is pending and excludes it from the next trim after rollback', async () => {
    const data = fixture();
    const first = data.actor();
    const second = data.actor();
    const firstInTrim = barrier();
    const secondAtAccount = barrier();
    const settleFirst = barrier();
    const denied = new Error('admission rolled back before commit');
    first.beforeAggregate.mockImplementationOnce(async () => {
      firstInTrim.release();
      await settleFirst.reached;
      throw denied;
    });
    second.acquire.mockImplementationOnce(async () => {
      secondAtAccount.release();
      await first.end.reached;
    });
    const rejected = first.service.createUserSession(data.userId, data.version);
    const failure = expect(rejected).rejects.toBe(denied);
    let accepted: ReturnType<SessionService['createUserSession']> | undefined;
    try {
      await firstInTrim.reached;
      accepted = second.service.createUserSession(data.userId, data.version);
      void accepted.catch(() => undefined);
      await secondAtAccount.reached;
      expect(data.committed).toEqual([...data.original, ...data.excluded]);
      expect(data.observed).toEqual([
        [...data.original.map((doc) => doc._id), first.inserts[0]._id],
      ]);
      expect(second.insertMany).not.toHaveBeenCalled();
    } finally {
      settleFirst.release();
      await Promise.allSettled([failure, accepted]);
    }
    await failure;
    const admission = await accepted;
    if (!admission) throw new Error('expected one admitted session');
    expect(admission.roles).toEqual(['student', 'teacher']);
    expect(data.observed[1]).toEqual([
      ...data.original.map((doc) => doc._id),
      second.inserts[0]._id,
    ]);
    expect(data.committed).toEqual([
      ...data.original.slice(1),
      ...data.excluded,
      {
        ...second.inserts[0],
        tokenHash: hashSessionToken(admission.sessionToken),
      },
    ]);
  });

  it('reuses the candidate identity and hash on a confirmed transient rollback', async () => {
    const data = fixture();
    const attempt = data.actor();
    const conflict = new mongo.MongoServerError({
      message: 'write conflict',
      code: 112,
    });
    conflict.addErrorLabel(mongo.MongoErrorLabel.TransientTransactionError);
    attempt.beforeAggregate.mockRejectedValueOnce(conflict);

    const admission = await attempt.service.createUserSession(
      data.userId,
      data.version,
    );

    if (!admission)
      throw new Error('expected transaction retry to admit one session');
    expect(attempt.session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(attempt.session.commitTransaction).toHaveBeenCalledTimes(1);
    expect(
      attempt.inserts.map(({ _id, tokenHash }) => ({ _id, tokenHash })),
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        _id: attempt.inserts[0]._id,
        tokenHash: hashSessionToken(admission.sessionToken),
      })),
    );
    expect(data.committed.map((doc) => doc._id)).toEqual([
      ...data.original.slice(1).map((doc) => doc._id),
      ...data.excluded.map((doc) => doc._id),
      attempt.inserts[0]._id,
    ]);
  });
});

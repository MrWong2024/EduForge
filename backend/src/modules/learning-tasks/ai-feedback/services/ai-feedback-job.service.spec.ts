import { Types, type Model } from 'mongoose';
import type { ClassroomReadSnapshot } from '../../../../lib/classroom-task-transaction';
import type { MongoTransaction } from '../../../../lib/mongo-transaction';
import { AiFeedbackStatus } from '../interfaces/ai-feedback-status.enum';
import {
  type AiFeedbackJob,
  AiFeedbackJobStatus,
} from '../schemas/ai-feedback-job.schema';
import { AiFeedbackJobService } from './ai-feedback-job.service';

function stubJobRead(submissionId: Types.ObjectId, status: unknown) {
  const query = {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    read: jest.fn().mockReturnThis(),
    session: jest.fn().mockReturnThis(),
    setOptions: jest
      .fn<unknown, [ReturnType<MongoTransaction['readOptions']>]>()
      .mockReturnThis(),
    exec: jest.fn().mockResolvedValue([{ submissionId, status }]),
  };
  const find = jest.fn().mockReturnValue(query);
  const findOne = jest.fn().mockReturnValue(query);
  return {
    model: { find, findOne } as unknown as Model<AiFeedbackJob>,
    find,
    findOne,
    query,
  };
}

describe('AiFeedbackJobService.getReviewJob', () => {
  it('makes a fresh primary read with the transaction deadline and no session', async () => {
    const submissionId = new Types.ObjectId();
    const job = { submissionId, status: AiFeedbackJobStatus.Running };
    const { model, findOne, query } = stubJobRead(submissionId, job.status);
    query.exec.mockResolvedValueOnce(job);
    const { signal } = new AbortController();
    const options = { maxTimeMS: 112, signal };
    const readOptions = jest.fn(() => options);

    const result = await new AiFeedbackJobService(model).getReviewJob(
      submissionId,
      undefined,
      { readOptions },
    );

    expect(result).toBe(job);
    expect(findOne).toHaveBeenCalledWith({ submissionId });
    expect(query.read).toHaveBeenCalledWith('primary');
    expect(query.session).not.toHaveBeenCalled();
    expect(readOptions).toHaveBeenCalledTimes(1);
    expect(readOptions.mock.invocationCallOrder[0]).toBeGreaterThan(
      query.lean.mock.invocationCallOrder[0],
    );
    expect(readOptions.mock.invocationCallOrder[0]).toBeLessThan(
      query.exec.mock.invocationCallOrder[0],
    );
    expect(query.setOptions).toHaveBeenCalledWith(options);
    expect(query.setOptions.mock.calls[0][0]).toBe(options);
  });

  it('does not dispatch the review read if the shared deadline has expired', async () => {
    const submissionId = new Types.ObjectId();
    const { model, query } = stubJobRead(
      submissionId,
      AiFeedbackJobStatus.Running,
    );
    const timeout = new DOMException('The operation timed out', 'TimeoutError');
    const signal = AbortSignal.abort(timeout);
    const readOptions = jest.fn(() => {
      signal.throwIfAborted();
      return { maxTimeMS: 1, signal };
    });

    await expect(
      new AiFeedbackJobService(model).getReviewJob(submissionId, undefined, {
        readOptions,
      }),
    ).rejects.toBe(timeout);
    expect(readOptions).toHaveBeenCalledTimes(1);
    expect(query.exec).not.toHaveBeenCalled();
  });
});

describe('AiFeedbackJobService.getStatusMapBySubmissionIds', () => {
  it.each([undefined, 'primary'] as const)(
    'reads from the default model without a snapshot (%s)',
    async (readPreference) => {
      const submissionId = new Types.ObjectId();
      const { model, find, query } = stubJobRead(
        submissionId,
        AiFeedbackJobStatus.Running,
      );
      const service = new AiFeedbackJobService(model);

      const result = await service.getStatusMapBySubmissionIds(
        [submissionId],
        readPreference,
      );

      expect(result).toEqual(
        new Map([[submissionId.toHexString(), AiFeedbackStatus.Running]]),
      );
      expect(find).toHaveBeenCalledWith({
        submissionId: { $in: [submissionId] },
      });
      expect(query.select).toHaveBeenCalledWith('submissionId status');
      expect(query.read.mock.calls).toEqual(
        readPreference ? [[readPreference]] : [],
      );
      expect(query.session).not.toHaveBeenCalled();
      expect(query.setOptions).not.toHaveBeenCalled();
    },
  );

  it('uses the snapshot model, session and read options together', async () => {
    const submissionId = new Types.ObjectId();
    const defaultRead = stubJobRead(submissionId, AiFeedbackJobStatus.Running);
    const snapshotRead = stubJobRead(
      submissionId,
      AiFeedbackJobStatus.Succeeded,
    );
    const model = jest.fn(() => snapshotRead.model);
    const session = {};
    const readOptions = {
      maxTimeMS: 112,
      signal: new AbortController().signal,
    };
    const snapshot = {
      model,
      session,
      readOptions: () => readOptions,
    } as unknown as ClassroomReadSnapshot;
    const service = new AiFeedbackJobService(defaultRead.model);

    const result = await service.getStatusMapBySubmissionIds(
      [submissionId],
      'primary',
      snapshot,
    );

    expect(result).toEqual(
      new Map([[submissionId.toHexString(), AiFeedbackStatus.Succeeded]]),
    );
    expect(model).toHaveBeenCalledWith(defaultRead.model);
    expect(defaultRead.find).not.toHaveBeenCalled();
    expect(snapshotRead.find).toHaveBeenCalledWith({
      submissionId: { $in: [submissionId] },
    });
    expect(snapshotRead.query.read).toHaveBeenCalledWith('primary');
    expect(snapshotRead.query.session).toHaveBeenCalledWith(session);
    expect(snapshotRead.query.setOptions).toHaveBeenCalledWith(readOptions);
  });

  it.each([undefined, ['DEAD'], 'NOT_REQUESTED'])(
    'rejects a selected Job with an invalid status (%p)',
    async (status) => {
      const submissionId = new Types.ObjectId();
      const { model } = stubJobRead(submissionId, status);
      await expect(
        new AiFeedbackJobService(model).getStatusMapBySubmissionIds([
          submissionId,
        ]),
      ).rejects.toThrow('Internal Server Error');
    },
  );
});

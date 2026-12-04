import { Types, type Model } from 'mongoose';
import type { ClassroomReadSnapshot } from '../../../../lib/classroom-task-transaction';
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
    setOptions: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([{ submissionId, status }]),
  };
  const find = jest.fn().mockReturnValue(query);
  return { model: { find } as unknown as Model<AiFeedbackJob>, find, query };
}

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

import { type Model, Types } from 'mongoose';
import type { ClassroomReadSnapshot } from '../../../../lib/classroom-task-transaction';
import {
  Enrollment,
  EnrollmentRole,
  EnrollmentStatus,
} from '../schemas/enrollment.schema';
import { EnrollmentService } from './enrollment.service';

describe('EnrollmentService.listActiveStudentIdsGroupedByClassroomIds', () => {
  const classroomA = new Types.ObjectId();
  const classroomB = new Types.ObjectId();
  const emptyClassroom = new Types.ObjectId();
  const studentA = new Types.ObjectId();
  const studentB = new Types.ObjectId();
  const classroomIds = [classroomA, classroomB, emptyClassroom];
  const expectedFilter = {
    classroomId: { $in: classroomIds },
    role: EnrollmentRole.Student,
    status: EnrollmentStatus.Active,
  };
  const expectedGroups = new Map([
    [
      classroomA.toString(),
      new Set([studentA.toString(), studentB.toString()]),
    ],
    [classroomB.toString(), new Set([studentA.toString()])],
  ]);

  function createFixture() {
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      setOptions: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([
        { classroomId: classroomA, userId: studentA },
        { classroomId: classroomA, userId: studentA },
        { classroomId: classroomA, userId: studentB },
        { classroomId: classroomB, userId: studentA },
      ]),
    };
    const defaultFind = jest.fn().mockReturnValue(query);
    const namedFind = jest.fn().mockReturnValue(query);
    const defaultModel = { find: defaultFind } as unknown as Model<Enrollment>;
    const namedModel = { find: namedFind } as unknown as Model<Enrollment>;
    const model = jest.fn().mockReturnValue(namedModel);
    const readOptions = jest.fn(() => ({
      maxTimeMS: 900,
      signal: new AbortController().signal,
    }));
    const snapshot: ClassroomReadSnapshot = {
      model,
      readOptions,
      session: {} as ClassroomReadSnapshot['session'],
      remainingMs: jest.fn(),
      referenceTime: new Date(),
    };
    return {
      service: new EnrollmentService(defaultModel),
      defaultFind,
      defaultModel,
      namedFind,
      query,
      model,
      readOptions,
      snapshot,
    };
  }

  it('groups unique active student IDs using the default model', async () => {
    const { service, defaultFind, namedFind, query } = createFixture();

    await expect(
      service.listActiveStudentIdsGroupedByClassroomIds(classroomIds),
    ).resolves.toEqual(expectedGroups);
    expect(defaultFind).toHaveBeenCalledWith(expectedFilter);
    expect(namedFind).not.toHaveBeenCalled();
    expect(query.session).not.toHaveBeenCalled();
    expect(query.setOptions).not.toHaveBeenCalled();
    expect(query.exec).toHaveBeenCalledTimes(1);
  });

  it('uses the snapshot model, session and read options for the same grouping', async () => {
    const {
      service,
      defaultFind,
      defaultModel,
      namedFind,
      query,
      model,
      readOptions,
      snapshot,
    } = createFixture();

    await expect(
      service.listActiveStudentIdsGroupedByClassroomIds(classroomIds, snapshot),
    ).resolves.toEqual(expectedGroups);
    expect(model).toHaveBeenCalledWith(defaultModel);
    expect(namedFind).toHaveBeenCalledWith(expectedFilter);
    expect(defaultFind).not.toHaveBeenCalled();
    expect(query.session).toHaveBeenCalledWith(snapshot.session);
    expect(readOptions).toHaveBeenCalledTimes(1);
    expect(query.setOptions).toHaveBeenCalledWith(
      readOptions.mock.results[0].value,
    );
    expect(query.exec).toHaveBeenCalledTimes(1);
  });

  it('returns an empty grouping without querying either model for an empty page', async () => {
    const { service, defaultFind, model, snapshot } = createFixture();

    await expect(
      service.listActiveStudentIdsGroupedByClassroomIds([], snapshot),
    ).resolves.toEqual(new Map());
    expect(defaultFind).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
  });
});

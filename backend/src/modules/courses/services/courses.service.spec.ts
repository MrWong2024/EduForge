import { Mongoose, Types } from 'mongoose';
import { persistedCourseLabelIsValidExpression } from '../course-persisted-label';
import { CourseSchema, CourseStatus } from '../schemas/course.schema';
import { CoursesService } from './courses.service';

describe('CoursesService persisted response fields', () => {
  const setup = (
    createdAt: unknown,
    updatedAt: unknown,
    courseLabel?: unknown,
  ) => {
    const teacherId = new Types.ObjectId();
    const id = new Types.ObjectId();
    const ownedRow = {
      _id: id,
      __v: 7,
      code: 'CS-001',
      name: 'Course',
      term: '2026',
      status: CourseStatus.Active,
      createdBy: teacherId,
      createdAt,
      updatedAt,
      ...(courseLabel !== undefined && { courseLabel }),
    };
    const courseQuery = {
      lean: () => ({ exec: () => Promise.resolve(ownedRow) }),
    };
    const courseModel = {
      findOne: jest.fn(() => ({ select: () => courseQuery })),
    };
    const userModel = {
      findById: jest.fn(() => ({
        select: () => ({
          lean: () => ({ exec: () => Promise.resolve({ roles: ['teacher'] }) }),
        }),
      })),
    };
    const service = new CoursesService(
      courseModel as never,
      {} as never,
      userModel as never,
      {} as never,
    );
    return service.getCourse(id.toHexString(), teacherId.toHexString());
  };

  it('returns the stored pre-epoch and epoch dates', async () => {
    const createdAt = new Date(-1);
    const updatedAt = new Date(0);
    await expect(setup(createdAt, updatedAt)).resolves.toMatchObject({
      version: 7,
      createdAt,
      updatedAt,
    });
  });

  it('preserves the explicit unclassified enum and permits an omitted label', async () => {
    await expect(
      setup(new Date(0), new Date(0), '未分类'),
    ).resolves.toMatchObject({ courseLabel: '未分类' });
    await expect(setup(new Date(0), new Date(0))).resolves.toMatchObject({
      courseLabel: undefined,
    });
  });
});

describe('CoursesService updateCourse', () => {
  it('reads the owned course on primary before the write and after a miss', async () => {
    const teacherId = new Types.ObjectId();
    const courseId = new Types.ObjectId();
    const initial = {
      _id: courseId,
      __v: 4,
      code: 'CS-001',
      name: 'A',
      term: '2026',
      status: CourseStatus.Active,
      createdBy: teacherId,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const updatedAt = new Date('2026-01-01T01:00:00.000Z');
    const reread = { ...initial, name: 'B', __v: 5, updatedAt };
    const firstQuery = {
      read: jest.fn(),
      select: jest.fn(),
      lean: jest.fn(),
      exec: jest.fn().mockResolvedValue(initial),
    };
    const secondQuery = {
      read: jest.fn(),
      select: jest.fn(),
      lean: jest.fn(),
      exec: jest.fn().mockResolvedValue(reread),
    };
    firstQuery.read.mockReturnValue(firstQuery);
    firstQuery.select.mockReturnValue(firstQuery);
    firstQuery.lean.mockReturnValue(firstQuery);
    secondQuery.read.mockReturnValue(secondQuery);
    secondQuery.select.mockReturnValue(secondQuery);
    secondQuery.lean.mockReturnValue(secondQuery);
    const courseModel = {
      findOne: jest
        .fn()
        .mockReturnValueOnce(firstQuery)
        .mockReturnValueOnce(secondQuery),
      findOneAndUpdate: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest
            .fn()
            .mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
        }),
      }),
    };
    const userQuery = {
      select: jest.fn(),
      lean: jest.fn(),
      exec: jest.fn().mockResolvedValue({ roles: ['teacher'] }),
    };
    userQuery.select.mockReturnValue(userQuery);
    userQuery.lean.mockReturnValue(userQuery);
    const userModel = { findById: jest.fn().mockReturnValue(userQuery) };
    const service = new CoursesService(
      courseModel as never,
      {} as never,
      userModel as never,
      {} as never,
    );

    await expect(
      service.updateCourse(
        courseId.toHexString(),
        { expectedVersion: 4, name: 'B', code: ' CS-001 ' },
        teacherId.toHexString(),
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'RECORD_VERSION_CONFLICT' },
    });
    expect(courseModel.findOne.mock.calls).toEqual([
      [{ _id: courseId.toHexString(), createdBy: teacherId }],
      [{ _id: courseId.toHexString(), createdBy: teacherId }],
    ]);
    expect(courseModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(courseModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: courseId.toHexString(),
        createdBy: teacherId,
        status: { $in: [CourseStatus.Active] },
        $and: [
          { $expr: { $eq: ['$__v', 4] } },
          { $expr: persistedCourseLabelIsValidExpression },
        ],
      }),
      { $set: { name: 'B' }, $inc: { __v: 1 } },
      { returnDocument: 'after', runValidators: true },
    );
    for (const query of [firstQuery, secondQuery]) {
      expect(query.read).toHaveBeenCalledWith('primary');
      expect(query.lean).toHaveBeenCalledTimes(1);
      expect(query.exec).toHaveBeenCalledTimes(1);
    }
  });
});

it('does not hydrate a missing course status as ACTIVE', () => {
  const CourseModel = new Mongoose().model('Course', CourseSchema);
  expect(
    CourseModel.hydrate({ _id: new Types.ObjectId() }).status,
  ).toBeUndefined();
});

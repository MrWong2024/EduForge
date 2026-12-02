import { Mongoose, Types } from 'mongoose';
import { CourseSchema, CourseStatus } from '../schemas/course.schema';
import { CoursesService } from './courses.service';

describe('CoursesService updateCourse', () => {
  it('reads the owned course on primary before the write and after a miss', async () => {
    const teacherId = new Types.ObjectId();
    const courseId = new Types.ObjectId();
    const initial = {
      _id: courseId,
      code: 'CS-001',
      name: 'A',
      term: '2026',
      status: CourseStatus.Active,
      createdBy: teacherId,
    };
    const updatedAt = new Date('2026-01-01T01:00:00.000Z');
    const reread = { ...initial, name: 'B', updatedAt };
    const firstQuery = {
      read: jest.fn(),
      lean: jest.fn(),
      exec: jest.fn().mockResolvedValue(initial),
    };
    const secondQuery = {
      read: jest.fn(),
      lean: jest.fn(),
      exec: jest.fn().mockResolvedValue(reread),
    };
    firstQuery.read.mockReturnValue(firstQuery);
    firstQuery.lean.mockReturnValue(firstQuery);
    secondQuery.read.mockReturnValue(secondQuery);
    secondQuery.lean.mockReturnValue(secondQuery);
    const courseModel = {
      findOne: jest
        .fn()
        .mockReturnValueOnce(firstQuery)
        .mockReturnValueOnce(secondQuery),
      findOneAndUpdate: jest.fn().mockReturnValue({
        lean: jest
          .fn()
          .mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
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
        { name: 'B' },
        teacherId.toHexString(),
      ),
    ).resolves.toMatchObject({ name: 'B', updatedAt });
    expect(courseModel.findOne.mock.calls).toEqual([
      [{ _id: courseId.toHexString(), createdBy: teacherId }],
      [{ _id: courseId.toHexString(), createdBy: teacherId }],
    ]);
    expect(courseModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(courseModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: { $in: [CourseStatus.Active], $not: { $type: 'array' } },
      }),
      { $set: { name: 'B' } },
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

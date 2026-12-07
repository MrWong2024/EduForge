import { ValidationPipe } from '@nestjs/common';
import { CreateTaskDto } from './create-task.dto';
import { UpdateTaskDto } from './update-task.dto';
import { TaskStatus } from '../schemas/task.schema';
const valid = [
  {
    archivePath: '教材/配套_C++.zip',
    entryPaths: ['chapter/说明.md', 'src/C++.cpp'],
  },
];
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

describe('task template PATCH original values', () => {
  it('keeps unprocessed description, complete rubric data, and reference order', async () => {
    const expected = {
      description: { value: '  first\n    second  ' },
      rubric: { value: { notes: 'visible', grading: { $literal: [3, 2] } } },
      aiContextRefs: { value: valid },
    };
    await expect(transform({ expected })).resolves.toMatchObject({ expected });
    await expect(
      transform({
        expected: { rubric: { value: null }, aiContextRefs: {} },
      }),
    ).resolves.toMatchObject({
      expected: { rubric: { value: null }, aiContextRefs: {} },
    });
  });

  it.each([
    null,
    [],
    { title: { value: 'unprotected' } },
    { description: null },
    { description: {} },
    { description: { value: null } },
    { description: { value: ' \n\t' } },
    { description: { value: 1 } },
    { rubric: { value: [] } },
    { rubric: { field: 'unexpected' } },
    { aiContextRefs: { value: {} } },
    { aiContextRefs: { value: null } },
    { aiContextRefs: { value: [{ ...valid[0], unexpected: true }] } },
    { aiContextRefs: { value: [...valid, ...valid] } },
    {
      aiContextRefs: {
        value: [{ archivePath: 'book/a.zip', entryPaths: ['../bad.txt'] }],
      },
    },
  ])('rejects an invalid condition structure %#', async (expected) => {
    await expect(transform({ expected })).rejects.toMatchObject({
      status: 400,
    });
  });
});
const create = {
  title: 'task',
  description: 'desc',
  knowledgeModule: 'unit',
};
const transform = (
  value: unknown,
  metatype: typeof UpdateTaskDto | typeof CreateTaskDto = UpdateTaskDto,
) => pipe.transform(value, { type: 'body', metatype });
describe('nested context DTO and PATCH contract', () => {
  it('rejects ARCHIVED in the formal create body', async () => {
    await expect(
      transform({ ...create, status: TaskStatus.Archived }, CreateTaskDto),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('preserves exact names and order in both formal DTOs', async () => {
    expect(
      await transform({ ...create, aiContextRefs: valid }, CreateTaskDto),
    ).toMatchObject({ aiContextRefs: valid });
    expect(await transform({ aiContextRefs: valid })).toMatchObject({
      aiContextRefs: valid,
    });
    expect(await transform({})).toMatchObject({ aiContextRefs: undefined });
    expect(await transform({ aiContextRefs: [] })).toMatchObject({
      aiContextRefs: [],
    });
  });
  it.each([
    null,
    {},
    [null],
    ['bad'],
    [{ archivePath: 'book/a.zip', entryPaths: [] }],
    [{ archivePath: 'book/a.zip', entryPaths: null }],
    [{ archivePath: 'book/a.zip', entryPaths: ['a.txt', 'a.txt'] }],
    [...valid, ...valid],
    [{ ...valid[0], unknown: 'forbidden' }],
    [{ archivePath: 'x'.repeat(1025), entryPaths: ['a.txt'] }],
    [{ archivePath: 'book/a.zip', entryPaths: [3] }],
  ])('rejects invalid nested structure %#', async (aiContextRefs) => {
    await expect(transform({ aiContextRefs })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      transform({ ...create, aiContextRefs }, CreateTaskDto),
    ).rejects.toMatchObject({ status: 400 });
  });
});

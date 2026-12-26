import { ValidationPipe } from '@nestjs/common';
import { ExpectedVersionDto } from '../../../common/dto/expected-version.dto';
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

describe('task template versioned writes', () => {
  it('preserves raw description, complete rubric data, and reference order', async () => {
    const body = {
      expectedVersion: 0,
      description: '  first\n    second  ',
      rubric: { notes: 'visible', grading: { $literal: [3, 2] } },
      aiContextRefs: valid,
    };
    await expect(transform(body)).resolves.toMatchObject(body);
  });

  it.each([0, 4, Number.MAX_SAFE_INTEGER])(
    'accepts the original numeric version %p',
    async (expectedVersion) => {
      for (const dto of [UpdateTaskDto, ExpectedVersionDto]) {
        await expect(
          transform({ expectedVersion }, dto),
        ).resolves.toMatchObject({
          expectedVersion,
        });
      }
    },
  );

  it.each(
    [
      undefined,
      null,
      '0',
      true,
      false,
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
      [],
      {},
    ].map((value) => [value]),
  )('rejects invalid versions %#', async (expectedVersion) => {
    for (const dto of [UpdateTaskDto, ExpectedVersionDto]) {
      await expect(transform({ expectedVersion }, dto)).rejects.toMatchObject({
        status: 400,
      });
    }
  });

  it.each([
    null,
    {},
    {
      description: { value: 'Existing' },
      rubric: { value: null },
      aiContextRefs: { value: valid },
    },
  ])('rejects retired original values %#', async (expected) => {
    await expect(
      transform({ expectedVersion: 0, expected }),
    ).rejects.toMatchObject({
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
  metatype:
    | typeof UpdateTaskDto
    | typeof CreateTaskDto
    | typeof ExpectedVersionDto = UpdateTaskDto,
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
    expect(
      await transform({ expectedVersion: 0, aiContextRefs: valid }),
    ).toMatchObject({
      aiContextRefs: valid,
    });
    expect(await transform({ expectedVersion: 0 })).toMatchObject({
      aiContextRefs: undefined,
    });
    expect(
      await transform({ expectedVersion: 0, aiContextRefs: [] }),
    ).toMatchObject({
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
    await expect(
      transform({ expectedVersion: 0, aiContextRefs }),
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      transform({ ...create, aiContextRefs }, CreateTaskDto),
    ).rejects.toMatchObject({ status: 400 });
  });
});

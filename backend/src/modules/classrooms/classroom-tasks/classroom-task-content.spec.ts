import {
  publicTaskContent,
  requireClassroomTaskSnapshot,
  requireClassroomTaskSnapshotKnowledgeModule,
  requireClassroomTaskSnapshotTitle,
  snapshotTask,
} from './classroom-task-content';
import { Task, TaskStatus } from '../../learning-tasks/schemas/task.schema';
import { Types } from 'mongoose';
it('deep copies internal references and explicitly projects public teaching fields', () => {
  const task: Task = {
    title: 'title',
    description: 'description',
    knowledgeModule: 'module',
    courseLabel: '通用编程',
    visibility: 'PRIVATE',
    difficulty: 'easy',
    rubric: { nested: { points: 1, details: {} } },
    status: TaskStatus.Published,
    createdBy: new Types.ObjectId(),
    aiContextRefs: [
      {
        archivePath: 'teacher/book.zip',
        entryPaths: ['teacher/guide.md', 'teacher/example.md'],
      },
      { archivePath: 'teacher/example.zip', entryPaths: ['lab.md'] },
    ],
  };
  const legacyTask = { ...task, stage: 4 };
  const snapshot = snapshotTask(legacyTask);
  expect(snapshot).not.toHaveProperty('stage');
  expect(snapshot).not.toHaveProperty('visibility');
  task.aiContextRefs![0].entryPaths.push('new.md');
  task.aiContextRefs![0].archivePath = 'new/book.zip';
  expect(snapshot.aiContextRefs).toEqual([
    {
      archivePath: 'teacher/book.zip',
      entryPaths: ['teacher/guide.md', 'teacher/example.md'],
    },
    { archivePath: 'teacher/example.zip', entryPaths: ['lab.md'] },
  ]);
  expect(publicTaskContent(requireClassroomTaskSnapshot(snapshot))).toEqual({
    title: 'title',
    description: 'description',
    knowledgeModule: 'module',
    courseLabel: '通用编程',
    difficulty: 'easy',
    rubric: { nested: { points: 1, details: {} } },
  });
  expect(publicTaskContent(snapshot)).not.toHaveProperty('aiContextRefs');
  const legacySnapshot = { ...snapshot, stage: 2 };
  expect(publicTaskContent(legacySnapshot)).not.toHaveProperty('stage');
});

it('validates only the requested teaching field in partial snapshots', () => {
  expect(requireClassroomTaskSnapshotTitle({ title: 'Frozen title' })).toBe(
    'Frozen title',
  );
  expect(
    requireClassroomTaskSnapshotKnowledgeModule({
      knowledgeModule: 'Frozen module',
    }),
  ).toBe('Frozen module');
  expect(() =>
    requireClassroomTaskSnapshotTitle([{ title: 'Frozen title' }]),
  ).toThrow('Internal Server Error');
  expect(() => requireClassroomTaskSnapshotKnowledgeModule({})).toThrow(
    'Internal Server Error',
  );
});

it.each(['Unknown course', ' 通用编程 ', '', null])(
  'rejects a persisted course label outside the exact enum: %p',
  (courseLabel) => {
    expect(() =>
      requireClassroomTaskSnapshot({
        title: 'Frozen title',
        description: 'Frozen description',
        knowledgeModule: 'Frozen module',
        courseLabel,
      }),
    ).toThrow('Internal Server Error');
  },
);

it('rejects extra persisted reference keys before copying them into a snapshot', () => {
  const reference = {
    archivePath: 'teacher/book.zip',
    entryPaths: ['guide.md'],
    unexpected: 'not part of a reference',
  };
  const task = {
    title: 'Frozen title',
    description: 'Frozen description',
    knowledgeModule: 'Frozen module',
    aiContextRefs: [reference],
    visibility: 'PRIVATE' as const,
    status: TaskStatus.Published,
    createdBy: new Types.ObjectId(),
  };
  expect(() => requireClassroomTaskSnapshot(task)).toThrow(
    'Internal Server Error',
  );
  expect(() => snapshotTask(task)).toThrow('Internal Server Error');
});

it('rejects duplicate entries in a persisted reference array', () => {
  expect(() =>
    requireClassroomTaskSnapshot({
      title: 'Frozen title',
      description: 'Frozen description',
      knowledgeModule: 'Frozen module',
      aiContextRefs: [
        {
          archivePath: 'teacher/book.zip',
          entryPaths: ['guide.md', 'guide.md'],
        },
      ],
    }),
  ).toThrow('Internal Server Error');
});

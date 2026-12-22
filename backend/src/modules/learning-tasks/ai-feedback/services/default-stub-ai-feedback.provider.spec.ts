import { DefaultStubAiFeedbackProvider } from './default-stub-ai-feedback.provider';

describe('DefaultStubAiFeedbackProvider', () => {
  const provider = new DefaultStubAiFeedbackProvider();
  const analyze = (codeText: string) =>
    provider.analyzeSubmission({
      submissionId: 'submission',
      classroomTaskId: 'classroom-task',
      taskId: 'task',
      taskTitle: 'Addition',
      taskDescription: 'Add two numbers.',
      attemptNo: 1,
      language: 'typescript',
      codeText,
    });

  it('keeps both kinds of INFO without tags', async () => {
    await expect(
      analyze('function add(a, b) { return a + b; }'),
    ).resolves.toEqual([
      {
        type: 'OTHER',
        severity: 'INFO',
        message: 'AI stub: no obvious issues detected.',
      },
    ]);
    await expect(analyze('// TODO: finish addition')).resolves.toEqual([
      {
        type: 'OTHER',
        severity: 'INFO',
        message: 'Found TODO markers; remember to resolve them.',
      },
    ]);
  });

  it('keeps short and empty code tags separate from TODO reminders', async () => {
    await expect(analyze('// TODO')).resolves.toEqual([
      {
        type: 'STYLE',
        severity: 'WARN',
        message: 'Code is very short; consider adding more detail.',
        tags: ['readability'],
      },
      {
        type: 'OTHER',
        severity: 'INFO',
        message: 'Found TODO markers; remember to resolve them.',
      },
    ]);
    await expect(analyze('')).resolves.toEqual([
      {
        type: 'SYNTAX',
        severity: 'ERROR',
        message: 'Code is empty.',
        tags: ['validation'],
      },
    ]);
  });
});

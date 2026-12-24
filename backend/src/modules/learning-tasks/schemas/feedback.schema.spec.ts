import { Mongoose, Types } from 'mongoose';
import { Feedback, FeedbackSchema, FeedbackSeverity } from './feedback.schema';

describe('Feedback source schema validation', () => {
  const FeedbackModel = new Mongoose().model<Feedback>(
    Feedback.name,
    FeedbackSchema,
  );

  const buildFeedback = (source: string) =>
    new FeedbackModel({
      submissionId: new Types.ObjectId(),
      source,
      ...(source === 'TEACHER' ? { createdBy: new Types.ObjectId() } : {}),
      severity: FeedbackSeverity.Info,
      message: 'Local feedback source validation.',
    });

  it('declares only the feedback identity and the two time indexes', () => {
    expect(FeedbackSchema.path('type')).toBeUndefined();
    expect(
      FeedbackSchema.indexes().map(([key, options]) => ({
        fields: Object.entries(key),
        unique: options.unique === true,
      })),
    ).toEqual([
      {
        fields: [
          ['submissionId', 1],
          ['source', 1],
          ['severity', 1],
          ['message', 1],
        ],
        unique: true,
      },
      {
        fields: [
          ['submissionId', 1],
          ['createdAt', 1],
        ],
        unique: false,
      },
      {
        fields: [
          ['submissionId', 1],
          ['source', 1],
          ['createdAt', -1],
        ],
        unique: false,
      },
    ]);
  });

  it.each(['AI', 'TEACHER'])('accepts %s as a feedback source', (source) => {
    expect(buildFeedback(source).validateSync()).toBeUndefined();
  });

  it.each(['SYSTEM', 'INVALID'])(
    'rejects %s as a feedback source',
    (source) => {
      const error = buildFeedback(source).validateSync();
      expect(error?.errors.source).toMatchObject({
        kind: 'enum',
        path: 'source',
        value: source,
      });
    },
  );
});

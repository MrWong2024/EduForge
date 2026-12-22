import { FeedbackSeverity, FeedbackType } from '../../schemas/feedback.schema';
import { normalizeFeedbackItems } from './feedback-normalizer';

describe('normalizeFeedbackItems', () => {
  const info = {
    type: FeedbackType.Other,
    severity: FeedbackSeverity.Info,
    message: '空列表会返回空结果。',
    suggestion: '还可以尝试比较两种实现。',
    scoreHint: 90,
  };

  it('preserves INFO fields without carrying problem tags into other items', () => {
    const warning = {
      type: FeedbackType.Style,
      severity: FeedbackSeverity.Warn,
      message: '变量名未体现用途。',
    };
    const error = {
      type: FeedbackType.Bug,
      severity: FeedbackSeverity.Error,
      message: '访问了越界元素。',
    };
    const taggedInfo = { ...info, tags: ['correctness', 'style', 'style'] };
    expect(
      normalizeFeedbackItems([
        info,
        { ...info, tags: [] },
        taggedInfo,
        { ...warning, tags: ['naming', 'naming'] },
        { ...error, tags: ['edge-cases', 'correctness', 'edge-cases'] },
        warning,
        { ...error, tags: [] },
      ]),
    ).toEqual([
      info,
      info,
      info,
      { ...warning, tags: ['naming'] },
      { ...error, tags: ['edge-cases', 'correctness'] },
      warning,
      error,
    ]);
    expect(taggedInfo.tags).toEqual(['correctness', 'style', 'style']);
  });
});

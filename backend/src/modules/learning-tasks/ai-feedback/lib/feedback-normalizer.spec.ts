import { FeedbackSeverity, FeedbackType } from '../../schemas/feedback.schema';
import {
  normalizeFeedbackItems,
  normalizeFeedbackTags,
} from './feedback-normalizer';

describe('normalizeFeedbackTags', () => {
  it('keeps only concrete tags in first-seen order without a fallback', () => {
    expect(
      normalizeFeedbackTags([
        ' Edge_Cases ',
        'unknown',
        'other',
        'correctness',
        'edge cases',
      ]),
    ).toEqual(['edge-cases', 'correctness']);
    expect(normalizeFeedbackTags(['unknown', ' OTHER ', ' '])).toBeUndefined();
  });
});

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
      suggestion: '用变量所代表的业务对象命名。',
      scoreHint: 80,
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
        { ...warning, tags: [' Naming ', 'naming'] },
        { ...error, tags: ['Edge_Cases', 'correctness', 'edge-cases'] },
        warning,
        { ...warning, tags: [] },
        error,
        { ...error, tags: [] },
      ]),
    ).toEqual([
      info,
      info,
      info,
      { ...warning, tags: ['naming'] },
      { ...error, tags: ['edge-cases', 'correctness'] },
      warning,
      warning,
      error,
      error,
    ]);
    expect(taggedInfo.tags).toEqual(['correctness', 'style', 'style']);
  });
});

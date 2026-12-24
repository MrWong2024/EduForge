import { FeedbackSeverity } from '../../schemas/feedback.schema';
import { AiFeedbackItem } from '../interfaces/ai-feedback-provider.interface';
import { compactAiFeedbackItems } from './feedback-item-compactor';
import { normalizeFeedbackItems } from './feedback-normalizer';

const info = (message: string): AiFeedbackItem => ({
  severity: FeedbackSeverity.Info,
  message,
});
const warn = (message: string): AiFeedbackItem => ({
  severity: FeedbackSeverity.Warn,
  message,
});
const error = (message: string): AiFeedbackItem => ({
  severity: FeedbackSeverity.Error,
  message,
});

describe('compactAiFeedbackItems', () => {
  const i = info('A');
  const w = warn('A');
  const e = error('A');
  const wB = warn('B');
  const eB = error('B');
  const eC = error('C');

  it.each<[string, AiFeedbackItem[], AiFeedbackItem[], number?]>([
    ['empty', [], []],
    ['one INFO', [i], [i]],
    ['first INFO only', [i, info('B')], [i]],
    ['WARN excludes INFO', [w, info('B')], [w]],
    ['ERROR excludes INFO', [i, eB], [eB]],
    ['ERROR before WARN', [e, wB], [e, wB]],
    ['later ERROR before WARN', [w, eB], [eB, w]],
    ['two untagged warnings', [w, wB], [w, wB]],
    ['two untagged errors', [e, eB], [e, eB]],
    ['duplicate', [w, w], [w]],
    ['same message upgraded', [w, e], [e]],
    ['same message upgraded twice', [i, w, e], [e]],
    ['order of winning items', [w, eB, e], [eB, e]],
    ['third candidate first', [i, wB, eC], [eC, wB]],
    ['duplicate takes one slot', [w, w, wB], [w, wB]],
    ['one slot for ERROR', [w, eB], [eB], 1],
    ['one slot for WARN', [i, wB], [wB], 1],
    ['stable ties before limit', [w, eB, eC, e, wB], [eB, eC]],
    ['hard upper limit', [e, eB, eC], [e, eB], 3],
  ])('selects %s', (_name, input, expected, maxItems = 2) => {
    expect(compactAiFeedbackItems(input, { maxItems })).toEqual(expected);
  });

  it('keeps the first highest-severity item intact without mixing fields', () => {
    const first = {
      ...e,
      suggestion: '检查输入',
      tags: ['validation'],
      scoreHint: 0,
    };
    const second = {
      ...e,
      suggestion: '检查内存',
      tags: ['memory'],
      scoreHint: 90,
    };
    expect(compactAiFeedbackItems([w, first, second])).toEqual([first]);
    expect(
      compactAiFeedbackItems([first, { ...first, scoreHint: 20 }]),
    ).toEqual([first]);
    expect(compactAiFeedbackItems([e, second])).toEqual([e]);
    expect(
      compactAiFeedbackItems([first, { ...first, tags: ['naming'] }]),
    ).toEqual([first]);
    expect(
      compactAiFeedbackItems([first, { ...first, suggestion: '其他建议' }]),
    ).toEqual([first]);
  });

  it.each([
    ['similar', '空输入时访问越界', '空输入时访问越界，第二个函数同样如此'],
    ['case', 'foo()', 'Foo()'],
    ['negation', 'ready', '!ready'],
    ['operator', 'n > 0', 'n >= 0'],
    ['punctuation', 'foo()', 'foo();'],
    ['whitespace', 'foo bar', 'foo  bar'],
    ['line break', 'foo bar', 'foo\nbar'],
    ['positions', '第 12 行缺少分号', '第 26 行缺少分号'],
    ['opposite fixes', '缺少分号', '多余的分号'],
    ['uncertainty', '不是缺少分号', '可能缺少分号'],
  ])('preserves distinct messages and suggestions (%s)', (_, a, b) => {
    const first = { ...error(a), suggestion: '检查 foo() 的 ready。' };
    const second = { ...error(b), suggestion: '检查 Foo() 的 !ready。' };
    expect(compactAiFeedbackItems([first, second])).toEqual([first, second]);
  });

  it('keeps supported INFO with no invented advice or keyword filtering', () => {
    const first = info('检查结果不错，报告显示运行过程中没有错误。');
    expect(compactAiFeedbackItems([first, i])).toEqual([first]);
    expect(compactAiFeedbackItems([first])[0].suggestion).toBeUndefined();
  });

  it('preserves paragraphs and indentation through display cleanup and deduplication', () => {
    const first = {
      ...w,
      message:
        '\r\n结论：输入判断符合要求。\r\n\r\n  依据：空集合有独立分支。\r\n',
      suggestion:
        '\r\n核对重复键：\r  - 输入两个相同键。\r\n  - 比较输出顺序。\r\n',
    };
    const message = '结论：输入判断符合要求。\n\n  依据：空集合有独立分支。';
    const suggestion = '核对重复键：\n  - 输入两个相同键。\n  - 比较输出顺序。';
    expect(compactAiFeedbackItems([first, warn(message)])).toEqual([
      { ...w, message, suggestion },
    ]);
  });

  it('keeps problem tags in first-seen order without using them for selection', () => {
    const tagged = { ...i, tags: ['style'] };
    const a = { ...w, tags: ['validation'] };
    const b = { ...wB, tags: ['validation'] };
    const c = { ...eC, tags: ['correctness', 'memory'] };
    expect(compactAiFeedbackItems(normalizeFeedbackItems([tagged]))).toEqual([
      i,
    ]);
    expect(
      compactAiFeedbackItems(normalizeFeedbackItems([tagged, a, b])),
    ).toEqual([a, b]);
    expect(
      compactAiFeedbackItems(normalizeFeedbackItems([tagged, a, c])),
    ).toEqual([c, a]);
  });

  it('caps tags at six after deduplication even for a single item', () => {
    const tags = [
      'validation',
      'style',
      'naming',
      'correctness',
      'security',
      'memory',
    ];
    const input = normalizeFeedbackItems([
      { ...e, tags: ['validation', ...tags, 'algorithm'] },
    ]);
    expect(compactAiFeedbackItems(input)).toEqual([{ ...e, tags }]);
  });
});

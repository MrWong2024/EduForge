import { FeedbackSeverity } from '../../schemas/feedback.schema';
import { AiFeedbackItem } from '../interfaces/ai-feedback-provider.interface';

const MAX_ITEMS = 2;
const MAX_TAGS = 6;
const SEVERITY_RANK: Record<FeedbackSeverity, number> = {
  [FeedbackSeverity.Error]: 3,
  [FeedbackSeverity.Warn]: 2,
  [FeedbackSeverity.Info]: 1,
};

const cleanDisplayText = (value: string) =>
  value.replace(/\r\n?/g, '\n').trim();

// Providers already validate and normalize tags, including removing INFO tags.
export const compactAiFeedbackItems = (
  items: ReadonlyArray<AiFeedbackItem>,
  { maxItems = MAX_ITEMS }: { maxItems?: number } = {},
): AiFeedbackItem[] => {
  const winners = new Map<string, AiFeedbackItem>();
  for (const item of items) {
    const message = cleanDisplayText(item.message);
    const previous = winners.get(message);
    if (previous) {
      if (SEVERITY_RANK[previous.severity] >= SEVERITY_RANK[item.severity]) {
        continue;
      }
      // Reinsert so a higher severity keeps its own original position.
      winners.delete(message);
    }
    winners.set(message, {
      ...item,
      message,
      suggestion: cleanDisplayText(item.suggestion ?? '') || undefined,
      tags: item.tags?.slice(0, MAX_TAGS),
    });
  }

  const ranked = [...winners.values()].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  );
  const issues = ranked.filter(
    (item) => item.severity !== FeedbackSeverity.Info,
  );
  return issues.length
    ? issues.slice(0, Math.min(maxItems, MAX_ITEMS))
    : ranked.slice(0, 1);
};

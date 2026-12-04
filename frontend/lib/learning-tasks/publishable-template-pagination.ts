import type { PublishableTaskTemplate, PublishableTaskTemplateListResponse } from "../api/types-teacher";

export function resolvePublishableTemplatePage(
  { items, page, limit, total }: PublishableTaskTemplateListResponse,
  expectedPage: number,
) {
  // The adapter preserves one row per item, before de-duplicating the candidates.
  const hasMore =
    items.length >= limit && page >= expectedPage && page * limit < total;
  return { page, limit, total, hasMore };
}

export function mergePublishableTemplates(
  previous: readonly PublishableTaskTemplate[],
  items: readonly PublishableTaskTemplate[],
): PublishableTaskTemplate[] {
  const seen = new Set<string>();
  return [...previous, ...items].filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

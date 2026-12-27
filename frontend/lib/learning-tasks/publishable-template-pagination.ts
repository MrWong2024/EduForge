import type { PublishableTaskTemplate, PublishableTaskTemplateListResponse } from "../api/types-teacher";

export function resolvePublishableTemplatePage(
  { items, page, limit, total }: PublishableTaskTemplateListResponse,
) {
  // The adapter preserves one row per item, before de-duplicating the candidates.
  const hasMore = items.length >= limit && page * limit < total;
  return { page, limit, total, hasMore };
}

export function mergePublishableTemplates(
  previous: readonly PublishableTaskTemplate[],
  items: readonly PublishableTaskTemplate[],
): PublishableTaskTemplate[] {
  const unique = new Map<string, PublishableTaskTemplate>();
  for (const task of [...previous, ...items]) {
    const key = task.id.toLowerCase();
    const prior = unique.get(key);
    if (!prior || task.version > prior.version) unique.set(key, task);
  }
  return Array.from(unique.values());
}

export type CandidatePool = {
  items: PublishableTaskTemplate[];
  cursor: ReturnType<typeof resolvePublishableTemplatePage>;
  versions: ReadonlyMap<string, { version: number; conflicted?: boolean }>;
};

export function acceptCandidatePage(
  response: PublishableTaskTemplateListResponse,
  previous?: CandidatePool,
  append = false,
): CandidatePool {
  const versions = new Map(previous?.versions);
  const rows = mergePublishableTemplates(append && previous ? previous.items : [], response.items);
  const items = rows.filter(({ id, version }) => {
    const key = id.toLowerCase();
    const newest = versions.get(key);
    if (newest && (version < newest.version || (version === newest.version && newest.conflicted))) {
      return false;
    }
    versions.set(key, { version });
    return true;
  });
  return { items, cursor: resolvePublishableTemplatePage(response), versions };
}

export function rejectCandidateVersion(pool: CandidatePool, selected: PublishableTaskTemplate): CandidatePool {
  const key = selected.id.toLowerCase();
  const versions = new Map(pool.versions);
  const newest = versions.get(key);
  if (newest && newest.version > selected.version) return pool;
  versions.set(key, { version: selected.version, conflicted: true });
  return { ...pool, versions, items: pool.items.filter((row) => row.id.toLowerCase() !== key) };
}

// A filter change, fresh server page or submit supersedes all three outcomes
// of the outstanding candidate read, including its loading indicator.
export function createCandidateReads() {
  let pending: symbol | null = null;
  return {
    invalidate() { pending = null; },
    begin() {
      if (pending) return;
      const token = Symbol();
      pending = token;
      return {
        current: () => pending === token,
        finish() {
          if (pending !== token) return false;
          pending = null;
          return true;
        },
      };
    },
  };
}

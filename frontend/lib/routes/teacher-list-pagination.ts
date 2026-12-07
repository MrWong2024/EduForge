export function findLastPageForOutOfRangeRequest(
  page: number,
  limit: number,
  total: number | undefined,
): number | undefined {
  if (total === undefined) {
    return undefined;
  }

  const lastPage = Math.max(1, Math.ceil(total / limit));
  return page > lastPage ? lastPage : undefined;
}

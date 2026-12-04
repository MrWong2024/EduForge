import { isObjectIdString } from "@/lib/api/object-id";

export function parseReportExcludedTaskIds(
  value: string | string[] | undefined,
): string[] {
  const rawValues = Array.isArray(value) ? value : value ? [value] : [];
  const taskIds = new Set<string>();

  for (const rawTaskId of rawValues.flatMap((rawValue) => rawValue.split(","))) {
    const taskId = rawTaskId.trim();
    if (taskId) {
      taskIds.add(isObjectIdString(taskId) ? taskId.toLowerCase() : taskId);
    }
  }

  return [...taskIds];
}

export const toReportExcludedTaskIdsQueryValue = (
  excludedTaskIds: string[],
): string | undefined => {
  const taskIds = parseReportExcludedTaskIds(excludedTaskIds);
  return taskIds.length > 0 ? taskIds.join(",") : undefined;
};

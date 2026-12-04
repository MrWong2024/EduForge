import type { ClassroomTaskOption } from "@/lib/api/classroom-task-options";
import {
  toAiLearningAnalyticsReportResponse,
  toRequiredAiLearningAnalyticsOverviewResponse,
  type AiLearningAnalyticsOverviewResponse,
  type AiLearningAnalyticsReportResponse,
} from "@/lib/api/types-teacher";
import {
  assertAiLearningAnalyticsRequestContext,
  parseAiLearningAnalyticsSearchQuery,
  toAiLearningAnalyticsExcludedTaskIdsQueryValue,
  type AiLearningAnalyticsQueryState,
} from "@/lib/ai-learning-analytics";
import { buildQueryString } from "@/lib/ui/format";

export const AI_LEARNING_ANALYTICS_STUDENT_PAGE_SIZE = 100;

type AnalyticsReportLoad =
  | ({ mode: "ready" } & AiLearningAnalyticsReportResponse)
  | {
      mode: "overview-only";
      overview: AiLearningAnalyticsOverviewResponse;
      studentsError: unknown;
    };

type ReadPayload = (path: string) => Promise<unknown>;
type ReadTaskOptions = (params: { classroomId: string }) => Promise<ClassroomTaskOption[]>;

const canLoadOverviewAfterReportFailure = (error: unknown): boolean => {
  if (error && typeof error === "object" && "status" in error) {
    return typeof error.status === "number" && error.status >= 500 && error.status < 600;
  }
  return error instanceof TypeError;
};

async function loadReport(
  classroomId: string,
  query: AiLearningAnalyticsQueryState,
  readPayload: ReadPayload,
): Promise<AnalyticsReportLoad> {
  const path = `classrooms/${encodeURIComponent(classroomId)}/ai-learning-analytics`;
  const sharedQuery = {
    window: query.window,
    excludedTaskIds: toAiLearningAnalyticsExcludedTaskIdsQueryValue(query.excludedTaskIds),
  };
  const filters = {
    q: parseAiLearningAnalyticsSearchQuery(query.q),
    overallOutcome: query.overallOutcome,
    engagementStatus: query.engagementStatus,
  };
  const reportQuery = buildQueryString({
    ...sharedQuery,
    page: query.page,
    limit: AI_LEARNING_ANALYTICS_STUDENT_PAGE_SIZE,
    ...filters,
  });
  let payload: unknown;
  try {
    payload = await readPayload(`${path}/report?${reportQuery}`);
  } catch (error) {
    if (!canLoadOverviewAfterReportFailure(error)) throw error;
    const overview = toRequiredAiLearningAnalyticsOverviewResponse(
      await readPayload(`${path}?${buildQueryString(sharedQuery)}`),
    );
    assertAiLearningAnalyticsRequestContext(overview.context, classroomId, query);
    return {
      mode: "overview-only",
      overview,
      studentsError: error,
    };
  }
  const report = toAiLearningAnalyticsReportResponse(payload);
  assertAiLearningAnalyticsRequestContext(report.overview.context, classroomId, query);
  assertAiLearningAnalyticsRequestContext(report.students.context, classroomId, query);
  const { students } = report;
  if (
    students.page !== query.page ||
    students.limit !== AI_LEARNING_ANALYTICS_STUDENT_PAGE_SIZE ||
    students.filters.q !== (filters.q ?? null) ||
    students.filters.overallOutcome !== (filters.overallOutcome ?? null) ||
    students.filters.engagementStatus !== (filters.engagementStatus ?? null)
  ) {
    throw new Error("AI learning analytics students page does not match the request");
  }
  return { mode: "ready", ...report };
}

export function loadAiLearningAnalyticsPageData(
  classroomId: string,
  query: AiLearningAnalyticsQueryState,
  readPayload: ReadPayload,
  readTaskOptions: ReadTaskOptions,
) {
  return Promise.allSettled([
    loadReport(classroomId, query, readPayload),
    readTaskOptions({ classroomId }),
  ]);
}

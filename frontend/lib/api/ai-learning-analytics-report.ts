import type { ClassroomTaskOption } from "@/lib/api/classroom-task-options";
import {
  toAiLearningAnalyticsReportResponse,
  toRequiredAiLearningAnalyticsOverviewResponse,
  type AiLearningAnalyticsOverviewResponse,
  type AiLearningAnalyticsReportResponse,
} from "@/lib/api/types-teacher";
import {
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
  const reportQuery = buildQueryString({
    ...sharedQuery,
    page: query.page,
    limit: AI_LEARNING_ANALYTICS_STUDENT_PAGE_SIZE,
    q: query.q,
    overallOutcome: query.overallOutcome,
    engagementStatus: query.engagementStatus,
  });
  let payload: unknown;
  try {
    payload = await readPayload(`${path}/report?${reportQuery}`);
  } catch (error) {
    if (!canLoadOverviewAfterReportFailure(error)) throw error;
    const overview = await readPayload(`${path}?${buildQueryString(sharedQuery)}`);
    return {
      mode: "overview-only",
      overview: toRequiredAiLearningAnalyticsOverviewResponse(overview),
      studentsError: error,
    };
  }
  return { mode: "ready", ...toAiLearningAnalyticsReportResponse(payload) };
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

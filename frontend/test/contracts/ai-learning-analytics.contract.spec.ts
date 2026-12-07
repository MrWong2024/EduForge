import { expect, test } from "@playwright/test";
import {
  toAiLearningAnalyticsReportResponse,
  toAiLearningAnalyticsOverviewResponse,
  toAiLearningAnalyticsStudentsResponse,
  toAiLearningAnalyticsStudentDetailResponse,
  type AiLearningAnalyticsStudentMetrics,
} from "../../lib/api/types-teacher";
import { loadAiLearningAnalyticsPageData } from "../../lib/api/ai-learning-analytics-report";
import {
  buildAiLearningAnalyticsSubmissionHref,
  formatAiLearningAnalyticsDelta,
  formatAiLearningAnalyticsIssueLoad,
  formatAiLearningAnalyticsPercent,
  getAiLearningAnalyticsDeltaMeaning,
  getAiLearningAnalyticsUncomparedRevisionMessage,
  getAiLearningAnalyticsEvidenceNotes,
  getAiLearningAnalyticsMethodologyVersionLabel,
  parseAiLearningAnalyticsEngagementStatus,
  resolveAiLearningAnalyticsQueryState,
  selectAiLearningAnalyticsTeachingAttention,
} from "../../lib/ai-learning-analytics";
import { reconcileTaskExclusionSelection } from "../../lib/learning-tasks/task-exclusion-selection";

test("report exclusion acknowledgement updates applied IDs without losing a later checkbox edit", () => {
  const pending = {
    appliedIds: [] as string[],
    selectedIds: ["A", "B"],
    requestedIds: ["A"],
  };
  expect(reconcileTaskExclusionSelection(pending, [])).toBe(pending);
  const accepted = reconcileTaskExclusionSelection(pending, ["A"]);
  expect(accepted).toEqual({
    appliedIds: ["A"],
    selectedIds: ["A", "B"],
    requestedIds: null,
  });
  const reapplied = reconcileTaskExclusionSelection(
    { ...accepted, requestedIds: ["A", "B"] },
    ["B", "A"],
  );
  expect(reapplied.appliedIds).toEqual(["B", "A"]);
  expect(reapplied.selectedIds).toEqual(["A", "B"]);
});

test("report exclusion clear preserves later choices and external navigation rehydrates the applied selection", () => {
  const cleared = reconcileTaskExclusionSelection(
    { appliedIds: ["A"], selectedIds: ["B"], requestedIds: [] },
    [],
  );
  expect(cleared).toEqual({
    appliedIds: [],
    selectedIds: ["B"],
    requestedIds: null,
  });
  expect(reconcileTaskExclusionSelection(cleared, ["C"])).toEqual({
    appliedIds: ["C"],
    selectedIds: ["C"],
    requestedIds: null,
  });
  const ordered = {
    appliedIds: ["A", "B"],
    selectedIds: ["A", "B", "C"],
    requestedIds: null,
  };
  expect(reconcileTaskExclusionSelection(ordered, ["B", "A"])).toBe(ordered);
});

const classroomId = "65aa0011bb22cc33dd44ee51";
const courseId = "65aa0011bb22cc33dd44ee52";
const studentId = "65aa0011bb22cc33dd44ee53";
const otherId = "65aa0011bb22cc33dd44ee54";
const excludedId = "65aa0011bb22cc33dd44ee55";
const classroomTaskId = "65aa0011bb22cc33dd44ee56";
const taskId = "65aa0011bb22cc33dd44ee57";
const submissionId = "65aa0011bb22cc33dd44ee58";
const publishedAt = "2026-11-25T00:00:00.000Z";
const generatedAt = "2026-11-29T00:00:00.000Z";

const methodology = {
  scope: "AI_FEEDBACK_INTERVENTION_V1",
  version: "AI_FEEDBACK_INTERVENTION_V1_2",
  sampleUnit: "STUDENT_CLASSROOM_TASK",
  qualityProxy: "ERROR_PLUS_HALF_WARN",
  disclaimer: "本分析仅反映 EduForge AI 反馈介入后的作品更新与反馈条目负荷变化，不代表 AI 对学习成绩或能力提升的因果贡献。",
};
const zeroEvidence = {
  sourceUncertainComparableCount: 0,
  modelChangedComparableCount: 0,
  simulatedExcludedSampleCount: 0,
};
const averages = {
  averageIssueLoadBefore: null,
  averageIssueLoadAfter: null,
  averageIssueLoadDelta: null,
};
const emptyTaskRates = {
  aiTaskCoverageRate: null,
  postFeedbackResubmissionRate: null,
  postFeedbackRevisionRate: null,
  postFeedbackCodeChangeRate: null,
  qualityComparableRate: null,
  improvedRate: null,
  remainedCleanRate: null,
  unchangedWithIssuesRate: null,
  regressedRate: null,
};
const taskRates = {
  ...emptyTaskRates,
  aiTaskCoverageRate: 0.5,
  postFeedbackResubmissionRate: 0,
  postFeedbackRevisionRate: 0,
  qualityComparableRate: 0,
};
const reportContext = {
  classroomId,
  classroomName: "V1.2 classroom",
  courseId,
  courseName: null,
  courseCode: null,
  courseTerm: null,
  window: "30d",
  generatedAt,
  effectiveTaskCount: 1,
  excludedTaskIds: [excludedId],
};
const taskTrend = {
  classroomTaskId,
  taskId,
  taskTitle: "Revision task",
  publishedAt,
  submittedStudentCount: 2,
  aiRequestedStudentCount: 1,
  aiDeliveredStudentCount: 1,
  postFeedbackResubmittedStudentCount: 0,
  postFeedbackRevisedStudentCount: 0,
  postFeedbackCodeChangedStudentCount: 0,
  qualityComparableStudentCount: 0,
  improvedStudentCount: 0,
  remainedCleanStudentCount: 0,
  unchangedWithIssuesStudentCount: 0,
  stableStudentCount: 0,
  regressedStudentCount: 0,
  ...taskRates,
  ...averages,
  evidenceSummary: zeroEvidence,
};
const reportOverview = {
  context: reportContext,
  methodology,
  summary: {
    activeStudentsCount: 3,
    submittedStudentTaskCount: 2,
    aiRequestedStudentTaskCount: 1,
    aiDeliveredStudentTaskCount: 1,
    postFeedbackResubmittedStudentTaskCount: 0,
    postFeedbackRevisedStudentTaskCount: 0,
    postFeedbackCodeChangedStudentTaskCount: 0,
    qualityComparableStudentTaskCount: 0,
    improvedStudentTaskCount: 0,
    remainedCleanStudentTaskCount: 0,
    unchangedWithIssuesStudentTaskCount: 0,
    stableStudentTaskCount: 0,
    regressedStudentTaskCount: 0,
    ...taskRates,
    aiStudentCoverageRate: 1 / 3,
    aiDeliveryRate: 1,
    ...averages,
    evidenceSummary: zeroEvidence,
  },
  taskTrends: [taskTrend],
};
const student = { studentId, studentName: "Ada", studentNo: null };
const studentMetrics: AiLearningAnalyticsStudentMetrics = {
  submittedTasksCount: 1,
  aiRequestedTasksCount: 1,
  aiDeliveredTasksCount: 1,
  postFeedbackResubmittedTasksCount: 0,
  postFeedbackRevisedTasksCount: 0,
  postFeedbackCodeChangedTasksCount: 0,
  qualityComparableTasksCount: 0,
  improvedTasksCount: 0,
  remainedCleanTasksCount: 0,
  unchangedWithIssuesTasksCount: 0,
  stableTasksCount: 0,
  regressedTasksCount: 0,
  ...averages,
  evidenceSummary: zeroEvidence,
  overallOutcome: "INSUFFICIENT_DATA",
  engagementStatus: "AI_DELIVERED_WITHOUT_REVISION",
  growthTrend: "INSUFFICIENT_DATA",
  postFeedbackRevisionRate: 0,
};
const reportStudents = {
  context: reportContext,
  methodology,
  page: 1,
  limit: 100,
  total: 1,
  activeStudentsTotal: 3,
  filters: {
    q: "Ada",
    overallOutcome: "INSUFFICIENT_DATA",
    engagementStatus: "AI_DELIVERED_WITHOUT_REVISION",
  },
  items: [{ ...student, ...studentMetrics }],
};
const reportPayload = { overview: reportOverview, students: reportStudents };
const taskPoint = {
  classroomTaskId,
  taskId,
  taskTitle: "Revision task",
  publishedAt,
  attemptsCount: 0,
  aiRequested: false,
  aiDelivered: false,
  postFeedbackResubmitted: false,
  postFeedbackRevised: false,
  postFeedbackCodeChanged: false,
  qualityComparable: false,
  baselineReview: null,
  comparisonReview: null,
  latestRevision: null,
  hasNewerUncomparedRevision: null,
  comparisonWarnings: [],
  issueLoadBefore: null,
  issueLoadAfter: null,
  issueLoadDelta: null,
  detailedOutcome: "NOT_COMPARABLE",
  outcome: "NOT_COMPARABLE",
};
const baselineReview = {
  submissionId,
  attemptNo: 1,
  contentRevision: 0,
  submittedAt: "2026-11-25T01:00:00.000Z",
  lastEditedAt: null,
  contentVersionAt: "2026-11-25T01:00:00.000Z",
  feedbackCompletedAt: "2026-11-25T02:00:00.000Z",
  provider: "bailian",
  model: "model-a",
};
const comparisonReview = {
  ...baselineReview,
  submissionId: "65aa0011bb22cc33dd44ee59",
  attemptNo: 2,
  submittedAt: "2026-11-25T03:00:00.000Z",
  contentVersionAt: "2026-11-25T03:00:00.000Z",
  feedbackCompletedAt: "2026-11-25T04:00:00.000Z",
};
const unreviewedRevision = {
  ...baselineReview,
  submissionId: "65aa0011bb22cc33dd44ee5a",
  attemptNo: 3,
  submittedAt: "2026-11-25T05:00:00.000Z",
  contentVersionAt: "2026-11-25T05:00:00.000Z",
  feedbackCompletedAt: null,
  provider: null,
  model: null,
};
const reviewedTaskPoint = {
  ...taskPoint,
  attemptsCount: 1,
  aiRequested: true,
  aiDelivered: true,
  baselineReview,
  latestRevision: baselineReview,
  hasNewerUncomparedRevision: false,
};
const comparedTaskPoint = {
  ...reviewedTaskPoint,
  attemptsCount: 2,
  postFeedbackResubmitted: true,
  postFeedbackRevised: true,
  qualityComparable: true,
  comparisonReview,
  latestRevision: comparisonReview,
  issueLoadBefore: 0,
  issueLoadAfter: 0,
  issueLoadDelta: 0,
  detailedOutcome: "REMAINED_CLEAN",
  outcome: "STABLE",
};
const cleanStudentMetrics: AiLearningAnalyticsStudentMetrics = {
  ...studentMetrics,
  postFeedbackResubmittedTasksCount: 1,
  postFeedbackRevisedTasksCount: 1,
  qualityComparableTasksCount: 1,
  remainedCleanTasksCount: 1,
  stableTasksCount: 1,
  averageIssueLoadBefore: 0,
  averageIssueLoadAfter: 0,
  averageIssueLoadDelta: 0,
  overallOutcome: "NO_NET_CHANGE",
  growthTrend: "STABLE",
  engagementStatus: "QUALITY_COMPARABLE",
  postFeedbackRevisionRate: 1,
};
const cleanRates = {
  aiTaskCoverageRate: 1,
  postFeedbackResubmissionRate: 1,
  postFeedbackRevisionRate: 1,
  postFeedbackCodeChangeRate: 0,
  qualityComparableRate: 1,
  improvedRate: 0,
  remainedCleanRate: 1,
  unchangedWithIssuesRate: 0,
  regressedRate: 0,
};
const cleanAverages = {
  averageIssueLoadBefore: 0,
  averageIssueLoadAfter: 0,
  averageIssueLoadDelta: 0,
};
const cleanTaskTrend = {
  ...taskTrend,
  submittedStudentCount: 1,
  postFeedbackResubmittedStudentCount: 1,
  postFeedbackRevisedStudentCount: 1,
  qualityComparableStudentCount: 1,
  remainedCleanStudentCount: 1,
  stableStudentCount: 1,
  ...cleanRates,
  ...cleanAverages,
};
const cleanOverviewSummary = {
  ...reportOverview.summary,
  activeStudentsCount: 1,
  submittedStudentTaskCount: 1,
  postFeedbackResubmittedStudentTaskCount: 1,
  postFeedbackRevisedStudentTaskCount: 1,
  qualityComparableStudentTaskCount: 1,
  remainedCleanStudentTaskCount: 1,
  stableStudentTaskCount: 1,
  aiStudentCoverageRate: 1,
  ...cleanRates,
  ...cleanAverages,
};
const studentDetail = {
  context: reportContext,
  methodology,
  student,
  summary: studentMetrics,
  taskPoints: [reviewedTaskPoint],
};
const readPoint = (
  changes: Partial<Record<keyof typeof taskPoint, unknown>>,
  summary: AiLearningAnalyticsStudentMetrics = studentMetrics,
) =>
  toAiLearningAnalyticsStudentDetailResponse({
    ...studentDetail,
    summary,
    taskPoints: [{ ...reviewedTaskPoint, ...changes }],
  }).taskPoints[0];

test("report preserves class size, filtered total and visible rows from the same response", () => {
  const report = toAiLearningAnalyticsReportResponse(reportPayload);
  expect(report.overview.summary.activeStudentsCount).toBe(3);
  expect(report.overview.summary.aiDeliveredStudentTaskCount).toBe(1);
  expect(report.students.activeStudentsTotal).toBe(3);
  expect(report.students.total).toBe(1);
  expect(report.students.items).toMatchObject([
    { studentId: studentId, aiDeliveredTasksCount: 1 },
  ]);
  expect(
    toAiLearningAnalyticsReportResponse({
      ...reportPayload,
      students: {
        ...reportStudents,
        filters: { ...reportStudents.filters, q: "Nobody" },
        total: 0,
        items: [],
      },
    }).students,
  ).toMatchObject({ activeStudentsTotal: 3, total: 0, items: [] });
  expect(
    toAiLearningAnalyticsReportResponse({
      ...reportPayload,
      students: { ...reportStudents, page: 2, items: [] },
    }).students,
  ).toMatchObject({ activeStudentsTotal: 3, total: 1, page: 2, items: [] });

  const empty = toAiLearningAnalyticsReportResponse({
    overview: {
      ...reportOverview,
      summary: {
        ...reportOverview.summary,
        activeStudentsCount: 0,
        submittedStudentTaskCount: 0,
        aiRequestedStudentTaskCount: 0,
        aiDeliveredStudentTaskCount: 0,
        ...emptyTaskRates,
        aiStudentCoverageRate: null,
        aiDeliveryRate: null,
      },
      taskTrends: [{
        ...taskTrend,
        submittedStudentCount: 0,
        aiRequestedStudentCount: 0,
        aiDeliveredStudentCount: 0,
        ...emptyTaskRates,
      }],
    },
    students: { ...reportStudents, activeStudentsTotal: 0, total: 0, items: [] },
  });
  expect(empty.overview.summary.activeStudentsCount).toBe(0);
  expect(empty.students).toMatchObject({ activeStudentsTotal: 0, total: 0, items: [] });
});

test("incomplete report data cannot become a successful zero report", () => {
  for (const body of [
    null,
    { overview: reportOverview },
    { students: reportStudents },
    { ...reportPayload, overview: { ...reportOverview, summary: {} } },
    { ...reportPayload, students: { ...reportStudents, items: undefined } },
    { ...reportPayload, students: { ...reportStudents, activeStudentsTotal: undefined } },
  ]) {
    expect(() => toAiLearningAnalyticsReportResponse(body)).toThrow();
  }
});

test("student pagination follows the DTO without relaxing analytics counts", () => {
  for (const page of [2, 9007199254740992]) {
    for (const limit of [1, 100]) {
      expect(
        toAiLearningAnalyticsStudentsResponse({ ...reportStudents, page, limit, items: [] }),
      ).toMatchObject({ page, limit, items: [] });
    }
  }
  for (const page of [0, 1.5, Number.POSITIVE_INFINITY]) {
    expect(() => toAiLearningAnalyticsStudentsResponse({ ...reportStudents, page })).toThrow();
  }
  for (const limit of [0, 101, 1.5]) {
    expect(() => toAiLearningAnalyticsStudentsResponse({ ...reportStudents, limit })).toThrow();
  }
  expect(() => toAiLearningAnalyticsStudentsResponse({
    ...reportStudents,
    activeStudentsTotal: 9007199254740992,
  })).toThrow();
});

test("student pagination reads overflow empty pages and a populated last page", () => {
  for (const page of [9007199254740992, Number.MAX_VALUE]) {
    expect(toAiLearningAnalyticsStudentsResponse({ ...reportStudents, page, items: [] }).items)
      .toEqual([]);
  }
  // The unfiltered roster has three students. Ada has no roster number and sorts last.
  const lastPage = {
    ...reportStudents,
    filters: { q: null, overallOutcome: null, engagementStatus: null },
    page: 2,
    limit: 2,
    total: 3,
  };
  expect(toAiLearningAnalyticsStudentsResponse(lastPage)).toMatchObject({
    page: 2,
    limit: 2,
    total: 3,
    items: [{ studentId, studentName: "Ada" }],
  });
  expect(toAiLearningAnalyticsStudentsResponse({ ...lastPage, page: 3, items: [] })).toMatchObject({
    page: 3,
    limit: 2,
    total: 3,
    items: [],
  });
});

const reportPath = `/classrooms/${classroomId}/ai-learning-analytics`;
const reportSearchParams = {
  window: "30d",
  page: "1",
  q: "Ada",
  engagementStatus: "AI_DELIVERED_WITHOUT_REVISION",
  overallOutcome: "INSUFFICIENT_DATA",
  excludedTaskIds: excludedId,
};
const reportQuery = resolveAiLearningAnalyticsQueryState(reportSearchParams);
const withFixtureOrigin = (path: string) => new URL(path, "http://local.test/");

test("main report retains the overview with a formally echoed overflow page", async () => {
  for (const page of [2, 9007199254740992]) {
    const query = resolveAiLearningAnalyticsQueryState({
      ...reportSearchParams,
      page: String(page),
    });
    const [report] = await loadAiLearningAnalyticsPageData(
      classroomId,
      query,
      async (path) => {
        const url = withFixtureOrigin(path);
        expect(url.searchParams.get("page")).toBe(String(page));
        expect(url.searchParams.get("limit")).toBe("100");
        return { ...reportPayload, students: { ...reportStudents, page, items: [] } };
      },
      async () => [],
    );
    expect(report).toMatchObject({
      status: "fulfilled",
      value: {
        mode: "ready",
        overview: { summary: { activeStudentsCount: 3 } },
        students: { page, limit: 100, items: [] },
      },
    });
  }
});

test("page reads one main report and preserves its results when task options fail", async () => {
  const requests: URL[] = [];
  const taskOptionsError = new Error("task options unavailable");
  const [report, taskOptions] = await loadAiLearningAnalyticsPageData(
    classroomId,
    reportQuery,
    async (path) => {
      requests.push(withFixtureOrigin(path));
      return reportPayload;
    },
    async ({ classroomId: taskOptionsClassroomId }) => {
      expect(taskOptionsClassroomId).toBe(classroomId);
      throw taskOptionsError;
    },
  );
  expect(requests.map((request) => request.pathname)).toEqual([`${reportPath}/report`]);
  expect(Object.fromEntries(requests[0].searchParams)).toEqual({
    window: "30d",
    excludedTaskIds: excludedId,
    page: "1",
    limit: "100",
    q: "Ada",
    overallOutcome: "INSUFFICIENT_DATA",
    engagementStatus: "AI_DELIVERED_WITHOUT_REVISION",
  });
  expect(report).toMatchObject({
    status: "fulfilled",
    value: { mode: "ready", students: { items: [{ studentId: studentId }] } },
  });
  expect(taskOptions).toEqual({ status: "rejected", reason: taskOptionsError });
});

const fetchError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

test("an operational report failure gets a fresh overview and exposes only a student-zone error", async () => {
  const reportError = fetchError(503);
  const requests: URL[] = [];
  const [report] = await loadAiLearningAnalyticsPageData(
    classroomId,
    reportQuery,
    async (path) => {
      const url = withFixtureOrigin(path);
      requests.push(url);
      if (url.pathname.endsWith("/report")) throw reportError;
      return reportOverview;
    },
    async () => [],
  );
  expect(requests.map((request) => request.pathname)).toEqual([
    `${reportPath}/report`,
    reportPath,
  ]);
  expect(Object.fromEntries(requests[1].searchParams)).toEqual({
    window: "30d",
    excludedTaskIds: excludedId,
  });
  expect(report).toMatchObject({
    status: "fulfilled",
    value: { mode: "overview-only", overview: { summary: { activeStudentsCount: 3 } }, studentsError: reportError },
  });
  if (report.status !== "fulfilled") throw report.reason;
  expect(report.value).not.toHaveProperty("students");
});

test("access and invalid successful report responses go to page error without a second analysis GET", async () => {
  for (const status of [400, 401, 403, 404, undefined]) {
    const requests: string[] = [];
    const [report] = await loadAiLearningAnalyticsPageData(
      classroomId,
      reportQuery,
      async (path) => {
        requests.push(withFixtureOrigin(path).pathname);
        if (status !== undefined) throw fetchError(status);
        return { overview: reportOverview };
      },
      async () => [],
    );
    expect(report.status).toBe("rejected");
    expect(requests).toEqual([`${reportPath}/report`]);
  }
});

test("a failed or malformed fallback overview leaves the entire report unavailable", async () => {
  for (const fallback of [fetchError(503), fetchError(403), {}, { data: reportOverview }, { ...reportOverview, context: { ...reportContext, classroomId: otherId } }, null]) {
    const requests: string[] = [];
    const [report] = await loadAiLearningAnalyticsPageData(
      classroomId,
      reportQuery,
      async (path) => {
        const requestPath = withFixtureOrigin(path).pathname;
        requests.push(requestPath);
        if (requestPath.endsWith("/report")) throw fetchError(503);
        if (fallback instanceof Error) throw fallback;
        return fallback;
      },
      async () => [],
    );
    expect(report.status).toBe("rejected");
    expect(requests).toEqual([`${reportPath}/report`, reportPath]);
    if (fallback instanceof Error) {
      expect(report).toEqual({ status: "rejected", reason: fallback });
    }
  }
});

test("AI query normalization coalesces valid ObjectId case and preserves first occurrence", () => {
  const query = resolveAiLearningAnalyticsQueryState({
    excludedTaskIds: [excludedId.toUpperCase() + "," + otherId, excludedId, "illegal"],
  });
  expect(query.excludedTaskIds).toEqual([excludedId, otherId, "illegal"]);
});

test("main read confirms the class, window and exclusion scope against the request", async () => {
  const [accepted] = await loadAiLearningAnalyticsPageData(
    classroomId.toUpperCase(), reportQuery, async () => reportPayload, async () => [],
  );
  expect(accepted).toMatchObject({ status: "fulfilled", value: { mode: "ready" } });
  for (const contextChange of [{ classroomId: otherId }, { window: "7d" }, { excludedTaskIds: [] }]) {
    const context = { ...reportContext, ...contextChange };
    let analysisReads = 0;
    const [rejected] = await loadAiLearningAnalyticsPageData(classroomId, reportQuery, async () => {
      analysisReads++;
      return { overview: { ...reportOverview, context }, students: { ...reportStudents, context } };
    }, async () => []);
    expect(rejected.status).toBe("rejected");
    expect(analysisReads).toBe(1);
  }
});

test("production adapters read only the formal root, including both report sections", () => {
  const swappedContext = { ...reportContext, classroomName: "Legacy classroom" };
  const oldOverview = { ...reportOverview, context: swappedContext };
  const oldStudents = { ...reportStudents, items: [{ ...reportStudents.items[0], studentName: "Legacy Bea" }] };
  const oldDetail = { ...studentDetail, student: { ...student, studentName: "Legacy Bea" } };
  const overview = { ...reportOverview, data: oldOverview };
  const students = { ...reportStudents, data: oldStudents };
  const detail = { ...studentDetail, data: oldDetail };
  const report = toAiLearningAnalyticsReportResponse({ overview, students, data: { overview: oldOverview, students: oldStudents } });
  expect(report.overview.context.classroomName).toBe("V1.2 classroom");
  expect(report.students.items[0].studentName).toBe("Ada");
  expect(toAiLearningAnalyticsOverviewResponse(overview).context.classroomName).toBe("V1.2 classroom");
  expect(toAiLearningAnalyticsStudentsResponse(students).items[0].studentName).toBe("Ada");
  expect(toAiLearningAnalyticsStudentDetailResponse(detail).student.studentName).toBe("Ada");
  expect(() => toAiLearningAnalyticsReportResponse({ data: reportPayload })).toThrow();
  expect(() => toAiLearningAnalyticsReportResponse({ ...reportPayload, students: { data: reportStudents } })).toThrow();
  expect(() => toAiLearningAnalyticsOverviewResponse({ data: reportOverview })).toThrow();
  expect(() => toAiLearningAnalyticsStudentsResponse({ data: reportStudents })).toThrow();
  expect(() => toAiLearningAnalyticsStudentDetailResponse({ data: studentDetail })).toThrow();
  expect(() => toAiLearningAnalyticsStudentDetailResponse({})).toThrow();
});

test("required V1.2 facts cannot be supplied by defaults or old fields", () => {
  const badSummaries = [
    { ...reportOverview.summary, aiDeliveredStudentTaskCount: undefined },
    { ...reportOverview.summary, activeStudentsCount: "3" },
    { ...reportOverview.summary, submittedStudentTaskCount: -1 },
    { ...reportOverview.summary, averageIssueLoadBefore: -0.5 },
    { ...reportOverview.summary, aiTaskCoverageRate: -0.00000003 },
    { ...reportOverview.summary, evidenceSummary: { ...zeroEvidence, simulatedExcludedSampleCount: undefined } },
  ];
  for (const summary of badSummaries) {
    expect(() => toAiLearningAnalyticsOverviewResponse({ ...reportOverview, summary })).toThrow();
  }
  expect(() => toAiLearningAnalyticsOverviewResponse({ ...reportOverview, taskTrends: undefined })).toThrow();
  expect(() => toAiLearningAnalyticsOverviewResponse({
    ...reportOverview, methodology: { ...methodology, disclaimer: undefined },
  })).toThrow();
  for (const changes of [
    { engagementStatus: "UNKNOWN" },
    { overallOutcome: "NOT_COMPARABLE" },
    { postFeedbackRevisionRate: undefined },
  ]) {
    const items = [{ ...reportStudents.items[0], ...changes }];
    expect(() => toAiLearningAnalyticsStudentsResponse({ ...reportStudents, items })).toThrow();
  }
  for (const changes of [
    { attemptsCount: undefined },
    { aiRequested: "false" },
    { aiDelivered: undefined },
    { postFeedbackResubmitted: "false" },
    { postFeedbackRevised: 0 },
    { postFeedbackCodeChanged: null },
    { qualityComparable: [] },
    { hasNewerUncomparedRevision: "true" },
    { detailedOutcome: "STABLE" },
    { comparisonWarnings: undefined },
    { comparisonWarnings: ["SOURCE_UNKNOWN", "FUTURE"] },
  ]) expect(() => readPoint(changes)).toThrow();
});

test("V1.2 keeps overlapping evidence and the official STABLE projections", () => {
  const context = { ...reportContext, effectiveTaskCount: 2 };
  const alternateTask = {
    classroomTaskId: "65aa0011bb22cc33dd44ee60",
    taskId: "65aa0011bb22cc33dd44ee61",
    taskTitle: "Formatting task",
  };
  // Both reviews of the first task contain only INFO, with a known model change.
  const modelChangedReview = { ...comparisonReview, model: "model-b" };
  const cleanPoint = {
    ...comparedTaskPoint,
    comparisonReview: modelChangedReview,
    latestRevision: modelChangedReview,
    comparisonWarnings: ["MODEL_CHANGED"],
  };
  // Both selected reviews of the second task contain one WARN. The baseline is
  // historical, and the third attempt received a simulated review.
  const historicBaseline = {
    ...baselineReview,
    submissionId: "65aa0011bb22cc33dd44ee62",
    provider: null,
    model: null,
  };
  const knownComparison = { ...comparisonReview, submissionId: "65aa0011bb22cc33dd44ee63" };
  const warnPoint = {
    ...comparedTaskPoint,
    ...alternateTask,
    attemptsCount: 3,
    baselineReview: historicBaseline,
    comparisonReview: knownComparison,
    latestRevision: {
      ...unreviewedRevision,
      submissionId: "65aa0011bb22cc33dd44ee64",
      feedbackCompletedAt: "2026-11-25T06:00:00.000Z",
      provider: "stub",
    },
    hasNewerUncomparedRevision: true,
    comparisonWarnings: ["SIMULATED_REVIEW_EXCLUDED", "SOURCE_UNKNOWN", "MODEL_UNKNOWN"],
    issueLoadBefore: 0.5,
    issueLoadAfter: 0.5,
    detailedOutcome: "UNCHANGED_WITH_ISSUES",
  };
  const modelChangedEvidence = { ...zeroEvidence, modelChangedComparableCount: 1 };
  const historicEvidence = {
    ...zeroEvidence,
    sourceUncertainComparableCount: 1,
    simulatedExcludedSampleCount: 1,
  };
  const combinedEvidence = { ...historicEvidence, modelChangedComparableCount: 1 };
  const averageLoads = {
    averageIssueLoadBefore: 0.25,
    averageIssueLoadAfter: 0.25,
    averageIssueLoadDelta: 0,
  };
  const stableMetrics: AiLearningAnalyticsStudentMetrics = {
    ...cleanStudentMetrics,
    submittedTasksCount: 2,
    aiRequestedTasksCount: 2,
    aiDeliveredTasksCount: 2,
    postFeedbackResubmittedTasksCount: 2,
    postFeedbackRevisedTasksCount: 2,
    qualityComparableTasksCount: 2,
    unchangedWithIssuesTasksCount: 1,
    stableTasksCount: 2,
    evidenceSummary: combinedEvidence,
    ...averageLoads,
  };
  const overview = toAiLearningAnalyticsOverviewResponse({
    ...reportOverview,
    context,
    summary: {
      ...cleanOverviewSummary,
      submittedStudentTaskCount: 2,
      aiRequestedStudentTaskCount: 2,
      aiDeliveredStudentTaskCount: 2,
      postFeedbackResubmittedStudentTaskCount: 2,
      postFeedbackRevisedStudentTaskCount: 2,
      qualityComparableStudentTaskCount: 2,
      unchangedWithIssuesStudentTaskCount: 1,
      stableStudentTaskCount: 2,
      remainedCleanRate: 0.5,
      unchangedWithIssuesRate: 0.5,
      evidenceSummary: combinedEvidence,
      ...averageLoads,
    },
    taskTrends: [
      { ...cleanTaskTrend, evidenceSummary: modelChangedEvidence },
      {
        ...cleanTaskTrend,
        ...alternateTask,
        remainedCleanStudentCount: 0,
        unchangedWithIssuesStudentCount: 1,
        remainedCleanRate: 0,
        unchangedWithIssuesRate: 1,
        averageIssueLoadBefore: 0.5,
        averageIssueLoadAfter: 0.5,
        evidenceSummary: historicEvidence,
      },
    ],
  });
  const students = toAiLearningAnalyticsStudentsResponse({
    ...reportStudents,
    context,
    activeStudentsTotal: 1,
    filters: { q: "Ada", overallOutcome: "NO_NET_CHANGE", engagementStatus: "QUALITY_COMPARABLE" },
    items: [{ ...student, ...stableMetrics }],
  });
  const detail = toAiLearningAnalyticsStudentDetailResponse({
    ...studentDetail,
    context,
    summary: stableMetrics,
    taskPoints: [cleanPoint, warnPoint],
  });
  for (const response of [overview, students, detail]) {
    expect(response.methodology).toEqual(methodology);
    expect(getAiLearningAnalyticsMethodologyVersionLabel(response.methodology.version)).toBe("V1.2");
  }
  for (const summary of [overview.summary, students.items[0], detail.summary]) {
    expect(summary.evidenceSummary).toEqual({
      sourceUncertainComparableCount: 1,
      modelChangedComparableCount: 1,
      simulatedExcludedSampleCount: 1,
    });
    expect(summary).toMatchObject({
      averageIssueLoadBefore: 0.25,
      averageIssueLoadAfter: 0.25,
      averageIssueLoadDelta: 0,
    });
  }
  expect(overview.summary.stableStudentTaskCount).toBe(2);
  expect(overview.taskTrends).toMatchObject([
    { stableStudentCount: 1, averageIssueLoadBefore: 0, averageIssueLoadAfter: 0, averageIssueLoadDelta: 0, evidenceSummary: modelChangedEvidence },
    { stableStudentCount: 1, averageIssueLoadBefore: 0.5, averageIssueLoadAfter: 0.5, averageIssueLoadDelta: 0, evidenceSummary: historicEvidence },
  ]);
  expect(students.items[0]).toMatchObject({ growthTrend: "STABLE", stableTasksCount: 2 });
  expect(detail.taskPoints).toMatchObject([
    {
      outcome: "STABLE",
      detailedOutcome: "REMAINED_CLEAN",
      issueLoadBefore: 0,
      issueLoadAfter: 0,
      issueLoadDelta: 0,
      comparisonWarnings: ["MODEL_CHANGED"],
    },
    {
      outcome: "STABLE",
      detailedOutcome: "UNCHANGED_WITH_ISSUES",
      issueLoadBefore: 0.5,
      issueLoadAfter: 0.5,
      issueLoadDelta: 0,
      comparisonWarnings: ["SIMULATED_REVIEW_EXCLUDED", "SOURCE_UNKNOWN", "MODEL_UNKNOWN"],
    },
  ]);
});

test("numeric projections preserve null without a comparison and signed half-unit changes", () => {
  const noComparison = toAiLearningAnalyticsReportResponse(reportPayload);
  const detailWithoutComparison = toAiLearningAnalyticsStudentDetailResponse(studentDetail);
  for (const metrics of [
    noComparison.overview.summary,
    noComparison.overview.taskTrends[0],
    noComparison.students.items[0],
    detailWithoutComparison.summary,
  ]) {
    expect(metrics).toMatchObject({
      postFeedbackRevisionRate: 0,
      averageIssueLoadBefore: null,
      averageIssueLoadAfter: null,
      averageIssueLoadDelta: null,
    });
  }
  expect(detailWithoutComparison.taskPoints[0]).toMatchObject({
    qualityComparable: false,
    issueLoadBefore: null,
    issueLoadAfter: null,
    issueLoadDelta: null,
  });
  // The same code receives an ERROR then a WARN, or a WARN then an ERROR.
  for (const scenario of [
    { before: 1, after: 0.5, delta: 0.5, improved: 1, regressed: 0, outcome: "IMPROVED", overallOutcome: "IMPROVED_OVERALL", trend: "IMPROVING" },
    { before: 0.5, after: 1, delta: -0.5, improved: 0, regressed: 1, outcome: "REGRESSED", overallOutcome: "REGRESSED_OVERALL", trend: "DECLINING" },
  ] as const) {
    const averageLoads = {
      averageIssueLoadBefore: scenario.before,
      averageIssueLoadAfter: scenario.after,
      averageIssueLoadDelta: scenario.delta,
    };
    const rates = { improvedRate: scenario.improved, regressedRate: scenario.regressed, remainedCleanRate: 0 };
    const summary: AiLearningAnalyticsStudentMetrics = {
      ...cleanStudentMetrics,
      improvedTasksCount: scenario.improved,
      regressedTasksCount: scenario.regressed,
      remainedCleanTasksCount: 0,
      stableTasksCount: 0,
      overallOutcome: scenario.overallOutcome,
      growthTrend: scenario.trend,
      ...averageLoads,
    };
    const overview = toAiLearningAnalyticsOverviewResponse({
      ...reportOverview,
      summary: {
        ...cleanOverviewSummary,
        improvedStudentTaskCount: scenario.improved,
        regressedStudentTaskCount: scenario.regressed,
        remainedCleanStudentTaskCount: 0,
        stableStudentTaskCount: 0,
        ...rates,
        ...averageLoads,
      },
      taskTrends: [{
        ...cleanTaskTrend,
        improvedStudentCount: scenario.improved,
        regressedStudentCount: scenario.regressed,
        remainedCleanStudentCount: 0,
        stableStudentCount: 0,
        ...rates,
        ...averageLoads,
      }],
    });
    const students = toAiLearningAnalyticsStudentsResponse({
      ...reportStudents,
      activeStudentsTotal: 1,
      filters: { q: "Ada", overallOutcome: scenario.overallOutcome, engagementStatus: "QUALITY_COMPARABLE" },
      items: [{ ...student, ...summary }],
    });
    const detail = toAiLearningAnalyticsStudentDetailResponse({
      ...studentDetail,
      summary,
      taskPoints: [{
        ...comparedTaskPoint,
        issueLoadBefore: scenario.before,
        issueLoadAfter: scenario.after,
        issueLoadDelta: scenario.delta,
        detailedOutcome: scenario.outcome,
        outcome: scenario.outcome,
      }],
    });
    for (const actual of [overview.summary, overview.taskTrends[0], students.items[0], detail.summary]) {
      expect(actual).toMatchObject({
        postFeedbackRevisionRate: 1,
        averageIssueLoadBefore: scenario.before,
        averageIssueLoadAfter: scenario.after,
        averageIssueLoadDelta: scenario.delta,
      });
    }
    expect(detail.taskPoints[0]).toMatchObject({
      issueLoadBefore: scenario.before,
      issueLoadAfter: scenario.after,
      issueLoadDelta: scenario.delta,
      detailedOutcome: scenario.outcome,
      outcome: scenario.outcome,
    });
  }
  expect(toAiLearningAnalyticsStudentDetailResponse({
    ...studentDetail,
    student: { ...student, studentName: "未知学生" },
    summary: {
      ...studentMetrics,
      submittedTasksCount: 0,
      aiRequestedTasksCount: 0,
      aiDeliveredTasksCount: 0,
      engagementStatus: "NO_SUBMISSION",
      postFeedbackRevisionRate: null,
    },
    taskPoints: [taskPoint],
  })).toMatchObject({
    student: { studentName: "未知学生", studentNo: null },
    summary: { postFeedbackRevisionRate: null },
    taskPoints: [taskPoint],
  });
});

test("comparison warnings distinguish unknown models from a known model change and omit private endpoint fields", () => {
  const changedModel = { ...comparisonReview, model: "model-b" };
  const point = readPoint({
    ...comparedTaskPoint,
    baselineReview: { ...baselineReview, requests: [{ secret: "synthetic-private" }] },
    comparisonReview: { ...changedModel, codeText: "private-source" },
    latestRevision: changedModel,
    comparisonWarnings: ["MODEL_CHANGED"],
  }, { ...cleanStudentMetrics, evidenceSummary: { ...zeroEvidence, modelChangedComparableCount: 1 } });
  expect(point.baselineReview).toEqual(baselineReview);
  expect(point.comparisonReview).toEqual(changedModel);
  expect(point).toMatchObject({
    attemptsCount: 2,
    latestRevision: { submissionId: comparisonReview.submissionId, attemptNo: 2, model: "model-b" },
    hasNewerUncomparedRevision: false,
    postFeedbackRevised: true,
    postFeedbackResubmitted: true,
    comparisonWarnings: ["MODEL_CHANGED"],
  });
  // The provider is known, but the historical job has no model for its successful claim.
  const missingModel = readPoint({
    ...comparedTaskPoint,
    baselineReview: { ...baselineReview, model: null },
    comparisonWarnings: ["MODEL_UNKNOWN"],
  }, { ...cleanStudentMetrics, evidenceSummary: { ...zeroEvidence, sourceUncertainComparableCount: 1 } });
  expect(missingModel).toMatchObject({
    baselineReview: { provider: "bailian", model: null },
    comparisonReview: { provider: "bailian", model: "model-a" },
    comparisonWarnings: ["MODEL_UNKNOWN"],
  });
  // An empty successful review of the third attempt leaves attempt 2 selected.
  const emptySuccess = readPoint({
    ...comparedTaskPoint,
    attemptsCount: 3,
    latestRevision: {
      ...unreviewedRevision,
      feedbackCompletedAt: "2026-11-25T06:00:00.000Z",
      provider: "bailian",
      model: "model-a",
    },
    hasNewerUncomparedRevision: true,
    comparisonWarnings: ["EMPTY_FEEDBACK"],
  }, cleanStudentMetrics);
  expect(emptySuccess).toMatchObject({
    attemptsCount: 3,
    comparisonReview: { attemptNo: 2 },
    latestRevision: { attemptNo: 3 },
    hasNewerUncomparedRevision: true,
    comparisonWarnings: ["EMPTY_FEEDBACK"],
  });
  for (const variant of [
    { submissionId: "bad" },
    { attemptNo: 0 },
    { attemptNo: Number.MAX_SAFE_INTEGER + 1 },
    { contentRevision: -1 },
    { contentRevision: "0" },
    { submittedAt: null },
    { submittedAt: "0" },
    { lastEditedAt: [] },
    { model: 123 },
  ]) expect(() => readPoint({ baselineReview: { ...baselineReview, ...variant } })).toThrow();
  expect(() => readPoint({ latestRevision: undefined })).toThrow();
  // The service's historical-chain contract preserves the largest safe attempt number.
  expect(readPoint({
    attemptsCount: 2,
    postFeedbackResubmitted: true,
    postFeedbackRevised: true,
    latestRevision: { ...unreviewedRevision, attemptNo: Number.MAX_SAFE_INTEGER },
    hasNewerUncomparedRevision: true,
  }, {
    ...studentMetrics,
    postFeedbackResubmittedTasksCount: 1,
    postFeedbackRevisedTasksCount: 1,
    postFeedbackRevisionRate: 1,
    engagementStatus: "REVISED_WITHOUT_COMPARABLE",
  }).latestRevision).toMatchObject({
    attemptNo: Number.MAX_SAFE_INTEGER,
    submittedAt: "2026-11-25T05:00:00.000Z",
    contentRevision: 0,
  });
});

test("uncompared revision messaging distinguishes absence of a reference from uncertain timing", () => {
  const newestReviewed = readPoint(comparedTaskPoint, cleanStudentMetrics);
  const newerUnreviewed = readPoint({
    ...comparedTaskPoint,
    attemptsCount: 3,
    latestRevision: unreviewedRevision,
    hasNewerUncomparedRevision: true,
  }, cleanStudentMetrics);
  const firstSubmission = readPoint({
    ...taskPoint,
    attemptsCount: 1,
    latestRevision: { ...baselineReview, feedbackCompletedAt: null, provider: null, model: null },
  }, {
    ...studentMetrics,
    aiRequestedTasksCount: 0,
    aiDeliveredTasksCount: 0,
    engagementStatus: "SUBMITTED_WITHOUT_AI_REQUEST",
    postFeedbackRevisionRate: null,
  });
  // Attempt 2 was submitted after the baseline review, but its historical edit time is missing.
  const unknownTiming = readPoint({
    attemptsCount: 2,
    postFeedbackResubmitted: true,
    postFeedbackRevised: true,
    latestRevision: null,
    hasNewerUncomparedRevision: null,
    comparisonWarnings: ["TIME_UNKNOWN"],
  }, {
    ...studentMetrics,
    postFeedbackResubmittedTasksCount: 1,
    postFeedbackRevisedTasksCount: 1,
    postFeedbackRevisionRate: 1,
    engagementStatus: "REVISED_WITHOUT_COMPARABLE",
  });
  expect(newestReviewed).toMatchObject({
    attemptsCount: 2,
    baselineReview: { attemptNo: 1 },
    comparisonReview: { attemptNo: 2 },
    latestRevision: { attemptNo: 2 },
    hasNewerUncomparedRevision: false,
  });
  expect(newerUnreviewed).toMatchObject({
    attemptsCount: 3,
    baselineReview: { attemptNo: 1 },
    comparisonReview: { attemptNo: 2 },
    latestRevision: { attemptNo: 3, feedbackCompletedAt: null },
    hasNewerUncomparedRevision: true,
  });
  expect(firstSubmission).toMatchObject({
    attemptsCount: 1,
    baselineReview: null,
    comparisonReview: null,
    latestRevision: { attemptNo: 1, feedbackCompletedAt: null },
    hasNewerUncomparedRevision: null,
  });
  expect(unknownTiming).toMatchObject({
    attemptsCount: 2,
    baselineReview: { attemptNo: 1 },
    comparisonReview: null,
    latestRevision: null,
    hasNewerUncomparedRevision: null,
    comparisonWarnings: ["TIME_UNKNOWN"],
  });
  for (const [point, expected] of [
    [newerUnreviewed, "存在较新版本未纳入当前比较。"],
    [newestReviewed, "未发现可确认的较新未纳入版本。"],
    [firstSubmission, "尚无比较基线，暂无法判断较新未纳入版本。"],
    [unknownTiming, "时间信息不足，无法确认是否存在较新未纳入版本。"],
  ] as const) {
    expect(getAiLearningAnalyticsUncomparedRevisionMessage(
      point.hasNewerUncomparedRevision,
      Boolean(point.baselineReview || point.comparisonReview),
    )).toBe(expected);
  }
});

test("small signed deltas and percentages never masquerade as exact zero", () => {
  expect(formatAiLearningAnalyticsDelta(0.00000003)).toBe("+3e-8");
  expect(formatAiLearningAnalyticsDelta(-0.00000003)).toBe("-3e-8");
  expect(getAiLearningAnalyticsDeltaMeaning(0.00000003)).toBe("负荷下降");
  expect(getAiLearningAnalyticsDeltaMeaning(-0.00000003)).toBe("负荷上升");
  expect(formatAiLearningAnalyticsPercent(0.00000003)).toBe("<0.001%");
  expect(formatAiLearningAnalyticsPercent(-0.00000003)).toBe(">-0.001%");
  expect(formatAiLearningAnalyticsPercent(0)).toBe("0%");
  expect(formatAiLearningAnalyticsDelta(0)).toBe("0");
  expect(formatAiLearningAnalyticsIssueLoad(null)).toBe("—");
  expect(formatAiLearningAnalyticsPercent(null)).toBe("—");
  expect(formatAiLearningAnalyticsDelta(null)).toBe("—");
});

test("zero events and complete revision produce no invented teaching extreme", () => {
  const task = toAiLearningAnalyticsOverviewResponse({
    ...reportOverview,
    summary: cleanOverviewSummary,
    taskTrends: [cleanTaskTrend],
  }).taskTrends[0];
  expect(selectAiLearningAnalyticsTeachingAttention([task])).toEqual({
    lowestRevisionTask: null,
    mostRegressedTask: null,
    highestImprovedRateTask: null,
  });
  const needsReview = {
    ...task,
    classroomTaskId: "65aa0011bb22cc33dd44ee65",
    taskId: "65aa0011bb22cc33dd44ee66",
    taskTitle: "Partial revisions",
    submittedStudentCount: 5,
    aiRequestedStudentCount: 5,
    aiDeliveredStudentCount: 5,
    postFeedbackResubmittedStudentCount: 2,
    postFeedbackRevisedStudentCount: 2,
    qualityComparableStudentCount: 2,
    postFeedbackResubmissionRate: 0.4,
    postFeedbackRevisionRate: 0.4,
    qualityComparableRate: 0.4,
    improvedStudentCount: 1,
    regressedStudentCount: 1,
    remainedCleanStudentCount: 0,
    stableStudentCount: 0,
    improvedRate: 0.5,
    regressedRate: 0.5,
    remainedCleanRate: 0,
    averageIssueLoadBefore: 0.25,
    averageIssueLoadAfter: 0.5,
    averageIssueLoadDelta: -0.25,
  };
  const selected = selectAiLearningAnalyticsTeachingAttention([
    task,
    needsReview,
  ]);
  expect(selected.lowestRevisionTask?.classroomTaskId).toBe("65aa0011bb22cc33dd44ee65");
  expect(selected.mostRegressedTask?.classroomTaskId).toBe("65aa0011bb22cc33dd44ee65");
  expect(selected.highestImprovedRateTask?.classroomTaskId).toBe("65aa0011bb22cc33dd44ee65");
});

test("both review links preserve the actual submission and classroom context", () => {
  expect(
    buildAiLearningAnalyticsSubmissionHref(
      "before/作品",
      "class one",
      "task/two",
    ),
  ).toBe(
    "/teacher/submissions/before%2F%E4%BD%9C%E5%93%81?classroomId=class+one&classroomTaskId=task%2Ftwo",
  );
  expect(
    buildAiLearningAnalyticsSubmissionHref(
      "after/作品",
      "class one",
      "task/two",
    ),
  ).toBe(
    "/teacher/submissions/after%2F%E4%BD%9C%E5%93%81?classroomId=class+one&classroomTaskId=task%2Ftwo",
  );
});

test("revision stages replace resubmission stages and evidence notes retain overlapping counts", () => {
  expect(
    parseAiLearningAnalyticsEngagementStatus("AI_DELIVERED_WITHOUT_REVISION"),
  ).toBe("AI_DELIVERED_WITHOUT_REVISION");
  expect(
    parseAiLearningAnalyticsEngagementStatus("REVISED_WITHOUT_COMPARABLE"),
  ).toBe("REVISED_WITHOUT_COMPARABLE");
  expect(
    parseAiLearningAnalyticsEngagementStatus("RESUBMITTED_WITHOUT_COMPARABLE"),
  ).toBeUndefined();
  expect(getAiLearningAnalyticsEvidenceNotes({
    sourceUncertainComparableCount: 2,
    modelChangedComparableCount: 1,
    simulatedExcludedSampleCount: 1,
  })).toEqual([
    "来源或模型信息不完整的可对照样本 2",
    "已知模型不同的可对照样本 1",
    "存在已排除模拟评阅的样本 1",
  ]);
});

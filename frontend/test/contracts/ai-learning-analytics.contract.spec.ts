import { expect, test } from "@playwright/test";
import {
  toAiLearningAnalyticsReportResponse,
  toAiLearningAnalyticsOverviewResponse,
  toAiLearningAnalyticsStudentsResponse,
  toAiLearningAnalyticsStudentDetailResponse,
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
  expect(reconcileTaskExclusionSelection(accepted, [" A ", "A"])).toBe(accepted);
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
const generatedAt = "2026-11-29T00:00:00.000Z";

const methodology = {
  scope: "AI_FEEDBACK_INTERVENTION_V1",
  version: "AI_FEEDBACK_INTERVENTION_V1_2",
  sampleUnit: "STUDENT_CLASSROOM_TASK",
  qualityProxy: "ERROR_PLUS_HALF_WARN",
  disclaimer: "本分析仅反映 EduForge AI 反馈介入后的作品更新与反馈条目负荷变化，不代表 AI 对学习成绩或能力提升的因果贡献。",
};
const evidence = {
  sourceUncertainComparableCount: 2,
  modelChangedComparableCount: 1,
  simulatedExcludedSampleCount: 1,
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
const taskRates = {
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
  publishedAt: generatedAt,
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
const studentMetrics = {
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
  publishedAt: generatedAt,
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
const studentDetail = {
  context: reportContext,
  methodology,
  student,
  summary: studentMetrics,
  taskPoints: [taskPoint],
};
const reviewEndpoint = {
  submissionId,
  attemptNo: 1,
  contentRevision: 0,
  submittedAt: "1970-01-01T00:00:00.000Z",
  lastEditedAt: null,
  contentVersionAt: null,
  feedbackCompletedAt: null,
  provider: null,
  model: null,
};
const readPoint = (changes: Partial<Record<keyof typeof taskPoint, unknown>>) =>
  toAiLearningAnalyticsStudentDetailResponse({
    ...studentDetail,
    taskPoints: [{ ...taskPoint, ...changes }],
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
      students: { ...reportStudents, total: 0, items: [] },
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
      },
    },
    students: { ...reportStudents, activeStudentsTotal: 0, total: 0, items: [] },
  });
  expect(empty.overview.summary.activeStudentsCount).toBe(0);
  expect(empty.students).toMatchObject({ activeStudentsTotal: 0, total: 0, items: [] });
});

test("incomplete or inconsistent report data cannot become a successful zero report", () => {
  for (const body of [
    null,
    { overview: reportOverview },
    { students: reportStudents },
    { ...reportPayload, overview: { ...reportOverview, summary: {} } },
    { ...reportPayload, students: { ...reportStudents, items: undefined } },
    { ...reportPayload, students: { ...reportStudents, activeStudentsTotal: undefined } },
    { ...reportPayload, students: { ...reportStudents, activeStudentsTotal: 2 } },
    {
      ...reportPayload,
      students: {
        ...reportStudents,
        context: { ...reportContext, generatedAt: "2026-11-29T00:01:00.000Z" },
      },
    },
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

test("student pagination bounds the result by the remaining rows after the page offset", () => {
  for (const page of [2, 9007199254740992, Number.MAX_VALUE]) {
    expect(() => toAiLearningAnalyticsStudentsResponse({ ...reportStudents, page })).toThrow();
    expect(toAiLearningAnalyticsStudentsResponse({ ...reportStudents, page, items: [] }).items)
      .toEqual([]);
  }
  const lastPage = { ...reportStudents, page: 2, limit: 2, total: 3 };
  expect(toAiLearningAnalyticsStudentsResponse(lastPage).items).toEqual(reportStudents.items);
  expect(toAiLearningAnalyticsStudentsResponse({ ...lastPage, items: [] }).items).toEqual([]);
  expect(() => toAiLearningAnalyticsStudentsResponse({
    ...lastPage, items: [...reportStudents.items, { ...reportStudents.items[0], studentId: otherId }],
  })).toThrow();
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
    async ({ classroomId }) => {
      expect(classroomId).toBe(classroomId);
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

test("main read confirms class, scope, page and normalized filters against the request", async () => {
  const sameClass = { ...reportContext, classroomId: classroomId.toUpperCase() };
  const valid = {
    overview: { ...reportOverview, context: sameClass },
    students: { ...reportStudents, context: sameClass },
  };
  const [accepted] = await loadAiLearningAnalyticsPageData(classroomId, reportQuery, async () => valid, async () => []);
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
  for (const students of [
    { ...reportStudents, page: 2, items: [] },
    { ...reportStudents, limit: 50 },
    { ...reportStudents, filters: { ...reportStudents.filters, q: "Bea" } },
    { ...reportStudents, filters: { ...reportStudents.filters, overallOutcome: null } },
    { ...reportStudents, filters: { ...reportStudents.filters, engagementStatus: null } },
  ]) {
    let analysisReads = 0;
    const [rejected] = await loadAiLearningAnalyticsPageData(classroomId, reportQuery, async () => {
      analysisReads++;
      return { ...reportPayload, students };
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
    { ...reportOverview.summary, aiTaskCoverageRate: 75 },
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
    { growthTrend: undefined },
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
    { outcome: "UNKNOWN" },
    { comparisonWarnings: undefined },
    { comparisonWarnings: ["SOURCE_UNKNOWN", "FUTURE"] },
  ]) expect(() => readPoint(changes)).toThrow();
});

test("V1.2 keeps overlapping evidence and the official STABLE projections", () => {
  const stableMetrics = { ...studentMetrics, evidenceSummary: evidence, growthTrend: "STABLE", stableTasksCount: 2 };
  const overview = toAiLearningAnalyticsOverviewResponse({
    ...reportOverview,
    summary: { ...reportOverview.summary, evidenceSummary: evidence, stableStudentTaskCount: 2 },
    taskTrends: [{ ...taskTrend, evidenceSummary: evidence, stableStudentCount: 2 }],
  });
  const students = toAiLearningAnalyticsStudentsResponse({
    ...reportStudents,
    items: [{ ...student, ...stableMetrics }],
  });
  const detail = toAiLearningAnalyticsStudentDetailResponse({ ...studentDetail, summary: stableMetrics });
  for (const response of [overview, students, detail]) {
    expect(response.methodology).toEqual(methodology);
    expect(getAiLearningAnalyticsMethodologyVersionLabel(response.methodology.version)).toBe("V1.2");
  }
  for (const summary of [overview.summary, overview.taskTrends[0], students.items[0], detail.summary]) {
    expect(summary.evidenceSummary).toEqual(evidence);
  }
  expect(overview.summary.stableStudentTaskCount).toBe(2);
  expect(overview.taskTrends[0].stableStudentCount).toBe(2);
  expect(students.items[0]).toMatchObject({ growthTrend: "STABLE", stableTasksCount: 2 });
  for (const detailedOutcome of ["REMAINED_CLEAN", "UNCHANGED_WITH_ISSUES"]) {
    expect(readPoint({ outcome: "STABLE", detailedOutcome })).toMatchObject({ outcome: "STABLE", detailedOutcome });
  }
});

test("numeric projections preserve explicit null, zero, fractional loads and signed micro deltas", () => {
  for (const value of [null, 0, 0.00000003, -0.00000003]) {
    const metrics = {
      postFeedbackRevisionRate: value === null ? null : Math.abs(value),
      averageIssueLoadBefore: value === null ? null : Math.abs(value),
      averageIssueLoadAfter: value === null ? null : 0.25,
      averageIssueLoadDelta: value,
    };
    const overview = toAiLearningAnalyticsOverviewResponse({
      ...reportOverview,
      summary: { ...reportOverview.summary, ...metrics },
      taskTrends: [{ ...taskTrend, ...metrics }],
    });
    const students = toAiLearningAnalyticsStudentsResponse({ ...reportStudents, items: [{ ...reportStudents.items[0], ...metrics }] });
    const detail = toAiLearningAnalyticsStudentDetailResponse({ ...studentDetail, summary: { ...studentMetrics, ...metrics } });
    for (const actual of [overview.summary, overview.taskTrends[0], students.items[0], detail.summary]) {
      expect(actual).toMatchObject(metrics);
    }
    expect(readPoint({ issueLoadBefore: metrics.averageIssueLoadBefore, issueLoadDelta: value }))
      .toMatchObject({ issueLoadBefore: metrics.averageIssueLoadBefore, issueLoadDelta: value });
  }
  expect(toAiLearningAnalyticsStudentDetailResponse({
    ...studentDetail,
    student: { ...student, studentName: "未知学生" },
    taskPoints: [taskPoint],
  })).toMatchObject({ student: { studentName: "未知学生", studentNo: null }, taskPoints: [taskPoint] });
});

test("all six comparison warnings, formal endpoints and newer-version tri-state survive projection", () => {
  const comparison = {
    ...reviewEndpoint,
    submissionId: "65aa0011bb22cc33dd44ee59",
    attemptNo: 2,
    provider: "bailian",
    model: "historic-model",
  };
  const warnings = ["EMPTY_FEEDBACK", "SIMULATED_REVIEW_EXCLUDED", "SOURCE_UNKNOWN", "MODEL_UNKNOWN", "MODEL_CHANGED", "TIME_UNKNOWN"];
  const point = readPoint({
    baselineReview: { ...reviewEndpoint, requests: [{ secret: "synthetic-private" }], codeText: "private-source" },
    comparisonReview: comparison,
    hasNewerUncomparedRevision: true,
    comparisonWarnings: warnings,
    postFeedbackRevised: true,
  });
  expect(point.baselineReview).toEqual(reviewEndpoint);
  expect(point.comparisonReview).toEqual(comparison);
  expect(point.latestRevision).toBeNull();
  expect(point.hasNewerUncomparedRevision).toBe(true);
  expect(point.postFeedbackRevised).toBe(true);
  expect(point.postFeedbackResubmitted).toBe(false);
  expect(point.comparisonWarnings).toEqual(warnings);
  for (const variant of [
    { submissionId: "bad" },
    { attemptNo: 0 },
    { attemptNo: Number.MAX_SAFE_INTEGER + 1 },
    { contentRevision: -1 },
    { contentRevision: "0" },
    { submittedAt: null },
    { submittedAt: "0" },
    { lastEditedAt: [] },
    { provider: "unknown" },
    { model: 123 },
  ]) expect(() => readPoint({ baselineReview: { ...reviewEndpoint, ...variant } })).toThrow();
  expect(() => readPoint({ latestRevision: undefined })).toThrow();
  expect(readPoint({ latestRevision: { ...reviewEndpoint, attemptNo: Number.MAX_SAFE_INTEGER } }).latestRevision)
    .toMatchObject({ submittedAt: "1970-01-01T00:00:00.000Z", contentRevision: 0 });
});

test("uncompared revision messaging distinguishes absence of a reference from uncertain timing", () => {
  for (const [point, expected] of [
    [readPoint({ hasNewerUncomparedRevision: true }), "存在较新版本未纳入当前比较。"],
    [readPoint({ hasNewerUncomparedRevision: false }), "未发现可确认的较新未纳入版本。"],
    [readPoint({ latestRevision: reviewEndpoint }), "尚无比较基线，暂无法判断较新未纳入版本。"],
    [readPoint({ baselineReview: reviewEndpoint }), "时间信息不足，无法确认是否存在较新未纳入版本。"],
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
  expect(formatAiLearningAnalyticsPercent(0)).toBe("0%");
  expect(formatAiLearningAnalyticsDelta(0)).toBe("0");
  expect(formatAiLearningAnalyticsIssueLoad(null)).toBe("—");
  expect(formatAiLearningAnalyticsPercent(null)).toBe("—");
  expect(formatAiLearningAnalyticsDelta(null)).toBe("—");
});

test("zero events and complete revision produce no invented teaching extreme", () => {
  const task = toAiLearningAnalyticsOverviewResponse({
    ...reportOverview,
    taskTrends: [
      {
        ...taskTrend,
        aiDeliveredStudentCount: 5,
        postFeedbackRevisedStudentCount: 5,
        postFeedbackRevisionRate: 1,
        qualityComparableStudentCount: 2,
        improvedStudentCount: 0,
        regressedStudentCount: 0,
        improvedRate: 0,
      },
    ],
  }).taskTrends[0];
  expect(selectAiLearningAnalyticsTeachingAttention([task])).toEqual({
    lowestRevisionTask: null,
    mostRegressedTask: null,
    highestImprovedRateTask: null,
  });
  const needsReview = {
    ...task,
    classroomTaskId: "partial",
    postFeedbackRevisedStudentCount: 1,
    postFeedbackRevisionRate: 0.2,
    improvedStudentCount: 1,
    regressedStudentCount: 1,
    improvedRate: 0.5,
  };
  const selected = selectAiLearningAnalyticsTeachingAttention([
    task,
    needsReview,
  ]);
  expect(selected.lowestRevisionTask?.classroomTaskId).toBe("partial");
  expect(selected.mostRegressedTask?.classroomTaskId).toBe("partial");
  expect(selected.highestImprovedRateTask?.classroomTaskId).toBe("partial");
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
  expect(getAiLearningAnalyticsEvidenceNotes(evidence)).toEqual([
    "来源或模型信息不完整的可对照样本 2",
    "已知模型不同的可对照样本 1",
    "存在已排除模拟评阅的样本 1",
  ]);
});

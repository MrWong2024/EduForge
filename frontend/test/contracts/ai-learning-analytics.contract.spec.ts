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

const methodology = { version: "AI_FEEDBACK_INTERVENTION_V1_2" };
const evidence = {
  sourceUncertainComparableCount: 2,
  modelChangedComparableCount: 1,
  simulatedExcludedSampleCount: 1,
};

const reportContext = {
  classroomId: "class-1",
  courseId: "course-1",
  window: "30d",
  generatedAt: "2026-11-29T00:00:00.000Z",
  effectiveTaskCount: 1,
  excludedTaskIds: [],
};
const reportOverview = {
  context: reportContext,
  methodology,
  summary: {
    activeStudentsCount: 3,
    submittedStudentTaskCount: 2,
    aiRequestedStudentTaskCount: 1,
    aiDeliveredStudentTaskCount: 1,
    qualityComparableStudentTaskCount: 0,
  },
  taskTrends: [{ classroomTaskId: "task-1" }],
};
const reportStudents = {
  context: reportContext,
  methodology,
  page: 1,
  limit: 100,
  total: 1,
  activeStudentsTotal: 3,
  filters: { q: "Ada", overallOutcome: null, engagementStatus: null },
  items: [{ studentId: "student-1", studentName: "Ada", aiDeliveredTasksCount: 1 }],
};
const reportPayload = { overview: reportOverview, students: reportStudents };

test("report preserves class size, filtered total and visible rows from the same response", () => {
  const report = toAiLearningAnalyticsReportResponse(reportPayload);
  expect(report.overview.summary.activeStudentsCount).toBe(3);
  expect(report.overview.summary.aiDeliveredStudentTaskCount).toBe(1);
  expect(report.students.activeStudentsTotal).toBe(3);
  expect(report.students.total).toBe(1);
  expect(report.students.items).toMatchObject([
    { studentId: "student-1", aiDeliveredTasksCount: 1 },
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

const reportPath = "/classrooms/class-1/ai-learning-analytics";
const excludedId = "000000000000000000000001";
const reportQuery = resolveAiLearningAnalyticsQueryState({
  window: "30d",
  page: "1",
  q: "Ada",
  engagementStatus: "NO_SUBMISSION",
  overallOutcome: "INSUFFICIENT_DATA",
  excludedTaskIds: excludedId,
});
const withFixtureOrigin = (path: string) => new URL(path, "http://local.test/");

test("page reads one main report and preserves its results when task options fail", async () => {
  const requests: URL[] = [];
  const taskOptionsError = new Error("task options unavailable");
  const [report, taskOptions] = await loadAiLearningAnalyticsPageData(
    "class-1",
    reportQuery,
    async (path) => {
      requests.push(withFixtureOrigin(path));
      return reportPayload;
    },
    async ({ classroomId }) => {
      expect(classroomId).toBe("class-1");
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
    engagementStatus: "NO_SUBMISSION",
  });
  expect(report).toMatchObject({
    status: "fulfilled",
    value: { mode: "ready", students: { items: [{ studentId: "student-1" }] } },
  });
  expect(taskOptions).toEqual({ status: "rejected", reason: taskOptionsError });
});

const fetchError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

test("an operational report failure gets a fresh overview and exposes only a student-zone error", async () => {
  const reportError = fetchError(503);
  const requests: URL[] = [];
  const [report] = await loadAiLearningAnalyticsPageData(
    "class-1",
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
      "class-1",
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
  for (const fallback of [fetchError(503), fetchError(403), {}, null]) {
    const requests: string[] = [];
    const [report] = await loadAiLearningAnalyticsPageData(
      "class-1",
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

test("uncompared revision messaging distinguishes absence of a reference from uncertain timing", () => {
  const cases = [
    {
      point: { hasNewerUncomparedRevision: true, latestRevision: null },
      expected: "存在较新版本未纳入当前比较。",
    },
    {
      point: { hasNewerUncomparedRevision: false },
      expected: "未发现可确认的较新未纳入版本。",
    },
    {
      point: {
        hasNewerUncomparedRevision: null,
        baselineReview: null,
        comparisonReview: null,
        latestRevision: {
          submissionId: "known-latest",
          attemptNo: 1,
          contentRevision: 0,
          submittedAt: "2026-10-01T00:00:00.000Z",
          lastEditedAt: null,
          contentVersionAt: "2026-10-01T00:00:00.000Z",
          feedbackCompletedAt: null,
          provider: null,
          model: null,
        },
      },
      expected: "尚无比较基线，暂无法判断较新未纳入版本。",
    },
    {
      point: {
        hasNewerUncomparedRevision: null,
        baselineReview: {
          submissionId: "baseline",
          attemptNo: 1,
          contentRevision: 0,
          submittedAt: "2026-10-01T00:00:00.000Z",
        },
      },
      expected: "时间信息不足，无法确认是否存在较新未纳入版本。",
    },
  ];
  for (const { point: input, expected } of cases) {
    const point = toAiLearningAnalyticsStudentDetailResponse({
      taskPoints: [input],
    }).taskPoints[0];
    expect(
      getAiLearningAnalyticsUncomparedRevisionMessage(
        point.hasNewerUncomparedRevision,
        Boolean(point.baselineReview || point.comparisonReview),
      ),
    ).toBe(expected);
  }
});

test("all three API adapters accept V1.2 and retain their evidence summaries", () => {
  const overview = toAiLearningAnalyticsOverviewResponse({
    methodology,
    summary: {
      evidenceSummary: evidence,
      postFeedbackRevisedStudentTaskCount: 3,
    },
    taskTrends: [
      { evidenceSummary: evidence, postFeedbackRevisedStudentCount: 2 },
    ],
  });
  const students = toAiLearningAnalyticsStudentsResponse({
    methodology,
    items: [{ evidenceSummary: evidence, postFeedbackRevisedTasksCount: 1 }],
  });
  const detail = toAiLearningAnalyticsStudentDetailResponse({
    methodology,
    summary: { evidenceSummary: evidence, postFeedbackRevisedTasksCount: 1 },
  });
  for (const response of [overview, students, detail]) {
    expect(response.methodology.version).toBe("AI_FEEDBACK_INTERVENTION_V1_2");
    expect(
      getAiLearningAnalyticsMethodologyVersionLabel(
        response.methodology.version,
      ),
    ).toBe("V1.2");
  }
  for (const summary of [
    overview.summary,
    overview.taskTrends[0],
    students.items[0],
    detail.summary,
  ]) {
    expect(summary.evidenceSummary).toEqual(evidence);
  }
  expect(overview.summary.postFeedbackRevisedStudentTaskCount).toBe(3);
  expect(overview.taskTrends[0].postFeedbackRevisedStudentCount).toBe(2);
  expect(students.items[0].postFeedbackRevisedTasksCount).toBe(1);
  expect(detail.summary.postFeedbackRevisedTasksCount).toBe(1);
});

test("nullable metrics preserve unknown, real zero and small nonzero values at every level", () => {
  const fields = [
    "aiStudentCoverageRate",
    "aiTaskCoverageRate",
    "aiDeliveryRate",
    "postFeedbackResubmissionRate",
    "postFeedbackRevisionRate",
    "postFeedbackCodeChangeRate",
    "qualityComparableRate",
    "improvedRate",
    "remainedCleanRate",
    "unchangedWithIssuesRate",
    "regressedRate",
    "averageIssueLoadBefore",
    "averageIssueLoadAfter",
    "averageIssueLoadDelta",
  ];
  for (const value of [null, 0, 0.00000003, -0.00000003]) {
    const metrics = Object.fromEntries(fields.map((field) => [field, value]));
    const overview = toAiLearningAnalyticsOverviewResponse({
      summary: metrics,
      taskTrends: [metrics],
    });
    const students = toAiLearningAnalyticsStudentsResponse({
      items: [metrics],
    });
    const detail = toAiLearningAnalyticsStudentDetailResponse({
      summary: metrics,
    });
    for (const actual of [
      overview.summary,
      overview.taskTrends[0],
      students.items[0],
      detail.summary,
    ]) {
      for (const [key, actualValue] of Object.entries(actual)) {
        if (fields.includes(key)) expect(actualValue, key).toBe(value);
      }
    }
  }
  expect(
    toAiLearningAnalyticsOverviewResponse({}).summary.averageIssueLoadDelta,
  ).toBeNull();
  expect(
    toAiLearningAnalyticsStudentsResponse({ items: [{}] }).items[0]
      .postFeedbackRevisionRate,
  ).toBeNull();
});

test("task comparison projects safe endpoint metadata and distinguishes unknown from false", () => {
  const baseline = {
    submissionId: "before/作品",
    attemptNo: 2,
    contentRevision: 1,
    submittedAt: "2026-10-01T00:00:00.000Z",
    lastEditedAt: "2026-10-01T01:00:00.000Z",
    contentVersionAt: "2026-10-01T01:00:00.000Z",
    feedbackCompletedAt: "2026-10-01T02:00:00.000Z",
    provider: null,
    model: null,
  };
  const comparison = {
    ...baseline,
    submissionId: "after/作品",
    attemptNo: 1,
    contentRevision: 3,
    provider: "bailian",
    model: "historic-model",
  };
  const latest = {
    ...comparison,
    submissionId: "newest",
    attemptNo: 4,
    feedbackCompletedAt: null,
  };
  const point = toAiLearningAnalyticsStudentDetailResponse({
    taskPoints: [
      {
        baselineReview: {
          ...baseline,
          requests: [{ secret: "synthetic-private" }],
          codeText: "private-source",
        },
        comparisonReview: comparison,
        latestRevision: latest,
        hasNewerUncomparedRevision: true,
        postFeedbackRevised: true,
        postFeedbackResubmitted: false,
        comparisonWarnings: [
          "SOURCE_UNKNOWN",
          "MODEL_UNKNOWN",
          "EMPTY_FEEDBACK",
          "FUTURE",
        ],
      },
    ],
  }).taskPoints[0];
  expect(point.baselineReview).toEqual(baseline);
  expect(point.comparisonReview).toEqual(comparison);
  expect(point.latestRevision).toEqual(latest);
  expect(point.hasNewerUncomparedRevision).toBe(true);
  expect(point.postFeedbackRevised).toBe(true);
  expect(point.postFeedbackResubmitted).toBe(false);
  expect(point.comparisonWarnings).toEqual([
    "EMPTY_FEEDBACK",
    "SOURCE_UNKNOWN",
    "MODEL_UNKNOWN",
  ]);
  const uncertain = toAiLearningAnalyticsStudentDetailResponse({
    taskPoints: [{ hasNewerUncomparedRevision: null }],
  }).taskPoints[0];
  expect(uncertain.hasNewerUncomparedRevision).toBeNull();
  expect(uncertain.baselineReview).toBeNull();
  expect(uncertain.comparisonReview).toBeNull();
  expect(uncertain.latestRevision).toBeNull();
  for (const attemptNo of [undefined, null, 0, -1, 1.5, "2", [2], Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => toAiLearningAnalyticsStudentDetailResponse({
      taskPoints: [{
        baselineReview: {
          submissionId: "recorded",
          attemptNo,
          contentRevision: 0,
          submittedAt: "2026-10-01T00:00:00.000Z",
        },
      }],
    })).toThrow("Invalid submission attempt number");
  }
  expect(
    toAiLearningAnalyticsStudentDetailResponse({
      taskPoints: [{ hasNewerUncomparedRevision: false }],
    }).taskPoints[0].hasNewerUncomparedRevision,
  ).toBe(false);
});

test("a review endpoint must have a valid revision while an absent endpoint stays null", () => {
  expect(toAiLearningAnalyticsStudentDetailResponse({
    taskPoints: [{ baselineReview: null }],
  }).taskPoints[0].baselineReview).toBeNull();
  for (const contentRevision of [undefined, null, "0", [0], -1]) {
    expect(() => toAiLearningAnalyticsStudentDetailResponse({
      taskPoints: [{ baselineReview: { submissionId: "recorded", contentRevision } }],
    })).toThrow("Invalid AI learning analytics response");
  }
});

test("a recorded review preserves its submission date even when comparison times remain unknown", () => {
  const review = {
    submissionId: "recorded",
    attemptNo: Number.MAX_SAFE_INTEGER,
    contentRevision: 1,
    submittedAt: "1970-01-01T00:00:00.000Z",
    lastEditedAt: null,
    contentVersionAt: null,
    feedbackCompletedAt: null,
  };
  const read = (latestRevision: unknown) =>
    toAiLearningAnalyticsStudentDetailResponse({ taskPoints: [{ latestRevision }] })
      .taskPoints[0].latestRevision;
  expect(read(review)).toMatchObject(review);
  for (const submittedAt of [undefined, null, "0", [review.submittedAt]]) {
    expect(() => read({ ...review, submittedAt })).toThrow("Invalid submission timestamp");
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
    taskTrends: [
      {
        classroomTaskId: "complete",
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

import { expect, test } from "@playwright/test";
import { readProcessAssessmentClassroomName } from "../../lib/api/process-assessment";
import {
  toExportSnapshotResponse,
  toProcessAssessmentResponse,
  toWeeklyReportResponse,
} from "../../lib/api/types-teacher";
import {
  parseReportExcludedTaskIds,
  toReportExcludedTaskIdsQueryValue,
} from "../../lib/learning-tasks/report-excluded-task-ids";
import { formatDisplayRatio } from "../../lib/ui/format";

const generatedAt = "2026-12-01T00:00:00.000Z";
const classroomId = "65aa0011bb22cc33dd44ee51";
const weeklyProgress = {
  studentsCount: 23,
  publishedClassroomTasks: 0,
  dueClassroomTasks: 0,
  distinctStudentsSubmitted: 0,
  submissionRate: 0,
  lateSubmissionsCount: 0,
  lateStudentsCount: 0,
};
const weeklyReport = {
  classroom: { id: classroomId, name: "班级甲" },
  window: "24h",
  generatedAt,
  progress: weeklyProgress,
  atRisk: { notSubmittedStudentsCount: 23 },
  aiHealth: {
    jobs: { total: 0, succeeded: 0, failed: 0, pending: 0, running: 0, dead: 0 },
    successRate: 0,
    rateLimitRatio: 0,
    timeoutRatio: 0,
    errors: [],
  },
  topTags: [],
};

test("weekly report uses the formal groups and keeps zero metrics and empty rankings", () => {
  const legacyStats = { studentsCount: 999, successRate: 1, topTags: [{ tag: "legacy", count: 99 }] };
  const formal = toWeeklyReportResponse(weeklyReport);
  expect(formal).toMatchObject({
    classroom: { name: "班级甲" },
    window: "24h",
    generatedAt,
    progress: { studentsCount: 23, submissionRate: 0 },
    atRisk: { notSubmittedStudentsCount: 23 },
    aiHealth: { successRate: 0, errors: [] },
    topTags: [],
  });
  expect(toWeeklyReportResponse({
    ...weeklyReport,
    ...legacyStats,
    topTags: weeklyReport.topTags,
    summary: legacyStats,
    overview: legacyStats,
    data: { ...weeklyReport, progress: legacyStats, topTags: legacyStats.topTags },
  })).toEqual(formal);
  expect(toWeeklyReportResponse({ ...weeklyReport, window: "1h" }).window).toBe("1h");
});

test("weekly report refuses old groups and does not repair a corrupt formal metric", () => {
  expect(() => toWeeklyReportResponse({ data: weeklyReport })).toThrow();
  expect(() => toWeeklyReportResponse({
    ...weeklyReport,
    progress: { ...weeklyProgress, studentsCount: "23" },
    summary: { studentsCount: 999 },
  })).toThrow();
  expect(() => toWeeklyReportResponse({
    ...weeklyReport,
    progress: { ...weeklyProgress, studentsCount: -1 },
  })).toThrow();
});

const assessmentStudent = {
  studentId: "65aa0011bb22cc33dd44ee61",
  studentName: "学生甲",
  studentNo: null,
  submittedTasksCount: 0,
  publishedTasksCount: 0,
  submittedTasksRate: 0,
  iteratedTasksCount: 0,
  aiRequestedCount: 0,
  aiSucceededCount: 0,
  aiRequestedTasksCount: 0,
  aiSucceededTasksCount: 0,
  avgWarnItems: 0,
  avgErrorItems: 0,
  riskLevel: "LOW",
  score: 0,
  topTags: [],
};
// Six of eight tasks submitted, with two submitted twice. Five tasks had one
// AI job each. Four succeeded, with one WARN and three INFO items in total.
const assessmentStudentWith75Points = {
  ...assessmentStudent,
  submittedTasksCount: 6,
  publishedTasksCount: 8,
  submittedTasksRate: 0.75,
  iteratedTasksCount: 2,
  aiRequestedCount: 5,
  aiSucceededCount: 4,
  aiRequestedTasksCount: 5,
  aiSucceededTasksCount: 4,
  avgWarnItems: 0.25,
  riskLevel: "MEDIUM",
  score: 75,
};
const assessedStudentPayload = {
  ...assessmentStudentWith75Points,
  submissionsCount: 8,
  lateSubmissionsCount: 0,
  lateTasksCount: 0,
  avgFeedbackItems: 1,
};
const rubric = {
  submittedTasksRate: 0.45,
  submissionsCount: 0.15,
  aiRequestQualityProxy: 0.2,
  codeQualityProxy: 0.2,
};
const emptyAssessment = {
  classroomId,
  window: "30d" as const,
  items: [],
  page: 1,
  limit: 100,
  total: 0,
  generatedAt,
  rubric,
};

test("process assessment retains accepted scores when the auxiliary name is for another classroom", async () => {
  const reportPayload = { ...emptyAssessment, total: 1, items: [assessedStudentPayload] };
  const expected = { classroomId, window: "30d" } as const;
  const read = (namePayload: Promise<unknown>) => Promise.all([
    Promise.resolve(toProcessAssessmentResponse(reportPayload, expected)),
    readProcessAssessmentClassroomName(classroomId.toUpperCase(), namePayload),
  ]);
  const classroom = { id: classroomId, status: "ACTIVE", name: "正式 A 班" };
  const confirmedRow = expect.objectContaining({ score: 75, avgWarnItems: 0.25 });
  await expect(read(Promise.resolve(classroom))).resolves.toEqual([
    expect.objectContaining({ items: [confirmedRow], page: 1, total: 1 }),
    "正式 A 班",
  ]);
  await expect(read(Promise.resolve({ ...classroom, id: "65aa0011bb22cc33dd44ee52", name: "其他 B 班" }))).resolves.toEqual([
    expect.objectContaining({ items: [confirmedRow], page: 1, total: 1 }),
    undefined,
  ]);
  await expect(read(Promise.reject(new Error("Auxiliary read failed")))).resolves.toEqual([
    expect.objectContaining({ items: [confirmedRow] }),
    undefined,
  ]);
});

test("report exclusions normalize ObjectIds in first-seen order and preserve values for backend validation", () => {
  const firstId = "65aa0011bb22cc33dd44ee55";
  const secondId = "65aa0011bb22cc33dd44ee56";
  const fromQuery = [` ${firstId.toUpperCase()} , ${secondId.toUpperCase()}`, firstId, " ", "bad-ID", secondId];
  const applied = parseReportExcludedTaskIds(fromQuery);
  expect(applied).toEqual([firstId, secondId, "bad-ID"]);
  expect(toReportExcludedTaskIdsQueryValue(applied)).toBe(`${firstId},${secondId},bad-ID`);
  expect(parseReportExcludedTaskIds(undefined)).toEqual([]);
  expect(toReportExcludedTaskIdsQueryValue([])).toBeUndefined();
});

test("process assessment keeps formal empty pages, short pages, and exact zero values", () => {
  const empty = toProcessAssessmentResponse(emptyAssessment);
  expect(empty).toMatchObject({ items: [], page: 1, limit: 100, total: 0 });
  expect(toProcessAssessmentResponse({
    ...emptyAssessment,
    rows: [assessmentStudent],
    data: { items: [assessmentStudent], rows: [assessmentStudent] },
    pagination: { page: 3, limit: 50, total: 999 },
  })).toEqual(empty);
  expect(toProcessAssessmentResponse({ ...emptyAssessment, page: 10, total: 1 }))
    .toMatchObject({ page: 10, limit: 100, total: 1, items: [] });
  const short = toProcessAssessmentResponse({
    ...emptyAssessment,
    page: 2,
    limit: 4,
    total: 5,
    items: [{
      ...assessmentStudent,
      id: "legacy",
      name: "旧学生",
      completionRate: 1,
      risk: "HIGH",
      comment: "旧评语",
    }],
  });
  expect(short).toMatchObject({ page: 2, limit: 4, total: 5 });
  expect(short.items).toEqual([assessmentStudent]);
});

test("process assessment rejects old pagination, old rows, and bad formal rows", () => {
  expect(() => toProcessAssessmentResponse({ data: emptyAssessment })).toThrow();
  expect(() => toProcessAssessmentResponse({ ...emptyAssessment, items: undefined, rows: [] })).toThrow();
  expect(() => toProcessAssessmentResponse({
    ...emptyAssessment,
    page: undefined,
    pagination: { page: 1, limit: 100, total: 0 },
  })).toThrow();
  expect(() => toProcessAssessmentResponse({
    ...emptyAssessment,
    items: [assessmentStudent, { ...assessmentStudent, studentId: undefined, id: "legacy" }],
    total: 2,
  })).toThrow();
});

test("process assessment confirms the requested classroom and window", () => {
  const expected = { classroomId, window: "30d" } as const;
  expect(toProcessAssessmentResponse({
    ...emptyAssessment, classroomId: classroomId.toUpperCase(),
  }, expected)).toMatchObject({ classroomId: classroomId.toUpperCase(), window: "30d" });
  for (const wrongEcho of [
    { classroomId: "65aa0011bb22cc33dd44ee52" },
    { classroomId: undefined },
    { classroomId: ` ${classroomId}` },
    { window: "7d" },
    { window: "24h" },
    { window: undefined },
  ]) {
    expect(() => toProcessAssessmentResponse({ ...emptyAssessment, ...wrongEcho }, expected)).toThrow();
  }
});

test("process assessment accepts huge empty pages and preserves basic pagination", () => {
  // With one row per page, the large page still produces an integer skip in MongoDB's signed 64-bit range.
  for (const page of [2, 9007199254740992]) {
    const overflow = { ...emptyAssessment, page, limit: 1, total: 1 };
    expect(toProcessAssessmentResponse(overflow)).toMatchObject({ page, limit: 1, total: 1, items: [] });
  }
  const first = { ...emptyAssessment, limit: 1, total: 1, items: [assessmentStudent] };
  expect(toProcessAssessmentResponse(first)).toMatchObject({ limit: 1, items: [assessmentStudent] });
  for (const limit of [0, 101, 1.5]) {
    expect(() => toProcessAssessmentResponse({ ...emptyAssessment, limit })).toThrow();
  }
  for (const page of [0, 1.5, Number.POSITIVE_INFINITY]) {
    expect(() => toProcessAssessmentResponse({ ...emptyAssessment, page })).toThrow();
  }
  expect(() => toProcessAssessmentResponse({ ...emptyAssessment, total: 9007199254740992 })).toThrow();
  const lastPage = { ...emptyAssessment, total: 3, page: 2, limit: 2, items: [assessmentStudent] };
  const last = toProcessAssessmentResponse(lastPage);
  expect(last).toMatchObject({ page: 2, limit: 2, total: 3 });
  expect(last.items).toEqual([assessmentStudent]);
  expect(toProcessAssessmentResponse({ ...lastPage, page: 3, items: [] }))
    .toMatchObject({ page: 3, limit: 2, total: 3, items: [] });
});

test("export snapshot keeps its own process assessment projection even above 100 rows", () => {
  const items = Array.from({ length: 101 }, (_, index) => ({
    ...assessmentStudent, studentId: `65aa0011bb22cc33dd44${index.toString(16).padStart(4, "0")}`,
  }));
  const processAssessment = { rubric, items };
  const payload = {
    classroom: { id: classroomId },
    meta: { generatedAt, window: "30d", effectiveWindow: "30d", notes: [] },
    summary: {},
    classroomTasks: [],
    processAssessment,
  };
  expect(toExportSnapshotResponse(payload, classroomId).raw.processAssessment).toBe(processAssessment);
});

test("weekly report accepts ratios on the unit interval and rejects fraction or overflow counts", () => {
  const partialReport = {
    ...weeklyReport,
    progress: {
      ...weeklyProgress,
      studentsCount: 4,
      publishedClassroomTasks: 2,
      distinctStudentsSubmitted: 3,
      submissionRate: 0.75,
    },
    atRisk: { notSubmittedStudentsCount: 1 },
    aiHealth: {
      ...weeklyReport.aiHealth,
      jobs: { ...weeklyReport.aiHealth.jobs, total: 4, succeeded: 3, pending: 1 },
      successRate: 0.75,
    },
  };
  const completeReport = {
    ...partialReport,
    progress: { ...partialReport.progress, distinctStudentsSubmitted: 4, submissionRate: 1 },
    atRisk: { notSubmittedStudentsCount: 0 },
    aiHealth: {
      ...partialReport.aiHealth,
      jobs: { ...partialReport.aiHealth.jobs, succeeded: 4, pending: 0 },
      successRate: 1,
    },
  };
  for (const [payload, rate, display] of [
    [weeklyReport, 0, "0%"],
    [partialReport, 0.75, "75%"],
    [completeReport, 1, "100%"],
  ] as const) {
    const report = toWeeklyReportResponse(payload);
    expect(report).toMatchObject({
      progress: { ...payload.progress, submissionRate: rate },
      atRisk: payload.atRisk,
      aiHealth: { jobs: payload.aiHealth.jobs, successRate: rate },
    });
    expect([
      formatDisplayRatio(report.progress.submissionRate),
      formatDisplayRatio(report.aiHealth.successRate),
    ]).toEqual([display, display]);
  }
  for (const invalid of ["0.75", -0.25]) {
    expect(() => toWeeklyReportResponse({
      ...weeklyReport, progress: { ...weeklyProgress, submissionRate: invalid },
    })).toThrow();
    expect(() => toWeeklyReportResponse({
      ...weeklyReport, aiHealth: { ...weeklyReport.aiHealth, rateLimitRatio: invalid },
    })).toThrow();
  }
  for (const count of [0.75, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => toWeeklyReportResponse({
      ...weeklyReport, progress: { ...weeklyProgress, studentsCount: count },
    })).toThrow();
  }
});

test("process assessment keeps 75 points and fractional means, with independent ratio and count units", () => {
  const allTasksSubmitted = {
    ...assessmentStudent,
    studentId: "65aa0011bb22cc33dd44ee62",
    submittedTasksCount: 8,
    publishedTasksCount: 8,
    submittedTasksRate: 1,
    score: 78,
  };
  const noTasksSubmitted = {
    ...assessmentStudent,
    studentId: "65aa0011bb22cc33dd44ee63",
    publishedTasksCount: 8,
    riskLevel: "HIGH",
  };
  const items = [allTasksSubmitted, assessedStudentPayload, noTasksSubmitted];
  expect(toProcessAssessmentResponse({ ...emptyAssessment, total: 3, items }).items)
    .toEqual([allTasksSubmitted, assessmentStudentWith75Points, noTasksSubmitted]);
  for (const invalid of [
    { aiRequestedCount: 0.75 },
    { submittedTasksCount: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    expect(() => toProcessAssessmentResponse({
      ...emptyAssessment, total: 1, items: [{ ...items[0], ...invalid }],
    })).toThrow();
  }
});

test("process assessment requires its formal generation timestamp and numeric rubric weights", () => {
  expect(toProcessAssessmentResponse(emptyAssessment).rubric).toEqual({
    submittedTasksRate: 0.45,
    submissionsCount: 0.15,
    aiRequestQualityProxy: 0.2,
    codeQualityProxy: 0.2,
  });
  for (const invalid of ["0.2", null, undefined]) {
    expect(() => toProcessAssessmentResponse({
      ...emptyAssessment, rubric: { ...rubric, codeQualityProxy: invalid },
    })).toThrow();
  }
  for (const invalid of [undefined, 1796083200000, "invalid timestamp"]) {
    expect(() => toProcessAssessmentResponse({ ...emptyAssessment, generatedAt: invalid })).toThrow();
  }
});

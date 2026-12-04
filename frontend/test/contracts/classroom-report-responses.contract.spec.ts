import { expect, test } from "@playwright/test";
import { toProcessAssessmentResponse, toWeeklyReportResponse } from "../../lib/api/types-teacher";

const generatedAt = "2026-12-01T00:00:00.000Z";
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
  classroom: { id: "classroom-1", name: "班级甲" },
  window: "24h",
  generatedAt,
  progress: weeklyProgress,
  atRisk: { notSubmittedStudentsCount: 0 },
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
    atRisk: { notSubmittedStudentsCount: 0 },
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
  studentId: "student-1",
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
const emptyAssessment = { items: [], page: 1, limit: 100, total: 0, generatedAt };

test("process assessment keeps formal empty pages, short pages, and exact zero values", () => {
  const empty = toProcessAssessmentResponse(emptyAssessment);
  expect(empty).toMatchObject({ items: [], page: 1, limit: 100, total: 0 });
  expect(toProcessAssessmentResponse({
    ...emptyAssessment,
    rows: [assessmentStudent],
    data: { items: [assessmentStudent], rows: [assessmentStudent] },
    pagination: { page: 3, limit: 50, total: 999 },
  })).toEqual(empty);
  expect(toProcessAssessmentResponse({ ...emptyAssessment, page: 10, total: 1 }).items).toEqual([]);
  const short = toProcessAssessmentResponse({
    ...emptyAssessment,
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

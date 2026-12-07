import { expect, test } from "@playwright/test";
import { toCourseOverviewResponse } from "../../lib/api/types-teacher";
import {
  buildCourseOverviewSummary,
  formatCourseOverviewRatio,
  resolveCourseOverviewPagination,
} from "../../lib/course-overview";

const courseId = "64aa0011bb22cc33dd44ee01";
const firstClassroomId = "64aa0011bb22cc33dd44ce01";
const secondClassroomId = "64aa0011bb22cc33dd44ce02";
const thirdClassroomId = "64aa0011bb22cc33dd44ce03";

const overview = {
  course: { id: courseId, code: "CS101", name: "课程", term: "2026 秋", status: "ACTIVE" },
  window: "7d",
  generatedAt: "2026-12-04T02:00:00.000Z",
  page: 1,
  limit: 100,
  total: 0,
  items: [],
};

test("course overview accepts page 101 while keeping the limit capped at 100", () => {
  expect(resolveCourseOverviewPagination({ page: "101", limit: "1" })).toEqual({
    page: 101,
    limit: 1,
  });
  expect(resolveCourseOverviewPagination({ page: "101", limit: "101" })).toEqual({
    page: 101,
    limit: 100,
  });
  expect(resolveCourseOverviewPagination({ page: "0", limit: "0" })).toEqual({
    page: 1,
    limit: 100,
  });
});

const singleClassroomCases = [
  { studentsCount: 200, distinctStudentsSubmitted: 1, jobsTotal: 200, ratio: 0.005, display: "0.5%" },
  { studentsCount: 100, distinctStudentsSubmitted: 1, jobsTotal: 100, ratio: 0.01, display: "1%" },
  { studentsCount: 1, distinctStudentsSubmitted: 1, jobsTotal: 1, ratio: 1, display: "100%" },
  { studentsCount: 1, distinctStudentsSubmitted: 0, jobsTotal: 1, ratio: 0, display: "0%" },
];

for (const { studentsCount, distinctStudentsSubmitted, jobsTotal, ratio, display } of singleClassroomCases) {
  test(`course overview shows ${display} in both the detail row and single-classroom summary`, () => {
    // One published task. Jobs may come from repeat attempts or from students who later withdrew.
    const data = toCourseOverviewResponse({
      ...overview,
      total: 1,
      items: [{
        classroomId: firstClassroomId,
        studentsCount,
        publishedClassroomTasks: 1,
        distinctStudentsSubmitted,
        overallSubmissionCoverage: ratio,
        ai: { jobsTotal, aiSuccessRate: ratio },
      }],
    });
    const [row] = data.items;
    const summary = buildCourseOverviewSummary(data);

    expect(formatCourseOverviewRatio(row.overallSubmissionCoverage)).toBe(display);
    expect(formatCourseOverviewRatio(row.aiSuccessRate)).toBe(display);
    expect(summary.averageOverallSubmissionCoverageInPage).toBe(ratio);
    expect(summary.averageAiSuccessRateInPage).toBe(ratio);
    expect(formatCourseOverviewRatio(summary.averageOverallSubmissionCoverageInPage)).toBe(display);
    expect(formatCourseOverviewRatio(summary.averageAiSuccessRateInPage)).toBe(display);
  });
}

test("course overview averages all current-page coverage and only recorded AI success rates", () => {
  const data = toCourseOverviewResponse({
    ...overview,
    limit: 3,
    total: 9,
    items: [
      {
        classroomId: firstClassroomId,
        studentsCount: 50,
        publishedClassroomTasks: 1,
        distinctStudentsSubmitted: 1,
        overallSubmissionCoverage: 0.02,
        ai: { jobsTotal: 100, aiSuccessRate: 0.01 },
      },
      {
        classroomId: secondClassroomId,
        overallSubmissionCoverage: 0,
        // The only job failed and belongs to a student who withdrew.
        ai: { jobsTotal: 1, aiSuccessRate: 0 },
      },
      { classroomId: thirdClassroomId, overallSubmissionCoverage: 0, ai: { jobsTotal: 0, aiSuccessRate: null } },
    ],
  });
  const summary = buildCourseOverviewSummary(data);

  expect(summary.classroomsTotal).toBe(9);
  expect(summary.classroomsInPage).toBe(3);
  expect(summary.averageOverallSubmissionCoverageInPage).toBe(0.02 / 3);
  expect(summary.averageAiSuccessRateInPage).toBe(0.005);
  expect(formatCourseOverviewRatio(summary.averageOverallSubmissionCoverageInPage)).toBe("0.7%");
  expect(formatCourseOverviewRatio(summary.averageAiSuccessRateInPage)).toBe("0.5%");
});

test("course overview shows zero coverage and a dash for classrooms without AI jobs", () => {
  const data = toCourseOverviewResponse({
    ...overview,
    total: 2,
    items: [
      { classroomId: firstClassroomId, overallSubmissionCoverage: 0, ai: { aiSuccessRate: null } },
      { classroomId: secondClassroomId, overallSubmissionCoverage: 0, ai: { aiSuccessRate: null } },
    ],
  });
  const summary = buildCourseOverviewSummary(data);

  for (const row of data.items) {
    expect(formatCourseOverviewRatio(row.overallSubmissionCoverage)).toBe("0%");
    expect(formatCourseOverviewRatio(row.aiSuccessRate)).toBe("—");
  }
  expect(formatCourseOverviewRatio(summary.averageOverallSubmissionCoverageInPage)).toBe("0%");
  expect(formatCourseOverviewRatio(summary.averageAiSuccessRateInPage)).toBe("—");
});

test("course overview uses a dash for an empty page", () => {
  const summary = buildCourseOverviewSummary(toCourseOverviewResponse(overview));

  expect(formatCourseOverviewRatio(summary.averageOverallSubmissionCoverageInPage)).toBe("—");
  expect(formatCourseOverviewRatio(summary.averageAiSuccessRateInPage)).toBe("—");
});

test("course overview keeps the formal compact course, pagination and classroom relation", () => {
  const data = {
    ...overview,
    course: { ...overview.course, courseId: "old-course" },
    items: [{ classroomId: firstClassroomId, id: "other-class", studentsCount: 0, overallSubmissionCoverage: 0, ai: { aiSuccessRate: null } }],
    limit: 1,
    total: 8,
  };
  expect(toCourseOverviewResponse({ ...data, data: { ...overview, total: 999 } })).toMatchObject({
    course: { id: courseId },
    items: [{ classroomId: firstClassroomId, studentsCount: 0, overallSubmissionCoverage: 0, aiSuccessRate: null }],
    page: 1, limit: 1, total: 8,
  });
  expect(() => toCourseOverviewResponse({ data })).toThrow("Invalid course overview response");
  expect(() => toCourseOverviewResponse({ ...data, course: { courseId: "old-course", status: "ACTIVE" } }))
    .toThrow("Invalid course response");
  expect(() => toCourseOverviewResponse({
    ...data,
    items: [{ ...data.items[0], classroomId: undefined, id: secondClassroomId }],
  })).toThrow("Invalid course overview row");
});

test("course overview identifies the same course through a mixed-case ObjectId link", () => {
  expect(toCourseOverviewResponse(overview, "64Aa0011bB22cC33dD44eE01").course.id).toBe(courseId);
  expect(() => toCourseOverviewResponse(overview, "64Aa0011bB22cC33dD44eE02"))
    .toThrow("Invalid course response");
});

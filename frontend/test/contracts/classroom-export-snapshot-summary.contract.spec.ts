import { expect, test } from "@playwright/test";
import { toExportSnapshotResponse } from "../../lib/api/types-teacher";
import { buildClassroomExportSnapshotSummary } from "../../lib/classroom-export-snapshot-summary";

const classroomId = "64a001122334455667788990";
const otherClassroomId = "65a001122334455667788990";
const courseId = "64a001122334455667788991";
const zeroSummary = {
  progress: {
    studentsCount: 0,
    publishedClassroomTasks: 0,
    dueClassroomTasks: 0,
    distinctStudentsSubmitted: 0,
    submissionRate: 0,
    lateSubmissionsCount: 0,
    lateStudentsCount: 0,
  },
  aiHealth: {
    jobs: { total: 0, succeeded: 0, failed: 0, pending: 0, running: 0, dead: 0 },
    successRate: 0,
    rateLimitRatio: 0,
    timeoutRatio: 0,
    errors: [],
  },
  commonIssues: { topTags: [], topTypes: [], topSeverities: [] },
  late: { lateStudentsCount: 0, lateSubmissionsCount: 0 },
};
const snapshot = {
  meta: {
    generatedAt: "2026-12-04T00:00:00.000Z",
    window: "30d",
    effectiveWindow: "30d",
    notes: [],
  },
  course: { id: courseId, code: "B14", name: "快照课程", term: "2026", status: "ACTIVE" },
  classroom: { id: classroomId, name: "快照班级", courseId, status: "ACTIVE" },
  students: { total: 0, exported: 0 },
  classroomTasks: [],
  statsByClassroomTask: [],
  statsByStudent: [],
  processAssessment: {
    rubric: { submittedTasksRate: 0.45, submissionsCount: 0.15, aiRequestQualityProxy: 0.2, codeQualityProxy: 0.2 },
    items: [],
  },
  summary: zeroSummary,
};

test("snapshot envelope rejects a legacy-wrapped 200", () => {
  expect(() => toExportSnapshotResponse({
    classroomId,
    window: "term",
    data: snapshot,
  })).toThrow("Invalid classroom export snapshot response");
});

test("snapshot envelope reads official term, classroom and notes even when legacy fields conflict", () => {
  const termNote = "term currently maps to 30d because semester boundary source is not connected yet.";
  const payload = {
    ...snapshot,
    meta: { ...snapshot.meta, window: "term", notes: [termNote] },
    classroomId: otherClassroomId,
    window: "7d",
    data: {
      meta: { window: "7d", notes: ["旧的截断提示"] },
      summary: { progress: { studentsCount: 100 } },
    },
  };
  const result = toExportSnapshotResponse(payload, classroomId.toUpperCase());
  expect(result).toMatchObject({
    classroomId,
    window: "term",
    meta: { effectiveWindow: "30d", notes: [termNote] },
    notes: [termNote],
    summary: { progress: { studentsCount: 0 } },
  });
  expect(result.raw).toBe(payload);
  expect(result.raw.statsByClassroomTask).toEqual([]);
  expect(() => toExportSnapshotResponse(payload, otherClassroomId))
    .toThrow("Invalid classroom export snapshot response");
  expect(toExportSnapshotResponse(snapshot).notes).toEqual([]);

  const note = "perTask omitted by includePerTask=false";
  const withoutPerTask = toExportSnapshotResponse({
    ...snapshot,
    meta: { ...snapshot.meta, notes: [note] },
  });
  expect(withoutPerTask.notes).toEqual([note]);
});

test("snapshot envelope rejects corrupt official fields in the presence of successful legacy values", () => {
  const payload = {
    ...snapshot,
    classroomId,
    window: "term",
    data: snapshot,
  };
  for (const invalid of [
    { classroom: {} },
    { meta: undefined },
    { meta: { ...snapshot.meta, notes: "旧的截断提示" } },
    { meta: { ...snapshot.meta, notes: ["有效文本", 1] } },
    { meta: { ...snapshot.meta, window: "all" } },
    { summary: [] },
    { summary: undefined },
  ]) {
    expect(() => toExportSnapshotResponse({ ...payload, ...invalid }))
      .toThrow("Invalid classroom export snapshot response");
  }
});

test("snapshot preserves classroom task rows with a nullable deadline in the raw export", () => {
  const classroomTasks = [
    { classroomTaskId: "64a001122334455667788992", taskId: "64a001122334455667788993", allowLate: true,
      publishedAt: "2026-12-01T00:00:00.000Z", dueAt: "2026-12-02T00:00:00.000Z" },
    { classroomTaskId: "64a001122334455667788994", taskId: "64a001122334455667788995", allowLate: true,
      publishedAt: "2026-12-03T00:00:00.000Z", dueAt: null },
  ];
  const payload = {
    ...snapshot,
    meta: { ...snapshot.meta, notes: ["perTask omitted by includePerTask=false"] },
    classroomTasks,
    summary: { ...zeroSummary, progress: { ...zeroSummary.progress, publishedClassroomTasks: 2, dueClassroomTasks: 1 } },
  };
  const result = toExportSnapshotResponse(payload);
  expect(result.raw.classroomTasks).toBe(classroomTasks);
  expect(result.summary).toEqual(payload.summary);
});

test("snapshot preview displays the nested progress, AI, issues and late summaries", () => {
  const summary = {
    progress: { studentsCount: 8, distinctStudentsSubmitted: 4, submissionRate: 0.5 },
    aiHealth: { jobs: { total: 6, succeeded: 3 }, successRate: 0.5 },
    commonIssues: {
      topTags: [{ tag: "readability", count: 2 }, { tag: "style", count: 1 }],
      topTypes: [{ type: "SYNTAX", count: 2 }, { type: "OTHER", count: 1 }],
      topSeverities: [{ severity: "WARN", count: 3 }],
    },
    late: { lateStudentsCount: 2, lateSubmissionsCount: 3 },
  };

  expect(buildClassroomExportSnapshotSummary(summary)).toEqual({
    progress: { studentsCount: "8", distinctStudentsSubmitted: "4", submissionRate: "50%" },
    aiHealth: { jobsTotal: "6", jobsSucceeded: "3", successRate: "50%" },
    commonIssues: {
      topTags: "readability - 可读性（2 次）、style - 代码风格（1 次）",
      topTypes: "SYNTAX - 语法（2 次）、OTHER - 其他（1 次）",
      topSeverities: "WARN - 警告（3 次）",
    },
    late: { lateStudentsCount: "2", lateSubmissionsCount: "3" },
  });
});

test("snapshot preview keeps INFO and feedback type counts when there are no problem tags", () => {
  const summary = {
    commonIssues: {
      topTags: [],
      topTypes: [{ type: "OTHER", count: 2 }],
      topSeverities: [{ severity: "INFO", count: 2 }],
    },
  };
  expect(buildClassroomExportSnapshotSummary(summary).commonIssues).toEqual({
    topTags: "暂无统计条目",
    topTypes: "OTHER - 其他（2 次）",
    topSeverities: "INFO - 提示（2 次）",
  });
});

test("snapshot preview displays numeric zeros and describes explicitly empty issue lists", () => {
  expect(buildClassroomExportSnapshotSummary(zeroSummary)).toEqual({
    progress: { studentsCount: "0", distinctStudentsSubmitted: "0", submissionRate: "0%" },
    aiHealth: { jobsTotal: "0", jobsSucceeded: "0", successRate: "0%" },
    commonIssues: {
      topTags: "暂无统计条目",
      topTypes: "暂无统计条目",
      topSeverities: "暂无统计条目",
    },
    late: { lateStudentsCount: "0", lateSubmissionsCount: "0" },
  });
});

test("snapshot summary formatting distinguishes missing fields from measured zeros or empty lists", () => {
  const partialSummary = {
    progress: { studentsCount: 0, submissionRate: null },
    aiHealth: { jobs: { total: 0 } },
    commonIssues: {
      topTags: [{ tag: "readability" }],
      topTypes: [],
    },
    late: { lateSubmissionsCount: 0 },
  };

  expect(buildClassroomExportSnapshotSummary(partialSummary)).toEqual({
    progress: { studentsCount: "0", distinctStudentsSubmitted: "—", submissionRate: "—" },
    aiHealth: { jobsTotal: "0", jobsSucceeded: "—", successRate: "—" },
    commonIssues: {
      topTags: "readability - 可读性（—）",
      topTypes: "暂无统计条目",
      topSeverities: "—",
    },
    late: { lateStudentsCount: "—", lateSubmissionsCount: "0" },
  });
});

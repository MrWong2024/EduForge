import { expect, test } from "@playwright/test";
import { toExportSnapshotResponse } from "../../lib/api/types-teacher";
import { buildClassroomExportSnapshotSummary } from "../../lib/classroom-export-snapshot-summary";

const classroomId = "64a001122334455667788990";
const otherClassroomId = "65a001122334455667788990";
const courseId = "64a001122334455667788991";
const snapshot = {
  meta: {
    generatedAt: "2026-12-04T00:00:00.000Z",
    window: "term",
    effectiveWindow: "30d",
    notes: [],
  },
  course: { id: courseId, code: "B14", name: "快照课程", term: "2026", status: "ACTIVE" },
  classroom: { id: classroomId, name: "快照班级", courseId, status: "ACTIVE" },
  students: { total: 0, exported: 0 },
  classroomTasks: [],
  statsByClassroomTask: [],
  statsByStudent: [],
  processAssessment: { rubric: {}, items: [] },
  summary: {},
};

test("snapshot envelope rejects a legacy-wrapped 200", () => {
  expect(() => toExportSnapshotResponse({
    classroomId,
    window: "term",
    data: snapshot,
  })).toThrow("Invalid classroom export snapshot response");
});

test("snapshot envelope reads official term, classroom and notes even when legacy fields conflict", () => {
  const payload = {
    ...snapshot,
    summary: { progress: { studentsCount: 0 } },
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
    meta: { effectiveWindow: "30d", notes: [] },
    notes: [],
    summary: { progress: { studentsCount: 0 } },
  });
  expect(result.raw).toBe(payload);
  expect(result.raw.statsByClassroomTask).toEqual([]);
  expect(() => toExportSnapshotResponse(payload, otherClassroomId))
    .toThrow("Invalid classroom export snapshot response");

  const note = "statsByStudent truncated: original=2, exported=1";
  const truncated = toExportSnapshotResponse({
    ...snapshot,
    meta: { ...snapshot.meta, notes: [note] },
  });
  expect(truncated.notes).toEqual([note]);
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
    { meta: { ...snapshot.meta, effectiveWindow: "7d" } },
    { summary: [] },
    { summary: undefined },
  ]) {
    expect(() => toExportSnapshotResponse({ ...payload, ...invalid }))
      .toThrow("Invalid classroom export snapshot response");
  }
});

test("snapshot preserves nullable classroom dates and rejects malformed dates in the task rows", () => {
  const publishedAt = "1970-01-01T00:00:00.000Z";
  const dueAt = "1969-12-31T23:59:59.999Z";
  const task = { classroomTaskId: "64a001122334455667788992", taskId: "64a001122334455667788993", allowLate: true };
  const classroomTasks = [{ ...task, publishedAt, dueAt }, { ...task, publishedAt: null, dueAt: null }];
  expect(toExportSnapshotResponse({ ...snapshot, classroomTasks }).raw.classroomTasks).toBe(classroomTasks);
  for (const dates of [
    { publishedAt, dueAt: "0" },
    { publishedAt: [publishedAt], dueAt },
    { publishedAt },
  ]) {
    expect(() => toExportSnapshotResponse({ ...snapshot, classroomTasks: [{ ...task, ...dates }] }))
      .toThrow("Invalid classroom export snapshot response");
  }
});

test("snapshot preview displays the nested progress, AI, issues and late summaries", () => {
  const { summary } = toExportSnapshotResponse({
    ...snapshot,
    summary: {
      progress: { studentsCount: 8, distinctStudentsSubmitted: 4, submissionRate: 0.5 },
      aiHealth: { jobs: { total: 6, succeeded: 3 }, successRate: 0.5 },
      commonIssues: {
        topTags: [{ tag: "readability", count: 2 }, { tag: "style", count: 1 }],
        topTypes: [{ type: "SYNTAX", count: 2 }],
        topSeverities: [{ severity: "WARN", count: 3 }],
      },
      late: { lateStudentsCount: 2, lateSubmissionsCount: 3 },
    },
  });

  expect(buildClassroomExportSnapshotSummary(summary)).toEqual({
    progress: { studentsCount: "8", distinctStudentsSubmitted: "4", submissionRate: "50%" },
    aiHealth: { jobsTotal: "6", jobsSucceeded: "3", successRate: "50%" },
    commonIssues: {
      topTags: "readability - 可读性（2 次）、style - 代码风格（1 次）",
      topTypes: "SYNTAX - 语法（2 次）",
      topSeverities: "WARN - 警告（3 次）",
    },
    late: { lateStudentsCount: "2", lateSubmissionsCount: "3" },
  });
});

test("snapshot preview displays numeric zeros and describes explicitly empty issue lists", () => {
  const { summary } = toExportSnapshotResponse({
    ...snapshot,
    summary: {
      progress: { studentsCount: 0, distinctStudentsSubmitted: 0, submissionRate: 0 },
      aiHealth: { jobs: { total: 0, succeeded: 0 }, successRate: 0 },
      commonIssues: { topTags: [], topTypes: [], topSeverities: [] },
      late: { lateStudentsCount: 0, lateSubmissionsCount: 0 },
    },
  });

  expect(buildClassroomExportSnapshotSummary(summary)).toEqual({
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

test("snapshot preview distinguishes missing fields from measured zeros or empty lists", () => {
  const { summary } = toExportSnapshotResponse({
    ...snapshot,
    summary: {
      progress: { studentsCount: 0, submissionRate: null },
      aiHealth: { jobs: { total: 0 } },
      commonIssues: {
        topTags: [{ tag: "readability" }],
        topTypes: [],
      },
      late: { lateSubmissionsCount: 0 },
    },
  });

  expect(buildClassroomExportSnapshotSummary(summary)).toEqual({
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

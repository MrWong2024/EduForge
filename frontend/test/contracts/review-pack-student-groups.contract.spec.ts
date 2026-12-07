import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildReviewPackStudentGroups,
  describeRepeatSubmissions,
  ReviewPackStudentGroupCards,
  summarizeReviewPackStudentGroups,
} from "../../app/teacher/classrooms/[classroomId]/tasks/[classroomTaskId]/review-pack/review-pack-student-groups";
import { toReviewPackResponse } from "../../lib/api/types-teacher";
import { formatDisplayRatio } from "../../lib/ui/format";

const groupTitles = ["AI 评阅未报错误", "已提交，需核对", "窗口内未提交"];
const unsupportedConclusions = /较多错误|错误较多|返工|稳定|已合格|未稳定通过/;

const textOf = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const emptyTiers = { good: [], watch: [], notSubmitted: [] };
const emptyReviewPack = {
  classroomId: "661000000000000000000001",
  classroomTaskId: "661000000000000000000002",
  window: "all",
  generatedAt: "2026-12-04T00:00:00.000Z",
  overview: {
    studentsCount: 0,
    submittedStudentsCount: 0,
    submissionRate: 0,
    attemptsDistribution: { "0": 0, "1": 0, "2": 0, "3plus": 0 },
    lateSubmissionsCount: 0,
    lateStudentsCount: 0,
    ai: { jobsTotal: 0, successRate: 0, errorsTop: [] },
  },
  commonIssues: { topTags: [], topTypes: [], topSeverities: [] },
  examples: [],
  studentTiers: emptyTiers,
};

const student = (index: number, studentName: string, studentNo: string | null = null) => ({
  studentId: `66100000000000000000000${index}`,
  studentName,
  studentNo,
});

function renderGroups(studentTiers: unknown): { cards: string[]; summary: string } {
  const groups = buildReviewPackStudentGroups(toReviewPackResponse({ ...emptyReviewPack, studentTiers }).studentTiers);
  const html = renderToStaticMarkup(createElement(ReviewPackStudentGroupCards, { groups }));
  return {
    cards: html.match(/<article\b[^>]*>[\s\S]*?<\/article>/g) ?? [],
    summary: summarizeReviewPackStudentGroups(groups),
  };
}

function expectGroupCounts(
  { cards, summary }: ReturnType<typeof renderGroups>,
  counts: [number, number, number],
) {
  expect(cards).toHaveLength(groupTitles.length);
  groupTitles.forEach((title, index) => {
    expect(textOf(cards[index])).toContain(`${title}（${counts[index]}）`);
    expect(summary).toMatch(new RegExp(`${title}[（(：\\s]*${counts[index]}\\s*人`));
  });
  expect(summary).not.toMatch(unsupportedConclusions);
}

function studentRow(card: string, name: string): string {
  const rows = card.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) ?? [];
  const row = rows.map(textOf).find((candidate) => candidate.includes(name));
  expect(row, `student row for ${name}`).toBeDefined();
  return row ?? "";
}

test("uses the complete server grouping for the cards and summary, preserving both watch counts", () => {
  const mixed = renderGroups({
    good: [{ ...student(3, "学生甲"), attemptsCount: 1, latestErrorCount: 0 }],
    watch: [
      { ...student(4, "学生乙"), attemptsCount: 2, latestErrorCount: 0 },
      { ...student(5, "学生丙"), attemptsCount: 1, latestErrorCount: 1 },
    ],
    notSubmitted: [student(6, "学生丁")],
  });

  expectGroupCounts(mixed, [1, 2, 1]);
  const zero = studentRow(mixed.cards[1], "学生乙");
  const one = studentRow(mixed.cards[1], "学生丙");
  expect(zero).toMatch(/窗口内提交次数：\s*2\s*次/);
  expect(zero).toMatch(/最新提交的 AI 错误级反馈：\s*0\s*条/);
  expect(one).toMatch(/窗口内提交次数：\s*1\s*次/);
  expect(one).toMatch(/最新提交的 AI 错误级反馈：\s*1\s*条/);
  expect(`${zero} ${one}`).not.toMatch(/未申请|排队|评阅失败|正在处理/);
  expect(textOf(mixed.cards[1])).not.toMatch(unsupportedConclusions);
  expect(studentRow(mixed.cards[2], "学生丁")).not.toContain("错误级反馈");
});

test("all-good students keep the same group names and a three-submission fact", () => {
  const allGood = renderGroups({
    good: [{ ...student(3, "学生甲"), attemptsCount: 3, latestErrorCount: 0 }],
    watch: [],
    notSubmitted: [],
  });

  expectGroupCounts(allGood, [1, 0, 0]);
  const row = studentRow(allGood.cards[0], "学生甲");
  expect(row).toMatch(/窗口内提交次数：\s*3\s*次/);
  expect(row).toMatch(/最新提交的 AI 错误级反馈：\s*0\s*条/);
  expect(row).not.toMatch(unsupportedConclusions);
});

test("distinguishes no submissions in the window from absent grouping data", () => {
  const allWaiting = renderGroups({
    good: [],
    watch: [],
    notSubmitted: [
      student(3, "学生甲"),
      student(4, "学生乙"),
    ],
  });
  expectGroupCounts(allWaiting, [0, 0, 2]);
  expect(studentRow(allWaiting.cards[2], "学生甲")).not.toContain("错误级反馈");

  const empty = renderGroups({ good: [], watch: [], notSubmitted: [] });
  expect(empty.summary).toMatch(/未返回.*学生分层数据|暂无.*学生分层数据/);
  expect(empty.summary).not.toMatch(unsupportedConclusions);
});

test("submitted groups require formal counts while notSubmitted is an identity-only projection", () => {
  const unsubmitted = student(3, "未知学生");
  const groups = toReviewPackResponse({
    ...emptyReviewPack,
    studentTiers: {
      ...emptyTiers,
      notSubmitted: [{ ...unsubmitted, attemptsCount: "unused" }],
    },
  }).studentTiers;
  expect(groups.notSubmitted).toEqual([unsubmitted]);
  for (const group of ["good", "watch"]) {
    expect(() => toReviewPackResponse({
      ...emptyReviewPack, studentTiers: { ...emptyTiers, [group]: [unsubmitted] },
    })).toThrow("Invalid class review pack response");
  }
});

test("describes each positive repeat-submission bucket as a headcount", () => {
  const twice = describeRepeatSubmissions(4, 0);
  const threePlus = describeRepeatSubmissions(0, 2);
  const both = describeRepeatSubmissions(4, 2);

  const twiceFact = /4\s*名学生[^。]*提交\s*2\s*次/;
  const threePlusFact = /2\s*名学生[^。]*提交\s*3\s*次及以上/;
  expect(twice).toMatch(twiceFact);
  expect(twice).not.toContain("3 次");
  expect(threePlus).toMatch(threePlusFact);
  expect(threePlus).not.toContain("提交 2 次");
  expect(both).toMatch(twiceFact);
  expect(both).toMatch(threePlusFact);
  expect(`${twice}${threePlus}${both}`).not.toMatch(unsupportedConclusions);
  expect(describeRepeatSubmissions(0, 0)).toBe("");
});

test("uses only formal review-pack facts when old fields disagree", () => {
  const formalStudent = student(3, "未知学生", "20260001");
  const response = toReviewPackResponse({
    ...emptyReviewPack,
    overview: {
      ...emptyReviewPack.overview,
      studentsCount: 4,
      submittedStudentsCount: 3,
      submissionRate: 0.75,
      attemptsDistribution: { "0": 1, "1": 1, "2": 0, "3plus": 2, "3+": 9 },
      ai: { jobsTotal: 4, successRate: 0.75, aiSuccessRate: 99, totalJobs: 9 },
      totalStudents: 99,
      submitRate: "75",
    },
    commonIssues: {
      // Two BUG/WARN items, one of which is tagged readability.
      topTags: [{ tag: "readability", name: "旧标签", count: 1, total: 9 }],
      topTypes: [{ type: "BUG", label: "旧类型", count: 2 }],
      topSeverities: [{ severity: "WARN", level: "ERROR", count: 2 }],
    },
    examples: [{
      feedbackId: "661000000000000000000007",
      submissionId: "661000000000000000000008",
      attemptNo: 1,
      severity: "WARN",
      type: "BUG",
      message: "拆分长函数",
      source: "AI",
      primaryTag: "readability",
      matchedTags: ["readability"],
      tags: ["readability"],
    }],
    studentTiers: {
      good: [
        { ...student(4, "学生甲"), attemptsCount: 1, latestErrorCount: 0 },
        { ...student(5, "学生乙"), attemptsCount: 3, latestErrorCount: 0 },
        { ...student(6, "学生丙"), attemptsCount: 3, latestErrorCount: 0 },
      ],
      watch: [],
      notSubmitted: [{ ...formalStudent, userId: "legacy", name: "旧姓名", student: { name: "嵌套旧姓名" } }],
    },
  });
  expect(formatDisplayRatio(response.overview.submissionRate)).toBe("75%");
  expect(formatDisplayRatio(response.overview.ai.successRate)).toBe("75%");
  expect(response.overview).toMatchObject({
    studentsCount: 4,
    attemptsDistribution: { "0": 1, "1": 1, "2": 0, "3plus": 2 },
    ai: { jobsTotal: 4, successRate: 0.75 },
  });
  expect(response.overview.attemptsDistribution).not.toHaveProperty("3+");
  expect(response.commonIssues).toEqual({
    topTags: [{ label: "readability", count: 1 }],
    topTypes: [{ label: "BUG", count: 2 }],
    topSeverities: [{ label: "WARN", count: 2 }],
  });
  expect(response.studentTiers.notSubmitted).toEqual([formalStudent]);
  const empty = toReviewPackResponse(emptyReviewPack);
  expect(formatDisplayRatio(empty.overview.submissionRate)).toBe("0%");
  expect(empty.commonIssues.topTags).toEqual([]);
});

test("rejects wrapped responses and bad formal data even when legacy fields look usable", () => {
  const overview = emptyReviewPack.overview;
  for (const payload of [
    { data: emptyReviewPack },
    { ...emptyReviewPack, overview: { ...overview, studentsCount: undefined, totalStudents: 4 } },
    { ...emptyReviewPack, overview: { ...overview, submissionRate: undefined, submitRate: 0.75 } },
    { ...emptyReviewPack, overview: { ...overview, submissionRate: "0.75" } },
    { ...emptyReviewPack, overview: { ...overview, ai: { ...overview.ai, successRate: undefined, aiSuccessRate: 0.75 } } },
    { ...emptyReviewPack, overview: { ...overview, attemptsDistribution: { "0": 0, "1": 0, "2": 0, "3+": 1 } } },
    { ...emptyReviewPack, commonIssues: { ...emptyReviewPack.commonIssues, topTags: [{ tag: "readability", count: "1" }] } },
    { ...emptyReviewPack, studentTiers: { ...emptyTiers, notSubmitted: [{ userId: student(3, "").studentId, name: "旧姓名", studentNo: null }] } },
    { ...emptyReviewPack, studentTiers: { ...emptyTiers, watch: [{ ...student(3, "学生甲"), attemptsCount: "1", latestErrorCount: 0 }] } },
    { ...emptyReviewPack, examples: {} },
  ]) {
    expect(() => toReviewPackResponse(payload)).toThrow("Invalid class review pack response");
  }
});

test("review examples preserve an optional suggestion and the exact formal attempt number", () => {
  const example = {
    feedbackId: "661000000000000000000003", submissionId: "661000000000000000000004",
    severity: "WARN", type: "BUG", message: "测试样例", source: "AI",
    primaryTag: "readability", matchedTags: ["readability"], tags: ["readability"],
  };
  // The window contains one submission. Its stored attempt number can include older history.
  const readExamples = (examples: unknown) => toReviewPackResponse({
    ...emptyReviewPack,
    window: "24h",
    overview: {
      ...emptyReviewPack.overview,
      studentsCount: 1,
      submittedStudentsCount: 1,
      submissionRate: 1,
      attemptsDistribution: { "0": 0, "1": 1, "2": 0, "3plus": 0 },
      ai: { jobsTotal: 1, successRate: 1, errorsTop: [] },
    },
    commonIssues: {
      topTags: [{ tag: "readability", count: 1 }],
      topTypes: [{ type: "BUG", count: 1 }],
      topSeverities: [{ severity: "WARN", count: 1 }],
    },
    studentTiers: {
      ...emptyTiers,
      good: [{ ...student(3, "学生甲"), attemptsCount: 1, latestErrorCount: 0 }],
    },
    examples,
  }).examples;
  expect(readExamples([{ ...example, attemptNo: Number.MAX_SAFE_INTEGER }]))
    .toEqual([{ ...example, attemptNo: Number.MAX_SAFE_INTEGER, suggestion: undefined }]);
  expect(toReviewPackResponse(emptyReviewPack).examples).toEqual([]);
  for (const attemptNo of [undefined, null, 0, [1]]) {
    expect(() => readExamples([{ ...example, attemptNo }])).toThrow("Invalid submission attempt number");
  }
});

const feedbackExample = {
  feedbackId: "661000000000000000000011",
  submissionId: "661000000000000000000012",
  attemptNo: 1,
  severity: "WARN",
  type: "BUG",
  source: "TEACHER",
  primaryTag: "performance",
  matchedTags: ["performance"],
  tags: ["performance", "security"],
};

test("review examples preserve valid teacher feedback bodies verbatim", () => {
  const multiline = "  第一句\n    第二句  ";
  const securityOnlyMessage = "核对权限";
  const result = toReviewPackResponse({
    ...emptyReviewPack,
    overview: {
      ...emptyReviewPack.overview,
      studentsCount: 1,
      submittedStudentsCount: 1,
      submissionRate: 1,
      attemptsDistribution: { "0": 0, "1": 1, "2": 0, "3plus": 0 },
    },
    commonIssues: {
      topTags: [{ tag: "security", count: 3 }, { tag: "performance", count: 2 }],
      topTypes: [{ type: "BUG", count: 3 }],
      topSeverities: [{ severity: "WARN", count: 3 }],
    },
    studentTiers: {
      ...emptyTiers,
      watch: [{ ...student(3, "学生甲"), attemptsCount: 1, latestErrorCount: 0 }],
    },
    // The two newer warnings are the security examples. Both dual-tagged warnings are performance examples.
    examples: [
      { ...feedbackExample, message: "   " },
      {
        ...feedbackExample,
        feedbackId: "661000000000000000000013",
        message: multiline,
        primaryTag: "security",
        matchedTags: ["performance", "security"],
      },
      {
        ...feedbackExample,
        feedbackId: "661000000000000000000014",
        message: securityOnlyMessage,
        primaryTag: "security",
        matchedTags: ["security"],
        tags: ["security"],
      },
    ],
  });

  expect(result.examples.map(({ message }) => message)).toEqual(["   ", multiline, securityOnlyMessage]);
  expect(result.examples.map(({ matchedTags }) => matchedTags)).toEqual([
    ["performance"], ["performance", "security"], ["security"],
  ]);
  expect(result.examples[0]).toMatchObject({ tags: ["performance", "security"], suggestion: undefined });
});

test("review examples reject invalid bodies and do not replace malformed matched tags", () => {
  for (const message of [undefined, null, "", 1, ["正文"]]) {
    expect(() => toReviewPackResponse({
      ...emptyReviewPack,
      examples: [{ ...feedbackExample, message }],
    })).toThrow("Invalid class review pack response");
  }
  for (const matchedTags of [undefined, null, "performance", ["performance", 1]]) {
    expect(() => toReviewPackResponse({
      ...emptyReviewPack,
      examples: [{ ...feedbackExample, message: "正式反馈", matchedTags }],
    })).toThrow("Invalid class review pack response");
  }
});

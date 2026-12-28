import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskSubmissionHistoryEntry } from "../../components/student/TaskSubmissionHistoryEntry";
import { toMyTaskDetailResponse } from "../../lib/api/types-student";

const oldSubmission = {
  id: "older-submission",
  attemptNo: 1,
  createdAt: "2026-10-01T12:00:00Z",
  feedbackItems: [{ source: "AI", severity: "INFO", message: "旧尝试反馈" }],
};

const newSubmission = {
  id: "newer-submission",
  attemptNo: 2,
  createdAt: "2026-10-02T12:00:00Z",
  feedbackItems: [
    {
      source: "AI",
      severity: "WARN",
      message: "新尝试反馈一\n正文第二行",
      suggestion: "建议第一行\n建议第二行",
      tags: ["correctness"],
    },
    { source: "AI", severity: "INFO", message: "新尝试反馈二" },
    { source: "TEACHER", severity: "INFO", message: "教师反馈正文" },
  ],
};

function renderHistoryEntries(payload: Record<string, unknown>, includeFeedbackItems: boolean) {
  const detail = toMyTaskDetailResponse({
    classroom: { id: "a".repeat(24), status: "ACTIVE" },
    classroomTask: {
      id: "b".repeat(24), classroomId: "a".repeat(24), taskId: "c".repeat(24),
      version: 2, status: "ACTIVE", publishedAt: "2026-10-01T00:00:00.000Z",
    },
    task: { id: "c".repeat(24), title: "课堂任务", description: "发布要求", knowledgeModule: "输入与输出" },
    me: { studentId: "d".repeat(24) },
    ...payload,
  });
  const html = renderToStaticMarkup(createElement("table", null, detail.submissions.map(
    (submission) => createElement(TaskSubmissionHistoryEntry, {
      key: String(submission.id),
      submission,
      aiStatus: "已生成",
      feedbackHref: `/student/submissions/${submission.id}?classroomId=class-1&classroomTaskId=task-1`,
      includeFeedbackItems,
    }),
  )));
  return html.match(/<tbody>[\s\S]*?<\/tbody>/g) ?? [];
}

test("renders ordered AI feedback inside the history entry for its own attempt", () => {
  const entries = renderHistoryEntries({
    submissions: [oldSubmission, newSubmission],
    latest: { submissionId: "newer-submission", feedbackItems: newSubmission.feedbackItems },
  }, true);

  expect(entries).toHaveLength(2);
  expect(entries[0]).toContain("第 2 次提交的 AI 反馈预览");
  expect(entries[0]).toMatch(/新尝试反馈一\n正文第二行[\s\S]*新尝试反馈二/);
  expect(entries[0]).toContain("建议第一行\n建议第二行");
  expect(entries[0]).toContain("correctness - 正确性");
  expect(entries[0]).toContain(">WARN - 警告</p>");
  expect(entries[0]).toContain(">INFO - 提示</p>");
  expect(entries[0]).not.toContain(" · ");
  expect(entries[0]).not.toContain("旧尝试反馈");
  expect(entries[0]).not.toContain("教师反馈正文");
  expect(entries[1]).toContain("第 1 次提交的 AI 反馈预览");
  expect(entries[1]).toContain("旧尝试反馈");
  expect(entries[1]).not.toContain("新尝试反馈");
  expect(entries[1]).not.toContain("建议：");
  expect(entries[1]).not.toContain("标签：");
});

test("hides preview content when disabled and preserves both complete feedback links", () => {
  const entries = renderHistoryEntries({ submissions: [oldSubmission, newSubmission] }, false);

  expect(entries).toHaveLength(2);
  expect(entries.join("")).not.toMatch(/AI 反馈预览|新尝试反馈|旧尝试反馈/);
  expect(entries[0]).toContain('href="/student/submissions/newer-submission?classroomId=class-1&amp;classroomTaskId=task-1"');
  expect(entries[1]).toContain('href="/student/submissions/older-submission?classroomId=class-1&amp;classroomTaskId=task-1"');
});

test("shows an empty preview for an empty feedback array and keeps the feedback link", () => {
  const entries = renderHistoryEntries({ submissions: [
    { ...oldSubmission, feedbackItems: [] },
  ] }, true);

  expect(entries).toHaveLength(1);
  expect(entries[0]).toContain("本次暂无 AI 反馈预览");
  expect(entries[0]).toContain("查看反馈");
  expect(entries[0]).not.toContain("尚未评阅");
});

test("keeps original preview text, optional tags and teacher body isolation", () => {
  const [entry] = renderHistoryEntries({ submissions: [{
    ...oldSubmission,
    feedbackItems: [
      { source: "TEACHER", severity: "INFO", message: "不可展示的教师正文" },
      { source: "AI", severity: "INFO", message: "无标签反馈", tags: [] },
      { source: "AI", severity: "WARN", message: "正文\n  后续", suggestion: "第一步\n  第二步", tags: ["security", "correctness"] },
      { source: "AI", severity: "WARN", message: "未标注的警告" },
      { source: "AI", severity: "ERROR", message: "未标注的错误", tags: [] },
    ],
  }] }, true);
  expect(entry).not.toContain("不可展示的教师正文");
  expect(entry).toContain(">无标签反馈</p>");
  expect(entry).toContain(">未标注的警告</p>");
  expect(entry).toContain(">未标注的错误</p>");
  expect(entry).toContain("正文\n  后续");
  expect(entry).toContain("建议：第一步\n  第二步");
  expect(entry?.match(/标签：/g)).toEqual(["标签："]);
  expect(entry).toMatch(/security[\s\S]*correctness/);
});

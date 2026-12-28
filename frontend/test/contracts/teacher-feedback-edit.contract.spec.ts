import { expect, test } from "@playwright/test";
import {
  isTeacherFeedbackByViewer,
  toTeacherFeedbackListResponse,
  toTeacherFeedbackWriteReceipt,
  type CreateTeacherFeedbackRequest,
  type TeacherFeedbackWriteRequest,
} from "../../lib/api/types-teacher";
import { toSubmissionDetailResponse } from "../../lib/api/types-student";
import { BrowserFetchJsonError, createPageFetch } from "../../lib/api/browser-client";
import { isRecordVersionConflict } from "../../lib/api/record-version";
import {
  buildTeacherFeedbackCreateRequest,
  buildTeacherFeedbackEditPatch,
  changeTeacherFeedbackSeverity,
  findPersistedTeacherFeedback,
  findTeacherFeedbackForReview,
  getCheckedFeedbackRevision,
  getCreateTeacherFeedbackErrorSummary,
  getUpdateTeacherFeedbackErrorSummary,
  mergeTeacherFeedbackItems,
  planTeacherFeedbackRestart,
  readTeacherFeedbackForViewer,
  sameTeacherFeedbackItem,
  sameTeacherFeedbackList,
  toTeacherFeedbackEditValues,
  type TeacherFeedbackEditValues,
} from "../../lib/learning-tasks/teacher-feedback-edit";
import { SubmissionViewerUnavailableError } from "../../lib/learning-tasks/read-submission-with-feedback";
import { SubmissionAiOperations } from "../../lib/learning-tasks/submission-ai-operations";

test("teacher feedback creation recognizes only the exact root tag message with status 400", () => {
  const message = "Invalid tag(s), please select from predefined tags";
  expect(getCreateTeacherFeedbackErrorSummary(400, { message, data: { message: "Other" } }))
    .toBe("标签无效，请从预设标签中选择。");
  for (const body of [
    { data: { message } },
    { code: message },
    { message: ` ${message}` },
    { message: `${message} for this entry` },
    message,
  ]) {
    expect(getCreateTeacherFeedbackErrorSummary(400, body)).toBe("提交教师反馈失败，请稍后重试。");
  }
  expect(getCreateTeacherFeedbackErrorSummary(404, { message })).toBe("功能未启用、不可用或资源不存在。");
  expect(getCreateTeacherFeedbackErrorSummary(500, { message })).toContain("反馈提交结果待核对");
});

test("duplicate POST and PATCH require their own exact root message and status 409", () => {
  const create = "已有反馈与本次内容不同，请核对反馈列表后再继续。";
  const edit = "该作品已有相同严重程度和正文的教师反馈，请核对后修改本条反馈。";
  const tag = "反馈状态与本次标签修改冲突，请核对严重级别后再保存。";
  for (const { summary, message, other, expected } of [
    {
      summary: getCreateTeacherFeedbackErrorSummary, message: create, other: edit,
      expected: "本次提交与已有反馈发生冲突，请先核对最新反馈列表后再继续。",
    },
    {
      summary: getUpdateTeacherFeedbackErrorSummary, message: edit, other: create,
      expected: "已有相同严重级别和正文的教师反馈。请核对已有反馈，修改当前反馈后再保存。",
    },
  ]) {
    expect(summary(409, { statusCode: 409, message })).toBe(expected);
    expect(summary(400, { message })).not.toBe(expected);
    for (const body of [
      { message: other }, { message: tag }, { message: message + " " },
      { message: message.slice(0, -1) }, { message: [message] }, { data: { message } },
      { code: "TEACHER_FEEDBACK_TEXT_CONFLICT" }, { code: "PAGE_ACCOUNT_MISMATCH" },
      { code: "SUBMISSION_REVISION_CONFLICT" }, message, null,
    ]) {
      expect(summary(409, body)).not.toBe(expected);
    }
  }
});

test("teacher creation still distinguishes a stale submission and its review status", () => {
  expect(getCreateTeacherFeedbackErrorSummary(409, {
    code: "SUBMISSION_REVISION_CONFLICT",
    message: "作品内容已变化，请查看最新提交并核对草稿后明确继续。",
  })).toContain("当前操作依据的是旧版作品");
  expect(getCreateTeacherFeedbackErrorSummary(409, {
    message: "本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。",
  })).toContain("本次提交已进入评阅");
  expect(getCreateTeacherFeedbackErrorSummary(409, {
    message: "提交的版本或评阅状态无效，当前操作已停止，请联系教师核对。",
  })).toContain("提交状态暂不可用");
});

test("only a root record conflict at 409 signals a stale feedback version", () => {
  const code = "RECORD_VERSION_CONFLICT";
  const message = "当前反馈为 INFO，不能添加问题标签。";
  expect(getUpdateTeacherFeedbackErrorSummary(400, { message })).toBe(message);
  expect(getUpdateTeacherFeedbackErrorSummary(409, { message })).not.toBe(message);
  expect(getUpdateTeacherFeedbackErrorSummary(400, { data: { message } })).not.toBe(message);
  expect(isRecordVersionConflict(new BrowserFetchJsonError(409, { code }))).toBe(true);
  expect(isRecordVersionConflict(new BrowserFetchJsonError(400, { code }))).toBe(false);
  for (const body of [
    { code: "TEACHER_FEEDBACK_TEXT_CONFLICT" },
    { message: "反馈状态与本次标签修改冲突，请核对严重级别后再保存。" },
    { code: "PAGE_ACCOUNT_MISMATCH" },
    { code: "SUBMISSION_REVISION_CONFLICT" },
    { data: { code } }, { message: code }, { code: code + " " }, { message }, null,
  ]) {
    expect(isRecordVersionConflict(new BrowserFetchJsonError(409, body))).toBe(false);
  }
});

const feedbackId = "65aa0011bb22cc33dd44ee71";
const submissionId = "65aa0011bb22cc33dd44ee72";
const otherFeedbackId = "65aa0011bb22cc33dd44ee73";
const otherSubmissionId = "65aa0011bb22cc33dd44ee74";
const viewerId = "000000000000000000000001";
const otherTeacherId = "000000000000000000000002";
const feedback = {
  id: feedbackId,
  submissionId,
  source: "TEACHER",
  createdBy: viewerId,
  version: 4,
  severity: "WARN",
  message: "\r\n  正文 A\r\n\t检查变量名\r末行  \r\n",
  suggestion: "  建议 A\r\n\r\n另起一段  ",
  tags: ["naming", "style"],
  createdAt: "2026-11-25T08:00:00.000Z",
  updatedAt: "2026-11-25T08:01:00.000Z",
};
const createRequest: CreateTeacherFeedbackRequest = {
  expectedRevision: 3,
  source: "TEACHER",
  severity: feedback.severity,
  message: feedback.message,
  suggestion: feedback.suggestion,
  tags: feedback.tags,
};

function teacherItem(row: unknown) {
  const [item] = toTeacherFeedbackListResponse([row], submissionId).items;
  if (item.source !== "TEACHER") throw new Error("Expected teacher feedback");
  return item;
}

const openingItem = teacherItem(feedback);
const openingValues = toTeacherFeedbackEditValues(openingItem);

test("creation binds the revision and sends only selected problem tags on WARN and ERROR", () => {
  const draft: TeacherFeedbackEditValues = {
    severity: "INFO", message: "  反馈\n第二行  ", suggestion: " \n ", tags: [],
  };
  const expected = { expectedRevision: 7, source: "TEACHER", message: "反馈\n第二行" };
  expect(buildTeacherFeedbackCreateRequest(7, draft)).toStrictEqual({ ...expected, severity: "INFO" });
  for (const severity of ["WARN", "ERROR"] as const) {
    const empty = changeTeacherFeedbackSeverity(draft, severity);
    expect(buildTeacherFeedbackCreateRequest(7, empty)).toStrictEqual({ ...expected, severity });
    const tagged: TeacherFeedbackEditValues = { ...empty, suggestion: "  建议  ", tags: ["style", "naming"] };
    expect(buildTeacherFeedbackCreateRequest(7, tagged)).toStrictEqual({
      ...expected, severity, suggestion: "建议", tags: ["style", "naming"],
    });
    const info = changeTeacherFeedbackSeverity(tagged, "INFO");
    expect(info).toStrictEqual({ ...tagged, severity: "INFO", tags: [] });
    expect(buildTeacherFeedbackCreateRequest(7, info)).toStrictEqual({
      ...expected, severity: "INFO", suggestion: "建议",
    });
    expect(changeTeacherFeedbackSeverity(info, severity).tags).toStrictEqual([]);
  }
});

test("only the page teacher's own feedback can open an editor or confirm a write", () => {
  expect(isTeacherFeedbackByViewer(openingItem, submissionId, viewerId)).toBe(true);
  expect(isTeacherFeedbackByViewer(openingItem, submissionId, otherTeacherId)).toBe(false);
  const request = { expectedVersion: 4, message: "新正文" };
  const saved = { ...feedback, version: 5, message: request.message };
  expect(toTeacherFeedbackWriteReceipt(saved, submissionId, viewerId, request, openingItem))
    .toMatchObject({ id: feedbackId, submissionId, createdBy: viewerId });
  expect(toTeacherFeedbackWriteReceipt(feedback, submissionId, viewerId, createRequest))
    .toMatchObject({ id: feedbackId, createdBy: viewerId });

  for (const value of [
    { ...feedback, createdBy: otherTeacherId },
    { ...feedback, source: "AI", createdBy: undefined },
  ]) {
    const [item] = toTeacherFeedbackListResponse([value]).items;
    expect(isTeacherFeedbackByViewer(item, submissionId, viewerId)).toBe(false);
    expect(toTeacherFeedbackWriteReceipt(
      { ...value, version: 5, message: request.message }, submissionId, viewerId, request, openingItem,
    )).toBeNull();
    expect(toTeacherFeedbackWriteReceipt(value, submissionId, viewerId, createRequest)).toBeNull();
  }

  for (const createdBy of [undefined, null, "another-teacher", ` ${viewerId} `, [viewerId]]) {
    const value = { ...feedback, createdBy };
    expect(() => toTeacherFeedbackListResponse([value])).toThrow("Invalid feedback author");
    expect(toTeacherFeedbackWriteReceipt({ ...saved, createdBy }, submissionId, viewerId, request, openingItem))
      .toBeNull();
  }
});

const reviewedPage = (feedbackRows: unknown[], contentRevision = 3) => ({
  detail: toSubmissionDetailResponse({
    id: submissionId,
    taskId: "65aa0011bb22cc33dd44ee76",
    studentId: "65aa0011bb22cc33dd44ee77",
    classroomTaskId: "65aa0011bb22cc33dd44ee75",
    version: 9,
    classroomTaskVersion: 7,
    taskTitle: "已发布任务",
    contentRevision,
    lastEditedAt: "2026-10-28T00:05:00.000Z",
    lastEditIsLate: false,
    reviewStartedAt: feedbackRows.length ? "2026-10-29T00:00:00.000Z" : null,
    editing: feedbackRows.length
      ? { canEdit: false, reason: "REVIEW_STARTED", message: "本次提交已进入评阅，不能修改作品。" }
      : { canEdit: false, reason: "NOT_OWNER", message: "仅提交的学生本人可以修改作品。" },
    submittedAt: "2026-10-28T00:00:00.000Z",
    isLate: false,
    lateBySeconds: 0,
    attemptNo: 1,
    language: "javascript",
    content: { language: "javascript", codeText: "const answer = 1;", submissionNote: "原文" },
    aiFeedbackStatus: "NOT_REQUESTED",
    aiReview: {
      provider: null,
      canRequest: true,
      requestBlockReason: null,
      failure: null,
      retryScheduled: false,
      nextRetryAt: null,
      inputCoverage: "NOT_SENT",
      usage: {
        reservedRequests: 0,
        reportedRequests: 0,
        unreportedRequests: 0,
        promptTokens: 0,
        inputTextTokens: 0,
        cachedInputTokens: 0,
        uncachedInputTokens: 0,
        completionTokens: 0,
        outputTextTokens: 0,
        reasoningTokens: 0,
        answerTokens: 0,
        totalTokens: 0,
      },
    },
  }),
  feedback: toTeacherFeedbackListResponse(feedbackRows, submissionId),
});

test("POST uses the reviewed content revision, PATCH uses only the original feedback version", () => {
  const page = reviewedPage([feedback]);
  expect(page.detail).toMatchObject({ version: 9, contentRevision: 3, classroomTaskVersion: 7 });
  expect(buildTeacherFeedbackCreateRequest(page.detail.contentRevision, {
    severity: "WARN", message: "新反馈", tags: ["style"], suggestion: "",
  })).toStrictEqual({ source: "TEACHER", message: "新反馈", severity: "WARN", tags: ["style"], expectedRevision: 3 });
  for (const version of [0, 4]) {
    const original = teacherItem({ ...feedback, version });
    expect(buildTeacherFeedbackEditPatch(original, { ...openingValues, suggestion: "新建议" }))
      .toStrictEqual({ expectedVersion: version, suggestion: "新建议" });
  }
  const pinned = { ...page, detail: { ...page.detail, version: 10 } };
  expect(getCheckedFeedbackRevision(page, pinned, pinned.feedback.items)).toBe(3);
  expect(mergeTeacherFeedbackItems(page.feedback.items, pinned.feedback.items)).toBe(page.feedback.items);
});

test("new-draft review compares the actual work content and accepted feedback set independently", () => {
  const initial = reviewedPage([feedback]);
  const additional = { ...feedback, id: otherFeedbackId, message: "同版本新增反馈" };
  const added = reviewedPage([feedback, additional]);
  expect(getCheckedFeedbackRevision(null, initial, initial.feedback.items)).toBeNull();
  expect(getCheckedFeedbackRevision(initial, null, initial.feedback.items)).toBeNull();
  expect(getCheckedFeedbackRevision(initial, reviewedPage([feedback], 4), initial.feedback.items)).toBeNull();
  const changedContent = reviewedPage([feedback]);
  changedContent.detail.content.codeText = "const answer = 2;";
  expect(getCheckedFeedbackRevision(initial, changedContent, initial.feedback.items)).toBeNull();
  expect(getCheckedFeedbackRevision(initial, initial, added.feedback.items)).toBeNull();
  expect(getCheckedFeedbackRevision(added, added, initial.feedback.items)).toBeNull();
  const equal = reviewedPage([additional, { ...feedback, tags: ["style", "naming"] }]);
  expect(sameTeacherFeedbackList(added.feedback.items, equal.feedback.items)).toBe(true);
  expect(getCheckedFeedbackRevision(added, equal, equal.feedback.items)).toBe(3);
  for (const change of [
    { id: otherFeedbackId }, { createdBy: otherTeacherId }, { source: "AI" },
    { message: "正文 B" }, { suggestion: "" }, { severity: "ERROR" },
    { tags: ["correctness"] }, { scoreHint: 0 }, { version: 6 },
  ]) {
    const current = reviewedPage([{ ...feedback, ...change }]);
    expect(sameTeacherFeedbackList(initial.feedback.items, current.feedback.items)).toBe(false);
    expect(getCheckedFeedbackRevision(initial, initial, current.feedback.items)).toBeNull();
  }
});

test("the teacher feedback list preserves raw multiline text, empty and omitted suggestions", () => {
  const [item] = toTeacherFeedbackListResponse([feedback], submissionId).items;

  expect(item).toMatchObject({
    id: feedbackId,
    source: "TEACHER",
    message: "\r\n  正文 A\r\n\t检查变量名\r末行  \r\n",
    suggestion: "  建议 A\r\n\r\n另起一段  ",
  });
  for (const suggestion of ["", undefined]) {
    const [row] = toTeacherFeedbackListResponse([{ ...feedback, suggestion }], submissionId).items;
    expect(row.suggestion).toBe(suggestion);
  }
});

test("restoring either text to its opening textarea value leaves no PATCH fields", () => {
  expect(openingValues.message).toBe("\n  正文 A\n\t检查变量名\n末行  \n");
  expect(openingValues.suggestion).toBe("  建议 A\n\n另起一段  ");

  const changedDraft = {
    ...openingValues,
    message: "临时正文",
    suggestion: "临时建议",
  };
  expect(
    buildTeacherFeedbackEditPatch(openingItem, changedDraft),
  ).toStrictEqual({
    message: "临时正文",
    suggestion: "临时建议",
    expectedVersion: 4,
  });
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...changedDraft,
      message: openingValues.message,
      suggestion: openingValues.suggestion,
    }),
  ).toBeNull();
});

test("a suggestion-only draft omits the opening body, severity and tags after a list update", () => {
  const draft = { ...openingValues, suggestion: "  修改建议\n\n" };
  const updatedItem = teacherItem({
    ...feedback, version: 5, message: "正文 B", severity: "ERROR", tags: ["correctness"],
  });

  expect(buildTeacherFeedbackEditPatch(openingItem, draft)).toStrictEqual({
    suggestion: "  修改建议\n\n",
    expectedVersion: 4,
  });
  const reopened = toTeacherFeedbackEditValues(updatedItem);
  expect(reopened).toMatchObject({
    message: "正文 B",
    severity: "ERROR",
    tags: ["correctness"],
  });
  expect(
    buildTeacherFeedbackEditPatch(updatedItem, {
      ...reopened,
      suggestion: "新建议",
    }),
  ).toStrictEqual({
    suggestion: "新建议",
    expectedVersion: 5,
  });
});

test("a real body edit preserves extra indentation, boundary spaces and empty lines", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      message: "\n    正文 A\n\t检查变量名\n末行   \n\n",
    }),
  ).toStrictEqual({
    message: "\n    正文 A\n\t检查变量名\n末行   \n\n",
    expectedVersion: 4,
  });
});

test("clearing an existing suggestion sends an explicit empty string", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      suggestion: "",
    }),
  ).toStrictEqual({
    suggestion: "",
    expectedVersion: 4,
  });
});

test("empty and omitted suggestions both compare against an empty textarea", () => {
  for (const suggestion of [undefined, ""]) {
    const item = teacherItem({ ...feedback, suggestion });
    const draft = toTeacherFeedbackEditValues(item);
    expect(buildTeacherFeedbackEditPatch(item, draft)).toBeNull();
    expect(
      buildTeacherFeedbackEditPatch(item, { ...draft, suggestion: "新建议" }),
    ).toStrictEqual({ expectedVersion: 4, suggestion: "新建议" });
  }
});

test("severity edits send only the new severity", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      severity: "ERROR",
    }),
  ).toStrictEqual({ expectedVersion: 4, severity: "ERROR" });
});

test("tag ordering omits the PATCH while selection changes include the selected tags", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      tags: ["style", "naming"],
    }),
  ).toBeNull();
  expect(
    buildTeacherFeedbackEditPatch(
      { ...openingItem, tags: ["style", "naming"] },
      openingValues,
    ),
  ).toBeNull();
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      tags: ["style", "correctness"],
    }),
  ).toStrictEqual({ expectedVersion: 4, tags: ["style", "correctness"] });
  // A nonempty retired value must not act as a sentinel for an empty set.
  expect(buildTeacherFeedbackEditPatch(
    { ...openingItem, tags: ["other"] }, { ...openingValues, tags: [] },
  )).toStrictEqual({ expectedVersion: 4, tags: [] });
});

test("severity changes clear only INFO tags and PATCH compares the final set with the original", () => {
  for (const severity of ["WARN", "ERROR"] as const) {
    const original = teacherItem({ ...feedback, severity, tags: ["naming"] });
    const initial = toTeacherFeedbackEditValues(original);
    const otherSeverity = severity === "WARN" ? "ERROR" : "WARN";
    const switched = changeTeacherFeedbackSeverity(initial, otherSeverity);
    expect(switched).toStrictEqual({ ...openingValues, severity: otherSeverity, tags: ["naming"] });
    expect(buildTeacherFeedbackEditPatch(original, switched)).toStrictEqual({ expectedVersion: 4, severity: otherSeverity });

    const info = changeTeacherFeedbackSeverity(initial, "INFO");
    expect(info).toStrictEqual({ ...openingValues, severity: "INFO", tags: [] });
    expect(buildTeacherFeedbackEditPatch(original, info)).toStrictEqual({ expectedVersion: 4, severity: "INFO" });
    expect(toTeacherFeedbackEditValues(original)).toStrictEqual({ ...openingValues, severity, tags: ["naming"] });
    const back = changeTeacherFeedbackSeverity(info, severity);
    expect(buildTeacherFeedbackEditPatch(original, back)).toStrictEqual({ expectedVersion: 4, tags: [] });
    expect(buildTeacherFeedbackEditPatch(original, { ...initial, tags: [] })).toStrictEqual({ expectedVersion: 4, tags: [] });
    expect(buildTeacherFeedbackEditPatch(original, { ...back, tags: ["naming"] })).toBeNull();

    const untagged = teacherItem({ ...feedback, severity: "INFO", tags: [] });
    expect(buildTeacherFeedbackEditPatch(untagged, info)).toBeNull();
    expect(buildTeacherFeedbackEditPatch(untagged, back)).toStrictEqual({ expectedVersion: 4, severity });
    expect(buildTeacherFeedbackEditPatch(untagged, { ...back, tags: ["style"] }))
      .toStrictEqual({ expectedVersion: 4, severity, tags: ["style"] });
  }
});

test.describe("restarting a historical feedback edit", () => {
  const v0 = teacherItem({ ...feedback, version: 0, message: "起点" });
  const first: TeacherFeedbackEditValues = {
    severity: "WARN", message: "起点", suggestion: "  第一稿\n\t保留缩进  \n", tags: ["naming", "style"],
  };
  const reference = { version: 0, draft: first };
  const v1 = teacherItem({ ...feedback, version: 1 });
  const v2 = teacherItem({
    ...feedback, version: 2, message: "正式正文\r\n第二行", suggestion: undefined,
    severity: "ERROR", tags: ["correctness"], scoreHint: 0,
  });
  const latestInput = { message: "正式正文\n第二行", suggestion: "", severity: "ERROR", tags: ["correctness"] };

  test("the first restart keeps the exact original draft without a replacement prompt", () => {
    const plan = planTeacherFeedbackRestart(
      { original: v0, draft: first, review: v1 }, v1, buildTeacherFeedbackEditPatch(v0, first),
    );
    expect(plan).toStrictEqual({
      requiresConfirmation: false,
      next: {
        original: v1, reference,
        draft: {
          severity: "WARN", message: "\n  正文 A\n\t检查变量名\n末行  \n",
          suggestion: "  建议 A\n\n另起一段  ", tags: ["naming", "style"],
        },
      },
    });
  });

  test("unchanged, restored and reordered inputs keep the earlier reference", () => {
    const edited = { ...openingValues, suggestion: "临时建议", message: "临时正文" };
    const restored = { ...edited, message: openingValues.message, suggestion: openingValues.suggestion };
    const reordered: TeacherFeedbackEditValues = { ...openingValues, tags: ["style", "naming"] };
    for (const draft of [openingValues, restored, reordered]) {
      const plan = planTeacherFeedbackRestart(
        { original: v1, draft, reference, review: v2 }, v2, buildTeacherFeedbackEditPatch(v1, draft),
      );
      expect(plan).toStrictEqual({
        requiresConfirmation: false,
        next: { original: v2, draft: latestInput, reference },
      });
    }
  });

  test("all net changes, including invalid unfinished text, require consent to replace the reference", () => {
    const changes: Partial<TeacherFeedbackEditValues>[] = [
      { message: "  第二稿正文\n\n" }, { suggestion: "\n\t第二稿建议  \n" }, { suggestion: "" },
      { tags: [] }, { tags: ["correctness"] }, { severity: "ERROR" }, { severity: "INFO", tags: [] },
      { message: "" }, { message: " \n\t " },
    ];
    for (const change of changes) {
      const draft = { ...openingValues, ...change };
      const session = { original: v1, draft, reference, review: v2 };
      const before = structuredClone(session);
      const plan = planTeacherFeedbackRestart(session, v2, buildTeacherFeedbackEditPatch(v1, draft));
      expect(plan).toStrictEqual({
        requiresConfirmation: true,
        next: { original: v2, draft: latestInput, reference: { version: 1, draft: before.draft } },
      });
      expect(session).toStrictEqual(before);
      if (!plan) throw new Error("Expected a reviewed restart");
      expect(buildTeacherFeedbackEditPatch(plan.next.original, plan.next.draft)).toBeNull();
    }
  });

  test("only a current review authorizes replacement, independent of other rows and repeated reads", () => {
    const draft = { ...openingValues, suggestion: "第二稿" };
    const session = { original: v1, draft, reference, review: v2 };
    const payload = buildTeacherFeedbackEditPatch(v1, draft);
    for (const review of [undefined, "required", "failed"] as const) {
      expect(planTeacherFeedbackRestart({ ...session, review }, v2, payload)).toBeNull();
    }
    const repeated = teacherItem(v2.raw);
    const other = teacherItem({ ...feedback, id: otherFeedbackId, version: 25 });
    const rows = mergeTeacherFeedbackItems([repeated], [other]);
    const current = findTeacherFeedbackForReview(rows, submissionId, feedbackId, viewerId);
    if (!current) throw new Error("Expected the reviewed row");
    expect(planTeacherFeedbackRestart(session, current, payload)?.requiresConfirmation).toBe(true);
    const v3 = teacherItem({ ...v2.raw, version: 3, message: "再次更新" });
    expect(planTeacherFeedbackRestart(session, v3, payload)).toBeNull();
    expect(planTeacherFeedbackRestart({ ...session, review: v3 }, v3, payload)?.requiresConfirmation).toBe(true);
  });
});

const savedFeedback = {
  ...feedback,
  version: 5,
  message: "  正文 B\n\n",
  suggestion: "",
  tags: [],
  updatedAt: "2026-11-25T08:02:00.000Z",
};
const savedChanges = { expectedVersion: 4, message: savedFeedback.message, suggestion: "", tags: [] };

test("POST confirms only a complete matching teacher receipt, including an existing same-content row", () => {
  const receipt = { ...feedback, tags: ["style", "naming"] };
  expect(toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, createRequest))
    .toMatchObject({
      id: feedbackId, version: 4, createdAt: feedback.createdAt, updatedAt: feedback.updatedAt, tags: ["style", "naming"],
    });
  for (const changed of [
    { id: "bad-id" }, { submissionId: otherSubmissionId }, { version: undefined }, { version: "4" },
    { severity: undefined },
    { createdAt: undefined },
    { updatedAt: undefined },
    { severity: "ERROR" },
    { message: "Different message" },
    { suggestion: "" },
    { tags: ["style"] },
    { tags: ["naming", "correctness"] },
    { tags: ["style", "naming", "correctness"] },
  ]) {
    expect(toTeacherFeedbackWriteReceipt(
      { ...receipt, ...changed }, submissionId, viewerId, createRequest,
    )).toBeNull();
  }
});

test("POST defaults and explicit clears require an empty tag set, with only an optional array accepted", () => {
  for (const severity of ["INFO", "WARN", "ERROR"]) {
    const row = { ...feedback, severity };
    for (const tags of [undefined, []]) {
      const request = { ...createRequest, severity, tags };
      for (const empty of [undefined, []]) {
        expect(toTeacherFeedbackWriteReceipt({ ...row, tags: empty }, submissionId, viewerId, request))
          .toMatchObject({ severity, tags: [] });
      }
      for (const invalid of [["style"], ["other"], null, "style", [null], {}]) {
        expect(toTeacherFeedbackWriteReceipt({ ...row, tags: invalid }, submissionId, viewerId, request))
          .toBeNull();
      }
    }
  }
  // The service also normalizes valid concrete tags on explicit INFO to the empty set.
  expect(toTeacherFeedbackWriteReceipt(
    { ...feedback, severity: "INFO", tags: [] }, submissionId, viewerId, { ...createRequest, severity: "INFO" },
  )).toMatchObject({ severity: "INFO", tags: [] });
});

test("PATCH verifies explicit tags and INFO's implicit clear while preserving omitted tags", () => {
  const confirm = (responseTags: unknown, patch: { severity?: string; tags?: string[] }) =>
    toTeacherFeedbackWriteReceipt(
      { ...feedback, version: 5, severity: patch.severity ?? "WARN", tags: responseTags },
      submissionId, viewerId, { ...patch, expectedVersion: 4 }, openingItem,
    );
  for (const request of [{ tags: [] }, { severity: "INFO" }]) {
    expect(confirm([], request)).toMatchObject({ tags: [] });
    expect(confirm(undefined, request)).toMatchObject({ tags: [] });
    for (const invalid of [["naming"], ["other"], null, "style", [null], {}]) {
      expect(confirm(invalid, request)).toBeNull();
    }
  }
  expect(confirm(["naming", "correctness"], { tags: ["correctness", "naming"] }))
    .toMatchObject({ tags: ["naming", "correctness"] });
  expect(confirm(["naming"], { tags: ["correctness", "naming"] })).toBeNull();
  expect(confirm(["correctness"], { severity: "ERROR" })).toBeNull();
  expect(confirm(["style", "naming"], { severity: "ERROR" })).toMatchObject({ severity: "ERROR" });
  expect(toTeacherFeedbackWriteReceipt(
    { ...feedback, version: 5, tags: [] }, submissionId, viewerId,
    { expectedVersion: 4, severity: "INFO" }, openingItem,
  )).toBeNull();
});

test("POST confirms sent suggestion and score, including an empty string and zero", () => {
  const receipt = { ...feedback, suggestion: undefined };
  const request = { ...createRequest, suggestion: undefined };
  expect(toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, request)).not.toBeNull();
  for (const extra of [{ suggestion: "" }, { scoreHint: 0 }]) {
    expect(toTeacherFeedbackWriteReceipt({ ...receipt, ...extra }, submissionId, viewerId, request)).toBeNull();
  }
  expect(toTeacherFeedbackWriteReceipt(
    { ...receipt, suggestion: null }, submissionId, viewerId, request,
  )).toBeNull();

  const explicit = { suggestion: "", scoreHint: 0 };
  const explicitRequest = { ...request, ...explicit };
  expect(toTeacherFeedbackWriteReceipt(
    { ...receipt, ...explicit }, submissionId, viewerId, explicitRequest,
  )).toMatchObject(explicit);
  for (const different of [{ suggestion: "另一条建议" }, { scoreHint: undefined }, { scoreHint: 1 }]) {
    expect(toTeacherFeedbackWriteReceipt(
      { ...receipt, ...explicit, ...different }, submissionId, viewerId, explicitRequest,
    )).toBeNull();
  }
});

test("a body-only PATCH requires the next version and all unchanged business values", () => {
  const original = teacherItem({ ...feedback, scoreHint: 0 });
  const request = { message: savedFeedback.message, expectedVersion: 4 };
  const response = { ...feedback, version: 5, message: request.message, scoreHint: 0 };
  const confirm = (body: unknown) =>
    toTeacherFeedbackWriteReceipt(body, submissionId, viewerId, request, original);
  expect(confirm(response)).toMatchObject({ message: request.message, version: 5, scoreHint: 0 });
  for (const version of [undefined, null, "5", -1, 4.5, 3, 4, 6, Number.MAX_SAFE_INTEGER + 1]) {
    expect(confirm({ ...response, version })).toBeNull();
  }
  for (const different of [
    { suggestion: "" }, { suggestion: null }, { suggestion: undefined }, { scoreHint: undefined },
    { scoreHint: 1 }, { severity: "ERROR" }, { tags: ["style"] }, { message: request.message.trim() },
    { createdAt: undefined }, { createdAt: response.updatedAt }, { updatedAt: "invalid" },
  ]) {
    expect(confirm({ ...response, ...different })).toBeNull();
  }
  expect(toTeacherFeedbackWriteReceipt(response, submissionId, viewerId, request)).toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    response, submissionId, viewerId, { ...request, expectedVersion: 3 }, original,
  )).toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    response, submissionId, viewerId, request, { ...original, createdBy: otherTeacherId },
  )).toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    response, submissionId, viewerId, { expectedVersion: 4, scoreHint: 0 },
    teacherItem({ ...response, scoreHint: 1, version: 4 }),
  )).toMatchObject({ scoreHint: 0 });
});

test("a suggestion-only PATCH leaves a valid all-whitespace body untouched", () => {
  const stored = { ...feedback, message: " \t\r\n ", suggestion: undefined };
  const original = teacherItem(stored);
  const draft = { ...toTeacherFeedbackEditValues(original), suggestion: "  preserve suggestion  " };
  const request = buildTeacherFeedbackEditPatch(original, draft);
  expect(request).toStrictEqual({ suggestion: draft.suggestion, expectedVersion: 4 });
  if (!request) throw new Error("Missing suggestion change");
  expect(toTeacherFeedbackWriteReceipt(
    { ...stored, version: 5, suggestion: draft.suggestion }, submissionId, viewerId, request, original,
  )).toMatchObject({ message: stored.message, suggestion: draft.suggestion });
});

test("a rejected PATCH receipt cannot confirm a write or invalidate the existing draft check", () => {
  const current = reviewedPage([feedback]);
  for (const payload of [
    undefined,
    { ...savedFeedback, id: otherFeedbackId },
    { ...savedFeedback, submissionId: otherSubmissionId },
    { ...savedFeedback, source: "AI" },
    { ...savedFeedback, createdBy: undefined },
    { ...savedFeedback, createdBy: otherTeacherId },
    { ...savedFeedback, suggestion: undefined },
  ]) {
    const receipt = toTeacherFeedbackWriteReceipt(payload, submissionId, viewerId, savedChanges, openingItem);
    expect(receipt).toBeNull();
    expect(findPersistedTeacherFeedback(reviewedPage([savedFeedback]), receipt, viewerId)).toBeUndefined();
    const history = mergeTeacherFeedbackItems(current.feedback.items, receipt ? [receipt] : []);
    expect(history).toBe(current.feedback.items);
    expect(getCheckedFeedbackRevision(current, current, history)).toBe(3);
  }
});

test("the complete accepted PATCH row starts the next diff without reusing edited inputs", () => {
  const confirmed = toTeacherFeedbackWriteReceipt(savedFeedback, submissionId, viewerId, savedChanges, openingItem);
  if (!confirmed) throw new Error("Missing PATCH receipt");
  expect(confirmed).toMatchObject({
    submissionId, id: feedbackId, version: 5, message: "  正文 B\n\n", suggestion: "", tags: [],
  });
  const items = mergeTeacherFeedbackItems([openingItem], [confirmed]);
  const latestItem = findTeacherFeedbackForReview(items, submissionId, feedbackId, viewerId);
  if (!latestItem) throw new Error("Missing saved row");
  const reopened = toTeacherFeedbackEditValues(latestItem);
  expect(reopened).toMatchObject({ message: "  正文 B\n\n", suggestion: "", tags: [] });
  expect(buildTeacherFeedbackEditPatch(latestItem, reopened)).toBeNull();
  expect(buildTeacherFeedbackEditPatch(latestItem, { ...reopened, severity: "INFO" }))
    .toStrictEqual({ expectedVersion: 5, severity: "INFO" });
});

const basePath = `learning-tasks/submissions/${submissionId}/feedback`;
const teacher = { id: viewerId, roles: ["teacher"] };
const activeTeacher = {
  expectedUserId: viewerId,
  capture: () => () => true,
  capturePage: () => () => true,
  canWrite: () => true,
  onMismatch: () => { throw new Error("Unexpected mismatch"); },
  onUnconfirmedSuccess: () => () => true,
};

for (const account of ["confirmed", "unavailable", "layout paused"] as const) {
  test(`strict POST/PATCH status and business checks with the teacher account ${account}`, async () => {
    const originalFetch = globalThis.fetch;
    const post = { ...createRequest, tags: undefined };
    const untagged = { ...feedback, version: 5, tags: [] };
    const clear = { tags: [], expectedVersion: 4 };
    const toInfo = { severity: "INFO", expectedVersion: 4 };
    const cases: {
      request: TeacherFeedbackWriteRequest;
      response: unknown;
      version: number | null;
      wrongStatus?: number;
    }[] = [
      { request: post, response: { ...untagged, version: 0 }, version: 0 },
      { request: createRequest, response: feedback, version: 4 },
      { request: post, response: feedback, version: null },
      { request: post, response: { ...untagged, version: undefined }, version: null },
      { request: createRequest, response: feedback, version: null, wrongStatus: 200 },
      { request: clear, response: untagged, version: 5 },
      { request: clear, response: untagged, version: null, wrongStatus: 201 },
      { request: clear, response: { ...untagged, version: 4 }, version: null },
      { request: clear, response: { ...untagged, suggestion: "" }, version: null },
      { request: toInfo, response: { ...untagged, severity: "INFO" }, version: 5 },
      { request: toInfo, response: { ...feedback, version: 5, severity: "INFO" }, version: null },
      { request: clear, response: { ...untagged, createdBy: otherTeacherId }, version: null },
      { request: clear, response: { ...untagged, id: otherFeedbackId }, version: null },
      { request: clear, response: { ...untagged, submissionId: otherSubmissionId }, version: null },
    ];
    try {
      for (const { request, response, version, wrongStatus } of cases) {
        const create = "expectedRevision" in request;
        const path = create ? basePath : `${basePath}/${feedbackId}`;
        const method = create ? "POST" : "PATCH";
        const expectedStatus = create ? 201 : 200;
        const pending = Promise.withResolvers<Response>();
        const calls: string[] = [];
        let allowed = true;
        globalThis.fetch = async (url, options) => {
          calls.push(`${options?.method ?? "GET"} ${url}`);
          if (url === "/api/proxy/users/me") {
            return account === "unavailable" ? new Response(null, { status: 503 }) : Response.json(teacher);
          }
          return pending.promise;
        };
        const client = createPageFetch({ ...activeTeacher, canWrite: () => allowed });
        const readReceipt = (body: unknown) => toTeacherFeedbackWriteReceipt(
          body, submissionId, viewerId, request, create ? undefined : openingItem,
        );
        const registered: (number | null)[] = [];
        const write = client(path, { method, body: JSON.stringify(request), expectedStatus }, (body) => {
          const receipt = readReceipt(body);
          return () => { registered.push(receipt?.version ?? null); };
        });
        expect(registered).toStrictEqual([]);
        allowed = account !== "layout paused";
        pending.resolve(Response.json(response, { status: wrongStatus ?? expectedStatus }));
        if (account === "confirmed") {
          if (wrongStatus) await expect(write).rejects.toThrow("Unexpected response status");
          else expect(readReceipt(await write)?.version ?? null).toBe(version);
          expect(registered).toStrictEqual([]);
        } else {
          await expect(write).rejects.toThrow("暂时无法确认当前账号");
          expect(registered).toStrictEqual(wrongStatus ? [] : [version]);
        }
        expect(calls).toStrictEqual([`${method} /api/proxy/${path}`, "GET /api/proxy/users/me"]);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

for (const method of ["POST", "PATCH"] as const) {
  test(`${method} recovery needs the original receipt and an independent, no-older row of the same identity`, () => {
    const create = method === "POST";
    const saved = create ? feedback : savedFeedback;
    const request = create ? createRequest : savedChanges;
    const receipt = toTeacherFeedbackWriteReceipt(
      saved, submissionId, viewerId, request, create ? undefined : openingItem,
    );
    if (!receipt) throw new Error("Expected a matching write receipt");
    const same = reviewedPage([{ ...saved }]);
    expect(findPersistedTeacherFeedback(same, null, viewerId)).toBeUndefined();
    expect(findPersistedTeacherFeedback(same, receipt, otherTeacherId)).toBeUndefined();
    expect(findPersistedTeacherFeedback(same, receipt, viewerId)).toBe(same.feedback.items[0]);
    expect(findPersistedTeacherFeedback(reviewedPage([]), receipt, viewerId)).toBeUndefined();
    for (const change of [
      { message: "不同正文" }, { suggestion: "不同建议" }, { tags: ["style"] },
      { severity: "ERROR" }, { scoreHint: 0 }, { version: saved.version - 1 },
    ]) {
      const unmatched = reviewedPage([{ ...saved, ...change }]);
      expect(findPersistedTeacherFeedback(unmatched, receipt, viewerId)).toBeUndefined();
    }

    const next = {
      ...saved, version: saved.version + 1, message: "不同正文", severity: "ERROR",
      suggestion: "不同建议", scoreHint: 0, tags: ["correctness"],
    };
    const latest = reviewedPage([next]);
    expect(findPersistedTeacherFeedback(latest, receipt, viewerId)).toBe(latest.feedback.items[0]);
    expect(mergeTeacherFeedbackItems(latest.feedback.items, [receipt])).toBe(latest.feedback.items);
    expect(toTeacherFeedbackWriteReceipt(next, submissionId, viewerId, request, create ? undefined : openingItem))
      .toBeNull();
    for (const change of [
      { id: otherFeedbackId }, { createdBy: otherTeacherId }, { source: "AI" }, { createdAt: next.updatedAt },
    ]) {
      expect(findPersistedTeacherFeedback(reviewedPage([{ ...next, ...change }]), receipt, viewerId))
        .toBeUndefined();
    }
  });
}

for (const firstDelivery of ["old read", "PATCH receipt"] as const) {
  test(`a pre-save combined read cannot revert history when ${firstDelivery} arrives first`, async () => {
    const f1 = { ...feedback, version: 5, message: "  新历史正文 F1\r\n\t保留原文  " };
    const initial = reviewedPage([feedback]);
    const stalePage = reviewedPage([{ ...feedback }]);
    const freshPage = reviewedPage([f1]);
    const operations = new SubmissionAiOperations(
      submissionId,
      initial.detail.aiFeedbackStatus,
      initial.detail.aiReview,
      initial.detail.contentRevision,
    );
    let page = initial;
    let history = page.feedback.items;
    let readOrder = 0;
    const acceptPage = (latest: typeof initial) => {
      page = latest;
      history = mergeTeacherFeedbackItems(history, latest.feedback.items);
    };

    const historicalPatch = Promise.withResolvers<unknown>();
    const applyingReceipt = historicalPatch.promise.then((payload) => {
      const receipt = toTeacherFeedbackWriteReceipt(
        payload, submissionId, viewerId, { expectedVersion: 4, message: f1.message }, openingItem,
      );
      if (!receipt) throw new Error("Missing matching receipt");
      ++readOrder;
      history = mergeTeacherFeedbackItems(history, [receipt]);
    });

    // The old page read is dispatched after PATCH, while its receipt is pending.
    const heldPage = Promise.withResolvers<typeof initial>();
    const orderAtReadStart = ++readOrder;
    operations.beginPageRecovery(() => orderAtReadStart === readOrder);
    const applyingOldRead = heldPage.promise.then((result) => {
      const accepted = operations.finishPageRecovery(result.detail);
      if (accepted) acceptPage(result);
      return accepted;
    });
    expect(getCheckedFeedbackRevision(initial, page, history)).toBe(3);

    if (firstDelivery === "old read") {
      heldPage.resolve(stalePage);
      expect(await applyingOldRead).toBe(true);
      expect(getCheckedFeedbackRevision(initial, page, history)).toBe(3);
    }
    historicalPatch.resolve(f1);
    await applyingReceipt;
    expect(history).toMatchObject([{ id: feedbackId, version: 5, message: f1.message }]);
    expect(page.feedback.items).toMatchObject([{ id: feedbackId, version: 4, message: feedback.message }]);
    expect(page.detail.contentRevision).toBe(3);
    expect(getCheckedFeedbackRevision(initial, page, history)).toBeNull();

    if (firstDelivery === "PATCH receipt") {
      const reopened = findTeacherFeedbackForReview(history, submissionId, feedbackId, viewerId);
      if (!reopened) throw new Error("Expected saved row");
      const draft = { ...toTeacherFeedbackEditValues(reopened), suggestion: "再次打开后的建议" };
      heldPage.resolve(stalePage);
      expect(await applyingOldRead).toBeNull();
      expect(history[0]).toBe(reopened);
      expect(buildTeacherFeedbackEditPatch(reopened, draft))
        .toStrictEqual({ suggestion: "再次打开后的建议", expectedVersion: 5 });
      expect(getCheckedFeedbackRevision(initial, page, history)).toBeNull();
    }

    const currentOrder = ++readOrder;
    operations.beginPageRecovery(() => currentOrder === readOrder);
    expect(operations.finishPageRecovery(freshPage.detail)).toBe(true);
    acceptPage(freshPage);
    expect(getCheckedFeedbackRevision(freshPage, page, history)).toBe(3);
    acceptPage(reviewedPage([{ ...f1 }]));
    expect(getCheckedFeedbackRevision(freshPage, page, history)).toBe(3);

    const laterPage = reviewedPage([{ ...f1, version: 6, message: "后续正式读取的正文 F2" }]);
    const laterOrder = ++readOrder;
    operations.beginPageRecovery(() => laterOrder === readOrder);
    expect(operations.finishPageRecovery(laterPage.detail)).toBe(true);
    acceptPage(laterPage);
    expect(page.feedback.items).toMatchObject([{ id: feedbackId, message: "后续正式读取的正文 F2" }]);
    expect(getCheckedFeedbackRevision(freshPage, page, history)).toBeNull();
  });
}

test("equal-time history and late receipts compare versions per id, preserving additions", async () => {
  const base = { ...feedback, version: 0 };
  const first = { ...base, version: 1, message: "第一笔保存" };
  const second = { ...first, version: 2, message: "第二笔保存" };
  const other = { ...feedback, id: otherFeedbackId, version: 55, message: "独立记录" };
  const original = teacherItem(base);
  const stale = reviewedPage([base, other]);
  let history = stale.feedback.items;
  const pending = Promise.withResolvers<unknown>();
  const delivery = pending.promise.then((payload) => {
    const receipt = toTeacherFeedbackWriteReceipt(
      payload, submissionId, viewerId, { expectedVersion: 0, message: first.message }, original,
    );
    if (!receipt) throw new Error("Missing v1 receipt");
    history = mergeTeacherFeedbackItems(history, [receipt]);
    return receipt;
  });
  const movedOther = teacherItem({ ...other, version: 56, suggestion: "独立建议" });
  history = mergeTeacherFeedbackItems(history, [movedOther]);
  expect(history[0]).toBe(stale.feedback.items[0]);
  expect(sameTeacherFeedbackItem(original, history[0])).toBe(true);

  const v2 = teacherItem(second);
  history = mergeTeacherFeedbackItems(history, [v2]);
  const beforeReceipt = history;
  pending.resolve(first);
  expect(await delivery).toMatchObject({ version: 1, message: first.message, updatedAt: second.updatedAt });
  expect(history).toBe(beforeReceipt);
  expect(history).toEqual([v2, movedOther]);
  expect(mergeTeacherFeedbackItems(history, stale.feedback.items)).toBe(history);
  expect(mergeTeacherFeedbackItems(history, reviewedPage([second]).feedback.items)).toBe(history);

  const create = { ...createRequest, message: "新建反馈" };
  const added = toTeacherFeedbackWriteReceipt(
    { ...base, id: "65aa0011bb22cc33dd44ee79", message: create.message }, submissionId, viewerId, create,
  );
  if (!added) throw new Error("Missing POST receipt");
  history = mergeTeacherFeedbackItems(history, [added]);
  expect(mergeTeacherFeedbackItems(history, stale.feedback.items)).toBe(history);
  expect(mergeTeacherFeedbackItems(history, [added])).toBe(history);
  expect(history).toEqual([v2, movedOther, added]);
});

test("a pending review cannot authorize an older row or restore an outdated create comparison", async () => {
  const page = reviewedPage([feedback]);
  const aiBefore = page.detail.aiReview;
  const draft = { ...openingValues, suggestion: "  原稿\n\n" };
  const waiting = Promise.withResolvers<unknown[]>();
  const pending = readTeacherFeedbackForViewer(submissionId, viewerId, async (path) =>
    path === "users/me" ? teacher : waiting.promise,
  );
  const check = Promise.withResolvers<typeof page>();
  const newer = { ...savedFeedback, version: 6, message: "正式列表的正文 C", suggestion: "正式列表的建议" };
  const next = reviewedPage([newer]);
  const history = mergeTeacherFeedbackItems(page.feedback.items, next.feedback.items);
  expect(getCheckedFeedbackRevision(page, page, history)).toBeNull();
  waiting.resolve([savedFeedback]);
  const lateRows = await pending;
  const late = findTeacherFeedbackForReview(lateRows, submissionId, feedbackId, viewerId);
  if (!late) throw new Error("Missing explicit read");
  expect(mergeTeacherFeedbackItems(history, lateRows)).toBe(history);
  expect(sameTeacherFeedbackItem(late, history[0])).toBe(false);
  check.resolve(reviewedPage([savedFeedback]));
  expect(getCheckedFeedbackRevision(await check.promise, page, history)).toBeNull();
  expect(page.detail.aiReview).toBe(aiBefore);
  expect(page.detail.contentRevision).toBe(3);
  expect(page.feedback.items).toEqual([openingItem]);
  expect(buildTeacherFeedbackEditPatch(openingItem, draft))
    .toStrictEqual({ expectedVersion: 4, suggestion: "  原稿\n\n" });

  const retry = await readTeacherFeedbackForViewer(submissionId, viewerId, async (path) =>
    path === "users/me" ? teacher : [newer],
  );
  expect(sameTeacherFeedbackItem(retry[0], history[0])).toBe(true);
  expect(mergeTeacherFeedbackItems(history, retry)).toBe(history);
  expect(getCheckedFeedbackRevision(next, page, history)).toBe(3);
  expect(toTeacherFeedbackEditValues(retry[0])).toMatchObject({
    message: "正式列表的正文 C", suggestion: "正式列表的建议",
  });
});

test("the independent review must match the original work, feedback, source and author", () => {
  const rows = reviewedPage([
    { ...feedback, id: otherFeedbackId, message: "其他教师反馈", createdBy: otherTeacherId },
    { ...savedFeedback, severity: "ERROR", tags: ["correctness"] },
  ]).feedback.items;
  expect(findTeacherFeedbackForReview(rows, submissionId, feedbackId, viewerId)).toBe(rows[1]);
  expect(findTeacherFeedbackForReview(rows, submissionId, otherFeedbackId, viewerId)).toBeUndefined();
  expect(findTeacherFeedbackForReview(rows, otherSubmissionId, feedbackId, viewerId)).toBeUndefined();
  expect(findTeacherFeedbackForReview(rows, submissionId, feedbackId, otherTeacherId)).toBeUndefined();
  const ai = reviewedPage([{ ...savedFeedback, source: "AI" }]).feedback.items;
  expect(findTeacherFeedbackForReview(ai, submissionId, feedbackId, viewerId)).toBeUndefined();
});

const races: {
  name: string;
  commits: Partial<TeacherFeedbackEditValues>[];
  draft: Partial<TeacherFeedbackEditValues>;
}[] = [
  { name: "different fields", commits: [{ message: "新正文" }], draft: { suggestion: "  我修改的建议\n" } },
  { name: "same target", commits: [{ message: "新正文" }], draft: { message: "新正文" } },
  { name: "A to B to A", commits: [{ message: "B" }, { message: "A" }], draft: { message: "C" } },
  { name: "competing tags", commits: [{ tags: ["style"] }], draft: { tags: ["correctness"] } },
  { name: "text before tags", commits: [{ message: "新正文" }], draft: { tags: [] } },
  { name: "competing severities", commits: [{ severity: "ERROR" }], draft: { severity: "INFO" } },
  { name: "tags before INFO", commits: [{ tags: ["style"] }], draft: { severity: "INFO" } },
  { name: "INFO before tags", commits: [{ severity: "INFO" }], draft: { tags: ["correctness"] } },
];

for (const { name, commits, draft } of races) {
  test(`old-version conflict and fresh review after ${name}`, async () => {
    const original = teacherItem({ ...feedback, version: 0, message: "A" });
    const values = toTeacherFeedbackEditValues(original);
    const local = { ...values, ...draft, tags: draft.severity === "INFO" ? [] : draft.tags ?? values.tags };
    const request = buildTeacherFeedbackEditPatch(original, local);
    expect(request).toStrictEqual({ expectedVersion: 0, ...draft });

    const initial = reviewedPage([original.raw]);
    let history = initial.feedback.items;
    for (const [index, change] of commits.entries()) {
      const accepted = teacherItem({
        ...feedback, ...change, version: index + 1, message: change.message ?? "A",
        tags: change.severity === "INFO" ? [] : change.tags ?? feedback.tags,
      });
      history = mergeTeacherFeedbackItems(history, [accepted]);
      expect(getCheckedFeedbackRevision(initial, initial, history)).toBeNull();
    }
    const latest = history[0];
    expect(latest).toMatchObject({ version: commits.length });
    expect(sameTeacherFeedbackItem(original, latest)).toBe(false);

    // Supply the public 409, then deliver an independent list and identity probe.
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    try {
      globalThis.fetch = async (url, options) => {
        requests.push(`${options?.method ?? "GET"} ${url}`);
        if (url === "/api/proxy/users/me") return Response.json(teacher);
        if (url === `/api/proxy/${basePath}`) return Response.json([latest.raw]);
        expect(options?.body).toBe(JSON.stringify({ expectedVersion: 0, ...draft }));
        return Response.json({ code: "RECORD_VERSION_CONFLICT" }, { status: 409 });
      };
      const client = createPageFetch(activeTeacher);
      const error = await client(`${basePath}/${feedbackId}`, {
        method: "PATCH", expectedStatus: 200, body: JSON.stringify(request),
      }).catch((reason: unknown) => reason);
      expect(isRecordVersionConflict(error)).toBe(true);

      const rows = await readTeacherFeedbackForViewer(submissionId, viewerId, client);
      const checked = findTeacherFeedbackForReview(rows, submissionId, feedbackId, viewerId);
      if (!checked) throw new Error("Expected matching reviewed feedback");
      expect(sameTeacherFeedbackItem(checked, latest)).toBe(true);
      const fresh = toTeacherFeedbackEditValues(checked);
      expect(buildTeacherFeedbackEditPatch(checked, fresh)).toBeNull();
      expect(buildTeacherFeedbackEditPatch(checked, { ...fresh, message: "重新撰写" }))
        .toStrictEqual({ expectedVersion: commits.length, message: "重新撰写" });
      expect(buildTeacherFeedbackEditPatch(original, local)).toStrictEqual(request);
      expect(requests).toStrictEqual([
        `PATCH /api/proxy/${basePath}/${feedbackId}`, `GET /api/proxy/${basePath}`, "GET /api/proxy/users/me",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("the history read waits for confirmation of the original teacher after the submitted work's feedback arrives", async () => {
  const viewer = Promise.withResolvers<unknown>();
  const probing = Promise.withResolvers<void>();
  const requests: string[] = [];
  const read = readTeacherFeedbackForViewer(submissionId, viewerId, async (path) => {
    requests.push(path);
    if (path !== "users/me") return [feedback];
    probing.resolve();
    return viewer.promise;
  });
  let delivered = false;
  const delivery = read.then(() => { delivered = true; });
  await probing.promise;
  expect(delivered).toBe(false);
  expect(requests).toEqual([
    `learning-tasks/submissions/${submissionId}/feedback`,
    "users/me",
  ]);
  viewer.resolve({ id: viewerId, roles: ["teacher"] });
  await delivery;
  await expect(read).resolves.toEqual([openingItem]);
});

test("history verification discards an old teacher's result and distinguishes a transient identity failure from denial", async () => {
  const probe = (result: unknown, payload: unknown = [feedback]) => readTeacherFeedbackForViewer(
    submissionId,
    viewerId,
    async (path) => {
      if (path !== "users/me") return payload;
      if (result instanceof Error) throw result;
      return result;
    },
  );
  await expect(probe({ id: otherTeacherId, roles: ["teacher"] })).rejects.toMatchObject({ status: 403 });
  await expect(probe({ id: viewerId, roles: ["student"] })).rejects.toMatchObject({ status: 403 });
  await expect(probe({ id: viewerId, role: "teacher" })).rejects.toBeInstanceOf(SubmissionViewerUnavailableError);
  await expect(probe({ id: viewerId, roles: ["teacher", "unknown"] })).rejects.toBeInstanceOf(SubmissionViewerUnavailableError);
  await expect(probe(null)).rejects.toBeInstanceOf(SubmissionViewerUnavailableError);
  await expect(probe({ id: viewerId })).rejects.toBeInstanceOf(SubmissionViewerUnavailableError);
  await expect(probe(new BrowserFetchJsonError(503, null))).rejects.toBeInstanceOf(SubmissionViewerUnavailableError);
  const unauthorized = new BrowserFetchJsonError(401, null);
  await expect(probe(unauthorized)).rejects.toBe(unauthorized);
  const workDenied = new BrowserFetchJsonError(403, null);
  await expect(readTeacherFeedbackForViewer(submissionId, viewerId, async () => {
    throw workDenied;
  })).rejects.toBe(workDenied);
  const additional = { ...feedback, id: otherFeedbackId, message: "另一条反馈" };
  await expect(probe(teacher)).resolves.toEqual([openingItem]);
  await expect(probe(teacher, [])).resolves.toEqual([]);
  await expect(probe(teacher, { items: [feedback] })).rejects.toThrow("Invalid feedback list response");
  await expect(probe(teacher, [feedback, { ...additional, createdBy: undefined }]))
    .rejects.toThrow("Invalid feedback author");
  for (const change of [{ message: null }, { suggestion: null }, { submissionId: otherSubmissionId }]) {
    await expect(probe(teacher, [feedback, { ...additional, ...change }]))
      .rejects.toThrow("Invalid feedback response");
  }
});

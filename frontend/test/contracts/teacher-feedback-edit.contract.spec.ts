import { expect, test } from "@playwright/test";
import {
  hasSameTeacherFeedbackTime,
  isTeacherFeedbackByViewer,
  resolveTeacherFeedbackItem,
  toTeacherFeedbackListResponse,
  toTeacherFeedbackWriteReceipt,
  type CreateTeacherFeedbackRequest,
} from "../../lib/api/types-teacher";
import { toSubmissionDetailResponse } from "../../lib/api/types-student";
import { BrowserFetchJsonError, createPageFetch } from "../../lib/api/browser-client";
import {
  applyAutomaticTeacherFeedbackRead,
  applyTeacherFeedbackDraftPage,
  applyTeacherFeedbackConflictRead,
  applyTeacherFeedbackSavedRow,
  buildTeacherFeedbackCreateRequest,
  buildTeacherFeedbackEditPatch,
  captureTeacherFeedbackHistoryRead,
  changeTeacherFeedbackSeverity,
  findPersistedTeacherFeedback,
  findTeacherFeedbackForReview,
  getCheckedFeedbackRevision,
  getCreateTeacherFeedbackErrorSummary,
  getUpdateTeacherFeedbackErrorSummary,
  isTeacherFeedbackTagConflict,
  readTeacherFeedbackForViewer,
  rebaseTeacherFeedbackDraft,
  resolveTeacherFeedbackHistoryItem,
  toTeacherFeedbackEditValues,
  type TeacherFeedbackHistoryState,
  type TeacherFeedbackDraftCheck,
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
    expect(isTeacherFeedbackTagConflict(409, { message })).toBe(false);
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

test("tag conflicts require 409 and the complete public message at the root", () => {
  const message = "反馈状态与本次标签修改冲突，请核对严重级别后再保存。";
  expect(isTeacherFeedbackTagConflict(409, { statusCode: 409, message })).toBe(true);
  expect(isTeacherFeedbackTagConflict(400, { message })).toBe(false);
  for (const body of [
    { code: "TEACHER_FEEDBACK_TEXT_CONFLICT", message: "这条教师反馈的正文或建议已被修改，请核对最新内容后再保存。" },
    { code: "PAGE_ACCOUNT_MISMATCH" },
    { message: "反馈状态与本次标签修改冲突" },
    { message: message + " " },
    { data: { message } },
    { message: [message] },
    message,
    null,
  ]) {
    expect(isTeacherFeedbackTagConflict(409, body)).toBe(false);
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
  severity: "WARN",
  message: "\r\n  正文 A\r\n\t检查变量名\r末行  \r\n",
  suggestion: "  建议 A\r\n\r\n另起一段  ",
  tags: ["naming", "style"],
  createdAt: "2026-11-25T08:00:00.000Z",
  updatedAt: "2026-11-25T08:01:00.000Z",
};
const createRequest: CreateTeacherFeedbackRequest = {
  expectedRevision: 4,
  source: "TEACHER",
  severity: feedback.severity,
  message: feedback.message,
  suggestion: feedback.suggestion,
  tags: feedback.tags,
};

const [openingItem] = toTeacherFeedbackListResponse([feedback]).items;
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
  expect(toTeacherFeedbackWriteReceipt(feedback, submissionId, viewerId, { message: feedback.message }, feedbackId))
    .toMatchObject({ id: feedbackId, submissionId, createdBy: viewerId });
  expect(toTeacherFeedbackWriteReceipt(feedback, submissionId, viewerId, createRequest))
    .toMatchObject({ id: feedbackId, createdBy: viewerId });

  for (const value of [
    { ...feedback, createdBy: otherTeacherId },
    { ...feedback, source: "AI", createdBy: undefined },
  ]) {
    const [item] = toTeacherFeedbackListResponse([value]).items;
    expect(isTeacherFeedbackByViewer(item, submissionId, viewerId)).toBe(false);
    expect(toTeacherFeedbackWriteReceipt(value, submissionId, viewerId, { message: feedback.message }, feedbackId)).toBeNull();
    expect(toTeacherFeedbackWriteReceipt(value, submissionId, viewerId, createRequest)).toBeNull();
  }

  for (const createdBy of [undefined, null, "another-teacher", ` ${viewerId} `, [viewerId]]) {
    const value = { ...feedback, createdBy };
    expect(() => toTeacherFeedbackListResponse([value])).toThrow("Invalid feedback author");
    expect(toTeacherFeedbackWriteReceipt(value, submissionId, viewerId, { message: feedback.message }, feedbackId)).toBeNull();
  }
});

const reviewedPage = (feedbackRows: (typeof feedback)[], contentRevision = 4) => ({
  detail: toSubmissionDetailResponse({
    id: submissionId,
    taskId: "65aa0011bb22cc33dd44ee76",
    studentId: "65aa0011bb22cc33dd44ee77",
    classroomTaskId: "65aa0011bb22cc33dd44ee75",
    version: 9,
    classroomTaskVersion: 3,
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

test("a draft's same-version review is invalidated when the accepted page's feedback set changes", () => {
  const initial = reviewedPage([feedback]);
  const additional = { ...feedback, id: otherFeedbackId, message: "同版本新增反馈" };
  const newer = reviewedPage([feedback, additional]);
  const checked: TeacherFeedbackDraftCheck = { result: initial, page: initial };
  expect(getCheckedFeedbackRevision(checked, initial)).toBe(4);

  expect(applyTeacherFeedbackDraftPage(checked, newer)).toBeNull();
  expect(getCheckedFeedbackRevision(checked, newer)).toBeNull();
  const rechecked: TeacherFeedbackDraftCheck = { result: newer, page: newer };
  const equalRefresh = reviewedPage([{ ...feedback }, { ...additional }]);
  const current = applyTeacherFeedbackDraftPage(rechecked, equalRefresh);
  expect(getCheckedFeedbackRevision(current, equalRefresh)).toBe(4);

  const readBeforeAddition = reviewedPage([feedback]);
  expect(applyTeacherFeedbackDraftPage(current, readBeforeAddition)).toBeNull();
  expect(getCheckedFeedbackRevision(current, readBeforeAddition)).toBeNull();
  expect(applyTeacherFeedbackDraftPage(null, equalRefresh)).toBeNull();
});

test("a same-count body edit invalidates confirmation even when feedback time and work revision match", () => {
  const initial = reviewedPage([]);
  const direct = reviewedPage([feedback], 5);
  const waitingForRefresh: TeacherFeedbackDraftCheck = { result: direct, page: initial };
  expect(applyTeacherFeedbackDraftPage(waitingForRefresh, initial)).toBe(waitingForRefresh);
  expect(getCheckedFeedbackRevision(waitingForRefresh, initial)).toBeNull();

  const equalPage = reviewedPage([{ ...feedback, updatedAt: "2026-11-25T08:02:00.000Z" }], 5);
  const checked = applyTeacherFeedbackDraftPage(waitingForRefresh, equalPage);
  expect(getCheckedFeedbackRevision(checked, equalPage)).toBe(5);

  const changedPage = reviewedPage([{
    ...feedback,
    updatedAt: "2026-11-25T08:02:00.000Z",
    message: "\r\n  正文 B\r\n\t检查变量名\r末行  \r\n",
  }], 5);
  expect(applyTeacherFeedbackDraftPage(checked, changedPage)).toBeNull();
  expect(getCheckedFeedbackRevision(checked, changedPage)).toBeNull();
});

test("recovering a history save verifies the edited fields and keeps a previous new-draft comparison blocked", () => {
  const initial = reviewedPage([feedback]);
  const checked = { result: initial, page: initial };
  const saved = { ...feedback, message: "正文 B\n\t仍保留换行" };
  const request = { message: saved.message };
  const receipt = toTeacherFeedbackWriteReceipt(saved, submissionId, viewerId, request, feedbackId);
  if (!receipt) throw new Error("Expected a confirmed PATCH receipt");
  const persisted = reviewedPage([{ ...saved }]);
  expect(findPersistedTeacherFeedback(persisted, receipt, viewerId, request)).toBe(persisted.feedback.items[0]);
  expect(applyTeacherFeedbackDraftPage(checked, persisted)).toBeNull();
  expect(findPersistedTeacherFeedback(initial, receipt, viewerId, request)).toBeUndefined();
  const concurrentFeedback = {
    ...saved, suggestion: "另一个持久化建议", tags: ["style"], scoreHint: 25.5,
  };
  const concurrent = reviewedPage([concurrentFeedback]);
  expect(findPersistedTeacherFeedback(concurrent, receipt, viewerId, request)).toBe(concurrent.feedback.items[0]);
  const other = reviewedPage([{ ...saved, id: otherFeedbackId }]);
  expect(findPersistedTeacherFeedback(other, receipt, viewerId, request)).toBeUndefined();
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
    expected: {
      message: "\r\n  正文 A\r\n\t检查变量名\r末行  \r\n",
      suggestion: "  建议 A\r\n\r\n另起一段  ",
    },
  });
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...changedDraft,
      message: openingValues.message,
      suggestion: openingValues.suggestion,
    }),
  ).toStrictEqual({});
});

test("a suggestion-only draft omits the opening body, severity and tags after a list update", () => {
  const draft = { ...openingValues, suggestion: "  修改建议\n\n" };
  const [updatedItem] = toTeacherFeedbackListResponse([
    {
      ...feedback,
      message: "正文 B",
      severity: "ERROR",
      tags: ["correctness"],
      updatedAt: "2026-11-25T08:02:00.000Z",
    },
  ]).items;

  expect(buildTeacherFeedbackEditPatch(openingItem, draft)).toStrictEqual({
    suggestion: "  修改建议\n\n",
    expected: { suggestion: "  建议 A\r\n\r\n另起一段  " },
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
    expected: { suggestion: "  建议 A\r\n\r\n另起一段  " },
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
    expected: { message: "\r\n  正文 A\r\n\t检查变量名\r末行  \r\n" },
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
    expected: { suggestion: "  建议 A\r\n\r\n另起一段  " },
  });
});

test("an omitted suggestion uses a null PATCH expectation and an empty string stays exact", () => {
  for (const [original, expected] of [[undefined, null], ["", ""]] as const) {
    const [item] = toTeacherFeedbackListResponse([{ ...feedback, suggestion: original }]).items;
    const draft = toTeacherFeedbackEditValues(item);
    expect(buildTeacherFeedbackEditPatch(item, draft)).toStrictEqual({});
    expect(
      buildTeacherFeedbackEditPatch(item, { ...draft, suggestion: "新建议" }),
    ).toStrictEqual({ suggestion: "新建议", expected: { suggestion: expected } });
  }
});

test("severity edits send only the new severity", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      severity: "ERROR",
    }),
  ).toStrictEqual({ severity: "ERROR" });
});

test("tag ordering omits the PATCH while selection changes include the selected tags", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      tags: ["style", "naming"],
    }),
  ).toStrictEqual({});
  expect(
    buildTeacherFeedbackEditPatch(
      { ...openingItem, tags: ["style", "naming"] },
      openingValues,
    ),
  ).toStrictEqual({});
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      tags: ["style", "correctness"],
    }),
  ).toStrictEqual({ tags: ["style", "correctness"] });
  // A nonempty retired value must not act as a sentinel for an empty set.
  expect(buildTeacherFeedbackEditPatch(
    { ...openingItem, tags: ["other"] }, { ...openingValues, tags: [] },
  )).toStrictEqual({ tags: [] });
});

test("severity changes clear only INFO tags and PATCH compares the final set with the original", () => {
  for (const severity of ["WARN", "ERROR"] as const) {
    const [original] = toTeacherFeedbackListResponse([{ ...feedback, severity, tags: ["naming"] }]).items;
    const initial = toTeacherFeedbackEditValues(original);
    const otherSeverity = severity === "WARN" ? "ERROR" : "WARN";
    const switched = changeTeacherFeedbackSeverity(initial, otherSeverity);
    expect(switched).toStrictEqual({ ...openingValues, severity: otherSeverity, tags: ["naming"] });
    expect(buildTeacherFeedbackEditPatch(original, switched)).toStrictEqual({ severity: otherSeverity });

    const info = changeTeacherFeedbackSeverity(initial, "INFO");
    expect(info).toStrictEqual({ ...openingValues, severity: "INFO", tags: [] });
    expect(buildTeacherFeedbackEditPatch(original, info)).toStrictEqual({ severity: "INFO" });
    expect(toTeacherFeedbackEditValues(original)).toStrictEqual({ ...openingValues, severity, tags: ["naming"] });
    const back = changeTeacherFeedbackSeverity(info, severity);
    expect(buildTeacherFeedbackEditPatch(original, back)).toStrictEqual({ tags: [] });
    expect(buildTeacherFeedbackEditPatch(original, { ...initial, tags: [] })).toStrictEqual({ tags: [] });
    expect(buildTeacherFeedbackEditPatch(original, { ...back, tags: ["naming"] })).toStrictEqual({});

    const [untagged] = toTeacherFeedbackListResponse([{ ...feedback, severity: "INFO", tags: [] }]).items;
    expect(buildTeacherFeedbackEditPatch(untagged, info)).toStrictEqual({});
    expect(buildTeacherFeedbackEditPatch(untagged, back)).toStrictEqual({ severity });
    expect(buildTeacherFeedbackEditPatch(untagged, { ...back, tags: ["style"] }))
      .toStrictEqual({ severity, tags: ["style"] });
  }
});

const savedFeedback = {
  ...feedback,
  message: "  正文 B\n\n",
  suggestion: "",
  tags: [],
  updatedAt: "2026-11-25T08:02:00.000Z",
};
const savedChanges = { message: savedFeedback.message, suggestion: "", tags: [] };

test("POST confirms only a complete matching teacher receipt, including an existing same-content row", () => {
  const receipt = { ...feedback, tags: ["style", "naming"] };
  expect(toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, createRequest))
    .toMatchObject({ id: feedbackId, tags: ["style", "naming"] });
  for (const changed of [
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

test("PATCH verifies only its tag effects, including the implicit clear on INFO", () => {
  const confirm = (responseTags: unknown, patch: { severity?: string; tags?: string[] }) =>
    toTeacherFeedbackWriteReceipt(
      { ...feedback, severity: patch.severity ?? "WARN", tags: responseTags },
      submissionId, viewerId, patch, feedbackId,
    );
  for (const request of [{ tags: [] }, { severity: "INFO" }]) {
    expect(confirm([], request)).toMatchObject({ tags: [] });
    expect(confirm(undefined, request)).toMatchObject({ tags: [] });
    for (const invalid of [["naming"], ["other"], null, "style", [null], {}]) {
      expect(confirm(invalid, request)).toBeNull();
    }
  }
  expect(confirm(["naming", "style"], { tags: ["style", "naming"] })).toMatchObject({ tags: ["naming", "style"] });
  expect(confirm(["naming"], { tags: ["style", "naming"] })).toBeNull();
  expect(confirm(["correctness"], { severity: "ERROR" })).toMatchObject({ tags: ["correctness"] });
  expect(toTeacherFeedbackWriteReceipt(
    { ...feedback, tags: [] }, submissionId, viewerId, { severity: "INFO" }, feedbackId,
  )).toBeNull();
});

test("POST confirms sent suggestion and score, including an empty string and zero", () => {
  const receipt = { ...feedback, suggestion: undefined };
  const request = { ...createRequest, suggestion: undefined };
  expect(toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, request)).not.toBeNull();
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

test("POST recovery accepts an independent later read with edits to omitted fields", () => {
  const request = { ...createRequest, suggestion: undefined, tags: undefined };
  const receipt = toTeacherFeedbackWriteReceipt(
    { ...feedback, suggestion: undefined, tags: [] }, submissionId, viewerId, request,
  );
  if (!receipt) throw new Error("Expected a confirmed create receipt");

  const changed = { ...feedback, suggestion: "Concurrent suggestion", scoreHint: 0, tags: ["style"] };
  const currentPage = reviewedPage([changed]);
  const [current] = currentPage.feedback.items;
  expect(findPersistedTeacherFeedback(currentPage, receipt, viewerId, request)).toBe(current);
  // A later row with those tags could not itself have confirmed the original write.
  expect(toTeacherFeedbackWriteReceipt(changed, submissionId, viewerId, request)).toBeNull();
  expect(findPersistedTeacherFeedback(currentPage, current, viewerId, request)).toBeUndefined();
  for (const change of [
    { id: otherFeedbackId }, { createdBy: otherTeacherId }, { message: "其他正文" }, { severity: "ERROR" },
  ]) {
    expect(findPersistedTeacherFeedback(reviewedPage([{ ...changed, ...change }]), receipt, viewerId, request))
      .toBeUndefined();
  }
});

test("delayed write recovery checks the original receipt before any subsequent read", async () => {
  const originalFetch = globalThis.fetch;
  const base = `learning-tasks/submissions/${submissionId}/feedback`;
  const post = { ...createRequest, tags: undefined };
  const untagged = { ...feedback, tags: [] };
  try {
    for (const { request, response, expectedTags } of [
      { request: post, response: untagged, expectedTags: [] },
      { request: post, response: feedback, expectedTags: null },
      { request: { tags: [] }, response: untagged, expectedTags: [] },
      { request: { severity: "INFO" }, response: { ...untagged, severity: "INFO" }, expectedTags: [] },
      { request: { severity: "INFO" }, response: { ...feedback, severity: "INFO" }, expectedTags: null },
      { request: { tags: ["style", "naming"] }, response: feedback, expectedTags: ["naming", "style"] },
      { request: { tags: [] }, response: { ...untagged, createdBy: otherTeacherId }, expectedTags: null },
      { request: { tags: [] }, response: { ...untagged, id: otherFeedbackId }, expectedTags: null },
      { request: { tags: [] }, response: { ...untagged, submissionId: otherSubmissionId }, expectedTags: null },
    ]) {
      const create = "expectedRevision" in request;
      const path = create ? base : `${base}/${feedbackId}`;
      const method = create ? "POST" : "PATCH";
      const pending = Promise.withResolvers<Response>();
      const calls: string[] = [];
      globalThis.fetch = async (url, options) => {
        calls.push(`${options?.method ?? "GET"} ${url}`);
        if (url === "/api/proxy/users/me") return new Response(null, { status: 503 });
        return pending.promise;
      };
      const client = createPageFetch({
        expectedUserId: viewerId,
        capture: () => () => true,
        capturePage: () => () => true,
        canWrite: () => true,
        onMismatch: () => { throw new Error("Unexpected mismatch"); },
        onUnconfirmedSuccess: () => () => true,
      });
      const registered: (string[] | null)[] = [];
      const write = client(path, { method, body: JSON.stringify(request) }, (body) => {
        const receipt = toTeacherFeedbackWriteReceipt(body, submissionId, viewerId, request, create ? undefined : feedbackId);
        return () => { registered.push(receipt?.tags ?? null); };
      });
      expect(registered).toStrictEqual([]);
      pending.resolve(Response.json(response, { status: create ? 201 : 200 }));
      await expect(write).rejects.toThrow("暂时无法确认当前账号");
      expect(registered).toStrictEqual([expectedTags]);
      expect(calls).toStrictEqual([`${method} /api/proxy/${path}`, "GET /api/proxy/users/me"]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a body-only PATCH confirms the sent body even when unsent fields change", () => {
  const request = { message: savedFeedback.message, expected: { message: feedback.message } };
  const concurrent = { ...savedFeedback, suggestion: "Concurrent suggestion", tags: ["style"], scoreHint: 0 };
  expect(toTeacherFeedbackWriteReceipt(concurrent, submissionId, viewerId, request, feedbackId))
    .toMatchObject({ message: request.message, scoreHint: 0, suggestion: concurrent.suggestion });
  expect(toTeacherFeedbackWriteReceipt(
    { ...concurrent, suggestion: null }, submissionId, viewerId, request, feedbackId,
  )).toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    { ...concurrent, message: request.message.trim() }, submissionId, viewerId, request, feedbackId,
  )).toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    concurrent, submissionId, viewerId, { ...request, suggestion: "" }, feedbackId,
  )).toBeNull();
});

test("a suggestion-only PATCH leaves a valid all-whitespace body untouched", () => {
  const stored = { ...feedback, message: " \t\r\n ", suggestion: undefined };
  const [original] = toTeacherFeedbackListResponse([stored], submissionId).items;
  const draft = { ...toTeacherFeedbackEditValues(original), suggestion: "  preserve suggestion  " };
  const request = buildTeacherFeedbackEditPatch(original, draft);
  expect(request).toStrictEqual({ suggestion: draft.suggestion, expected: { suggestion: null } });
  expect(toTeacherFeedbackWriteReceipt(
    { ...stored, suggestion: draft.suggestion }, submissionId, viewerId, request, feedbackId,
  )).toMatchObject({ message: stored.message, suggestion: draft.suggestion });
});

for (const firstDelivery of ["old read", "PATCH receipt"] as const) {
  test(`a historical PATCH dispatched before the old read invalidates F0 when ${firstDelivery} arrives first`, async () => {
    const f1 = { ...feedback, message: "\r\n  新历史正文 F1\r\n\t保留原文  " };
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
    let check: TeacherFeedbackDraftCheck | null = { result: initial, page: initial };
    let readOrder = 0;
    const acceptPage = (latest: typeof initial) => {
      page = latest;
      check = applyTeacherFeedbackDraftPage(check, latest);
    };

    const historicalPatch = Promise.withResolvers<unknown>();
    const applyingReceipt = historicalPatch.promise.then((payload) => {
      const receipt = toTeacherFeedbackWriteReceipt(
        payload, submissionId, viewerId, { message: f1.message }, feedbackId,
      );
      if (!receipt) return;
      ++readOrder;
      const next = applyTeacherFeedbackSavedRow(page, receipt, viewerId);
      if (next) acceptPage(next);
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
    expect(getCheckedFeedbackRevision(check, page)).toBe(4);

    if (firstDelivery === "old read") {
      heldPage.resolve(stalePage);
      expect(await applyingOldRead).toBe(true);
      expect(getCheckedFeedbackRevision(check, page)).toBe(4);
    }
    historicalPatch.resolve(f1);
    await applyingReceipt;
    expect(page.feedback.items).toMatchObject([{ id: feedbackId, message: f1.message }]);
    expect(page.detail.contentRevision).toBe(4);
    expect(check).toBeNull();
    expect(getCheckedFeedbackRevision({ result: initial, page: initial }, page)).toBeNull();

    if (firstDelivery === "PATCH receipt") {
      heldPage.resolve(stalePage);
      expect(await applyingOldRead).toBeNull();
      expect(page.feedback.items).toMatchObject([{ id: feedbackId, message: f1.message }]);
      expect(getCheckedFeedbackRevision(check, page)).toBeNull();
    }

    const currentOrder = ++readOrder;
    operations.beginPageRecovery(() => currentOrder === readOrder);
    expect(operations.finishPageRecovery(freshPage.detail)).toBe(true);
    acceptPage(freshPage);
    check = { result: freshPage, page };
    expect(getCheckedFeedbackRevision(check, page)).toBe(4);
    acceptPage(reviewedPage([{ ...f1 }]));
    expect(getCheckedFeedbackRevision(check, page)).toBe(4);

    const laterPage = reviewedPage([{ ...f1, message: "后续正式读取的正文 F2" }]);
    const laterOrder = ++readOrder;
    operations.beginPageRecovery(() => laterOrder === readOrder);
    expect(operations.finishPageRecovery(laterPage.detail)).toBe(true);
    acceptPage(laterPage);
    expect(page.feedback.items).toMatchObject([{ id: feedbackId, message: "后续正式读取的正文 F2" }]);
    expect(getCheckedFeedbackRevision(check, page)).toBeNull();
  });
}

test("historical PATCH without an accepted receipt leaves the matching comparison valid", () => {
  const current = reviewedPage([feedback]);
  const check: TeacherFeedbackDraftCheck = { result: current, page: current };
  for (const payload of [
    undefined,
    { ...savedFeedback, id: otherFeedbackId },
    { ...savedFeedback, submissionId: otherSubmissionId },
    { ...savedFeedback, source: "AI" },
    { ...savedFeedback, createdBy: undefined },
    { ...savedFeedback, createdBy: otherTeacherId },
  ]) {
    const receipt = toTeacherFeedbackWriteReceipt(payload, submissionId, viewerId, savedChanges, feedbackId);
    expect(receipt).toBeNull();
    const next = receipt ? applyTeacherFeedbackSavedRow(current, receipt, viewerId) : current;
    const nextCheck = applyTeacherFeedbackDraftPage(check, next);
    expect(nextCheck).toBe(check);
    expect(getCheckedFeedbackRevision(nextCheck, next)).toBe(4);
  }
});

test("a matching PATCH receipt preserves the confirmed fields and starts the next diff", () => {
  const confirmed = toTeacherFeedbackWriteReceipt(
    savedFeedback,
    submissionId,
    viewerId,
    savedChanges,
    feedbackId,
  );
  expect(confirmed).toMatchObject({
    submissionId,
    id: feedbackId,
    message: "  正文 B\n\n",
    suggestion: "",
    tags: [],
  });

  const latestItem = resolveTeacherFeedbackItem(openingItem, confirmed ?? undefined);
  const reopened = toTeacherFeedbackEditValues(latestItem);
  expect(reopened).toMatchObject({
    message: "  正文 B\n\n",
    suggestion: "",
    tags: [],
  });
  expect(
    buildTeacherFeedbackEditPatch(latestItem, { ...reopened, severity: "INFO" }),
  ).toStrictEqual({ severity: "INFO" });
});

test("a PATCH receipt must belong to the requested teacher feedback and submission", () => {
  for (const receipt of [
    { ...savedFeedback, id: otherFeedbackId },
    { ...savedFeedback, submissionId: otherSubmissionId },
    { ...savedFeedback, source: "AI" },
  ]) {
    expect(
      toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, savedChanges, feedbackId),
    ).toBeNull();
  }
});

test("a list begun before the PATCH receipt cannot roll back its equal-time body", () => {
  const confirmed = toTeacherFeedbackWriteReceipt(
    savedFeedback,
    submissionId,
    viewerId,
    savedChanges,
    feedbackId,
  );
  if (!confirmed) throw new Error("Missing matching receipt");
  const [sameTimestamp] = toTeacherFeedbackListResponse([
    { ...feedback, updatedAt: "2026-11-25T16:02:00+08:00" },
  ]).items;
  const [newer] = toTeacherFeedbackListResponse([
    { ...feedback, message: "正文 C", updatedAt: "2026-11-25T02:03:00-06:00" },
  ]).items;

  expect(
    resolveTeacherFeedbackItem(sameTimestamp, confirmed, openingItem).message,
  ).toBe("  正文 B\n\n");
  expect(
    resolveTeacherFeedbackItem(sameTimestamp, confirmed).message,
  ).toBe("  正文 B\n\n");
  expect(
    resolveTeacherFeedbackItem(newer, confirmed).message,
  ).toBe("正文 C");
});

test("a list read issued after the PATCH receipt can incorporate an equal-time edit", () => {
  const confirmed = toTeacherFeedbackWriteReceipt(
    savedFeedback,
    submissionId,
    viewerId,
    savedChanges,
    feedbackId,
  );
  if (!confirmed) throw new Error("Missing matching receipt");
  const opened = toTeacherFeedbackEditValues(confirmed);
  const draft = { ...opened, suggestion: "  我正在修改\n\n" };
  const [combined] = toTeacherFeedbackListResponse([
    { ...savedFeedback, updatedAt: "2026-11-25T16:02:00+08:00", suggestion: "另一个标签已保存建议" },
  ]).items;

  expect(hasSameTeacherFeedbackTime(combined, confirmed)).toBe(true);
  const resolved = resolveTeacherFeedbackItem(combined, confirmed, confirmed);
  expect(toTeacherFeedbackEditValues(resolved)).toMatchObject({
    message: "  正文 B\n\n",
    suggestion: "另一个标签已保存建议",
  });
  expect(buildTeacherFeedbackEditPatch(confirmed, draft)).toStrictEqual({
    suggestion: "  我正在修改\n\n",
    expected: { suggestion: "" },
  });
});

test("explicit conflict review takes the matching formal read independently of an equal-time receipt", () => {
  const latestMessage = "  已保存的正文 C\r\n\r\n\t保留原文  ";
  const latestSuggestion = "已保存新建议";
  const latestFeedback = {
    ...savedFeedback,
    message: latestMessage,
    suggestion: latestSuggestion,
    severity: "ERROR",
    tags: ["correctness"],
  };
  const readItems = toTeacherFeedbackListResponse([
    { ...latestFeedback, id: otherFeedbackId, message: "另一条反馈" },
    latestFeedback,
  ], submissionId).items;
  const aiRows = toTeacherFeedbackListResponse([{ ...latestFeedback, source: "AI" }], submissionId).items;
  expect(findTeacherFeedbackForReview(aiRows, submissionId, feedbackId, viewerId)).toBeUndefined();
  const latest = findTeacherFeedbackForReview(
    readItems,
    submissionId,
    feedbackId,
    viewerId,
  );
  expect(latest?.message).toBe(latestMessage);
  if (!latest) throw new Error("Missing matching feedback");
  const [oldListItem] = toTeacherFeedbackListResponse([savedFeedback]).items;
  const [laterListItem] = toTeacherFeedbackListResponse([
    { ...latestFeedback, suggestion: "另一标签的更晚建议" },
  ]).items;
  expect(resolveTeacherFeedbackItem(oldListItem, latest, openingItem)).toBe(latest);
  expect(resolveTeacherFeedbackItem(laterListItem, latest, latest)).toBe(laterListItem);

  const draft = { ...openingValues, message: "  我的正文\n\n\t保留草稿  " };
  const receipt = toTeacherFeedbackWriteReceipt(
    savedFeedback,
    submissionId,
    viewerId,
    savedChanges,
    feedbackId,
  );
  if (!receipt) throw new Error("Missing matching receipt");
  const listAtStart = [openingItem];
  const accepted = applyTeacherFeedbackConflictRead(
    {
      items: listAtStart,
      confirmed: new Map([[feedbackId, { item: receipt, checkedList: listAtStart }]]),
      readChanges: new Map(),
      editing: {
        feedbackId,
        original: openingItem,
        draft,
        validationError: null,
        errorState: null,
        conflict: { state: "required" },
      },
    },
    receipt,
    listAtStart,
    readItems,
    viewerId,
  );
  expect(accepted.editing?.conflict).toMatchObject({
    state: "read",
    changed: true,
    latest: { message: latestMessage },
  });
  expect(accepted.confirmed.get(feedbackId)?.item?.message).toBe(latestMessage);
  expect(accepted.editing?.original).toBe(openingItem);
  expect(accepted.editing?.draft).toBe(draft);

  const confirmedDraft = rebaseTeacherFeedbackDraft(openingItem, draft, latest);
  if (!confirmedDraft) throw new Error("A body-only edit needs no tag choice");
  expect(confirmedDraft).toMatchObject({
    message: draft.message,
    suggestion: latestSuggestion,
    severity: "ERROR",
    tags: ["correctness"],
  });
  expect(buildTeacherFeedbackEditPatch(latest, confirmedDraft)).toStrictEqual({
    message: draft.message,
    expected: { message: latestMessage },
  });
});

test("a reviewed INFO needs a choice only for pending tags, and keeps local text against the latest originals", async () => {
  const calls: string[] = [];
  const latest = {
    ...feedback, severity: "INFO", tags: [],
    message: "服务器正文\r\n第二行", suggestion: "", updatedAt: "2026-11-25T08:02:00.000Z",
  };
  const rows = await readTeacherFeedbackForViewer(submissionId, viewerId, async (path, options) => {
    calls.push(`${"method" in options ? options.method : "GET"} ${path}`);
    if (path === "users/me") return { id: viewerId, roles: ["teacher"] };
    return [latest];
  });
  for (const severity of ["WARN", "ERROR"] as const) {
    const [original] = toTeacherFeedbackListResponse([{ ...feedback, severity }]).items;
    const draft: TeacherFeedbackEditValues = {
      ...openingValues, severity, tags: ["correctness"], message: "  我的正文\n", suggestion: "  我的建议  ",
    };
    const items = [original];
    const reviewed = applyTeacherFeedbackConflictRead({
      items, confirmed: new Map(), readChanges: new Map(),
      editing: {
        feedbackId, original, draft, validationError: null, errorState: null, conflict: { state: "required" },
      },
    }, original, items, rows, viewerId);
    expect(reviewed.editing?.original).toBe(original);
    expect(reviewed.editing?.draft).toBe(draft);
    const checked = reviewed.editing?.conflict;
    if (checked?.state !== "read") throw new Error("Expected the new INFO for review");
    expect(checked.latest).toMatchObject({ severity: "INFO", tags: [] });
    expect(rebaseTeacherFeedbackDraft(original, draft, checked.latest)).toBeNull();
    const accept = rebaseTeacherFeedbackDraft(original, draft, checked.latest, "accept-info");
    const keep = rebaseTeacherFeedbackDraft(original, draft, checked.latest, "keep-draft");
    if (!accept || !keep) throw new Error("Both choices must produce a draft");
    expect(accept).toStrictEqual({ ...draft, severity: "INFO", tags: [] });
    expect(keep).toStrictEqual(draft);
    const text = {
      message: draft.message, suggestion: draft.suggestion,
      expected: { message: "服务器正文\r\n第二行", suggestion: "" },
    };
    expect(buildTeacherFeedbackEditPatch(checked.latest, accept)).toStrictEqual(text);
    expect(buildTeacherFeedbackEditPatch(checked.latest, keep))
      .toStrictEqual({ ...text, severity, tags: ["correctness"] });
    expect(checked.latest.tags).toStrictEqual([]);
    expect(draft.tags).toStrictEqual(["correctness"]);
  }
  expect(calls).toStrictEqual([`GET learning-tasks/submissions/${submissionId}/feedback`, "GET users/me"]);
});

test("conflict recovery accepts untouched fields and never carries problem tags into an explicit INFO", () => {
  const [info] = toTeacherFeedbackListResponse([
    { ...feedback, severity: "INFO", tags: [], suggestion: "新的建议" },
  ]).items;
  const [tagged] = toTeacherFeedbackListResponse([
    { ...feedback, severity: "ERROR", tags: ["correctness"], suggestion: "新的建议" },
  ]).items;
  const local = { ...openingValues, message: "本地正文" };
  for (const tags of [openingValues.tags, []]) {
    expect(rebaseTeacherFeedbackDraft(openingItem, { ...local, tags }, info)).toStrictEqual({
      ...local, severity: "INFO", tags: [], suggestion: "新的建议",
    });
  }
  const explicitError: TeacherFeedbackEditValues = { ...local, severity: "ERROR", tags: ["style"] };
  expect(rebaseTeacherFeedbackDraft(openingItem, explicitError, info))
    .toStrictEqual({ ...explicitError, suggestion: "新的建议" });
  const toInfo = changeTeacherFeedbackSeverity(local, "INFO");
  const rebased = rebaseTeacherFeedbackDraft(openingItem, toInfo, tagged);
  if (!rebased) throw new Error("An explicit INFO needs no tag choice");
  expect(rebased).toStrictEqual({ ...local, severity: "INFO", tags: [], suggestion: "新的建议" });
  expect(buildTeacherFeedbackEditPatch(tagged, rebased)).toStrictEqual({
    severity: "INFO", message: "本地正文", expected: { message: feedback.message },
  });
});

test("a delayed explicit conflict read cannot replace a newer equal-time history row or enable confirmation", async () => {
  const listAtStart = [openingItem];
  const draft = { ...openingValues, message: "  未保存的正文\n\n" };
  let history: TeacherFeedbackHistoryState = {
    items: listAtStart,
    confirmed: new Map(),
    readChanges: new Map(),
    editing: {
      feedbackId,
      original: openingItem,
      draft,
      validationError: null,
      errorState: null,
      conflict: { state: "required" },
    },
  };
  const { promise, resolve } = Promise.withResolvers<typeof listAtStart>();
  const applyingRead = promise.then((latest) => {
    history = applyTeacherFeedbackConflictRead(
      history,
      openingItem,
      listAtStart,
      latest,
      viewerId,
    );
  });

  const newerFeedback = {
    ...savedFeedback,
    message: "正式列表的正文 C",
    suggestion: "正式列表的建议",
  };
  const newerList = toTeacherFeedbackListResponse([newerFeedback], submissionId).items;
  const [newer] = newerList;
  history = { ...history, items: newerList };
  expect(newer.updatedAt).toBe(savedFeedback.updatedAt);
  resolve(toTeacherFeedbackListResponse([savedFeedback], submissionId).items);
  await applyingRead;

  expect(history.editing?.conflict).toStrictEqual({ state: "outdated" });
  expect(history.editing?.draft).toBe(draft);
  expect(history.editing?.original).toBe(openingItem);
  expect(history.confirmed.has(feedbackId)).toBe(false);
  const displayed = resolveTeacherFeedbackHistoryItem(
    newer,
    history.confirmed.get(feedbackId),
  );
  expect(displayed).toBe(newer);
  if (!displayed) throw new Error("Missing current history row");
  expect(toTeacherFeedbackEditValues(displayed).message).toBe("正式列表的正文 C");

  const retried = applyTeacherFeedbackConflictRead(
    history,
    displayed,
    newerList,
    newerList,
    viewerId,
  );
  expect(retried.editing?.conflict).toMatchObject({
    state: "read",
    changed: false,
    latest: { message: "正式列表的正文 C" },
  });
  expect(retried.editing?.original).toBe(openingItem);
  expect(retried.editing?.draft).toBe(draft);
});

test("a changed history read retires the old upper comparison and late read without changing the combined page", async () => {
  const initial = reviewedPage([feedback]);
  const checked: TeacherFeedbackDraftCheck = { result: initial, page: initial };
  const newFeedback = { ...feedback, message: "  另一标签保存的 F1\n\n" };
  const refreshed = reviewedPage([newFeedback]);
  let historyReads: TeacherFeedbackHistoryState["readChanges"] = new Map();
  const oldReadIsCurrent = captureTeacherFeedbackHistoryRead(() => historyReads);
  const oldRead = Promise.withResolvers<typeof initial>();
  const deliverOldRead = oldRead.promise.then((page) =>
    oldReadIsCurrent() ? { result: page, page: initial } : null,
  );

  historyReads = new Map([[feedbackId, refreshed.feedback.items[0]]]);
  expect(applyTeacherFeedbackDraftPage(checked, initial, historyReads)).toBeNull();
  expect(initial.feedback.items[0].message).toBe(feedback.message);
  expect(initial.detail.contentRevision).toBe(4);

  oldRead.resolve(initial);
  expect(await deliverOldRead).toBeNull();
  const newReadIsCurrent = captureTeacherFeedbackHistoryRead(() => historyReads);
  expect(newReadIsCurrent()).toBe(true);

  const refreshedCheck: TeacherFeedbackDraftCheck = { result: refreshed, page: refreshed };
  const alreadyMatching = applyTeacherFeedbackDraftPage(
    refreshedCheck,
    refreshed,
    historyReads,
  );
  expect(getCheckedFeedbackRevision(alreadyMatching, refreshed)).toBe(4);
});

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
  const teacher = { id: viewerId, roles: ["teacher"] };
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

test("an accepted equal-time automatic read reaches both comparisons while preserving the open history draft", () => {
  const firstPage = reviewedPage([feedback]);
  const changedPage = reviewedPage([{ ...feedback, message: "  自动补读的新正文\n\n" }]);
  const [changed] = changedPage.feedback.items;
  const draft = { ...openingValues, message: "  本地历史草稿\n\n" };
  const list = changedPage.feedback.items;
  const candidate = { item: openingItem, checkedList: firstPage.feedback.items };
  const history: TeacherFeedbackHistoryState = {
    items: list,
    confirmed: new Map([[feedbackId, candidate]]),
    readChanges: new Map(),
    editing: {
      feedbackId,
      original: openingItem,
      draft,
      validationError: null,
      errorState: null,
      conflict: { state: "read", latest: openingItem, changed: false },
    },
  };
  const candidates = history.confirmed;
  const oldCheck = { result: firstPage, page: firstPage, historyReads: history.readChanges };
  let latestReads = history.readChanges;
  const lateUpperRead = captureTeacherFeedbackHistoryRead(() => latestReads);

  const equal = applyAutomaticTeacherFeedbackRead(history, list, candidates, [openingItem], submissionId, viewerId);
  expect(equal.readChanges).toBe(history.readChanges);
  expect(applyTeacherFeedbackDraftPage(oldCheck, firstPage, equal.readChanges)).toBe(oldCheck);
  const accepted = applyAutomaticTeacherFeedbackRead(history, list, candidates, list, submissionId, viewerId);
  latestReads = accepted.readChanges;
  expect(resolveTeacherFeedbackHistoryItem(changed, accepted.confirmed.get(feedbackId))?.message).toBe(changed.message);
  expect(accepted.editing?.draft).toBe(draft);
  expect(accepted.editing?.conflict).toStrictEqual({ state: "outdated" });
  expect(applyTeacherFeedbackDraftPage(oldCheck, firstPage, latestReads)).toBeNull();
  expect(lateUpperRead()).toBe(false);
  expect(applyAutomaticTeacherFeedbackRead(accepted, list, candidates, [openingItem], submissionId, viewerId)).toBe(accepted);

  const freshCheck = { result: changedPage, page: changedPage, historyReads: latestReads };
  const equalPage = reviewedPage([{ ...feedback, message: changed.message! }]);
  const sameContent = applyTeacherFeedbackDraftPage(freshCheck, equalPage, latestReads);
  expect(getCheckedFeedbackRevision(sameContent, equalPage)).toBe(4);
});

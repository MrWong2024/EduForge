import { expect, test } from "@playwright/test";
import {
  isTeacherFeedbackByViewer,
  resolveTeacherFeedbackItem,
  toTeacherFeedbackListResponse,
  toTeacherFeedbackWriteReceipt,
  type CreateTeacherFeedbackRequest,
} from "../../lib/api/types-teacher";
import { toSubmissionDetailResponse } from "../../lib/api/types-student";
import { BrowserFetchJsonError } from "../../lib/api/browser-client";
import {
  applyAutomaticTeacherFeedbackRead,
  applyTeacherFeedbackDraftPage,
  applyTeacherFeedbackConflictRead,
  applyTeacherFeedbackSavedRow,
  buildTeacherFeedbackEditPatch,
  captureTeacherFeedbackHistoryRead,
  findPersistedTeacherFeedback,
  findTeacherFeedbackForReview,
  getCheckedFeedbackRevision,
  getCreateTeacherFeedbackErrorSummary,
  readTeacherFeedbackForViewer,
  rebaseTeacherFeedbackDraft,
  resolveTeacherFeedbackHistoryItem,
  toTeacherFeedbackEditValues,
  type TeacherFeedbackHistoryState,
  type TeacherFeedbackDraftCheck,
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
  expect(getCreateTeacherFeedbackErrorSummary(500, { message })).toContain("反馈提交结果待核对");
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
  type: "STYLE",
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
  type: feedback.type,
  severity: feedback.severity,
  message: feedback.message,
  suggestion: feedback.suggestion,
  tags: feedback.tags,
};

const [openingItem] = toTeacherFeedbackListResponse([feedback]).items;
const openingValues = toTeacherFeedbackEditValues(openingItem);

test("only the page teacher's own feedback can open an editor or confirm a write", () => {
  expect(isTeacherFeedbackByViewer(openingItem, submissionId, viewerId)).toBe(true);
  expect(isTeacherFeedbackByViewer(openingItem, submissionId, "another-teacher")).toBe(false);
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

test("conflict review keeps the saved baseline and draft until a matching author is read", () => {
  const draft = { ...openingValues, message: "仍待核对的草稿" };
  const items = [openingItem];
  const history: TeacherFeedbackHistoryState = {
    items,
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
  expect(() => applyTeacherFeedbackConflictRead(
    history, openingItem, items, [{ ...feedback, createdBy: undefined }], viewerId,
  )).toThrow("Invalid feedback author");
  expect(history.editing?.conflict).toEqual({ state: "required" });
  expect(history.editing?.draft).toBe(draft);

  const result = applyTeacherFeedbackConflictRead(
    history, openingItem, items, [{ ...feedback, createdBy: otherTeacherId }], viewerId,
  );
  expect(result.editing?.conflict).toEqual({ state: "failed" });
  expect(result.editing?.original).toBe(openingItem);
  expect(result.editing?.draft).toBe(draft);
  expect(result.confirmed).toBe(history.confirmed);
});

const reviewedPage = (feedbackRows: (typeof feedback)[], contentRevision = 4) => ({
  detail: toSubmissionDetailResponse({
    id: submissionId,
    taskTitle: "已发布任务",
    contentRevision,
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
  feedback: toTeacherFeedbackListResponse(feedbackRows),
});

test("a draft's same-version review is invalidated when the accepted page adds or removes feedback", () => {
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

  const removed = reviewedPage([additional]);
  expect(applyTeacherFeedbackDraftPage(current, removed)).toBeNull();
  expect(getCheckedFeedbackRevision(current, removed)).toBeNull();
  expect(applyTeacherFeedbackDraftPage(null, equalRefresh)).toBeNull();
});

test("a same-count body edit invalidates confirmation even when feedback time and work revision match", () => {
  const initial = reviewedPage([feedback]);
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
  const persisted = reviewedPage([saved]);
  const [receipt] = persisted.feedback.items;
  expect(findPersistedTeacherFeedback(persisted, receipt, viewerId, request)).toBe(receipt);
  expect(applyTeacherFeedbackDraftPage(checked, persisted)).toBeNull();
  expect(findPersistedTeacherFeedback(initial, receipt, viewerId, request)).toBeUndefined();
  const concurrentFeedback = {
    ...saved, suggestion: "另一个持久化建议", tags: ["style"], scoreHint: 25.5,
  };
  const concurrent = reviewedPage([concurrentFeedback]);
  expect(findPersistedTeacherFeedback(concurrent, receipt, viewerId, request)).toBe(concurrent.feedback.items[0]);
  for (const rows of [
    [{ ...saved, id: otherFeedbackId }],
    [{ ...saved, submissionId: otherSubmissionId }],
    [{ ...saved, source: "AI" }],
    [{ ...saved, createdBy: otherTeacherId }],
    [saved, saved],
  ]) {
    expect(findPersistedTeacherFeedback(reviewedPage(rows), receipt, viewerId, request)).toBeUndefined();
  }
});

test("the teacher feedback list preserves raw multiline text, empty suggestions and historical null", () => {
  const [item, empty, historicalNull, missing] = toTeacherFeedbackListResponse([
    feedback,
    { ...feedback, suggestion: "" },
    { ...feedback, suggestion: null },
    { ...feedback, suggestion: undefined },
  ], submissionId).items;

  expect(item).toMatchObject({
    id: feedbackId,
    source: "TEACHER",
    message: "\r\n  正文 A\r\n\t检查变量名\r末行  \r\n",
    suggestion: "  建议 A\r\n\r\n另起一段  ",
  });
  expect(empty.suggestion).toBe("");
  expect(historicalNull.suggestion).toBeNull();
  expect(missing.suggestion).toBeUndefined();
});

test("restoring either text, including equivalent textarea line endings, leaves no PATCH fields", () => {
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
      message: "\r  正文 A\n\t检查变量名\r\n末行  \n",
      suggestion: "  建议 A\r\r\n另起一段  ",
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

test("missing and null suggestions share an expectation while an empty string stays exact", () => {
  for (const [original, expected] of [[undefined, null], [null, null], ["", ""]] as const) {
    const [item] = toTeacherFeedbackListResponse([{ ...feedback, suggestion: original }]).items;
    const draft = toTeacherFeedbackEditValues(item);
    expect(buildTeacherFeedbackEditPatch(item, draft)).toStrictEqual({});
    expect(
      buildTeacherFeedbackEditPatch(item, { ...draft, suggestion: "新建议" }),
    ).toStrictEqual({ suggestion: "新建议", expected: { suggestion: expected } });
  }
});

test("type and severity edits send each changed enum independently", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      type: "BUG",
    }),
  ).toStrictEqual({ type: "BUG" });
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      severity: "ERROR",
    }),
  ).toStrictEqual({ severity: "ERROR" });
});

test("tag order and duplicate tags do not affect the PATCH", () => {
  expect(
    buildTeacherFeedbackEditPatch(openingItem, {
      ...openingValues,
      tags: ["style", "naming", "style"],
    }),
  ).toStrictEqual({});
  expect(
    buildTeacherFeedbackEditPatch(
      { ...openingItem, tags: ["naming", "style", "naming"] },
      { ...openingValues, tags: ["style", "naming"] },
    ),
  ).toStrictEqual({});
});

test("clearing naming sends an empty array while empty and other alone are equivalent", () => {
  const draft = { ...openingValues, tags: [] };

  expect(
    buildTeacherFeedbackEditPatch({ ...openingItem, tags: ["naming"] }, draft),
  ).toStrictEqual({ tags: [] });
  expect(
    buildTeacherFeedbackEditPatch({ ...openingItem, tags: ["other"] }, draft),
  ).toStrictEqual({});
  expect(
    buildTeacherFeedbackEditPatch({ ...openingItem, tags: [] }, { ...openingValues, tags: ["other"] }),
  ).toStrictEqual({});
});

const savedFeedback = {
  ...feedback,
  message: "  正文 B\n\n",
  suggestion: "",
  tags: ["other"],
  updatedAt: "2026-11-25T08:02:00.000Z",
};
const savedChanges = { message: savedFeedback.message, suggestion: "", tags: [] };

test("POST confirms only a complete matching teacher receipt, including an existing same-content row", () => {
  const receipt = { ...feedback, tags: ["style", "naming"] };
  expect(toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, createRequest))
    .toMatchObject({ id: feedbackId, tags: ["style", "naming"] });
  const normalizedTags = { ...createRequest, tags: [" NAMING ", "Style", "naming"] };
  expect(toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, normalizedTags)).not.toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    { ...feedback, tags: ["other"] }, submissionId, viewerId, { ...createRequest, tags: undefined },
  )).not.toBeNull();
  for (const changed of [
    { type: undefined },
    { severity: undefined },
    { createdAt: undefined },
    { updatedAt: undefined },
    { type: "OTHER" },
    { severity: "INFO" },
    { message: "Different message" },
    { suggestion: "" },
    { tags: ["other"] },
  ]) {
    expect(toTeacherFeedbackWriteReceipt(
      { ...receipt, ...changed }, submissionId, viewerId, createRequest,
    )).toBeNull();
  }
});

test("POST receipts distinguish omitted suggestion and score from explicitly written values", () => {
  const { suggestion, ...receipt } = feedback;
  const request = { ...createRequest, suggestion: undefined };
  expect(toTeacherFeedbackWriteReceipt(receipt, submissionId, viewerId, request)).not.toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    { ...receipt, suggestion: null }, submissionId, viewerId, request,
  )).not.toBeNull();

  for (const extra of [{ suggestion: "" }, { suggestion }, { scoreHint: 0 }, { scoreHint: 85 }]) {
    expect(toTeacherFeedbackWriteReceipt(
      { ...receipt, ...extra }, submissionId, viewerId, request,
    )).toBeNull();
  }

  const explicit = { suggestion: "", scoreHint: 0 };
  const explicitRequest = { ...request, ...explicit };
  expect(toTeacherFeedbackWriteReceipt(
    { ...receipt, ...explicit }, submissionId, viewerId, explicitRequest,
  )).toMatchObject(explicit);
  for (const different of [{ suggestion: null }, { scoreHint: undefined }, { scoreHint: 1 }]) {
    expect(toTeacherFeedbackWriteReceipt(
      { ...receipt, ...explicit, ...different }, submissionId, viewerId, explicitRequest,
    )).toBeNull();
  }
});

test("POST recovery checks the original receipt before accepting later edits to omitted fields", () => {
  const request = { ...createRequest, suggestion: undefined, tags: undefined };
  const receipt = toTeacherFeedbackWriteReceipt(
    { ...feedback, suggestion: null, tags: ["other"] }, submissionId, viewerId, request,
  );
  if (!receipt) throw new Error("Expected a confirmed create receipt");

  const changed = { ...feedback, suggestion: "Concurrent suggestion", scoreHint: 0, tags: ["style"] };
  const currentPage = reviewedPage([changed]);
  const [current] = currentPage.feedback.items;
  expect(findPersistedTeacherFeedback(currentPage, receipt, viewerId, request)).toBe(current);
  expect(findPersistedTeacherFeedback(currentPage, { ...receipt, scoreHint: 0 }, viewerId, request))
    .toBeUndefined();
  expect(findPersistedTeacherFeedback(currentPage, { ...receipt, suggestion: "" }, viewerId, request))
    .toBeUndefined();
});

test("a body-only PATCH confirms the sent body even when unsent fields change", () => {
  const request = { message: savedFeedback.message, expected: { message: feedback.message } };
  const concurrent = { ...savedFeedback, suggestion: "Concurrent suggestion", tags: ["style"], scoreHint: 0 };
  expect(toTeacherFeedbackWriteReceipt(concurrent, submissionId, viewerId, request, feedbackId))
    .toMatchObject({ message: request.message, scoreHint: 0, suggestion: concurrent.suggestion });
  expect(toTeacherFeedbackWriteReceipt(
    { ...concurrent, message: request.message.trim() }, submissionId, viewerId, request, feedbackId,
  )).toBeNull();
  expect(toTeacherFeedbackWriteReceipt(
    concurrent, submissionId, viewerId, { ...request, suggestion: "" }, feedbackId,
  )).toBeNull();
});

test("a suggestion-only PATCH leaves a valid all-whitespace body untouched", () => {
  const stored = { ...feedback, message: " \t\r\n ", suggestion: null };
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
    { ...savedFeedback, createdBy: "another-teacher" },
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
    tags: ["other"],
  });

  const latestItem = resolveTeacherFeedbackItem(openingItem, confirmed ?? undefined);
  const reopened = toTeacherFeedbackEditValues(latestItem);
  expect(reopened).toMatchObject({
    message: "  正文 B\n\n",
    suggestion: "",
    tags: ["other"],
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
  const [sameTimestamp, newer] = toTeacherFeedbackListResponse([
    { ...feedback, updatedAt: "2026-11-25T08:02:00.000Z" },
    {
      ...feedback,
      message: "正文 C",
      updatedAt: "2026-11-25T08:03:00.000Z",
    },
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
    { ...savedFeedback, suggestion: "另一个标签已保存建议" },
  ]).items;

  expect(combined.updatedAt).toBe(confirmed.updatedAt);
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
  const formalResponse = [
    { ...latestFeedback, id: otherFeedbackId },
    { ...latestFeedback, source: "AI" },
    latestFeedback,
  ];
  const latest = findTeacherFeedbackForReview(
    formalResponse,
    submissionId,
    feedbackId,
    viewerId,
  );
  expect(latest?.message).toBe(latestMessage);
  if (!latest) throw new Error("Missing matching feedback");
  const [oldListItem, laterListItem, changedSource] = toTeacherFeedbackListResponse([
    savedFeedback,
    { ...latestFeedback, suggestion: "另一标签的更晚建议" },
    { ...latestFeedback, source: "AI" },
  ]).items;
  expect(resolveTeacherFeedbackItem(oldListItem, latest, openingItem)).toBe(latest);
  expect(resolveTeacherFeedbackItem(laterListItem, latest, latest)).toBe(laterListItem);
  expect(resolveTeacherFeedbackItem(changedSource, latest, latest)).toBe(changedSource);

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
    formalResponse,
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
  expect(() => findTeacherFeedbackForReview([
    { ...latestFeedback, source: "AI" },
    { ...latestFeedback, message: null },
    { ...latestFeedback, createdBy: otherTeacherId },
  ], submissionId, feedbackId, viewerId)).toThrow("Invalid feedback response");
  expect(() => findTeacherFeedbackForReview([
    ...formalResponse,
    { ...latestFeedback, submissionId: otherSubmissionId },
  ], submissionId, feedbackId, viewerId)).toThrow("Invalid feedback response");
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
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const applyingRead = promise.then((payload) => {
    history = applyTeacherFeedbackConflictRead(
      history,
      openingItem,
      listAtStart,
      payload,
      viewerId,
    );
  });

  const newerFeedback = {
    ...savedFeedback,
    message: "正式列表的正文 C",
    suggestion: "正式列表的建议",
  };
  const newerList = toTeacherFeedbackListResponse([newerFeedback]).items;
  const [newer] = newerList;
  history = { ...history, items: newerList };
  expect(newer.updatedAt).toBe(savedFeedback.updatedAt);
  resolve([savedFeedback]);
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
    [newerFeedback],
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
  const viewerId = "a".repeat(24);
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
  await expect(read).resolves.toEqual([feedback]);
});

test("history verification discards an old teacher's result and distinguishes a transient identity failure from denial", async () => {
  const viewerId = "a".repeat(24);
  const probe = (result: unknown) => readTeacherFeedbackForViewer(
    submissionId,
    viewerId,
    async (path) => {
      if (path !== "users/me") return [feedback];
      if (result instanceof Error) throw result;
      return result;
    },
  );
  await expect(probe({ id: "b".repeat(24), roles: ["teacher"] })).rejects.toMatchObject({ status: 403 });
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
  await expect(probe({ id: viewerId, roles: ["teacher"] })).resolves.toEqual([feedback]);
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

import { SubmissionAiOperations } from "../../lib/learning-tasks/submission-ai-operations";
import { test, expect } from "@playwright/test";
import {
  toSubmissionDetailResponse,
  toRequestAiFeedbackResponse,
} from "../../lib/api/types-student";
import {
  displayAiUsage,
  getAutoRefreshPhase,
  normalizeAiStatus,
  toAiReview,
} from "../../lib/learning-tasks/ai-review";
import { getAiStatusHint, getAiStatusLabel } from "../../lib/ui/status";
const firstSubmissionFacts = {
  submittedAt: "2026-10-28T00:00:00.000Z",
  isLate: false,
  lateBySeconds: 0,
};

const known = {
  provider: "bailian",
  canRequest: false,
  requestBlockReason: "已有任务",
  failure: null,
  retryScheduled: false,
  nextRetryAt: null,
  inputCoverage: "FULL",
  usage: {
    reservedRequests: 1,
    reportedRequests: 1,
    unreportedRequests: 0,
    promptTokens: 12993,
    inputTextTokens: 12993,
    cachedInputTokens: 0,
    uncachedInputTokens: 12993,
    completionTokens: 3632,
    outputTextTokens: 3632,
    reasoningTokens: 3230,
    answerTokens: 402,
    totalTokens: 16625,
  },
};
const usageDetailFields = [
  "inputTextTokens",
  "cachedInputTokens",
  "outputTextTokens",
  "reasoningTokens",
  "answerTokens",
  "uncachedInputTokens",
  "unreportedRequests",
] as const;
const unknownUsageDetails = {
  inputTextTokens: null,
  cachedInputTokens: null,
  outputTextTokens: null,
  reasoningTokens: null,
  answerTokens: null,
  uncachedInputTokens: null,
  unreportedRequests: null,
};
test("adapts all public AI fields and retains reported usage", () => {
  expect(
    toSubmissionDetailResponse({
      ...firstSubmissionFacts,
      taskTitle: "已发布任务",
      contentRevision: 0,
      aiFeedbackStatus: "SUCCEEDED",
      aiReview: known,
    }).aiReview,
  ).toEqual(known);
});

test("maps nonzero cached input and all reported breakdown fields independently", () => {
  const usage = {
    reservedRequests: 3,
    reportedRequests: 3,
    unreportedRequests: 0,
    promptTokens: 100,
    inputTextTokens: 91,
    cachedInputTokens: 30,
    uncachedInputTokens: 70,
    completionTokens: 20,
    outputTextTokens: 12,
    reasoningTokens: 5,
    answerTokens: 7,
    totalTokens: 120,
  };
  expect(toAiReview({ ...known, usage })?.usage).toEqual(usage);
});

test("retains reported calculated values without computing them from other fields", () => {
  expect(
    toAiReview({
      ...known,
      usage: {
        answerTokens: 402,
        uncachedInputTokens: 12993,
        unreportedRequests: 2,
      },
    })?.usage,
  ).toEqual({
    reservedRequests: null,
    reportedRequests: null,
    unreportedRequests: 2,
    promptTokens: null,
    inputTextTokens: null,
    cachedInputTokens: null,
    uncachedInputTokens: 12993,
    completionTokens: null,
    outputTextTokens: null,
    reasoningTokens: null,
    answerTokens: 402,
    totalTokens: null,
  });
});

test("preserves explicit zero and isolates invalid or missing usage details", () => {
  for (const field of usageDetailFields) {
    expect(
      toAiReview({ ...known, usage: { ...known.usage, [field]: 0 } })?.usage,
    ).toEqual({ ...known.usage, [field]: 0 });
    for (const value of [
      undefined,
      null,
      "0",
      -1,
      0.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(
        toAiReview({ ...known, usage: { ...known.usage, [field]: value } })
          ?.usage,
      ).toEqual({ ...known.usage, [field]: null });
    }
  }
  for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    expect(displayAiUsage(value)).toBe("未知");
});
test("keeps unknown totals distinct from known zero without fabricating history", () => {
  const review = toAiReview({
    ...known,
    inputCoverage: "UNKNOWN",
    usage: {
      reservedRequests: 2,
      reportedRequests: 1,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    },
  });
  expect(review?.usage).toEqual({
    ...unknownUsageDetails,
    reservedRequests: 2,
    reportedRequests: 1,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
  });
  expect(displayAiUsage(review?.usage.totalTokens)).toBe("未知");
  expect(displayAiUsage(0)).toBe("0");
  expect(
    toAiReview({
      ...known,
      usage: {
        reservedRequests: 0,
        reportedRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
    })?.usage.totalTokens,
  ).toBe(0);
  expect(toAiReview({ ...known, usage: {} })?.usage).toEqual({
    ...unknownUsageDetails,
    reservedRequests: null,
    reportedRequests: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
  });
});
test("accepts only strict boolean eligibility and closes missing summary", () => {
  for (const canRequest of ["true", 1, null, undefined])
    expect(toAiReview({ ...known, canRequest })?.canRequest).toBeNull();
  expect(toAiReview({ ...known, canRequest: true })?.canRequest).toBe(true);
  expect(toAiReview({ ...known, canRequest: false })?.canRequest).toBe(false);
  expect(toSubmissionDetailResponse({ ...firstSubmissionFacts, taskTitle: "已发布任务", contentRevision: 0 }).aiReview).toBeUndefined();
});
test("invalid provider, coverage, date and usage stay unknown", () => {
  expect(
    toAiReview({
      ...known,
      provider: "other",
      inputCoverage: "PARTIAL",
      nextRetryAt: "bad",
      usage: {
        reservedRequests: -1,
        reportedRequests: 0.5,
        promptTokens: NaN,
        completionTokens: "0",
        totalTokens: Infinity,
      },
    }),
  ).toMatchObject({
    provider: null,
    inputCoverage: null,
    nextRetryAt: null,
    usage: {
      reservedRequests: null,
      reportedRequests: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    },
  });
});
test("preserves stub and budget rejection semantics", () => {
  expect(
    toAiReview({ ...known, provider: "stub", inputCoverage: "NOT_SENT" })
      ?.provider,
  ).toBe("stub");
  const failure = {
    code: "INPUT_BUDGET_EXCEEDED",
    message: "作业已保存，完整内容超过 AI 输入限额，本次未生成 AI 反馈。",
  };
  expect(
    toAiReview({ ...known, failure, inputCoverage: "NOT_SENT" })?.failure,
  ).toEqual(failure);
});
test("polls only active processing or a scheduled FAILED retry", () => {
  const scheduled = toAiReview({
    ...known,
    retryScheduled: true,
    nextRetryAt: "2026-10-11T01:00:00.000Z",
  });
  for (const status of ["PENDING", "RUNNING"])
    expect(getAutoRefreshPhase(status, scheduled)).toBe(status);
  expect(getAutoRefreshPhase("FAILED", scheduled)).toBe("FAILED");
  for (const status of [
    "NOT_REQUESTED",
    "SUCCEEDED",
    "DEAD",
    "FUTURE",
    undefined,
  ])
    expect(getAutoRefreshPhase(status, scheduled)).toBeNull();
  expect(getAutoRefreshPhase("FAILED", toAiReview(known))).toBeNull();
  expect(
    getAutoRefreshPhase(
      "FAILED",
      toAiReview({ ...known, retryScheduled: "true" }),
    ),
  ).toBeNull();
  expect(getAutoRefreshPhase("PENDING", undefined)).toBeNull();
});
test("uses actual POST status and never assumes requeue or success", () => {
  const result = toRequestAiFeedbackResponse({
    submissionId: "s",
    jobId: "j",
    status: "DEAD",
    aiFeedbackStatus: "DEAD",
  });
  expect(normalizeAiStatus(result.aiFeedbackStatus)).toBe("DEAD");
  expect(
    normalizeAiStatus(toRequestAiFeedbackResponse({}).status),
  ).toBeUndefined();
  expect(normalizeAiStatus("FUTURE")).toBeUndefined();
  expect(getAiStatusLabel("FAILED")).toBe("本次处理失败");
  expect(getAiStatusHint("FAILED")).toBe(
    "本次处理失败，请进入提交详情查看是否已安排重试。",
  );
});

const requestable = {
  ...known,
  provider: null,
  canRequest: true,
  requestBlockReason: null,
  inputCoverage: "NOT_SENT",
  usage: {
    reservedRequests: 0,
    reportedRequests: 0,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
  },
};
const makeDetail = (status = "NOT_REQUESTED", canRequest: unknown = true) =>
  toSubmissionDetailResponse({
    id: "s",
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    contentRevision: 0,
    aiFeedbackStatus: status,
    aiReview: { ...requestable, canRequest },
  });
const makeOperations = () =>
  new SubmissionAiOperations("s", "NOT_REQUESTED", makeDetail().aiReview, 0);
const postResult = (status: string) =>
  toRequestAiFeedbackResponse({
    submissionId: "s",
    jobId: "j",
    status,
    aiFeedbackStatus: status,
  });

test("plans a saved-version confirmation without starting an AI request", () => {
  const operations = makeOperations();
  expect(operations.planRequest(0, true)).toEqual({
    expectedRevision: 0,
    needsDraftConfirmation: true,
  });
  expect(operations.view.busy).toBeNull();
  expect(operations.planRequest(0, false)).toEqual({
    expectedRevision: 0,
    needsDraftConfirmation: false,
  });

  const confirmed = operations.beginRequest();
  expect(confirmed?.expectedRevision).toBe(0);
  expect(operations.planRequest(0, true)).toBeNull();
});

test("draft confirmation follows the existing AI eligibility and displayed revision", () => {
  const operations = makeOperations();
  expect(operations.planRequest(null, true)).toBeNull();
  expect(operations.planRequest(1, true)).toBeNull();

  const refresh = operations.beginRead(true)!;
  expect(operations.planRequest(0, true)).toBeNull();
  const revised = toSubmissionDetailResponse({
    ...makeDetail().raw,
    contentRevision: 1,
  });
  expect(operations.finishRead(refresh, revised)).toBe(true);
  expect(operations.planRequest(0, true)).toBeNull();
  expect(operations.planRequest(1, true)).toBeNull();
  expect(operations.confirmDisplayedRevision(1)).toBe(true);
  expect(operations.planRequest(1, true)?.expectedRevision).toBe(1);

  const request = operations.beginRequest()!;
  expect(operations.finishRequest(request)).toBe(false);
  expect(operations.planRequest(1, true)).toBeNull();
});

test("orders local reads and POST, and exposes only the real confirmed POST status", () => {
  for (const status of ["PENDING", "SUCCEEDED", "DEAD"]) {
    const operations = makeOperations(),
      request = operations.beginRequest();
    expect(request).not.toBeNull();
    expect(operations.beginRequest()).toBeNull();
    expect(operations.beginRead(true)).toBeNull();
    expect(operations.finishRequest(request!, postResult(status))).toBe(true);
    expect(operations.view.status).toBe(status);
    expect(operations.view.confirmedJob).toBe(true);
    expect(operations.view.canRequest).toBe(false);
    // The old pre-request summary is no longer displayed as current usage.
    expect(operations.view.review).toBeUndefined();
  }
  const operations = makeOperations(),
    read = operations.beginRead(true);
  expect(operations.beginRequest()).toBeNull();
  expect(operations.finishRead(read!, makeDetail())).toBe(true);
  expect(operations.view.canRequest).toBe(true);
});
test("old read results before or after POST completion cannot regress confirmed status", () => {
  for (const returnWhilePostPending of [true, false]) {
    const operations = makeOperations(),
      oldRead = operations.beginRead(false)!;
    expect(operations.finishRead(oldRead, makeDetail())).toBe(true);
    const request = operations.beginRequest()!;
    if (returnWhilePostPending)
      expect(operations.finishRead(oldRead, makeDetail())).toBeNull();
    expect(operations.finishRequest(request, postResult("SUCCEEDED"))).toBe(
      true,
    );
    if (!returnWhilePostPending)
      expect(operations.finishRead(oldRead, makeDetail())).toBeNull();
    expect(operations.view.status).toBe("SUCCEEDED");
    expect(operations.view.canRequest).toBe(false);
    // Even a later contradictory response cannot undo a confirmed Job.
    const freshRead = operations.beginRead(true)!;
    expect(operations.finishRead(freshRead, makeDetail())).toBe(false);
    expect(operations.view.status).toBe("SUCCEEDED");
    expect(operations.beginRequest()).toBeNull();
  }
});
test("an uncertain POST can only be recovered by a subsequent explicit successful read", () => {
  const operations = makeOperations(),
    oldRead = operations.beginRead(false)!;
  operations.finishRead(oldRead, makeDetail());
  const request = operations.beginRequest()!;
  expect(operations.finishRequest(request)).toBe(false);
  expect(operations.finishRead(oldRead, makeDetail())).toBeNull();
  expect(operations.beginRead(false)).toBeNull();
  expect(operations.beginRequest()).toBeNull();
  const failedConfirmation = operations.beginRead(true)!;
  expect(operations.finishRead(failedConfirmation)).toBe(false);
  expect(operations.view.canRequest).toBe(false);
  const confirmation = operations.beginRead(true)!;
  expect(operations.finishRead(confirmation, makeDetail())).toBe(true);
  expect(operations.view.needsConfirmation).toBe(false);
  expect(operations.view.canRequest).toBe(true);
  // No replay: completion leaves no active POST; a user must begin one.
  expect(operations.view.busy).toBeNull();
  expect(operations.beginRequest()).not.toBeNull();
});

test("legacy complete details without new usage fields can confirm an uncertain POST", () => {
  const legacyUsage = {
    reservedRequests: 0,
    reportedRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  for (const field of usageDetailFields)
    expect(legacyUsage).not.toHaveProperty(field);
  const detail = toSubmissionDetailResponse({
    id: "s",
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    contentRevision: 0,
    aiFeedbackStatus: "NOT_REQUESTED",
    aiReview: { ...requestable, usage: legacyUsage },
  });
  expect(detail.aiReview?.usage).toEqual({
    ...legacyUsage,
    ...unknownUsageDetails,
  });
  const operations = makeOperations();
  expect(operations.finishRequest(operations.beginRequest()!)).toBe(false);
  expect(operations.view.needsConfirmation).toBe(true);
  expect(operations.beginRead(false)).toBeNull();
  expect(operations.beginRequest()).toBeNull();
  expect(operations.finishRead(operations.beginRead(true)!, detail)).toBe(true);
  expect(operations.view.needsConfirmation).toBe(false);
  expect(operations.view.review?.usage).toEqual({
    ...legacyUsage,
    ...unknownUsageDetails,
  });
  expect(operations.view.canRequest).toBe(true);
  expect(operations.view.busy).toBeNull();
});
test("failed, incomplete or non-true confirmation cannot unlock an uncertain request", () => {
  for (const detail of [
    undefined,
    toSubmissionDetailResponse({ ...firstSubmissionFacts, id: "s", taskTitle: "已发布任务", contentRevision: 0 }),
    toSubmissionDetailResponse({
      id: "s",
      ...firstSubmissionFacts,
      taskTitle: "已发布任务",
      contentRevision: 0,
      aiFeedbackStatus: "NOT_REQUESTED",
      aiReview: { canRequest: true },
    }),
    toSubmissionDetailResponse({
      id: "other",
      ...firstSubmissionFacts,
      taskTitle: "已发布任务",
      contentRevision: 0,
      aiFeedbackStatus: "NOT_REQUESTED",
      aiReview: requestable,
    }),
    ...[false, "true", 1, null, undefined].map((value) =>
      toSubmissionDetailResponse({
        id: "s",
        ...firstSubmissionFacts,
        taskTitle: "已发布任务",
        contentRevision: 0,
        aiFeedbackStatus: "NOT_REQUESTED",
        aiReview: { ...requestable, canRequest: value },
      }),
    ),
  ]) {
    const operations = makeOperations();
    operations.finishRequest(operations.beginRequest()!);
    const confirmation = operations.beginRead(true)!;
    operations.finishRead(confirmation, detail);
    expect(operations.view.canRequest).toBe(false);
    expect(operations.beginRequest()).toBeNull();
  }
});
test("accepted status, eligibility and polling use the same confirmed detail", () => {
  const operations = makeOperations();
  operations.finishRequest(operations.beginRequest()!, postResult("PENDING"));
  const detail = toSubmissionDetailResponse({
    id: "s",
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    contentRevision: 0,
    aiFeedbackStatus: "FAILED",
    aiReview: {
      ...known,
      retryScheduled: true,
      nextRetryAt: "2026-10-11T01:00:00Z",
    },
  });
  expect(operations.finishRead(operations.beginRead(false)!, detail)).toBe(
    true,
  );
  expect(operations.view.status).toBe("FAILED");
  expect(operations.view.review?.canRequest).toBe(false);
  expect(operations.view.canRequest).toBe(false);
  expect(
    getAutoRefreshPhase(operations.view.status, operations.view.review),
  ).toBe("FAILED");
  expect(
    operations.finishRead(
      operations.beginRead(false)!,
      makeDetail("SUCCEEDED", false),
    ),
  ).toBe(true);
  expect(operations.view.status).toBe("SUCCEEDED");
  expect(
    getAutoRefreshPhase(operations.view.status, operations.view.review),
  ).toBeNull();
});
const incompleteRecovery = toSubmissionDetailResponse({
  id: "s",
  ...firstSubmissionFacts,
  taskTitle: "已发布任务",
  contentRevision: 0,
  aiFeedbackStatus: "NOT_REQUESTED",
  aiReview: { canRequest: true },
});

test("page Retry accepts the completed AI summary after an older local read settles", () => {
  const operations = new SubmissionAiOperations(
    "s",
    "PENDING",
    makeDetail("PENDING", false).aiReview,
    0,
  );
  const oldRead = operations.beginRead(true)!;
  expect(operations.capturePageRecovery()).toBeNull();
  expect(operations.finishRead(oldRead, makeDetail("PENDING", false))).toBe(
    true,
  );
  const checkpoint = operations.capturePageRecovery();
  expect(checkpoint).not.toBeNull();
  const completed = toSubmissionDetailResponse({
    id: "s",
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    contentRevision: 0,
    aiFeedbackStatus: "SUCCEEDED",
    aiReview: { ...known, provider: "stub" },
  });

  expect(operations.acceptPageRecovery(checkpoint, completed)).toBe(true);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { provider: "stub", canRequest: false, usage: known.usage },
    displayedRevision: 0,
    canRequest: false,
    busy: null,
  });
});

test("page recovery cannot replace a later local read or confirmed request", () => {
  const operations = makeOperations();
  const beforeRead = operations.capturePageRecovery();
  const read = operations.beginRead(true)!;
  expect(operations.capturePageRecovery()).toBeNull();
  expect(operations.finishRead(read, makeDetail("SUCCEEDED", false))).toBe(
    true,
  );
  expect(
    operations.acceptPageRecovery(beforeRead, makeDetail("PENDING", false)),
  ).toBeNull();
  expect(
    operations.acceptPageRecovery(beforeRead, incompleteRecovery),
  ).toBeNull();
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { canRequest: false },
    needsConfirmation: false,
  });

  const requesting = makeOperations();
  const beforeRequest = requesting.capturePageRecovery();
  const request = requesting.beginRequest()!;
  expect(requesting.capturePageRecovery()).toBeNull();
  expect(requesting.acceptPageRecovery(beforeRequest, makeDetail())).toBeNull();
  expect(requesting.finishRequest(request, postResult("PENDING"))).toBe(true);
  expect(requesting.acceptPageRecovery(beforeRequest, makeDetail())).toBeNull();
  expect(
    requesting.acceptPageRecovery(requesting.capturePageRecovery(), makeDetail()),
  ).toBe(false);
  expect(requesting.view).toMatchObject({
    status: "PENDING",
    confirmedJob: true,
    canRequest: false,
  });
});

test("each failed page refresh settles before retry accepts the next complete result", () => {
  const operations = new SubmissionAiOperations(
    "s",
    "PENDING",
    makeDetail("PENDING", false).aiReview,
    0,
  );
  let order = 0;
  const refresh = () => {
    const issued = ++order;
    operations.beginPageRecovery(() => issued === order);
  };

  refresh();
  expect(operations.finishPageRecovery(null)).toBeNull();
  refresh();
  expect(operations.finishPageRecovery(null)).toBeNull();
  refresh();
  expect(operations.finishPageRecovery(makeDetail("SUCCEEDED", false))).toBe(true);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { canRequest: false },
    canRequest: false,
  });
  expect(operations.finishPageRecovery(makeDetail("PENDING", false))).toBeNull();
  expect(operations.view.status).toBe("SUCCEEDED");
});

test("a page refresh issued before a later accepted local read cannot replace it", () => {
  const operations = makeOperations();
  operations.beginPageRecovery(() => true);
  const newerRead = operations.beginRead(true)!;
  expect(operations.finishRead(newerRead, makeDetail("SUCCEEDED", false))).toBe(true);

  expect(operations.finishPageRecovery(makeDetail("PENDING", false))).toBeNull();
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { canRequest: false },
    needsConfirmation: false,
  });
});

test("latest incomplete page recovery closes old eligibility pending explicit detail read", () => {
  const operations = makeOperations();
  expect(operations.view.canRequest).toBe(true);
  const checkpoint = operations.capturePageRecovery();
  expect(operations.acceptPageRecovery(checkpoint, incompleteRecovery)).toBe(
    false,
  );
  expect(operations.view).toMatchObject({
    status: "NOT_REQUESTED",
    review: undefined,
    canRequest: false,
    needsConfirmation: true,
  });
  expect(operations.beginRequest()).toBeNull();
  expect(operations.beginRead(false)).toBeNull();

  expect(operations.finishRead(operations.beginRead(true)!, makeDetail())).toBe(
    true,
  );
  expect(operations.view.canRequest).toBe(true);
});

test("page recovery does not confirm a newly displayed work revision for AI requests", () => {
  const operations = makeOperations();
  const checkpoint = operations.capturePageRecovery();
  const newer = toSubmissionDetailResponse({
    ...makeDetail().raw,
    contentRevision: 1,
  });
  expect(operations.acceptPageRecovery(checkpoint, newer)).toBe(true);
  expect(operations.view).toMatchObject({
    contentRevision: 1,
    displayedRevision: 0,
    canRequest: false,
  });
  expect(operations.beginRequest()).toBeNull();
  expect(operations.confirmDisplayedRevision(1)).toBe(true);
  expect(operations.beginRequest()?.expectedRevision).toBe(1);
});

test("a current page retry can show the paired summary without clearing an unknown AI request", () => {
  const operations = makeOperations();
  const beforeRequest = operations.capturePageRecovery();
  expect(operations.finishRequest(operations.beginRequest()!)).toBe(false);
  expect(operations.acceptPageRecovery(beforeRequest, makeDetail())).toBeNull();
  expect(operations.acceptPageRecovery(null, makeDetail())).toBeNull();
  const afterRequest = operations.capturePageRecovery();
  expect(operations.acceptPageRecovery(afterRequest, makeDetail("SUCCEEDED", false))).toBe(true);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    needsConfirmation: true,
    canRequest: false,
  });
  expect(operations.beginRequest()).toBeNull();
  expect(operations.finishRead(operations.beginRead(true)!, makeDetail("SUCCEEDED", false))).toBe(
    true,
  );
  expect(operations.view.needsConfirmation).toBe(false);
  expect(operations.view.canRequest).toBe(false);
});

test("an older content revision cannot replace a later accepted paired summary", () => {
  const operations = makeOperations();
  const newer = toSubmissionDetailResponse({
    ...makeDetail("SUCCEEDED", false).raw,
    contentRevision: 1,
  });
  expect(operations.finishRead(operations.beginRead(true)!, newer)).toBe(true);
  expect(operations.acceptPageRecovery(operations.capturePageRecovery(), makeDetail())).toBe(false);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    contentRevision: 1,
    needsConfirmation: true,
    canRequest: false,
  });
});

test("a same-version teacher check started before a newer local read or request is stale", () => {
  const operations = makeOperations();
  const beforeRead = operations.capturePageRecovery();
  expect(operations.isPageReadCurrent(beforeRead)).toBe(true);
  const read = operations.beginRead(true)!;
  expect(operations.isPageReadCurrent(beforeRead)).toBe(false);
  expect(operations.finishRead(read, makeDetail())).toBe(true);
  expect(operations.isPageReadCurrent(beforeRead)).toBe(false);

  const beforeRequest = operations.capturePageRecovery();
  const request = operations.beginRequest()!;
  expect(operations.finishRequest(request)).toBe(false);
  expect(operations.isPageReadCurrent(beforeRequest)).toBe(false);
  expect(operations.view.needsConfirmation).toBe(true);
});

test("invalidated or other-submission operations cannot update a new submission", () => {
  const old = makeOperations(),
    request = old.beginRequest()!;
  old.cancelPending();
  expect(old.finishRequest(request, postResult("DEAD"))).toBeNull();
  const current = new SubmissionAiOperations(
    "other",
    "NOT_REQUESTED",
    makeDetail().aiReview,
    0,
  );
  const newRequest = current.beginRequest()!;
  expect(current.finishRequest(request, postResult("DEAD"))).toBeNull();
  expect(current.view.status).toBe("NOT_REQUESTED");
  expect(current.view.busy).toBe("request");
  expect(
    current.finishRequest(
      newRequest,
      toRequestAiFeedbackResponse({
        submissionId: "other",
        jobId: "other-job",
        status: "PENDING",
        aiFeedbackStatus: "PENDING",
      }),
    ),
  ).toBe(true);
  expect(current.view.status).toBe("PENDING");
  const staleRead = current.beginRead(true)!;
  current.cancelPending();
  expect(current.finishRead(staleRead, makeDetail("DEAD", false))).toBeNull();
  expect(current.view.status).toBe("PENDING");
});
test("incomplete successful POST response stays locked pending explicit confirmation", () => {
  const operations = makeOperations();
  expect(
    operations.finishRequest(
      operations.beginRequest()!,
      toRequestAiFeedbackResponse({ status: "PENDING" }),
    ),
  ).toBe(false);
  expect(operations.view.status).toBe("NOT_REQUESTED");
  expect(operations.view.needsConfirmation).toBe(true);
  expect(operations.beginRequest()).toBeNull();
});

test("AI requests require the displayed work revision and polling cannot silently upgrade it", () => {
  const suspended = new SubmissionAiOperations(
    "s",
    "NOT_REQUESTED",
    makeDetail().aiReview,
  );
  expect(suspended.beginRequest()).toBeNull();
  const operations = makeOperations();
  const newer = toSubmissionDetailResponse({
    id: "s",
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    contentRevision: 1,
    aiFeedbackStatus: "NOT_REQUESTED",
    aiReview: requestable,
  });
  expect(operations.finishRead(operations.beginRead(false)!, newer)).toBe(true);
  expect(operations.view.contentRevision).toBe(1);
  expect(operations.view.displayedRevision).toBe(0);
  expect(operations.beginRequest()).toBeNull();
  expect(operations.confirmDisplayedRevision(0)).toBe(false);
  expect(operations.confirmDisplayedRevision(1)).toBe(true);
  const request = operations.beginRequest()!;
  expect(request.expectedRevision).toBe(1);
  expect(operations.confirmDisplayedRevision(2)).toBe(false);
});

test("uncertain AI writes require an explicit read and still require viewing a changed revision", () => {
  const operations = makeOperations();
  const request = operations.beginRequest()!;
  expect(request.expectedRevision).toBe(0);
  operations.finishRequest(request);
  expect(operations.beginRequest()).toBeNull();
  const newer = toSubmissionDetailResponse({
    id: "s",
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    contentRevision: 2,
    aiFeedbackStatus: "NOT_REQUESTED",
    aiReview: requestable,
  });
  expect(operations.finishRead(operations.beginRead(true)!, newer)).toBe(true);
  expect(operations.beginRequest()).toBeNull();
  expect(operations.view.busy).toBeNull();
  expect(operations.confirmDisplayedRevision(2)).toBe(true);
  expect(operations.beginRequest()?.expectedRevision).toBe(2);
});

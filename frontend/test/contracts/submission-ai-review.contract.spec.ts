import {
  getAiRequestError,
  requestSubmissionAiFeedback,
  SubmissionAiOperations,
} from "../../lib/learning-tasks/submission-ai-operations";
import { test, expect } from "@playwright/test";
import {
  BrowserFetchJsonError,
  createPageFetch,
  createPageWriteBoundary,
  isPageAccountMismatch,
} from "../../lib/api/browser-client";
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
import { readSubmissionForViewer } from "../../lib/learning-tasks/read-submission-with-feedback";
import { getAiStatusHint, getAiStatusLabel } from "../../lib/ui/status";
const submissionId = "100000000000000000000001";
const firstSubmissionFacts = {
  id: submissionId,
  studentId: "100000000000000000000002",
  taskId: "100000000000000000000005",
  version: 5,
  classroomTaskVersion: 7,
  lastEditedAt: null,
  lastEditIsLate: null,
  reviewStartedAt: null,
  editing: { canEdit: true, reason: null, message: null },
  attemptNo: 1,
  classroomTaskId: "100000000000000000000004",
  language: "javascript",
  content: { language: "javascript", codeText: "const probe = 1;", submissionNote: "" },
  submittedAt: "2026-10-28T00:00:00.000Z",
  isLate: false,
  lateBySeconds: 0,
};
const reviewedFacts = {
  version: 6,
  reviewStartedAt: "2026-10-28T01:00:00.000Z",
  editing: { canEdit: false, reason: "REVIEW_STARTED", message: "本次提交已进入评阅，不能修改作品。" },
};
const revisedFacts = {
  version: 6,
  contentRevision: 1,
  lastEditedAt: "2026-10-28T00:30:00.000Z",
  lastEditIsLate: false,
  content: { ...firstSubmissionFacts.content, codeText: "const probe = 2;" },
};

const known = {
  provider: "bailian",
  canRequest: false,
  requestBlockReason: "该提交已有 AI 评阅任务，不能重复创建。",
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
const unknownUsage = {
  reservedRequests: null,
  reportedRequests: null,
  unreportedRequests: null,
  promptTokens: null,
  inputTextTokens: null,
  cachedInputTokens: null,
  uncachedInputTokens: null,
  completionTokens: null,
  outputTextTokens: null,
  reasoningTokens: null,
  answerTokens: null,
  totalTokens: null,
};
const zeroUsage = {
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
};
const requestable = {
  ...known,
  provider: null,
  canRequest: true,
  requestBlockReason: null,
  inputCoverage: "NOT_SENT",
  usage: zeroUsage,
};
const queuedReview = {
  ...requestable,
  canRequest: false,
  requestBlockReason: known.requestBlockReason,
};
const budgetFailure = {
  code: "INPUT_BUDGET_EXCEEDED",
  message: "作业已保存，完整内容超过 AI 输入限额，本次未生成 AI 反馈。",
};
const budgetRejectedReview = { ...queuedReview, provider: "bailian", failure: budgetFailure };
const retryingReview = {
  ...queuedReview,
  provider: "bailian",
  failure: {
    code: "RATE_LIMITED",
    message: "AI 服务请求过于频繁，请稍后查看处理状态。",
  },
  retryScheduled: true,
  nextRetryAt: "2026-10-28T01:00:00.000Z",
};
test("adapts all public AI fields and retains reported usage", () => {
  expect(
    toSubmissionDetailResponse({
      ...firstSubmissionFacts,
      ...reviewedFacts,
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
  const usage = {
    reservedRequests: 2,
    reportedRequests: 2,
    unreportedRequests: 0,
    promptTokens: 20,
    inputTextTokens: null,
    cachedInputTokens: 5,
    uncachedInputTokens: 15,
    completionTokens: 20,
    outputTextTokens: 10,
    reasoningTokens: 4,
    // One request had 2 output text tokens and 3 reasoning tokens.
    answerTokens: null,
    totalTokens: 40,
  };
  expect(
    toAiReview({ ...known, usage })?.usage,
  ).toEqual(usage);
});

test("rejects any missing or invalid public usage field", () => {
  for (const field of Object.keys(known.usage) as (keyof typeof known.usage)[]) {
    const partialUsage: Partial<typeof known.usage> = { ...known.usage };
    delete partialUsage[field];
    expect(toAiReview({ ...known, usage: partialUsage })).toBeUndefined();

    for (const value of [
      undefined,
      "0",
      false,
      [],
      {},
      -1,
      0.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(
        toAiReview({ ...known, usage: { ...known.usage, [field]: value } }),
      ).toBeUndefined();
    }
  }
  for (const usage of [undefined, null, {}, []]) {
    expect(toAiReview({ ...known, usage })).toBeUndefined();
  }
});

test("retains a complete historical unknown summary, real zeros and partial unknowns", () => {
  const historicalReview = toAiReview({
    ...known,
    provider: null,
    inputCoverage: "UNKNOWN",
    usage: unknownUsage,
  });
  expect(historicalReview?.usage).toEqual(unknownUsage);
  expect(displayAiUsage(historicalReview?.usage.totalTokens)).toBe("未知");

  expect(toAiReview(requestable)?.usage).toEqual(zeroUsage);
  expect(displayAiUsage(0)).toBe("0");

  const partiallyKnown = {
    ...known.usage,
    inputTextTokens: null,
    reasoningTokens: null,
    answerTokens: null,
  };
  expect(
    toAiReview({ ...known, usage: partiallyKnown })?.usage,
  ).toEqual(partiallyKnown);

  const unreported = { ...unknownUsage, reservedRequests: 3, reportedRequests: 1, unreportedRequests: 2 };
  expect(toAiReview({ ...known, usage: unreported })?.usage).toEqual(unreported);
});
test("accepts only strict boolean eligibility and closes missing summary", () => {
  for (const canRequest of ["true", 1, null, undefined])
    expect(toAiReview({ ...known, canRequest })).toBeUndefined();
  expect(toAiReview(requestable)?.canRequest).toBe(true);
  expect(toAiReview({ ...known, canRequest: false })?.canRequest).toBe(false);
  expect(toSubmissionDetailResponse({ ...firstSubmissionFacts, taskTitle: "已发布任务", contentRevision: 0 }).aiReview).toBeUndefined();
});
test("rejects malformed raw metadata instead of presenting a null summary value", () => {
  const badMetadata = [
    { nextRetryAt: "bad" },
    { nextRetryAt: "2026-10-11" },
    { nextRetryAt: undefined },
    { requestBlockReason: 42 },
    { requestBlockReason: " " },
    { requestBlockReason: undefined },
    { failure: {} },
    { failure: [] },
    { failure: undefined },
    { failure: { code: "UPSTREAM_UNAVAILABLE", message: " " } },
  ];
  for (const metadata of badMetadata) {
    expect(toAiReview({ ...known, ...metadata })).toBeUndefined();
  }
});
test("preserves stub and budget rejection semantics", () => {
  expect(
    toAiReview({ ...queuedReview, provider: "stub" })?.provider,
  ).toBe("stub");
  expect(
    toAiReview(budgetRejectedReview)?.failure,
  ).toEqual(budgetFailure);
});
test("polls only active processing or a scheduled FAILED retry", () => {
  const scheduled = toAiReview(retryingReview);
  for (const status of ["PENDING", "RUNNING"])
    expect(getAutoRefreshPhase(status, toAiReview(queuedReview))).toBe(status);
  expect(getAutoRefreshPhase("FAILED", scheduled)).toBe("FAILED");
  // An inapplicable retry flag must not override the status gate.
  for (const status of [
    "NOT_REQUESTED",
    "SUCCEEDED",
    "DEAD",
    "FUTURE",
    undefined,
  ])
    expect(getAutoRefreshPhase(status, scheduled)).toBeNull();
  expect(getAutoRefreshPhase("FAILED", toAiReview({
    ...retryingReview, retryScheduled: false, nextRetryAt: null,
  }))).toBeNull();
  expect(
    getAutoRefreshPhase(
      "FAILED",
      toAiReview({ ...retryingReview, retryScheduled: "true" }),
    ),
  ).toBeNull();
  expect(getAutoRefreshPhase("PENDING", undefined)).toBeNull();
});
const otherSubmissionId = "100000000000000000000003";
const validRequestReceipt = {
  submissionId,
  jobId: "a00000000000000000000002",
  status: "PENDING",
  aiFeedbackStatus: "PENDING",
};

test("uses actual POST status and never assumes requeue or success", () => {
  const result = toRequestAiFeedbackResponse({
    ...validRequestReceipt,
    status: "DEAD",
    aiFeedbackStatus: "DEAD",
  });
  expect(result?.status).toBe("DEAD");
  expect(toRequestAiFeedbackResponse({})).toBeUndefined();
  expect(normalizeAiStatus("FUTURE")).toBeUndefined();
  expect(getAiStatusLabel("FAILED")).toBe("本次处理失败");
  expect(getAiStatusHint("FAILED")).toBe(
    "本次处理失败，请进入提交详情查看是否已安排重试。",
  );
});

const reviewByStatus = {
  NOT_REQUESTED: requestable,
  PENDING: queuedReview,
  SUCCEEDED: known,
  DEAD: budgetRejectedReview,
};
const makeDetail = (
  status: keyof typeof reviewByStatus = "NOT_REQUESTED",
  aiReview = reviewByStatus[status],
  id = submissionId,
) =>
  toSubmissionDetailResponse({
    ...firstSubmissionFacts,
    ...(status === "NOT_REQUESTED" ? {} : reviewedFacts),
    id,
    taskTitle: "已发布任务",
    contentRevision: 0,
    aiFeedbackStatus: status,
    aiReview,
  });
const makeOperations = () => {
  const original = makeDetail();
  return new SubmissionAiOperations(submissionId, "NOT_REQUESTED", original.aiReview, 0, original);
};
const postResult = (status: string) =>
  toRequestAiFeedbackResponse({
    ...validRequestReceipt,
    status,
    aiFeedbackStatus: status,
  });

const pageAccount = {
  expectedUserId: firstSubmissionFacts.studentId,
  capture: () => () => true,
  capturePage: () => () => true,
  canWrite: () => true,
  onMismatch: () => { throw new Error("Unexpected account change"); },
  onUnconfirmedSuccess: () => { throw new Error("Unexpected account suspension"); },
};
const noRecovery = () => { throw new Error("Unexpected recovery"); };

test("the product AI request sends only the confirmed revision and accepts the exact HTTP 200 Job receipt", async () => {
  const originalFetch = globalThis.fetch;
  const client = createPageFetch(pageAccount);
  const send = (revision: number) =>
    requestSubmissionAiFeedback(client, submissionId, revision, AbortSignal.timeout(5000), noRecovery);
  const calls: unknown[] = [];
  let response: Response;
  globalThis.fetch = async (path, init) => {
    if (path === "/api/proxy/users/me") {
      return Response.json({ id: firstSubmissionFacts.studentId, roles: ["student"] });
    }
    calls.push({
      path, method: init?.method, body: init?.body,
      userId: new Headers(init?.headers).get("x-expected-user-id"),
    });
    return response;
  };
  try {
    for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(send(invalid)).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
    const saved = toSubmissionDetailResponse({ ...makeDetail().raw, ...revisedFacts });
    const operations = makeOperations();
    expect(saved).toMatchObject({ version: 6, classroomTaskVersion: 7, contentRevision: 1 });
    expect(operations.acceptEditorDetail(saved)).toBe(true);
    expect(operations.planRequest(saved.contentRevision, false)).toBeNull();
    expect(operations.confirmDisplayedRevision(saved.contentRevision)).toBe(true);
    const plan = operations.planRequest(saved.contentRevision, false)!;
    expect(plan.expectedRevision).toBe(1);
    for (const [revision, status] of [
      [0, "PENDING"], [plan.expectedRevision, "RUNNING"], [3, "SUCCEEDED"], [4, "FAILED"], [Number.MAX_SAFE_INTEGER, "DEAD"],
    ] as const) {
      const receipt = { submissionId, jobId: validRequestReceipt.jobId, status };
      response = Response.json(receipt);
      await expect(send(revision)).resolves.toStrictEqual(receipt);
      expect(calls.splice(0)).toStrictEqual([{
        path: `/api/proxy/learning-tasks/submissions/${submissionId}/ai-feedback/request`,
        method: "POST", body: JSON.stringify({ expectedRevision: revision }), userId: firstSubmissionFacts.studentId,
      }]);
    }
    response = Response.json(validRequestReceipt, { status: 201 });
    await expect(send(0)).rejects.toThrow("Unexpected response status");
    response = Response.json({ ...validRequestReceipt, submissionId: otherSubmissionId });
    await expect(send(0)).resolves.toBeUndefined();
    response = Response.json({ ...validRequestReceipt, status: undefined });
    await expect(send(0)).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("only the exact root AI revision conflict code at HTTP 409 reports changed work", () => {
  const code = "SUBMISSION_REVISION_CONFLICT";
  const message = "作品内容已变化，请查看最新提交并核对草稿后明确继续。";
  expect(getAiRequestError(new BrowserFetchJsonError(409, { code }))).toContain("作品内容已变化");
  const mismatch = new BrowserFetchJsonError(409, { code: "PAGE_ACCOUNT_MISMATCH" });
  expect(isPageAccountMismatch(mismatch)).toBe(true);
  for (const data of [
    { message }, { data: { code } }, { code: code + " " }, { code: "RECORD_VERSION_CONFLICT", message }, null,
  ]) {
    const error = new BrowserFetchJsonError(409, data);
    expect(isPageAccountMismatch(error)).toBe(false);
    expect(getAiRequestError(error)).not.toContain("作品内容已变化");
  }
  expect(getAiRequestError(new BrowserFetchJsonError(403, { code }))).toContain("权限");
  expect(getAiRequestError(new BrowserFetchJsonError(404, { code }))).toContain("不存在");
  for (const error of [new BrowserFetchJsonError(503, { code }), new TypeError("network failure")]) {
    expect(getAiRequestError(error)).toContain("尚未确认");
  }
});

for (const [shape, changes] of Object.entries({
  "missing status": { status: undefined },
  "surrounded status": { status: " PENDING " },
  "lowercase status": { status: "pending" },
  "unknown Job status": { status: "FUTURE" },
  "no Job status": { status: "NOT_REQUESTED" },
  "missing Job ID": { jobId: undefined },
  "malformed Job ID": { jobId: "job-id" },
  "surrounded Job ID": { jobId: " a00000000000000000000002 " },
  "missing target": { submissionId: undefined },
  "wrong target": { submissionId: otherSubmissionId },
  "surrounded target": { submissionId: ` ${submissionId} ` },
})) {
  test(`manual AI receipt fails closed with ${shape}`, () => {
    const operations = makeOperations();
    const request = operations.beginRequest()!;
    const receipt = toRequestAiFeedbackResponse({ ...validRequestReceipt, ...changes });
    if (shape === "wrong target") expect(receipt?.submissionId).toBe(otherSubmissionId);
    expect(operations.finishRequest(request, receipt)).toBe(false);
    expect(operations.view).toMatchObject({
      status: "NOT_REQUESTED",
      needsConfirmation: true,
      confirmedJob: false,
      canRequest: false,
    });
    expect(operations.beginRequest()).toBeNull();
    expect(operations.beginRead(false)).toBeNull();
  });
}

test("an uncertain AI request still requires an explicit confirmation", () => {
  const operations = makeOperations();
  expect(operations.finishRequest(operations.beginRequest()!)).toBe(false);
  expect(operations.view).toMatchObject({
    status: "NOT_REQUESTED",
    review: { usage: zeroUsage },
    needsConfirmation: true,
    canRequest: false,
    busy: null,
  });
  expect(operations.beginRead(false)).toBeNull();
  expect(operations.beginRequest()).toBeNull();

  operations.beginPageRecovery(() => true);
  expect(operations.finishPageRecovery(makeDetail())).toBe(true);
  expect(operations.view).toMatchObject({
    needsConfirmation: true,
    canRequest: false,
  });

  const confirmation = operations.beginRead(true)!;
  expect(operations.finishRead(confirmation, makeDetail())).toBe(true);
  expect(operations.view).toMatchObject({
    needsConfirmation: false,
    canRequest: true,
    busy: null,
  });
});

for (const mode of ["probe unavailable", "layout paused"] as const) {
  test(`AI recovery requires a dispatched write, an explicit read and renewed permission (${mode})`, async () => {
    const viewer = mode === "layout paused"
      ? { id: "100000000000000000000006", role: "TEACHER" } as const
      : { id: firstSubmissionFacts.studentId, role: "STUDENT" } as const;
    const originalFetch = globalThis.fetch;
    let layoutReady = false;
    let probeAvailable = mode === "layout paused";
    const scope = createPageWriteBoundary(() => undefined)({
      ...pageAccount, expectedUserId: viewer.id, canWrite: () => layoutReady,
    }, pageAccount.capturePage);
    const client = createPageFetch(scope);
    const callbacks: (() => boolean)[] = [];
    const send = () => requestSubmissionAiFeedback(
      client, submissionId, 0, AbortSignal.timeout(5000), (resume) => callbacks.push(resume),
    );
    const calls: string[] = [];
    const pending = Promise.withResolvers<Response>();
    const path = `/api/proxy/learning-tasks/submissions/${submissionId}`;
    globalThis.fetch = async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/proxy/users/me") {
        return probeAvailable
          ? Response.json({ id: viewer.id, roles: [viewer.role.toLowerCase()] })
          : new Response(null, { status: 503 });
      }
      if (url === `${path}/with-feedback`) return Response.json({ detail: makeDetail("PENDING").raw, feedback: [] });
      if (url === `${path}/ai-feedback/request`) return pending.promise;
      throw new Error(`Unexpected request to ${url}`);
    };
    try {
      await expect(send()).rejects.toThrow("无法确认此页面的账号");
      expect(calls).toEqual([]);
      expect(callbacks).toHaveLength(0);
      layoutReady = true;
      const operations = makeOperations();
      const request = operations.beginRequest()!;
      const result = send();
      layoutReady = mode !== "layout paused";
      pending.resolve(Response.json(validRequestReceipt));
      await expect(result).rejects.toThrow("暂时无法确认当前账号");
      expect(calls).toEqual([`POST ${path}/ai-feedback/request`, "GET /api/proxy/users/me"]);
      expect(callbacks).toHaveLength(1);
      const [resume] = callbacks;
      expect(operations.finishRequest(request)).toBe(false);
      expect(scope.canWrite()).toBe(false);
      expect(operations.beginRead(false)).toBeNull();
      expect(operations.finishRead(operations.beginRead(true)!, undefined, resume)).toBe(false);
      expect(scope.hasPendingWrite?.()).toBe(true);

      probeAvailable = true;
      const check = async () => {
        const read = operations.beginRead(true)!;
        const work = await readSubmissionForViewer(submissionId, viewer, client);
        return operations.finishRead(read, work.detail, resume);
      };
      if (!layoutReady) {
        await expect(check()).resolves.toBe(true);
        expect(operations.view).toMatchObject({ status: "PENDING", needsConfirmation: true, canRequest: false });
        expect(scope.canWrite()).toBe(false);
        layoutReady = true;
      }
      operations.beginPageRecovery();
      expect(operations.finishPageRecovery(makeDetail("PENDING"))).toBe(true);
      expect(operations.view.needsConfirmation).toBe(true);
      expect(scope.canWrite()).toBe(false);
      await expect(check()).resolves.toBe(true);
      expect(operations.view).toMatchObject({ status: "PENDING", needsConfirmation: false, canRequest: false });
      expect(scope.canWrite()).toBe(true);
      expect(resume()).toBe(false);
      expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("an eligible read cannot unlock an unresolved AI write or invoke a stale recovery", () => {
  const operations = makeOperations();
  operations.finishRequest(operations.beginRequest()!);
  const canceled = operations.beginRead(true)!;
  operations.cancelPending();
  const current = operations.beginRead(true)!;
  expect(operations.finishRead(canceled, makeDetail(), noRecovery)).toBeNull();
  expect(operations.finishRead(current, makeDetail(), () => false)).toBe(true);
  expect(operations.view).toMatchObject({ needsConfirmation: true, canRequest: false });
  expect(operations.beginRequest()).toBeNull();
  expect(operations.beginRead(false)).toBeNull();
  expect(operations.finishRead(operations.beginRead(true)!, makeDetail(), () => true)).toBe(true);
  expect(operations.view).toMatchObject({ needsConfirmation: false, canRequest: true, busy: null });
});

test("a current poll publishes the completed AI summary", () => {
  const current = makeDetail("PENDING");
  const operations = new SubmissionAiOperations(submissionId, "PENDING", current.aiReview, 0);
  const completed = makeDetail("SUCCEEDED");
  expect(operations.finishRead(operations.beginRead(false)!, completed)).toBe(true);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { usage: known.usage },
    needsConfirmation: false,
    canRequest: false,
  });
});

test("canceled reads and stale page recoveries cannot change the current AI state", () => {
  const operations = makeOperations();
  const completed = makeDetail("SUCCEEDED");
  const canceledRead = operations.beginRead(true)!;
  operations.cancelPending();
  const before = operations.view;
  expect(operations.finishRead(canceledRead, completed)).toBeNull();
  expect(operations.view).toEqual(before);

  operations.beginPageRecovery(() => false);
  expect(operations.finishPageRecovery(completed)).toBeNull();
  expect(operations.view).toEqual(before);

  operations.beginPageRecovery(() => true);
  const newer = operations.beginRead(true)!;
  expect(operations.finishRead(newer, makeDetail())).toBe(true);
  expect(operations.finishPageRecovery(completed)).toBeNull();
  expect(operations.view).toEqual(before);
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
  const withoutRevision = new SubmissionAiOperations(submissionId, "NOT_REQUESTED", makeDetail().aiReview);
  expect(withoutRevision.view.canRequest).toBe(false);
  expect(withoutRevision.planRequest(undefined, true)).toBeNull();

  const operations = makeOperations();
  expect(operations.planRequest(1, true)).toBeNull();

  const refresh = operations.beginRead(true)!;
  expect(operations.planRequest(0, true)).toBeNull();
  const revised = toSubmissionDetailResponse({
    ...makeDetail().raw,
    ...revisedFacts,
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
  for (const status of ["PENDING", "RUNNING", "FAILED", "SUCCEEDED", "DEAD"]) {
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
test("old read results before or after POST completion cannot regress confirmed status", async () => {
  for (const returnWhilePostPending of [true, false]) {
    const operations = makeOperations(),
      oldRead = operations.beginRead(true)!;
    const held = Promise.withResolvers<ReturnType<typeof makeDetail>>();
    const delivery = held.promise.then((detail) => operations.finishRead(oldRead, detail));
    operations.cancelPending();
    const request = operations.beginRequest()!;
    if (returnWhilePostPending) {
      held.resolve(makeDetail());
      expect(await delivery).toBeNull();
    }
    expect(operations.finishRequest(request, postResult("SUCCEEDED"))).toBe(
      true,
    );
    if (!returnWhilePostPending) {
      held.resolve(makeDetail());
      expect(await delivery).toBeNull();
    }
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
    oldRead = operations.beginRead(true)!;
  operations.cancelPending();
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

test("one uncertain POST stays locked through malformed detail reads until a formal explicit refresh", async () => {
  const legacyUsage = {
    reservedRequests: 0,
    reportedRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  const viewer = { id: "100000000000000000000002", role: "STUDENT" } as const;
  const path = `learning-tasks/submissions/${submissionId}`;
  const detail = {
    ...firstSubmissionFacts,
    ...reviewedFacts,
    taskTitle: "已发布任务",
    contentRevision: 0,
    content: { codeText: "let score = 1;", language: "javascript", submissionNote: "" },
    aiFeedbackStatus: "SUCCEEDED",
  };
  const badSummaries = [
    { ...known, usage: legacyUsage },
    { ...known, failure: {} },
    { ...known, nextRetryAt: "invalid timestamp" },
    { ...known, requestBlockReason: { text: "已有任务" } },
  ];
  let summary: unknown;
  const sent: Array<{ path: string; method: string }> = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const target = String(url);
    const method = options?.method ?? "GET";
    sent.push({ path: target, method });
    if (target === `/api/proxy/${path}/ai-feedback/request` && method === "POST") {
      expect(options?.body).toBe(JSON.stringify({ expectedRevision: 0 }));
      return Response.json({}, { status: 503 });
    }
    if (target === `/api/proxy/${path}/with-feedback` && method === "GET") {
      return Response.json({ detail: { ...detail, aiReview: summary }, feedback: [] });
    }
    if (target === "/api/proxy/users/me" && method === "GET") {
      return Response.json({ id: viewer.id, roles: ["student"] });
    }
    throw new Error(`Unexpected request ${method} ${target}`);
  };
  const readJson = createPageFetch(pageAccount);
  const operations = new SubmissionAiOperations(submissionId, "NOT_REQUESTED", toAiReview(requestable), 0);
  try {
    const request = operations.beginRequest()!;
    await expect(requestSubmissionAiFeedback(
      readJson, submissionId, request.expectedRevision!, AbortSignal.timeout(5000), noRecovery,
    )).rejects.toMatchObject({ status: 503 });
    expect(operations.finishRequest(request)).toBe(false);

    for (const malformed of badSummaries) {
      summary = malformed;
      const refresh = operations.beginRead(true)!;
      await expect(readSubmissionForViewer(submissionId, viewer, readJson))
        .rejects.toThrow("Submission and feedback are inconsistent");
      expect(operations.finishRead(refresh)).toBe(false);
      expect(operations.view).toMatchObject({ needsConfirmation: true, canRequest: false });
      expect(operations.beginRead(false)).toBeNull();
      expect(operations.beginRequest()).toBeNull();
    }

    summary = known;
    const beforeRefresh = sent.length;
    const refresh = operations.beginRead(true)!;
    const refreshed = await readSubmissionForViewer(submissionId, viewer, readJson);
    expect(sent.slice(beforeRefresh)).toEqual([
      { path: `/api/proxy/${path}/with-feedback`, method: "GET" },
      { path: "/api/proxy/users/me", method: "GET" },
    ]);
    expect(operations.finishRead(refresh, refreshed.detail)).toBe(true);
    expect(operations.view).toMatchObject({
      status: "SUCCEEDED",
      needsConfirmation: false,
      canRequest: false,
      busy: null,
      review: { usage: known.usage, failure: null, nextRetryAt: null },
    });
    expect(sent.filter(({ method }) => method === "POST")).toEqual([
      { path: `/api/proxy/${path}/ai-feedback/request`, method: "POST" },
    ]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
test("failed or ineligible confirmation cannot unlock an uncertain request", () => {
  for (const detail of [
    undefined,
    makeDetail("NOT_REQUESTED", {
      ...requestable,
      canRequest: false,
      requestBlockReason: "班级已归档，不能请求 AI 反馈。",
    }),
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
    ...firstSubmissionFacts,
    ...reviewedFacts,
    taskTitle: "已发布任务",
    contentRevision: 0,
    aiFeedbackStatus: "FAILED",
    aiReview: retryingReview,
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
      makeDetail("SUCCEEDED"),
    ),
  ).toBe(true);
  expect(operations.view.status).toBe("SUCCEEDED");
  expect(
    getAutoRefreshPhase(operations.view.status, operations.view.review),
  ).toBeNull();
});
test("page Retry accepts the completed AI summary after an older local read settles", () => {
  const operations = new SubmissionAiOperations(
    submissionId,
    "PENDING",
    makeDetail("PENDING").aiReview,
    0,
  );
  const oldRead = operations.beginRead(true)!;
  expect(operations.capturePageRecovery()).toBeNull();
  expect(operations.finishRead(oldRead, makeDetail("PENDING"))).toBe(
    true,
  );
  const checkpoint = operations.capturePageRecovery();
  expect(checkpoint).not.toBeNull();
  const completed = makeDetail("SUCCEEDED", { ...queuedReview, provider: "stub" });

  expect(operations.acceptPageRecovery(checkpoint, completed)).toBe(true);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { provider: "stub", canRequest: false, inputCoverage: "NOT_SENT", usage: zeroUsage },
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
  expect(operations.finishRead(read, makeDetail("SUCCEEDED"))).toBe(
    true,
  );
  expect(
    operations.acceptPageRecovery(beforeRead, makeDetail("PENDING")),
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
    submissionId,
    "PENDING",
    makeDetail("PENDING").aiReview,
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
  expect(operations.finishPageRecovery(makeDetail("SUCCEEDED"))).toBe(true);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { canRequest: false },
    canRequest: false,
  });
  expect(operations.finishPageRecovery(makeDetail("PENDING"))).toBeNull();
  expect(operations.view.status).toBe("SUCCEEDED");
});

test("a page refresh issued before a later accepted local read cannot replace it", async () => {
  const operations = makeOperations();
  operations.beginPageRecovery(() => true);
  const held = Promise.withResolvers<ReturnType<typeof makeDetail>>();
  const delivery = held.promise.then((detail) => operations.finishPageRecovery(detail));
  const newerRead = operations.beginRead(true)!;
  expect(operations.finishRead(newerRead, makeDetail("SUCCEEDED"))).toBe(true);

  held.resolve(makeDetail("PENDING"));
  expect(await delivery).toBeNull();
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    review: { canRequest: false },
    needsConfirmation: false,
  });
});

test("page recovery does not confirm a newly displayed work revision for AI requests", () => {
  const operations = makeOperations();
  const checkpoint = operations.capturePageRecovery();
  const newer = toSubmissionDetailResponse({
    ...makeDetail().raw,
    ...revisedFacts,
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
  expect(operations.acceptPageRecovery(afterRequest, makeDetail("SUCCEEDED"))).toBe(true);
  expect(operations.view).toMatchObject({
    status: "SUCCEEDED",
    needsConfirmation: true,
    canRequest: false,
  });
  expect(operations.beginRequest()).toBeNull();
  expect(operations.finishRead(operations.beginRead(true)!, makeDetail("SUCCEEDED"))).toBe(
    true,
  );
  expect(operations.view.needsConfirmation).toBe(false);
  expect(operations.view.canRequest).toBe(false);
});

test("an older content revision cannot replace a later accepted paired summary", () => {
  const operations = makeOperations();
  const newer = toSubmissionDetailResponse({
    ...makeDetail("SUCCEEDED").raw,
    ...revisedFacts,
    version: 7,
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

test("late results from canceled operations are ignored across a submission change", () => {
  const old = makeOperations(),
    request = old.beginRequest()!;
  old.cancelPending();
  expect(old.finishRequest(request, postResult("DEAD"))).toBeNull();
  const current = new SubmissionAiOperations(
    otherSubmissionId,
    "NOT_REQUESTED",
    makeDetail().aiReview,
    0,
  );
  const newRequest = current.beginRequest()!;
  expect(current.view.status).toBe("NOT_REQUESTED");
  expect(current.view.busy).toBe("request");
  expect(
    current.finishRequest(
      newRequest,
      toRequestAiFeedbackResponse({
        submissionId: otherSubmissionId,
        jobId: "a00000000000000000000003",
        status: "PENDING",
        aiFeedbackStatus: "PENDING",
      }),
    ),
  ).toBe(true);
  expect(current.view.status).toBe("PENDING");
  const staleRead = current.beginRead(true)!;
  current.cancelPending();
  expect(current.finishRead(staleRead, makeDetail("DEAD", budgetRejectedReview, otherSubmissionId))).toBeNull();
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

test("an A to B to A edit invalidates the viewed revision even after B was confirmed", () => {
  const operations = makeOperations();
  const first = makeDetail();
  const second = toSubmissionDetailResponse({ ...first.raw, ...revisedFacts });
  const restored = toSubmissionDetailResponse({
    ...second.raw, version: 7, contentRevision: 2, content: firstSubmissionFacts.content,
  });
  expect(operations.acceptEditorDetail(second)).toBe(true);
  expect(operations.view.canConfirmRevision).toBe(true);
  expect(operations.confirmDisplayedRevision(1)).toBe(true);
  expect(operations.finishRead(operations.beginRead(true)!, restored)).toBe(true);
  expect(operations.view).toMatchObject({
    displayedRevision: 1, contentRevision: 2, canConfirmRevision: true, canRequest: false,
  });
  expect(operations.planRequest(0, false)).toBeNull();
  expect(operations.planRequest(1, false)).toBeNull();
  expect(operations.confirmDisplayedRevision(2)).toBe(true);
  expect(operations.view).toMatchObject({ busy: null, canConfirmRevision: false, canRequest: true });
  expect(operations.beginRequest()?.expectedRevision).toBe(2);
});

test("a new revision offers no confirmation while blocked, already processing or awaiting explicit review", () => {
  const saved = { ...makeDetail().raw, ...revisedFacts };
  for (const blocked of [
    { ...saved, aiReview: { ...requestable, canRequest: false, requestBlockReason: "课堂任务已关闭" } },
    { ...saved, ...reviewedFacts, version: 7, aiFeedbackStatus: "PENDING", aiReview: queuedReview },
  ]) {
    const operations = makeOperations();
    expect(operations.finishRead(operations.beginRead(true)!, toSubmissionDetailResponse(blocked))).toBe(true);
    expect(operations.view).toMatchObject({ contentRevision: 1, canConfirmRevision: false, canRequest: false });
    expect(operations.confirmDisplayedRevision(1)).toBe(false);
  }
  const operations = makeOperations();
  operations.finishRequest(operations.beginRequest()!);
  const updated = toSubmissionDetailResponse(saved);
  expect(operations.acceptEditorDetail(updated)).toBe(true);
  expect(operations.view.canConfirmRevision).toBe(false);
  expect(operations.finishRead(operations.beginRead(true)!, updated)).toBe(true);
  expect(operations.view.canConfirmRevision).toBe(true);
});

test("AI requests require the displayed work revision after a detail refresh", () => {
  const suspended = new SubmissionAiOperations(
    submissionId,
    "NOT_REQUESTED",
    makeDetail().aiReview,
  );
  expect(suspended.beginRequest()).toBeNull();
  const operations = makeOperations();
  const newer = toSubmissionDetailResponse({
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    ...revisedFacts,
    aiFeedbackStatus: "NOT_REQUESTED",
    aiReview: requestable,
  });
  expect(operations.finishRead(operations.beginRead(true)!, newer)).toBe(true);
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
    ...firstSubmissionFacts,
    taskTitle: "已发布任务",
    ...revisedFacts,
    version: 7,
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

test("editor acceptance supersedes old page reads and requires viewing the saved content before requesting AI", async () => {
  const operations = makeOperations();
  const original = makeDetail();
  const saved = toSubmissionDetailResponse({ ...original.raw, ...revisedFacts });
  const previous = operations.capturePageRecovery();
  const held = Promise.withResolvers<typeof original>();
  const delivery = held.promise.then((detail) => operations.acceptPageRecovery(previous, detail));
  expect(operations.acceptEditorDetail(saved)).toBe(true);
  held.resolve(original);
  expect(await delivery).toBeNull();
  expect(operations.acceptEditorDetail(original)).toBe(false);
  expect(operations.view).toMatchObject({ displayedRevision: 0, contentRevision: 1, canRequest: false });
  expect(operations.planRequest(0, false)).toBeNull();
  expect(operations.planRequest(1, false)).toBeNull();
  expect(operations.confirmDisplayedRevision(1)).toBe(true);
  expect(operations.planRequest(1, true)).toStrictEqual({ expectedRevision: 1, needsDraftConfirmation: true });
  const request = operations.beginRequest()!;
  expect(operations.acceptEditorDetail(saved)).toBe(false);
  expect(operations.finishRequest(request)).toBe(false);
  expect(operations.acceptEditorDetail(saved)).toBe(true);
  expect(operations.view).toMatchObject({ needsConfirmation: true, canRequest: false });
});

test("the AI block rejects stale classroom or work facts even at equal content revision", () => {
  const operations = makeOperations();
  const original = makeDetail();
  const closed = toSubmissionDetailResponse({
    ...original.raw, classroomTaskVersion: 8,
    editing: { canEdit: false, reason: "CLASSROOM_TASK_CLOSED", message: "课堂任务已关闭，不能修改本次提交。" },
    aiReview: { ...requestable, canRequest: false, requestBlockReason: "课堂任务已关闭，不能请求 AI 反馈。" },
  });
  expect(operations.acceptEditorDetail(closed)).toBe(true);
  expect(operations.acceptEditorDetail(original)).toBe(false);
  expect(operations.finishRead(operations.beginRead(true)!, original)).toBe(false);
  expect(operations.view.canRequest).toBe(false);
  const reopened = toSubmissionDetailResponse({ ...original.raw, classroomTaskVersion: 9 });
  expect(operations.finishRead(operations.beginRead(true)!, reopened)).toBe(true);
  expect(operations.planRequest(0, false)?.expectedRevision).toBe(0);
  const pinned = toSubmissionDetailResponse({ ...reopened.raw, ...reviewedFacts });
  expect(operations.acceptEditorDetail(pinned)).toBe(true);
  expect(operations.view).toMatchObject({ canConfirmRevision: false, canRequest: true, displayedRevision: 0 });
  expect(operations.planRequest(0, true)).toStrictEqual({ expectedRevision: 0, needsDraftConfirmation: true });
  expect(operations.acceptEditorDetail(reopened)).toBe(false);
  const queued = toSubmissionDetailResponse({ ...makeDetail("PENDING").raw, classroomTaskVersion: 9 });
  expect(operations.finishRead(operations.beginRead(true)!, queued)).toBe(true);
  expect(operations.view).toMatchObject({ status: "PENDING", contentRevision: 0, canRequest: false });
});

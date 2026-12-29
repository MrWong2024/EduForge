import { expect, test } from "@playwright/test";
import {
  BrowserFetchJsonError, createPageFetch, createPageWriteBoundary,
  isDefiniteCreateRejection, isPageAccountMismatch, type PageAccountScope,
} from "../../lib/api/browser-client";
import {
  PAGE_ACCOUNT_HEADER, PAGE_ACCOUNT_MISMATCH_MESSAGE, PAGE_ACCOUNT_UNAVAILABLE_MESSAGE,
  PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE,
} from "../../lib/api/page-account";
import { isRecordVersionConflict } from "../../lib/api/record-version";
import {
  readCreatedSubmissionId, toMyTaskDetailResponse, toSubmissionDetailResponse,
  type SubmissionDetailResponse,
} from "../../lib/api/types-student";
import { toSubmissionDetailResponse as toTeacherDetail } from "../../lib/api/types-teacher";
import {
  readSubmissionDetailForViewer, readSubmissionEditReceipt, readSubmissionForViewer,
  readSubmissionWithFeedback,
} from "../../lib/learning-tasks/read-submission-with-feedback";
import {
  getSubmissionRuleCheck, getTaskHistoryConfirmation, readTaskSubmissionHistoryForViewer,
} from "../../lib/learning-tasks/read-task-submission-history";
import { SubmissionAiOperations } from "../../lib/learning-tasks/submission-ai-operations";
import {
  acceptSubmissionEditingRead, acceptSubmissionEditingSnapshot, buildTextSubmissionRequest,
  canCreateTextSubmission, canEditSubmission, captureSubmissionEditBaseline,
  getSubmissionEditError, getTextSubmissionError, isSubmissionEditCurrent, planSubmissionEdit,
  planSubmissionRestart,
} from "../../lib/learning-tasks/text-submission";

const studentId = "a".repeat(24);
const classroomId = "b".repeat(24);
const classroomTaskId = "c".repeat(24);
const taskId = "d".repeat(24);
const id = "e".repeat(24);
const other = "f".repeat(24);
const viewer = { id: studentId, role: "STUDENT" } as const;
const me = { id: studentId, roles: ["student"] };
const target = { studentId, classroomTaskId, taskId };
const classroomPath = `classrooms/${classroomId}/tasks/${classroomTaskId}`;
const workPath = `learning-tasks/submissions/${id}`;
const submittedAt = "2026-10-10T01:00:00.000Z";
const content = {
  language: " MyLang ", codeText: "===== FILE: f.txt =====\r\n  A\r\n", submissionNote: "  原注\r\n",
};
const instance = {
  id: classroomTaskId, classroomId, taskId, status: "ACTIVE", publishedAt: "2026-10-09T01:00:00.000Z",
  version: 4, dueAt: "2026-10-10T00:59:59.750Z",
};
const task = {
  classroom: { id: classroomId, status: "ACTIVE" }, classroomTask: instance,
  task: { id: taskId, title: "发布时任务", description: "任务说明", knowledgeModule: "输入", status: "ARCHIVED" },
  me: { studentId }, submissions: [{ id, attemptNo: 1, feedbackItems: [] }],
  latest: { submissionId: id, attemptNo: 1 },
  participationStatus: { reason: "ACTIVE", readOnly: false, canSubmit: true, canRequestAiFeedback: true, message: null },
};
const initial = {
  ...target, id, content, submittedAt, attemptNo: 1, isLate: true, lateBySeconds: 0,
  version: 0, contentRevision: 0, lastEditedAt: null, lastEditIsLate: null,
  reviewStartedAt: null, editing: { canEdit: true, reason: null, message: null },
  aiFeedbackStatus: "NOT_REQUESTED",
};
const created = { ...initial, status: "SUBMITTED", createdAt: submittedAt, updatedAt: submittedAt };
const work = {
  ...initial, taskTitle: "发布时任务", studentName: null, language: content.language,
  meta: { aiUsageDeclaration: "  原声明\n" }, version: 17, classroomTaskVersion: 4, contentRevision: 2,
  lastEditedAt: "2026-10-10T02:00:00.000Z", lastEditIsLate: true,
  aiReview: {
    provider: null, canRequest: true, requestBlockReason: null, failure: null,
    retryScheduled: false, nextRetryAt: null, inputCoverage: "NOT_SENT",
    usage: {
      reservedRequests: 0, reportedRequests: 0, unreportedRequests: 0, promptTokens: 0,
      inputTextTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, completionTokens: 0,
      outputTextTokens: 0, reasoningTokens: 0, answerTokens: 0, totalTokens: 0,
    },
  },
};
const baseline = toSubmissionDetailResponse(work);
const draft = Object.freeze({ ...content, codeText: "  B\n", submissionNote: "" });
const expectedPatch = { expectedVersion: 17, expectedClassroomTaskVersion: 4, content: draft };
const saved = {
  ...work, content: draft, version: 18, contentRevision: 3,
  lastEditedAt: "2026-10-10T03:00:00.000Z", lastEditIsLate: true,
};
const closed = { canEdit: false, reason: "CLASSROOM_TASK_CLOSED", message: "课堂任务已关闭，不能修改本次提交。" };
const closedAi = { ...work.aiReview, canRequest: false, requestBlockReason: "课堂任务已关闭，不能请求 AI 反馈。" };
const pinned = {
  ...work, version: 18, reviewStartedAt: "2026-10-10T03:00:00.000Z",
  editing: { canEdit: false, reason: "REVIEW_STARTED", message: "本次提交已进入评阅，不能修改作品。" },
};
const stale = { code: "RECORD_VERSION_CONFLICT", message: "记录版本不一致，请核对最新内容后再操作。" };
const reviewMessage = "本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。";
const late = { code: "LATE_SUBMISSION_NOT_ALLOWED", message: "Late submission is not allowed for this classroom task" };
const invalidVersions = [undefined, null, "0", false, -1, 0.1, {}, [], Number.MAX_SAFE_INTEGER + 1];
const scope: PageAccountScope = {
  expectedUserId: studentId, capture: () => () => true, capturePage: () => () => true,
  canWrite: () => true,
  onMismatch: () => { throw new Error("Unexpected account change"); },
  onUnconfirmedSuccess: () => { throw new Error("Unexpected suspension"); },
};
const client = createPageFetch(scope);
const priorFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = priorFetch; });

function intercept(
  reply: (method: string, url: string) => Response | Promise<Response>,
  probe = () => Response.json(me),
) {
  const calls: { method: string; url: string; body: unknown; header: string | null }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/proxy/users/me") return probe();
    const header = new Headers(init?.headers).get(PAGE_ACCOUNT_HEADER);
    calls.push({ method, url, body: init?.body && JSON.parse(String(init.body)), header });
    return reply(method, url);
  };
  return calls;
}

const create = (version: number, input = content) =>
  buildTextSubmissionRequest(input.codeText, input.language, input.submissionNote, version);

function edit(start: SubmissionDetailResponse, input = content) {
  const request = planSubmissionEdit(start, input);
  if (!request) throw new Error("Expected net changes");
  return request;
}

test("task detail validates the instance and frozen task, without imposing versions on summaries", () => {
  for (const version of [0, 4, Number.MAX_SAFE_INTEGER]) {
    const detail = toMyTaskDetailResponse({ ...task, classroomTask: { ...instance, version } });
    expect(detail.classroomTask.version).toBe(version);
    expect(detail.submissionHistoryIds).toStrictEqual([id]);
    expect(detail.latest).toBe(task.latest);
    expect(detail.submissions).toStrictEqual(task.submissions);
    expect(detail.participationStatus?.canSubmit).toBe(true);
    expect(detail.classroomTask.settings.allowLate).toBeUndefined();
  }
  for (const change of [
    ...invalidVersions.map((version) => ({ version })),
    { id: null }, { taskId: other }, { classroomId: other },
  ]) {
    expect(() => toMyTaskDetailResponse({ ...task, version: 9, classroomTask: { ...instance, ...change } })).toThrow();
  }
  expect(() => toMyTaskDetailResponse({ ...task, me: { studentId: "unknown" } })).toThrow();
});

test("standalone and paired reads require all three versions and consistent ownership", async () => {
  const teacher = { id: other, role: "TEACHER" } as const;
  for (const value of [0, 4, Number.MAX_SAFE_INTEGER]) {
    const detail = {
      ...work, version: value, classroomTaskVersion: value, contentRevision: value,
      lastEditedAt: value ? work.lastEditedAt : null, lastEditIsLate: value ? true : null,
      editing: value === Number.MAX_SAFE_INTEGER
        ? { canEdit: false, reason: "INVALID_STATE", message: "提交的版本或评阅状态无效，暂时不能修改。" }
        : work.editing,
    };
    const teacherDetail = {
      ...detail,
      editing: detail.editing.canEdit
        ? { canEdit: false, reason: "NOT_OWNER", message: "仅提交的学生本人可以修改作品。" }
        : detail.editing,
      aiReview: { ...detail.aiReview, canRequest: false, requestBlockReason: "仅学生本人可请求 AI 反馈。" },
    };
    const expected = { version: value, classroomTaskVersion: value, contentRevision: value };
    expect(toTeacherDetail(teacherDetail)).toMatchObject(expected);
    await expect(readSubmissionDetailForViewer(id, viewer, async (path) => path === "users/me" ? me : detail))
      .resolves.toMatchObject(expected);
    await expect(readSubmissionForViewer(id, teacher, async (path) => path === "users/me"
      ? { id: other, roles: ["teacher"] } : { detail: teacherDetail, feedback: [] }))
      .resolves.toMatchObject({ detail: expected, feedback: { items: [] } });
  }
  for (const field of ["version", "classroomTaskVersion", "contentRevision"]) {
    for (const value of invalidVersions) {
      const detail = { ...work, [field]: value };
      expect(() => toTeacherDetail(detail)).toThrow();
      await expect(readSubmissionDetailForViewer(id, viewer, async (path) => path === "users/me" ? me : detail))
        .rejects.toThrow();
      await expect(readSubmissionWithFeedback(id, async () => ({ ...work, detail, feedback: [] }))).rejects.toThrow();
    }
  }
  for (const field of ["studentId", "taskId", "classroomTaskId", "id", "language"]) {
    expect(() => toSubmissionDetailResponse({ ...work, [field]: "incorrect" })).toThrow();
  }
  const wrong = { ...work, studentId: other };
  await expect(readSubmissionDetailForViewer(id, viewer, async (path) => path === "users/me" ? me : wrong))
    .rejects.toMatchObject({ status: 403 });
  await expect(readSubmissionForViewer(id, viewer, async (path) =>
    path === "users/me" ? me : { detail: wrong, feedback: [] })).rejects.toMatchObject({ status: 403 });
});

test("first and subsequent attempts send exactly the classroom version and original content", async () => {
  for (const [version, attemptNo, note] of [[0, 1, ""], [4, 8, "  说明\n"]] as const) {
    const input = { ...content, submissionNote: note };
    const receipt = { ...created, attemptNo, content: input };
    const calls = intercept(() => Response.json(receipt, { status: 201 }));
    const request = create(version, input);
    const result = await client(`${classroomPath}/submissions`, {
      method: "POST", body: JSON.stringify(request), expectedStatus: 201,
    });
    expect(calls).toStrictEqual([{
      url: `/api/proxy/${classroomPath}/submissions`, method: "POST", header: studentId,
      body: { expectedClassroomTaskVersion: version, content: input },
    }]);
    expect(readCreatedSubmissionId(result, target, request)).toBe(id);
    expect(canCreateTextSubmission(false, false, id)).toBe(false);
  }
});

test("an unverified POST cannot confirm creation or open a new attempt", async () => {
  const request = create(4);
  for (const changes of [
    { id: "bad" }, { studentId: other }, { classroomTaskId: other }, { taskId: other },
    ...[...invalidVersions, 1].flatMap((value) => [{ version: value }, { contentRevision: value }]),
    { submittedAt: undefined }, { isLate: false, lateBySeconds: 1 }, { isLate: null }, { lateBySeconds: -1 },
    { attemptNo: 0 }, { attemptNo: "1" }, { attemptNo: Number.MAX_SAFE_INTEGER + 1 },
    { lastEditedAt: submittedAt }, { lastEditIsLate: false }, { reviewStartedAt: submittedAt },
    { status: "EVALUATED" }, { aiFeedbackStatus: "PENDING" },
    ...Object.keys(content).map((field) => ({ content: { ...content, [field]: "different" } })),
  ]) expect(readCreatedSubmissionId({ ...created, ...changes }, target, request)).toBeUndefined();
  const calls = intercept(() => Response.json(created, { status: 200 }));
  await expect(client(`${classroomPath}/submissions`, { method: "POST", expectedStatus: 201, body: JSON.stringify(request) }))
    .rejects.toThrow("Unexpected response status");
  expect(calls).toHaveLength(1);
  expect(canCreateTextSubmission(false, true, null)).toBe(false);
});

test("PATCH advances each independent work version once and checks immutable facts and actual content", async () => {
  const request = edit(baseline, draft);
  expect(request).toStrictEqual(expectedPatch);
  expect(readSubmissionEditReceipt(saved, baseline, request)).toMatchObject({ version: 18, contentRevision: 3 });
  for (const changes of [
    ...["id", "studentId", "taskId", "classroomTaskId"].map((field) => ({ [field]: other })),
    ...[...invalidVersions, 16, 17, 19].map((version) => ({ version })),
    ...[...invalidVersions, 1, 2, 4].map((contentRevision) => ({ contentRevision })),
    ...[...invalidVersions, 3].map((classroomTaskVersion) => ({ classroomTaskVersion })),
    { submittedAt: saved.lastEditedAt }, { isLate: false }, { lateBySeconds: 1 }, { attemptNo: 2 },
    { lastEditedAt: null, lastEditIsLate: null }, { lastEditIsLate: null }, { reviewStartedAt: undefined },
    { editing: {} }, { aiFeedbackStatus: "unknown" }, { aiReview: {} },
    { meta: undefined }, { meta: { aiUsageDeclaration: "原声明" } },
    { language: "python", content: { ...draft, language: "python" } },
    { content: { ...draft, codeText: "B" } }, { content: { ...draft, submissionNote: " " } },
  ]) expect(readSubmissionEditReceipt({ ...saved, ...changes }, baseline, request)).toBeNull();
  intercept(() => Response.json(saved, { status: 201 }));
  await expect(client(workPath, { method: "PATCH", expectedStatus: 200, body: JSON.stringify(request) }))
    .rejects.toThrow("Unexpected response status");
});

test("an admitted edit can finish under newer rules, including a closure, without changing its attempt", async () => {
  for (const open of [true, false]) {
    const barrier = Promise.withResolvers<Response>();
    const calls = intercept(() => barrier.promise);
    const request = edit(baseline, draft);
    const pending = client(workPath, { method: "PATCH", expectedStatus: 200, body: JSON.stringify(request) });
    expect(calls).toStrictEqual([{ method: "PATCH", header: studentId, url: `/api/proxy/${workPath}`, body: expectedPatch }]);
    barrier.resolve(Response.json({
      ...saved, classroomTaskVersion: 7, ...(open ? {} : { editing: closed, aiReview: closedAi }),
    }));
    const receipt = readSubmissionEditReceipt(await pending, baseline, request);
    if (!receipt) throw new Error("Missing admitted save");
    expect(receipt).toMatchObject({ version: 18, classroomTaskVersion: 7, contentRevision: 3, attemptNo: 1 });
    expect(canEditSubmission(receipt)).toBe(open);
    const next = captureSubmissionEditBaseline(receipt);
    if (!open) {
      expect(next).toBeNull();
      continue;
    }
    if (!next) throw new Error("Expected an editable receipt");
    expect(planSubmissionEdit(next, next.content)).toBeNull();
    const nextDraft = { ...draft, language: "python" };
    const nextRequest = edit(next, nextDraft);
    expect(nextRequest).toStrictEqual({ expectedVersion: 18, expectedClassroomTaskVersion: 7, content: nextDraft });
    const nextReceipt = {
      ...saved, language: "python", content: nextDraft, version: 19,
      classroomTaskVersion: 7, contentRevision: 4, lastEditedAt: "2026-10-10T04:00:00.000Z",
    };
    expect(readSubmissionEditReceipt(nextReceipt, next, nextRequest))
      .toMatchObject({ version: 19, classroomTaskVersion: 7, contentRevision: 4, attemptNo: 1 });
  }
});

const changedDeadline = { ...instance, version: 5, dueAt: "2026-10-12T01:00:00.000Z" };
const restoredRules = { ...instance, version: 6 };
const blocked = { message: "课堂任务已关闭，不能继续提交。" };
for (const [label, remote, status, failure] of [
  ["extended deadline", changedDeadline, 409, stale],
  ["settings ABA", restoredRules, 409, stale],
  ["closed", { ...instance, version: 5, status: "CLOSED" }, 409, blocked],
  ["recalled", { ...instance, version: 5, status: "RECALLED" }, 409, blocked],
  ["late", { ...instance, version: 5, settings: { allowLate: false } }, 403, late],
] as const) {
  test(`create once with initial settings and distinguish the teacher's earlier change: ${label}`, async () => {
    const barrier = Promise.withResolvers<Response>();
    const calls = intercept((method) => method === "POST" ? barrier.promise : Response.json({
      ...task, classroomTask: remote,
      participationStatus: remote.status === "ACTIVE" ? task.participationStatus : {
        readOnly: true, canSubmit: false, canRequestAiFeedback: false, reason: "CLASSROOM_TASK_NOT_ACTIVE",
        message: "课堂任务已关闭或不可参与，仅可查看历史提交与反馈。",
      },
    }));
    const request = create(toMyTaskDetailResponse(task).classroomTask.version);
    const pending = client(`${classroomPath}/submissions`, {
      method: "POST", expectedStatus: 201, body: JSON.stringify(request),
    }).catch((error: unknown) => error);
    expect(calls[0]?.body).toStrictEqual({ expectedClassroomTaskVersion: 4, content });
    barrier.resolve(Response.json(failure, { status }));
    const error = await pending;
    expect(error).toMatchObject({ status, data: failure });
    expect(isDefiniteCreateRejection(error)).toBe(true);
    expect(isRecordVersionConflict(error)).toBe(failure === stale);
    if (failure !== stale) {
      expect(getTextSubmissionError(status, failure)).toBe(failure === late ? "已截止，禁止迟交，请联系老师。" : blocked.message);
    }
    const check = await readTaskSubmissionHistoryForViewer(classroomId, classroomTaskId, studentId, "", client, () => true);
    if (check?.mode !== "ready") throw new Error("Missing classroom reread");
    expect(check.version).toBe(remote.version);
    expect(getSubmissionRuleCheck(4, check.version, true, null)).toBe("read");
    expect(getSubmissionRuleCheck(4, check.version, true, check.version)).toBe("confirm");
    expect(request.content).toStrictEqual(content);
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
  });
}

test("history confirmation does not change a stale classroom baseline or prove an uncertain creation", async () => {
  const request = create(4);
  const calls = intercept((method) => {
    if (method === "POST") throw new TypeError("response lost");
    return Response.json({ ...task, classroomTask: restoredRules });
  });
  await expect(client(`${classroomPath}/submissions`, {
    method: "POST", expectedStatus: 201, body: JSON.stringify(request),
  })).rejects.toThrow("response lost");
  const check = await readTaskSubmissionHistoryForViewer(classroomId, classroomTaskId, studentId, "", client, () => true);
  if (check?.mode !== "ready") throw new Error("Missing classroom reread");
  expect(getTaskHistoryConfirmation(check.ids, [id], false)).toBe("here");
  expect(getSubmissionRuleCheck(4, check.version, false, null)).toBe("read");
  expect(getSubmissionRuleCheck(4, check.version, false, 5)).toBe("read");
  expect(getSubmissionRuleCheck(4, check.version, false, 6)).toBe("confirm");
  expect(getSubmissionRuleCheck(6, check.version, false, null)).toBe("current");
  expect(getTaskHistoryConfirmation(check.ids, [], false)).toBeNull();
  expect(getSubmissionRuleCheck(null, check.version, false, null)).toBe("current");
  expect(getSubmissionRuleCheck(4, 4, true, null)).toBe("read");
  expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
});

test("the student's earlier creation leaves the instance version available for another attempt", async () => {
  const barrier = Promise.withResolvers<Response>();
  const calls = intercept((method) => method === "POST" ? barrier.promise : Response.json(task));
  const request = create(4);
  const pending = client(`${classroomPath}/submissions`, { method: "POST", expectedStatus: 201, body: JSON.stringify(request) });
  barrier.resolve(Response.json(created, { status: 201 }));
  expect(readCreatedSubmissionId(await pending, target, request)).toBe(id);
  const check = await readTaskSubmissionHistoryForViewer(classroomId, classroomTaskId, studentId, "", client, () => true);
  expect(check).toStrictEqual({ mode: "ready", taskId, version: 4, ids: [id] });
  expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
});

const expired = { canEdit: false, reason: "DEADLINE_PASSED", message: "已超过截止时间，当前课堂任务不允许迟交或修改。" };
const remoteClosed = { ...work, classroomTaskVersion: 5, editing: closed, aiReview: closedAi };
for (const [label, remote, status, rejection] of [
  ["other field", { ...saved, language: "python", content: { ...content, language: "python" } }, 409, stale],
  ["same target", saved, 409, stale],
  ["content ABA", { ...work, version: 19, contentRevision: 4, lastEditedAt: saved.lastEditedAt }, 409, stale],
  ["extended deadline", { ...work, classroomTaskVersion: 5 }, 409, stale],
  ["settings ABA", { ...work, classroomTaskVersion: 6 }, 409, stale],
  ["closed or recalled", remoteClosed, 403, { message: closed.message }],
  ["late disabled", { ...work, classroomTaskVersion: 5, editing: expired }, 403, { message: expired.message }],
  ["review pinned without a Job or feedback", pinned, 409, { message: reviewMessage }],
] as const) {
  test(`an old edit is rejected after a competing operation: ${label}`, async () => {
    const barrier = Promise.withResolvers<Response>();
    const calls = intercept((method) => method === "PATCH" ? barrier.promise : Response.json(remote));
    const request = edit(baseline, draft);
    const pending = client(workPath, { method: "PATCH", expectedStatus: 200, body: JSON.stringify(request) })
      .catch((error: unknown) => error);
    expect(calls[0]?.body).toStrictEqual(expectedPatch);
    barrier.resolve(Response.json(rejection, { status }));
    const error = await pending;
    if (!(error instanceof BrowserFetchJsonError)) throw new Error("Expected public rejection");
    expect(error).toMatchObject({ status, data: rejection });
    expect(isRecordVersionConflict(error)).toBe(rejection === stale);
    expect(getSubmissionEditError(error)).toContain(rejection === stale
      ? "作品或课堂规则" : status === 403 ? "当前无修改资格" : "已进入评阅");
    const checked = await readSubmissionDetailForViewer(id, viewer, client);
    expect(acceptSubmissionEditingRead(baseline, checked, 2, 2)).toBe(checked);
    expect(isSubmissionEditCurrent(baseline, checked)).toBe(false);
    expect(captureSubmissionEditBaseline(checked, true)).toBeNull();
    if (remote.editing.canEdit) {
      expect(captureSubmissionEditBaseline(checked)).toBe(checked);
      expect(planSubmissionEdit(checked, checked.content)).toBeNull();
    } else expect(captureSubmissionEditBaseline(checked)).toBeNull();
    expect(draft).toStrictEqual({ language: " MyLang ", codeText: "  B\n", submissionNote: "" });
    expect(baseline).toMatchObject({ version: 17, contentRevision: 2, classroomTaskVersion: 4, content });
    expect(calls.map((call) => call.method)).toEqual(["PATCH", "GET"]);
  });
}

test("consecutive restarts preserve a student's actual drafts separately from the checked work", () => {
  const first = Object.freeze({ baseline, ...draft });
  const middle = toSubmissionDetailResponse({
    ...saved, content: { ...content, codeText: "  middle\r\nline 2\r\n" },
  });
  const latest = toSubmissionDetailResponse({
    ...saved, version: 19, classroomTaskVersion: 5, contentRevision: 4,
    content: { ...draft, codeText: "latest\n", language: "python" }, language: "python",
  });
  const initialRestart = planSubmissionRestart(first, null, middle, middle, planSubmissionEdit(baseline, first))!;
  expect(initialRestart.requiresConfirmation).toBe(false);
  expect(initialRestart.reference).toBe(first);
  expect(initialRestart.draft).toStrictEqual({ baseline: middle, ...middle.content });

  const changed = Object.freeze({
    ...initialRestart.draft, codeText: "  middle\nline 2\n", submissionNote: "",
  });
  const reverted = { ...changed, submissionNote: "  原注\n" };
  for (const input of [initialRestart.draft, reverted]) {
    const next = planSubmissionRestart(input, first, latest, latest, planSubmissionEdit(middle, input))!;
    expect(next.requiresConfirmation).toBe(false);
    expect(next.reference).toBe(first);
    expect(next.draft).toStrictEqual({ baseline: latest, ...latest.content });
    expect(planSubmissionEdit(next.draft.baseline, next.draft)).toBeNull();
  }

  expect(planSubmissionEdit(middle, changed)?.content.codeText).toBe("  middle\r\nline 2\r\n");
  for (const input of [changed, { ...changed, language: "java", codeText: " \n " }]) {
    const next = planSubmissionRestart(input, first, latest, latest, planSubmissionEdit(middle, input))!;
    expect(next.requiresConfirmation).toBe(true);
    expect(first).toStrictEqual({ baseline, language: " MyLang ", codeText: "  B\n", submissionNote: "" });
    expect(next.reference).toBe(input);
    expect(next.draft).toStrictEqual({ baseline: latest, ...latest.content });
    expect(planSubmissionEdit(next.draft.baseline, next.draft)).toBeNull();
    expect(planSubmissionEdit(next.draft.baseline, { ...next.draft, submissionNote: "new" }))
      .toStrictEqual({
        expectedVersion: 19, expectedClassroomTaskVersion: 5,
        content: { codeText: "latest\n", language: "python", submissionNote: "new" },
      });
  }
});

test("a checked restart remains valid only for the same editable work and classroom versions", () => {
  const reference = { baseline, ...draft };
  const checked = toSubmissionDetailResponse({ ...work, classroomTaskVersion: 5 });
  const input = { baseline, ...content, submissionNote: "second" };
  const request = planSubmissionEdit(baseline, input);
  const reread = toSubmissionDetailResponse({ ...work, classroomTaskVersion: 5 });
  expect(planSubmissionRestart(input, reference, checked, reread, request)?.draft.baseline).toBe(reread);
  for (const current of [
    { ...saved, classroomTaskVersion: 5 }, { ...work, classroomTaskVersion: 6 },
    { ...pinned, classroomTaskVersion: 5 }, { ...work, classroomTaskVersion: 5, editing: expired },
    { ...remoteClosed, classroomTaskVersion: 6 },
  ]) {
    expect(planSubmissionRestart(input, reference, checked, toSubmissionDetailResponse(current), request))
      .toBeNull();
  }
});

test("review of the saved work uses its displayed content revision even when an edit wins first", async () => {
  const operations = new SubmissionAiOperations(id, work.aiFeedbackStatus, baseline.aiReview, 2, baseline);
  const confirmation = operations.planRequest(2, true);
  expect(confirmation).toStrictEqual({ expectedRevision: 2, needsDraftConfirmation: true });
  const request = operations.beginRequest()!;
  const barrier = Promise.withResolvers<Response>();
  const calls = intercept((method) => method === "POST" ? barrier.promise : Response.json({ detail: saved, feedback: [] }));
  const pending = client(`${workPath}/ai-feedback/request`, {
    method: "POST", body: JSON.stringify({ expectedRevision: request.expectedRevision }),
  }).catch((error: unknown) => error);
  expect(calls[0]).toStrictEqual({
    method: "POST", header: studentId, url: `/api/proxy/${workPath}/ai-feedback/request`, body: { expectedRevision: 2 },
  });
  barrier.resolve(Response.json({
    code: "SUBMISSION_REVISION_CONFLICT", message: "作品内容已变化，请查看最新提交并核对草稿后明确继续。",
  }, { status: 409 }));
  const error = await pending;
  expect(error).toMatchObject({ status: 409, data: { code: "SUBMISSION_REVISION_CONFLICT" } });
  expect(isRecordVersionConflict(error)).toBe(false);
  expect(operations.finishRequest(request)).toBe(false);
  const refresh = operations.beginRead(true)!;
  const changed = await readSubmissionForViewer(id, viewer, client);
  expect(operations.finishRead(refresh, changed.detail)).toBe(true);
  expect(operations.planRequest(2, true)).toBeNull();
  expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
});

test("only the exact status and root code identify a version conflict; other failures remain independent", () => {
  for (const [status, data, expected] of [
    [409, stale, "作品或课堂规则"], [409, { error: stale }, "提交状态已变化"],
    [409, { code: "RECORD_VERSION_CONFLICT " }, "提交状态已变化"],
    [409, { code: "SUBMISSION_REVISION_CONFLICT", message: "作品内容已变化，请查看最新提交并核对草稿后明确继续。" }, "提交状态已变化"],
    [409, { code: "SUBMISSION_REVIEW_STARTED" }, "提交状态已变化"],
    [409, { message: reviewMessage }, "已进入评阅"],
    [409, { message: "提交的版本或评阅状态无效，当前操作已停止，请联系教师核对。" }, "提交状态暂不可用"],
    [409, { message: "Submission does not match classroom task" }, "关联异常"],
    [409, { message: "private" }, "提交状态已变化"],
    [403, stale, "当前无修改资格"], [404, {}, "暂不可见"],
  ] as const) {
    const error = new BrowserFetchJsonError(status, data);
    expect(isRecordVersionConflict(error)).toBe(data === stale && status === 409);
    expect(getSubmissionEditError(error)).toContain(expected);
    expect(getSubmissionEditError(error)).not.toContain("private");
  }
  const mismatch = new BrowserFetchJsonError(409, { code: "PAGE_ACCOUNT_MISMATCH" });
  expect(isPageAccountMismatch(mismatch)).toBe(true);
  expect(isRecordVersionConflict(mismatch)).toBe(false);
  expect(isDefiniteCreateRejection(mismatch)).toBe(false);
  const cooldown = {
    code: "SUBMISSION_COOLDOWN_ACTIVE", cooldownMs: 15500, cooldownSeconds: 16, retryAfterMs: 2400, retryAfterSeconds: 3,
    message: "提交过于频繁。当前设置的提交冷却时间为 16 秒，请约 3 秒后再试。",
  };
  expect(getTextSubmissionError(429, cooldown)).toBe(cooldown.message);
  expect(getTextSubmissionError(403, late)).toContain("禁止迟交");
});

test("a delayed read cannot pair stale feedback or eligibility with a save and its next draft", async () => {
  const barrier = Promise.withResolvers<Response>();
  const calls = intercept((method) => method === "GET" ? barrier.promise : Response.json(saved));
  const old = readSubmissionForViewer(id, viewer, client);
  const request = edit(baseline, draft);
  const payload = await client(workPath, { method: "PATCH", expectedStatus: 200, body: JSON.stringify(request) });
  const receipt = readSubmissionEditReceipt(payload, baseline, request);
  if (!receipt) throw new Error("Expected confirmed edit");
  const newDraft = { ...receipt.content, submissionNote: "new draft" };
  barrier.resolve(Response.json({ detail: work, feedback: [] }));
  const earlier = await old;
  expect(acceptSubmissionEditingRead(receipt, earlier.detail, 1, 2)).toBe(receipt);
  const previous = { snapshot: null, saved: receipt };
  expect(acceptSubmissionEditingSnapshot(previous, earlier)).toBe(previous);
  expect(planSubmissionEdit(receipt, newDraft)).toStrictEqual({
    expectedVersion: 18, expectedClassroomTaskVersion: 4, content: newDraft,
  });
  expect(calls.map((call) => call.method)).toEqual(["GET", "PATCH"]);
});

test("no cross-snapshot merge; same-version permissions and AI status can still advance", async () => {
  const newerRules = toSubmissionDetailResponse(remoteClosed);
  const laterEdit = toSubmissionDetailResponse(saved);
  expect(acceptSubmissionEditingRead(newerRules, laterEdit, 2, 2)).toBe(newerRules);
  expect(acceptSubmissionEditingRead(laterEdit, newerRules, 2, 2)).toBe(laterEdit);
  const afterDeadline = toSubmissionDetailResponse({ ...work, editing: expired });
  expect(acceptSubmissionEditingRead(baseline, afterDeadline, 2, 2)).toBe(afterDeadline);
  expect(canEditSubmission(afterDeadline)).toBe(false);
  const started = await readSubmissionWithFeedback(id, async () => ({ detail: pinned, feedback: [] }));
  expect(started.detail).toMatchObject({ version: 18, contentRevision: 2, aiFeedbackStatus: "NOT_REQUESTED" });
  expect(captureSubmissionEditBaseline(started.detail)).toBeNull();
  const feedback = {
    id: other, submissionId: id, source: "AI", severity: "INFO", message: "done",
    createdAt: "2026-10-10T04:00:00.000Z", updatedAt: "2026-10-10T04:00:00.000Z",
  };
  const done = await readSubmissionWithFeedback(id, async () => ({
    detail: {
      ...pinned, aiFeedbackStatus: "SUCCEEDED",
      aiReview: { ...work.aiReview, provider: "stub", canRequest: false, requestBlockReason: "已有 AI 评阅任务" },
    },
    feedback: [feedback],
  }));
  const accepted = acceptSubmissionEditingSnapshot({ saved: started.detail, snapshot: started }, done);
  expect(accepted.snapshot).toBe(done);
  expect(accepted.saved).toBe(done.detail);
  expect(accepted.snapshot?.feedback.items).toMatchObject([feedback]);
  const preReview = await readSubmissionWithFeedback(id, async () => ({ detail: work, feedback: [] }));
  expect(acceptSubmissionEditingSnapshot(accepted, preReview)).toBe(accepted);
});

test("explicitly reading the same content after an unknown PATCH never proves the lost outcome", async () => {
  let reads = 0;
  const calls = intercept((method) => {
    if (method === "PATCH") throw new TypeError("lost response");
    return ++reads === 1 ? new Response(null, { status: 503 }) : Response.json(saved);
  });
  const request = edit(baseline, draft);
  await expect(client(workPath, { method: "PATCH", body: JSON.stringify(request), expectedStatus: 200 }))
    .rejects.toThrow("lost response");
  await expect(readSubmissionDetailForViewer(id, viewer, client)).rejects.toMatchObject({ status: 503 });
  const latest = await readSubmissionDetailForViewer(id, viewer, client);
  expect(latest.content).toStrictEqual(draft);
  expect(captureSubmissionEditBaseline(latest, true)).toBeNull();
  expect(isSubmissionEditCurrent(baseline, latest)).toBe(false);
  expect(calls.map((call) => call.method)).toEqual(["PATCH", "GET", "GET"]);
  intercept(() => new Response(null, { status: 403 }));
  await expect(readSubmissionDetailForViewer(id, viewer, client)).rejects.toMatchObject({ status: 403 });
});

for (const method of ["POST", "PATCH"] as const) {
  test(`${method} distinguishes pre-dispatch suspension, pending confirmation and an ended visit`, async () => {
    for (const scenario of ["layout", "probe", "left", "switched", "pending when leaving"]) {
      let active = true;
      let writable = false;
      let mismatch = false;
      const account = createPageWriteBoundary(() => undefined)(
        { ...scope, canWrite: () => writable, onMismatch: () => { mismatch = true; } }, () => () => active,
      );
      const fetchJson = createPageFetch(account);
      const barrier = Promise.withResolvers<Response>();
      const calls = intercept(() => barrier.promise, () => scenario === "probe"
        ? new Response(null, { status: 503 }) : Response.json(scenario === "switched" ? { ...me, id: other } : me));
      const path = method === "POST" ? `${classroomPath}/submissions` : workPath;
      const expectedStatus = method === "POST" ? 201 : 200;
      const options = { method, expectedStatus, body: JSON.stringify(method === "POST" ? create(4) : edit(baseline, draft)) };
      await expect(fetchJson(path, options)).rejects.toThrow(PAGE_ACCOUNT_UNAVAILABLE_MESSAGE);
      expect(calls).toEqual([]);
      writable = true;
      const recoveries: Array<() => boolean> = [];
      const pending = fetchJson(path, options, (payload) => {
        if (method === "POST") expect(readCreatedSubmissionId(payload, target, create(4))).toBe(id);
        else expect(readSubmissionEditReceipt(payload, baseline, expectedPatch)).toMatchObject({ version: 18 });
        return (resume) => recoveries.push(resume);
      });
      if (scenario === "left") active = false;
      else if (scenario !== "probe" && scenario !== "switched") writable = false;
      barrier.resolve(Response.json(method === "POST" ? created : saved, { status: expectedStatus }));
      const invalid = scenario === "left" || scenario === "switched";
      await expect(pending).rejects.toThrow(invalid
        ? PAGE_ACCOUNT_MISMATCH_MESSAGE : PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE);
      expect(calls).toHaveLength(1);
      expect(mismatch).toBe(scenario === "switched");
      if (invalid) {
        expect(recoveries).toEqual([]);
        continue;
      }
      expect(account.canWrite()).toBe(false);
      if (!writable) expect(recoveries[0]()).toBe(false);
      if (scenario === "pending when leaving") active = false;
      writable = true;
      expect(recoveries[0]()).toBe(active);
      expect(recoveries[0]()).toBe(false);
      expect(calls).toHaveLength(1);
    }
  });
}

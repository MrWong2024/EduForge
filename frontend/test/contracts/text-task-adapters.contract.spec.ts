import { test, expect } from "@playwright/test";
import { BrowserFetchJsonError, createPageFetch } from "../../lib/api/browser-client";
import {
  readCreatedSubmissionId,
  toMyTaskDetailResponse,
  toStudentDashboardResponse,
  toSubmissionDetailResponse,
} from "../../lib/api/types-student";
import {
  groupTeacherFeedbackItems,
  readPublishedClassroomTask,
  toClassroomTask,
  toClassroomTaskSubmissionsResponse,
  toClassroomTaskSummary,
  toClassroomTasksResponse,
  toClassroomSummary,
  toCourseSummary,
  toLearningTaskOption,
  toLearningTrajectoryResponse,
  toPublishableTaskTemplateListResponse,
  toSubmissionDetailResponse as toTeacherDetail,
  toTeacherFeedbackListResponse,
} from "../../lib/api/types-teacher";
import {
  acceptSubmissionEditingRead,
  acceptSubmissionEditingSnapshot,
  buildTextSubmissionRequest,
  canConfirmSubmissionHistory,
  canCreateTextSubmission,
  getSavedSubmissionHref,
  getTextSubmissionError,
  countCodePoints,
  getSubmissionTextError,
  buildUpdateSubmissionRequest,
  captureSubmissionEditBaseline,
  planSubmissionEdit,
  canEditSubmission,
  isDraftRevisionCurrent,
  isSubmissionEditCurrent,
  selectSubmissionDisplayDetail,
  getSubmissionRevisionError,
} from "../../lib/learning-tasks/text-submission";
import {
  readSubmissionDetailForViewer,
  readSubmissionEditReceipt,
  readSubmissionForViewer,
  readSubmissionWithFeedback,
  SubmissionViewerUnavailableError,
} from "../../lib/learning-tasks/read-submission-with-feedback";
import {
  getTaskHistoryConfirmation,
  readTaskSubmissionHistoryForViewer,
} from "../../lib/learning-tasks/read-task-submission-history";
import {
  getSubmissionLanguageLabel,
  SUBMISSION_LANGUAGE_OPTIONS,
} from "../../lib/learning-tasks/submission-language";
import { toDisplayLateDuration } from "../../lib/ui/format";
import {
  mergePublishableTemplates,
  resolvePublishableTemplatePage,
} from "../../lib/learning-tasks/publishable-template-pagination";

const firstSubmissionFacts = {
  attemptNo: 1,
  submittedAt: "2026-10-28T00:00:00.000Z",
  isLate: false,
  lateBySeconds: 0,
};
const submissionId = "a00000000000000000000001";
const submissionTarget = {
  taskId: "d00000000000000000000001",
  studentId: "a00000000000000000000002",
  classroomTaskId: "b00000000000000000000001",
};
const fullSubmissionFacts = {
  ...firstSubmissionFacts,
  ...submissionTarget,
  id: submissionId,
  version: 9,
  classroomTaskVersion: 5,
  lastEditedAt: null,
  lastEditIsLate: null,
  reviewStartedAt: null,
  editing: { canEdit: true, reason: null, message: null },
};
const editFacts = {
  lastEditedAt: "2026-10-28T00:30:00.000Z",
  lastEditIsLate: false,
};
const storedContent = {
  language: "typescript",
  content: { language: "typescript", codeText: "const probe = 1;", submissionNote: "" },
};
const creationReceipt = {
  ...firstSubmissionFacts,
  ...submissionTarget,
  id: submissionId,
  version: 0,
  contentRevision: 0,
  content: storedContent.content,
  lastEditedAt: null,
  lastEditIsLate: null,
  reviewStartedAt: null,
  editing: { canEdit: true, reason: null, message: null },
  status: "SUBMITTED",
  aiFeedbackStatus: "NOT_REQUESTED",
  createdAt: firstSubmissionFacts.submittedAt,
  updatedAt: firstSubmissionFacts.submittedAt,
};
const readCreated = (payload: unknown) => readCreatedSubmissionId(
  payload, submissionTarget, { expectedClassroomTaskVersion: 5, content: storedContent.content },
);

const classroomSubmission = {
  ...firstSubmissionFacts,
  id: "a00000000000000000000001",
  student: { id: "c00000000000000000000001", name: "学生甲" },
  attemptNo: 3,
  aiFeedbackStatus: "NOT_REQUESTED",
  feedbackCount: 0,
};
const classroomSubmissionPage = { items: [classroomSubmission], page: 1, limit: 100, total: 1 };

test("teacher classroom submissions use formal row fields over conflicting legacy aliases", () => {
  const view = toClassroomTaskSubmissionsResponse({
    ...classroomSubmissionPage,
    items: [{
      ...classroomSubmission,
      submissionId: "a00000000000000000000002",
      studentId: "c00000000000000000000002",
      studentName: "学生乙",
      student: { ...classroomSubmission.student, displayName: "学生乙" },
      ai: { feedbackStatus: "SUCCEEDED" },
      feedback: { count: 7 },
      feedbackItemsCount: 9,
    }],
    data: { items: [], page: 2, limit: 1, total: 0 },
    pagination: { page: 2, limit: 1, total: 0 },
  });
  expect(view).toMatchObject({
    items: [{
      submissionId: "a00000000000000000000001",
      studentId: "c00000000000000000000001",
      studentName: "学生甲",
      aiFeedbackStatus: "NOT_REQUESTED",
      feedbackCount: 0,
      attemptNo: 3,
    }],
    page: 1,
    limit: 100,
    total: 1,
  });
});

test("teacher classroom submissions reject wrapped lists and mixed rows with legacy-only identities", () => {
  const { id, student, ...otherFields } = classroomSubmission;
  for (const payload of [
    [classroomSubmission],
    { data: classroomSubmissionPage },
    { ...classroomSubmissionPage, items: null, data: classroomSubmissionPage },
    { items: [classroomSubmission], pagination: classroomSubmissionPage },
    { ...classroomSubmissionPage, total: "1" },
    { ...classroomSubmissionPage, page: 0 },
    { ...classroomSubmissionPage, page: 1.5 },
    { ...classroomSubmissionPage, limit: 0 },
    { ...classroomSubmissionPage, limit: 101 },
  ]) {
    expect(() => toClassroomTaskSubmissionsResponse(payload))
      .toThrow("Invalid classroom task submissions response");
  }
  for (const badRow of [
    { ...otherFields, submissionId: id, student },
    { ...otherFields, id, studentId: student.id, studentName: student.name },
    { ...classroomSubmission, id: "not-a-submission-id", submissionId: id },
    { ...classroomSubmission, student: { id: student.id, displayName: student.name } },
    { ...classroomSubmission, aiFeedbackStatus: undefined, ai: { feedbackStatus: "PENDING" } },
    { ...classroomSubmission, feedbackCount: undefined, feedback: { count: 0 } },
    { ...classroomSubmission, feedbackCount: -1 },
    { ...classroomSubmission, feedbackCount: 0.5 },
  ]) {
    expect(() => toClassroomTaskSubmissionsResponse({
      ...classroomSubmissionPage,
      total: 2,
      items: [classroomSubmission, badRow],
    })).toThrow("Invalid classroom task submission row");
  }
});

test("teacher classroom submissions preserve nullable names, zero feedback, gaps, and empty pages", () => {
  const unnamed = {
    id: "a00000000000000000000003",
    student: { id: "c00000000000000000000002", name: null, displayName: "旧姓名" },
    attemptNo: 8,
    submittedAt: "2026-10-27T00:00:00.000Z",
    aiFeedbackStatus: "DEAD",
    feedbackCount: 0,
  };
  const { items } = toClassroomTaskSubmissionsResponse({
    ...classroomSubmissionPage,
    total: 2,
    items: [classroomSubmission, unnamed],
  });
  expect(items.map((item) => item.attemptNo)).toEqual([3, 8]);
  expect(items[1]).toMatchObject({ studentName: null, feedbackCount: 0 });
  for (const page of [
    { items: [], total: 0, page: 1, limit: 100 },
    { items: [], total: 1, page: 2, limit: 100 },
  ]) {
    expect(toClassroomTaskSubmissionsResponse(page)).toEqual(page);
  }
});

const templateFields = {
  version: 0,
  title: "任务",
  description: "任务说明",
  knowledgeModule: "输入与输出",
  visibility: "PRIVATE",
  status: "PUBLISHED",
  createdBy: "a".repeat(24),
  createdById: "a".repeat(24),
  publisher: { id: "a".repeat(24) },
  createdAt: "2026-11-28T02:50:05.000Z",
  updatedAt: "2026-11-29T02:50:05.100Z",
};

test("publishable template pages advance through repeat rows and stop on an empty response", () => {
  const items = [
    { ...templateFields, id: "1".repeat(24), visibility: "PRIVATE", description: "任务 A" },
    {
      ...templateFields, id: "2".repeat(24), version: 17, visibility: "SHARED", description: "任务 B",
      createdBy: "b".repeat(24), createdById: "b".repeat(24), publisher: { id: "b".repeat(24) },
    },
  ];
  const first = toPublishableTaskTemplateListResponse({
    items,
    page: 1,
    limit: 2,
    total: 5,
  });
  const second = toPublishableTaskTemplateListResponse({
    items,
    page: 2,
    limit: 2,
    total: 5,
  });
  const cursor = resolvePublishableTemplatePage(first);
  expect(first.items.map(({ version, publisher }) => [version, publisher?.id]))
    .toEqual([[0, "a".repeat(24)], [17, "b".repeat(24)]]);
  expect(cursor).toEqual({ page: 1, limit: 2, total: 5, hasMore: true });
  const next = resolvePublishableTemplatePage(second);
  expect(next).toEqual({ page: 2, limit: 2, total: 5, hasMore: true });
  expect(
    mergePublishableTemplates(first.items, second.items).map(({ id }) => id),
  ).toEqual(["1".repeat(24), "2".repeat(24)]);
  // A candidate can become ineligible after the independent total read for page 3.
  expect(
    resolvePublishableTemplatePage({ items: [], total: 5, page: 3, limit: 2 }),
  ).toEqual({ page: 3, limit: 2, total: 5, hasMore: false });
});

test("publishable template pagination stops on a short page despite a stale count or on a full last page", () => {
  const items = ["C", "D"].map((id) => ({ ...templateFields, id: id.repeat(24), visibility: "SHARED", description: `任务 ${id}` }));
  for (const [total, rows] of [[5, items.slice(0, 1)], [4, items]] as const) {
    const response = toPublishableTaskTemplateListResponse({ page: 2, limit: 2, total, items: rows });
    expect(resolvePublishableTemplatePage(response)).toEqual({ page: 2, limit: 2, total, hasMore: false });
  }
});

test("template difficulty comes from the top level without changing raw values", () => {
  for (const difficulty of [undefined, "", "easy", "medium", "hard"]) {
    const payload = Object.freeze({
      ...templateFields,
      id: "template-1",
      version: 3,
      ...(difficulty === undefined ? {} : { difficulty }),
      task: Object.freeze({ difficulty: "hard" }),
    });
    const option = toLearningTaskOption(payload);
    expect(option.difficulty).toBe(difficulty);
    expect(option.raw).toBe(payload);
  }
});

const publishedTeachingContent = {
  title: "发布时标题",
  description: "  发布时要求\n  保留第二行的缩进。  ",
  knowledgeModule: "输入与输出",
};

const publishedAt = "2026-10-01T00:00:00.000Z";
const activeStudentTask = {
  classroom: { id: "64aa0011bb22cc33dd44ce01", status: "ACTIVE" },
  classroomTask: {
    id: "64aa0011bb22cc33dd44ae01", classroomId: "64aa0011bb22cc33dd44ce01",
    taskId: "64aa0011bb22cc33dd44ee01", version: 4, status: "ACTIVE", publishedAt,
  },
  task: { ...publishedTeachingContent, id: "64aa0011bb22cc33dd44ee01" },
  me: { studentId: submissionTarget.studentId },
};

const teacherAuthor = "a".repeat(24);
const publishedInstance = {
  id: "64aa0011bb22cc33dd44ae01",
  version: 0,
  classroomId: "64aa0011bb22cc33dd44ce01",
  taskId: "64aa0011bb22cc33dd44ee01",
  status: "ACTIVE",
  createdBy: teacherAuthor,
  createdAt: publishedAt,
  updatedAt: publishedAt,
  publishedAt,
  settings: { allowLate: true },
  taskPublisher: { id: "b".repeat(24) },
  task: { ...publishedTeachingContent, status: "PUBLISHED" },
};

test("classroom task projections require the instance version, independent of the source and classroom", () => {
  const listItem = (row: unknown) =>
    toClassroomTasksResponse({ items: [row], total: 1, page: 1, limit: 10 }).items[0];
  for (const version of [0, 42, Number.MAX_SAFE_INTEGER]) {
    const row = { ...publishedInstance, version, settings: {} };
    for (const read of [toClassroomTask, listItem]) {
      expect(read(row)).toMatchObject({
        classroomId: row.classroomId, taskId: row.taskId, version, createdBy: teacherAuthor,
        taskPublisher: { id: "b".repeat(24) }, allowLate: undefined,
      });
    }
    expect(listItem(row).classroomTaskId).toBe(row.id);
  }
  for (const version of [undefined, null, "0", -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, true, [], {}]) {
    const row = {
      ...publishedInstance, version, __v: 1, raw: publishedInstance, coordinationSeq: 2,
      classroom: { version: 5 }, task: { ...publishedInstance.task, version: 17 },
    };
    expect(() => toClassroomTask(row)).toThrow("Invalid classroom task response");
    expect(() => listItem(row)).toThrow("Invalid classroom task response");
  }
});

test("shared-template publication binds the complete instance to the acting teacher and version zero", () => {
  const { classroomId, taskId, createdBy, task, id } = publishedInstance;
  const request = { taskId: taskId.toUpperCase(), expectedTaskVersion: 17, settings: { allowLate: true } };
  const read = (row: unknown) =>
    readPublishedClassroomTask(row, classroomId.toUpperCase(), request, createdBy.toUpperCase());
  expect(read(publishedInstance)).toEqual({ id, version: 0, allowLate: true, dueAt: undefined });
  for (const invalid of [
    { version: 17 }, { version: "0" }, { version: undefined, __v: 0 },
    { createdBy: publishedInstance.taskPublisher.id }, { createdBy: undefined },
    { createdAt: null }, { updatedAt: undefined }, { publishedAt: "not a date" },
    { taskPublisher: undefined }, { taskPublisher: {} }, { settings: undefined },
    { task: { ...task, status: undefined } }, { task: { ...task, description: undefined } },
    { task: { ...task, knowledgeModule: undefined } },
  ]) {
    expect(() => read({ ...publishedInstance, ...invalid })).toThrow();
  }
});

test("student detail accepts a missing deadline but rejects a malformed official date before submission", () => {
  const publishedAt = "1970-01-01T00:00:00.000Z";
  const classroomTask = { ...activeStudentTask.classroomTask, publishedAt };
  const detail = { ...activeStudentTask, classroomTask };
  expect(toMyTaskDetailResponse(detail).classroomTask).toMatchObject({ publishedAt });
  expect(toMyTaskDetailResponse(detail).classroomTask.dueAt).toBeUndefined();

  const dueAt = "1969-12-31T23:59:59.999Z";
  expect(toMyTaskDetailResponse({ ...detail, classroomTask: { ...classroomTask, dueAt } }).classroomTask.dueAt).toBe(dueAt);
  for (const invalid of [false, null, 0, "", "not a date", "0", [publishedAt]]) {
    expect(() => toMyTaskDetailResponse({ ...detail, classroomTask: { ...classroomTask, dueAt: invalid } }))
      .toThrow("Invalid classroom task response");
  }
  for (const invalid of [undefined, null, "2026-01-01", " " + publishedAt, {}]) {
    expect(() => toMyTaskDetailResponse({ ...detail, classroomTask: { ...classroomTask, publishedAt: invalid } }))
      .toThrow("Invalid classroom task response");
  }
});

test("teacher classroom difficulty uses only the formal task projection", () => {
  const task = Object.freeze({
    ...publishedTeachingContent,
    status: "PUBLISHED",
    difficulty: "  综合\n设计  ",
  });
  const payload = Object.freeze({
    ...publishedInstance,
    task,
    difficulty: "hard",
    taskSnapshot: Object.freeze({ difficulty: "medium" }),
    template: Object.freeze({ difficulty: "easy" }),
  });
  const detail = toClassroomTask(payload);
  expect(detail.difficulty).toBe("  综合\n设计  ");
  expect(toClassroomTaskSummary(payload).difficulty).toBe("  综合\n设计  ");
  expect(detail.raw).toBe(payload);
  expect(detail.raw.task).toBe(task);
  for (const difficulty of [undefined, null, 1, ""]) {
    const projected = toClassroomTask({ ...payload, task: { ...task, difficulty } });
    expect(projected.difficulty).toBe(difficulty === "" ? "" : undefined);
  }
  expect(
    toClassroomTask({ ...payload, task: { ...publishedTeachingContent, status: "PUBLISHED" } }).difficulty,
  ).toBeUndefined();
});

test("student difficulty preserves the formal task and server state without live-template fallback", () => {
  const task = Object.freeze({ ...activeStudentTask.task, difficulty: "综合" });
  const latest = Object.freeze({ submissionId: "older", attemptNo: 2 });
  const payload = Object.freeze({
    task,
    difficulty: "hard",
    template: Object.freeze({ difficulty: "easy" }),
    classroom: activeStudentTask.classroom,
    me: activeStudentTask.me,
    classroomTask: Object.freeze({ ...activeStudentTask.classroomTask }),
    submissions: Object.freeze([
      Object.freeze({ id: "older", attemptNo: 2, createdAt: "2026-11-01T00:00:00Z" }),
      Object.freeze({ id: "newer", attemptNo: 3, createdAt: "2026-11-01T01:00:00Z" }),
    ]),
    latest,
    participationStatus: Object.freeze({
      reason: "ACTIVE",
      readOnly: false,
      canSubmit: true,
      canRequestAiFeedback: true,
      message: null,
    }),
  });
  const before = JSON.stringify(payload);
  const detail = toMyTaskDetailResponse(payload);
  expect(detail.task).toBe(task);
  expect(detail.task.description).toBe(publishedTeachingContent.description);
  expect(detail.task.difficulty).toBe("综合");
  expect(detail.raw).toBe(payload);
  expect(detail.latest).toBe(latest);
  expect(detail.submissions.map((item) => item.id)).toEqual(["newer", "older"]);
  expect(detail.participationStatus).toEqual({
    reason: "ACTIVE",
    readOnly: false,
    canSubmit: true,
    canRequestAiFeedback: true,
    message: null,
  });
  expect(
    toMyTaskDetailResponse({ ...payload, task: activeStudentTask.task }).task.difficulty,
  ).toBeUndefined();
  expect(JSON.stringify(payload)).toBe(before);
});

test("teacher list, detail and publish receipt preserve teaching text and require a nested task title", () => {
  const instance = {
    ...publishedInstance,
    title: "旧标题",
    name: "旧名称",
    description: "旧说明",
    knowledgeModule: "旧知识模块",
  };
  const valid = { ...instance, task: { ...publishedTeachingContent, status: "PUBLISHED" } };
  const loadListItem = (item: unknown) =>
    toClassroomTasksResponse({ items: [item], page: 1, total: 1, limit: 20 }).items[0];
  const confirm = (item: unknown) => readPublishedClassroomTask(item, instance.classroomId, {
    taskId: instance.taskId, expectedTaskVersion: 17, settings: { allowLate: true },
  }, instance.createdBy);
  expect(toClassroomTask(valid)).toMatchObject(publishedTeachingContent);
  expect(loadListItem(valid)).toMatchObject(publishedTeachingContent);
  expect(confirm(valid)).toMatchObject({ id: instance.id, version: 0 });
  for (const read of [toClassroomTask, loadListItem, confirm]) {
    for (const task of [
      undefined,
      null,
      [publishedTeachingContent],
      { ...valid.task, title: " \t " },
    ]) {
      expect(() => read({ ...instance, task })).toThrow(
        "Invalid classroom task teaching content",
      );
    }
  }
  expect(toClassroomTask(valid)).toMatchObject({
    id: instance.id,
    version: 0,
    classroomId: instance.classroomId,
    taskId: instance.taskId,
    status: "ACTIVE",
    allowLate: true,
  });
});

test("student task detail requires a valid nested task title even with submit permission", () => {
  const response = {
    ...activeStudentTask,
    participationStatus: {
      reason: "ACTIVE",
      readOnly: false,
      canSubmit: true,
      canRequestAiFeedback: true,
      message: null,
    },
  };
  const legal = toMyTaskDetailResponse(response);
  expect(legal.task).toEqual(activeStudentTask.task);
  expect(legal.participationStatus?.canSubmit).toBe(true);
  for (const task of [
    undefined,
    null,
    [publishedTeachingContent],
    { ...publishedTeachingContent, title: " " },
  ]) {
    expect(() => toMyTaskDetailResponse({ ...response, task })).toThrow(
      "Invalid classroom task teaching content",
    );
  }
});

test("full student and teacher submission details require the published title but compact creation does not", () => {
  const receipt = creationReceipt;
  const taskTitle = "  已布置任务\n标题原文  ";
  const full = { ...fullSubmissionFacts, ...storedContent, taskTitle, contentRevision: 0 };
  for (const read of [toSubmissionDetailResponse, toTeacherDetail]) {
    expect(read(full)).toMatchObject({
      taskTitle,
      classroomTaskId: fullSubmissionFacts.classroomTaskId,
      content: { submissionNote: "" },
    });
    for (const invalidTitle of [undefined, null, "", "\t\n "]) {
      expect(() => read({ ...full, taskTitle: invalidTitle })).toThrow(
        "Invalid submission response",
      );
    }
    expect(() => read(receipt)).toThrow("Invalid submission response");
  }
  expect(readCreated(receipt)).toBe(receipt.id);
  expect(readCreated({ ...receipt, id: null })).toBeUndefined();
  expect(readCreated({ ...receipt, contentRevision: null })).toBeUndefined();
});

test("creation needs a root ObjectId and the matching new work facts", () => {
  const id = "65ab0011bb22cc33dd44ee55";
  for (const validId of [id, id.toUpperCase()]) {
    expect(readCreated({ ...creationReceipt, id: validId })).toBe(validId);
    expect(readCreated({ id: validId, contentRevision: 0 })).toBeUndefined();
  }
  for (const invalidId of ["saved-submission", ` ${id}`, `${id} `, `${id}\n`, "", null]) {
    expect(readCreated({ ...creationReceipt, id: invalidId })).toBeUndefined();
  }
  expect(readCreated({ ...creationReceipt, contentRevision: -1 })).toBeUndefined();
});

test("complete submission projections preserve stored dates and reject invented first submission facts", () => {
  const epoch = "1970-01-01T00:00:00.000Z";
  const submission = {
    ...fullSubmissionFacts,
    ...storedContent,
    taskTitle: "已布置任务",
    contentRevision: 0,
    createdAt: "2026-10-28T01:00:00.000Z",
  };
  const readListItem = (item: unknown) =>
    toClassroomTaskSubmissionsResponse({ ...classroomSubmissionPage, items: [item] }).items[0];

  for (const submittedAt of [epoch, "+010000-01-01T00:00:00.000Z"]) {
    expect(readListItem({ ...classroomSubmission, submittedAt }).submittedAt)
      .toBe(submittedAt);
  }
  for (const read of [toSubmissionDetailResponse, toTeacherDetail]) {
    for (const submittedAt of [epoch, "+010000-01-01T00:00:00.000Z"]) {
      expect(read({ ...submission, submittedAt })).toMatchObject({
        submittedAt, isLate: false, lateBySeconds: 0,
      });
    }
    for (const lateBySeconds of [0, 90]) {
      expect(read({ ...submission, isLate: true, lateBySeconds })).toMatchObject({
        isLate: true, lateBySeconds,
      });
    }
    for (const submittedAt of [undefined, null, "", "0", 0, [epoch]]) {
      expect(() => read({ ...submission, submittedAt })).toThrow("Invalid submission timestamp");
    }
    for (const isLate of [undefined, null, "false", 0, [false]]) {
      expect(() => read({ ...submission, isLate })).toThrow("Invalid submission lateness");
    }
    for (const lateBySeconds of [undefined, null, "0", [0], -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => read({ ...submission, isLate: true, lateBySeconds }))
        .toThrow("Invalid submission lateness");
    }
  }
});

const trajectoryClassroomId = "aa221100bb22cc33dd44ee55";
const trajectoryTaskId = "aa221100bb22cc33dd44ee56";
const trajectoryStudentId = "aa221100bb22cc33dd44ee57";
const trajectoryGeneratedAt = "2026-11-01T00:00:00.000Z";
const trajectoryPage = {
  classroomId: trajectoryClassroomId,
  classroomTaskId: trajectoryTaskId,
  window: "24h",
  generatedAt: trajectoryGeneratedAt,
  page: 2,
  limit: 20,
  total: 21,
};
const trajectoryStudent = {
  studentId: trajectoryStudentId,
  studentName: null,
  student: { id: trajectoryStudentId, name: null, studentNo: null, email: null },
  attemptsCount: 0,
  latestAttemptAt: null,
  latestAiFeedbackStatus: null,
  trend: { errorCountFirst: null, errorCountLatest: null, errorDelta: null, topTagsFirst: [], topTagsLatest: [] },
  attempts: [],
};
const trajectoryAttempt = {
  submissionId: "aa221100bb22cc33dd44ee58",
  attemptNo: 1,
  createdAt: "2026-10-31T22:34:00.000Z",
  isLate: true,
  lateBySeconds: 0,
  aiFeedbackStatus: "NOT_REQUESTED",
  feedbackCount: 2,
  feedbackSummary: { totalItems: 0, topTags: [], severityBreakdown: { INFO: 0, WARN: 0, ERROR: 0 } },
};

const readTrajectoryAttempt = (attempt: unknown) =>
  toLearningTrajectoryResponse({
    ...trajectoryPage,
    items: [{
      ...trajectoryStudent,
      attemptsCount: 1,
      latestAttemptAt: trajectoryAttempt.createdAt,
      latestAiFeedbackStatus: trajectoryAttempt.aiFeedbackStatus,
      attempts: [attempt],
    }],
  }).items[0].attempts[0];

test("learning trajectory rejects old wrappers and incomplete student identities", () => {
  expect(() => toLearningTrajectoryResponse({ data: { ...trajectoryPage, items: [trajectoryStudent] } }))
    .toThrow("Invalid learning trajectory response");
  for (const item of [
    { ...trajectoryStudent, student: undefined, name: "旧名称", studentNo: "旧学号", email: "legacy@example.invalid" },
    { ...trajectoryStudent, studentId: undefined },
  ]) {
    expect(() => toLearningTrajectoryResponse({ ...trajectoryPage, items: [item] }))
      .toThrow("Invalid learning trajectory response");
  }
  expect(() => toLearningTrajectoryResponse({ ...trajectoryPage, items: null }))
    .toThrow("Invalid learning trajectory response");
  expect(() => toLearningTrajectoryResponse(
    { ...trajectoryPage, items: [trajectoryStudent] },
    { classroomId: trajectoryClassroomId, classroomTaskId: trajectoryStudentId },
  )).toThrow("Invalid learning trajectory response");
  expect(() => toLearningTrajectoryResponse({ ...trajectoryPage, total: "21", items: [trajectoryStudent] }))
    .toThrow("Invalid learning trajectory response");
});

test("learning trajectory keeps the formal pagination and student projection despite legacy fields", () => {
  const student = { ...trajectoryStudent.student, name: "同名投影" };
  const response = toLearningTrajectoryResponse({
    ...trajectoryPage,
    data: { window: "7d", page: 1, limit: 1, total: 0, items: [] },
    items: [{
      ...trajectoryStudent,
      student,
      studentName: "同名投影",
      name: "旧姓名",
      studentNo: "旧学号",
      email: "legacy@example.invalid",
    }],
  }, { classroomId: trajectoryClassroomId.toUpperCase(), classroomTaskId: trajectoryTaskId });

  expect(response).toEqual({
    ...trajectoryPage,
    items: [{ ...trajectoryStudent, studentName: "同名投影", student }],
  });
  expect(toLearningTrajectoryResponse({ ...trajectoryPage, page: 1, total: 0, items: [] }))
    .toMatchObject({ total: 0, items: [] });
});

test("learning trajectory preserves signed and null AI error trends when attempts are hidden", () => {
  const tagged = [{ tag: "readability", count: 1 }];
  for (const [errorCountFirst, errorCountLatest, errorDelta, topTagsFirst] of [
    [2, 0, -2, tagged],
    [0, 3, 3, tagged],
    [1, 1, 0, tagged],
    [null, 0, null, []],
  ] as const) {
    const trend = {
      errorCountFirst, errorCountLatest, errorDelta,
      topTagsFirst,
      topTagsLatest: [],
    };
    const response = toLearningTrajectoryResponse({
      ...trajectoryPage,
      items: [{
        ...trajectoryStudent,
        attemptsCount: 2,
        latestAttemptAt: trajectoryAttempt.createdAt,
        latestAiFeedbackStatus: "SUCCEEDED",
        trend,
      }],
    });
    expect(response.items[0]).toMatchObject({ attemptsCount: 2, attempts: [], trend });
  }
});

test("learning trajectory attempts use their own createdAt and stored lateness", () => {
  expect(readTrajectoryAttempt({ ...trajectoryAttempt, count: 9, ai: { totalItems: 9 } }))
    .toMatchObject({
      attemptNo: 1,
      createdAt: trajectoryAttempt.createdAt,
      isLate: true,
      lateBySeconds: 0,
      feedbackCount: 2,
      feedbackSummary: { totalItems: 0, severityBreakdown: { ERROR: 0 } },
    });
  expect(() => readTrajectoryAttempt({
    ...trajectoryAttempt,
    createdAt: undefined,
    submittedAt: firstSubmissionFacts.submittedAt,
  })).toThrow("Invalid submission timestamp");
  for (const isLate of [undefined, null, "true", [true]]) {
    expect(() => readTrajectoryAttempt({ ...trajectoryAttempt, isLate })).toThrow("Invalid submission lateness");
  }
  expect(() => readTrajectoryAttempt({ ...trajectoryAttempt, feedbackCount: undefined, count: 9 }))
    .toThrow("Invalid learning trajectory response");
});

test("compact submission projections require real attempt numbers while empty results remain valid", () => {
  const readHistory = (attempt: unknown) =>
    toMyTaskDetailResponse({ ...activeStudentTask, submissions: [attempt] }).submissions[0];
  const readLatest = (myLatestSubmission: unknown) =>
    toStudentDashboardResponse({
      items: [{
        classroom: { id: "classroom", name: "测试班级", status: "ACTIVE" },
        tasks: [{
          classroomTaskId: "class-task",
          title: "测试任务",
          publishedAt: null,
          dueAt: null,
          studentVisibilityStatus: "CURRENT",
          isHistorical: false,
          myLatestSubmission,
          mySubmissionsCount: 0,
        }],
      }],
      total: 1,
      page: 1,
      limit: 20,
    }).items[0].tasks[0];
  const compact = { id: "saved", submissionId: "saved", ...firstSubmissionFacts, createdAt: firstSubmissionFacts.submittedAt };
  const project = [
    readHistory,
    (item: { attemptNo?: unknown }) => toClassroomTaskSubmissionsResponse({
      ...classroomSubmissionPage,
      items: [{ ...classroomSubmission, attemptNo: item.attemptNo }],
    }).items[0],
    (item: { attemptNo?: unknown }) => readTrajectoryAttempt({ ...trajectoryAttempt, attemptNo: item.attemptNo }),
  ];
  for (const read of project) {
    expect(read({ ...compact, attemptNo: Number.MAX_SAFE_INTEGER }))
      .toMatchObject({ attemptNo: Number.MAX_SAFE_INTEGER });
    for (const attemptNo of [undefined, null, 0, [1]]) {
      expect(() => read({ ...compact, attemptNo })).toThrow("Invalid submission attempt number");
    }
  }
  expect(readLatest({ ...compact, attemptNo: Number.MAX_SAFE_INTEGER }).myLatestSubmission)
    .toMatchObject({ attemptNo: Number.MAX_SAFE_INTEGER });
  expect(readLatest(null)).toMatchObject({ myLatestSubmission: null, mySubmissionsCount: 0 });
});

test("teacher feedback groups keep teacher and AI records in descending creation time without mutating input", () => {
  const newerTeacherId = "f00000000000000000000003";
  const newerAiId = "f00000000000000000000004";
  const sameTimeTeacherId = "f00000000000000000000005";
  const items = toTeacherFeedbackListResponse([
    teacherFeedback,
    aiFeedback,
    {
      ...teacherFeedback, id: newerTeacherId, version: 0, message: "教师补充反馈",
      createdAt: "2026-11-01T00:00:00-03:00", updatedAt: "2026-11-01T03:00:00.000Z",
    },
    { ...aiFeedback, id: newerAiId, message: "AI 的另一条反馈", createdAt: "2026-11-01T04:00:00.000Z" },
    { ...teacherFeedback, id: sameTimeTeacherId, message: "同一时刻的另一条教师反馈", createdAt: "2026-11-01T09:00:00+08:00" },
  ], submissionId).items;
  const before = JSON.stringify(items);
  Object.freeze(items);
  for (const item of items) Object.freeze(item);
  const grouped = groupTeacherFeedbackItems(items);
  expect(grouped.teacher.map((item) => item.id)).toEqual([
    newerTeacherId,
    teacherFeedback.id,
    sameTimeTeacherId,
  ]);
  expect(grouped.ai.map((item) => item.id)).toEqual([newerAiId, aiFeedback.id]);
  expect(grouped.teacher[0]).toBe(items[2]);
  expect(grouped.ai[0]).toBe(items[3]);
  expect(JSON.stringify(items)).toBe(before);
});

test("feedback retains distinct rows across equal severities, messages and sources", async () => {
  const warn = { ...teacherFeedback, severity: "WARN", message: "保留同文", suggestion: "", scoreHint: 0 };
  const feedback = [
    warn,
    { ...warn, id: "f00000000000000000000003", message: "不同正文" },
    { ...warn, id: "f00000000000000000000004", severity: "ERROR" },
    { ...aiFeedback, severity: "WARN", message: "保留同文" },
  ];
  const standalone = toTeacherFeedbackListResponse(feedback, submissionId);
  const combined = await submissionReadFixture({ detail: reviewedSubmission, feedback }).read;
  for (const { items } of [standalone, combined.feedback]) {
    expect(items).toMatchObject(feedback);
    expect(items[0]).toMatchObject({ tags: [], suggestion: "", scoreHint: 0 });
  }
});

test("standalone and shared work reads keep each teacher feedback version without assigning one to AI", async () => {
  const feedback = [
    { ...teacherFeedback, id: "f00000000000000000000003", version: 0, message: "初次反馈" },
    teacherFeedback,
    { ...teacherFeedback, id: "f00000000000000000000004", version: Number.MAX_SAFE_INTEGER, message: "版本上限" },
    aiFeedback,
    { ...aiFeedback, id: "f00000000000000000000005", createdBy: teacherAuthor, message: "带作者的 AI 反馈" },
  ];
  const standalone = toTeacherFeedbackListResponse(feedback, submissionId);
  expect(standalone.items).toMatchObject(feedback);
  for (const item of standalone.items.slice(3)) expect(item).not.toHaveProperty("version");
  for (const viewer of [
    { id: teacherAuthor, role: "TEACHER" },
    { id: submissionTarget.studentId, role: "STUDENT" },
  ] as const) {
    const result = await readSubmissionForViewer(submissionId, viewer, async (path) =>
      path === "users/me"
        ? { id: viewer.id, roles: [viewer.role.toLowerCase()] }
        : { detail: reviewedSubmission, feedback },
    );
    expect(result.feedback.items).toStrictEqual(standalone.items);
  }
});

test("full feedback requires the official bare array; an invalid row invalidates the full read", async () => {
  const oldShapes = [
    { items: [teacherFeedback] },
    { data: { items: [teacherFeedback] } },
    { data: [teacherFeedback] },
  ];
  for (const feedback of oldShapes) {
    expect(() => toTeacherFeedbackListResponse(feedback, submissionId)).toThrow();
    await expect(submissionReadFixture({ detail: reviewedSubmission, feedback }).read).rejects.toThrow();
  }
  for (const teacher of [
    teacherFeedbackFields,
    ...[null, "0", false, -1, 0.5, {}, [], Number.MAX_SAFE_INTEGER + 1]
      .map((version) => ({ ...teacherFeedbackFields, version })),
  ]) {
    const feedback = [aiFeedback, teacher];
    expect(() => toTeacherFeedbackListResponse(feedback, submissionId)).toThrow();
    await expect(submissionReadFixture({ detail: reviewedSubmission, feedback }).read).rejects.toThrow();
  }
  for (const badFields of [
    { id: "bad-id" },
    { submissionId: "a000000000000000000000ff" },
    { source: "UNRECOGNIZED" },
    { source: undefined },
    { source: "teacher" },
    { severity: "warn" },
    { severity: undefined },
    { createdBy: undefined },
    { createdBy: "bad-id" },
    { message: "" },
    { message: null },
    { suggestion: null },
    { suggestion: 1 },
    { tags: ["correctness", 2] },
    { tags: null },
    { scoreHint: "0" },
    { scoreHint: null },
    { createdAt: undefined },
    { updatedAt: undefined },
    { updatedAt: "1000" },
  ]) {
    const feedback = [aiFeedback, { ...teacherFeedback, ...badFields }];
    expect(() => toTeacherFeedbackListResponse(feedback, submissionId)).toThrow();
    await expect(submissionReadFixture({ detail: reviewedSubmission, feedback }).read).rejects.toThrow();
  }
  expect(groupTeacherFeedbackItems(toTeacherFeedbackListResponse([], submissionId).items))
    .toEqual({ teacher: [], ai: [] });
});

test("full feedback preserves original text, optional facts and epoch timestamps", async () => {
  const epochTime = "1970-01-01T00:00:00.000Z";
  const teacher = {
    ...teacherFeedback,
    severity: "WARN",
    message: "   ",
    suggestion: "  第一行\n第二行  ",
    scoreHint: 0,
    tags: ["performance", "security"],
    createdAt: epochTime,
    updatedAt: epochTime,
  };
  const ai = {
    ...aiFeedback,
    message: "  原文\n保留尾部空格  ",
    scoreHint: 97.25,
    tags: [],
  };
  const blankSuggestion = { ...ai, id: "f00000000000000000000005", message: "另一个问题的反馈", suggestion: "" };
  const feedback = [teacher, ai, blankSuggestion];
  const standalone = toTeacherFeedbackListResponse(feedback, submissionId.toUpperCase()).items;
  const combined = (await submissionReadFixture({ detail: reviewedSubmission, feedback }).read).feedback.items;
  for (const items of [standalone, combined]) {
    expect(items).toMatchObject(feedback);
    expect(items[1].createdBy).toBeUndefined();
    expect(items[1].suggestion).toBeUndefined();
  }
  const [omitted] = toTeacherFeedbackListResponse([aiFeedback], submissionId).items;
  expect(omitted.suggestion).toBeUndefined();
  expect(omitted.scoreHint).toBeUndefined();
  expect(omitted.tags).toEqual([]);
});

test("student task history uses actual createdAt instants and keeps equal-time input order", () => {
  const submissions = [
    {
      id: "offset-first",
      attemptNo: 100,
      createdAt: "2026-11-01T10:00:00+08:00",
    },
    {
      id: "newest",
      attemptNo: 1,
      createdAt: "2026-11-01T02:30:00Z",
      updatedAt: "2026-11-01T02:31:00Z",
      lastEditedAt: "2026-11-01T02:31:00Z",
    },
    {
      id: "same-instant-second",
      attemptNo: 99,
      createdAt: "2026-11-01T03:00:00+01:00",
    },
    {
      id: "oldest",
      attemptNo: 300,
      createdAt: "2026-11-01T01:59:59Z",
      updatedAt: "2099-01-01T00:00:00Z",
      lastEditedAt: "2099-01-01T00:00:00Z",
    },
    {
      id: "same-instant-third",
      attemptNo: 200,
      createdAt: "2026-10-31T22:00:00-04:00",
    },
    { id: "epoch", attemptNo: 2, createdAt: "1970-01-01T00:00:00Z" },
  ];
  const detail = toMyTaskDetailResponse({ ...activeStudentTask, submissions });
  expect(detail.submissions.map((submission) => submission.id)).toEqual([
    "newest",
    "offset-first",
    "same-instant-second",
    "same-instant-third",
    "oldest",
    "epoch",
  ]);
});

test("student task history accepts frozen empty and single-entry lists", () => {
  const empty = Object.freeze([]);
  expect(toMyTaskDetailResponse({ ...activeStudentTask, submissions: empty }).submissions).toEqual([]);
  const submission = Object.freeze({
    id: "only-submission",
    attemptNo: 1,
    createdAt: "2026-11-01T00:00:00Z",
  });
  const submissions = Object.freeze([submission]);
  const detail = toMyTaskDetailResponse(Object.freeze({ ...activeStudentTask, submissions }));
  expect(detail.submissions.map((item) => item.id)).toEqual(["only-submission"]);
  expect(detail.submissions).not.toBe(submissions);
  expect(detail.submissions[0]).toBe(submission);
});

test("history ordering preserves frozen records, feedback, raw facts and server task state", () => {
  const feedbackItems = Object.freeze([
    Object.freeze({
      source: "AI",
      severity: "WARN",
      message: "  保留反馈原文\n ",
      suggestion: "  核对修改  ",
      tags: Object.freeze(["naming"]),
    }),
  ]);
  const feedbackSummary = Object.freeze({
    totalItems: 1,
    topTags: Object.freeze([Object.freeze({ tag: "naming", count: 1 })]),
    severityBreakdown: Object.freeze({ INFO: 0, WARN: 1, ERROR: 0 }),
  });
  const older = Object.freeze({
    id: "authoritative-latest",
    attemptNo: 2,
    createdAt: "2026-11-01T00:00:00Z",
    aiFeedbackStatus: "SUCCEEDED",
    feedbackSummary,
    feedbackItems,
  });
  const newer = Object.freeze({
    id: "first-in-history",
    attemptNo: 1,
    createdAt: "2026-11-01T01:00:00Z",
    aiFeedbackStatus: "NOT_REQUESTED",
  });
  const submissions = Object.freeze([older, newer]);
  const latest = Object.freeze({
    submissionId: "authoritative-latest",
    attemptNo: 2,
    aiFeedbackStatus: "SUCCEEDED",
    feedbackSummary,
    feedbackItems,
  });
  const completionStatus = Object.freeze({
    status: "QUALIFIED_WITH_WARNINGS",
    severity: "WARN",
    source: "AI",
    latestSubmissionId: "authoritative-latest",
    teacherFeedbackCount: 0,
    aiFeedbackCount: 1,
    teacherWorstSeverity: null,
    aiWorstSeverity: "WARN",
  });
  const participationStatus = Object.freeze({
    readOnly: true,
    canSubmit: false,
    canRequestAiFeedback: false,
    reason: "CLASSROOM_TASK_NOT_ACTIVE",
    message: "课堂任务已关闭",
  });
  const payload = Object.freeze({
    ...activeStudentTask,
    classroomTask: { ...activeStudentTask.classroomTask, status: "CLOSED" },
    submissions,
    latest,
    completionStatus,
    participationStatus,
  });
  const before = JSON.stringify(payload);
  const detail = toMyTaskDetailResponse(payload);
  expect(detail.submissions.map((submission) => submission.id)).toEqual([
    "first-in-history",
    "authoritative-latest",
  ]);
  expect(detail.submissions).not.toBe(submissions);
  expect(detail.submissions[0]).toBe(newer);
  expect(detail.submissions[1]).toBe(older);
  expect(detail.submissions[1].feedbackItems).toBe(feedbackItems);
  expect(detail.submissions[1].feedbackSummary).toBe(feedbackSummary);
  expect(detail.latest).toBe(latest);
  expect(detail.completionStatus).toEqual(completionStatus);
  expect(detail.participationStatus).toEqual(participationStatus);
  expect(detail.raw).toBe(payload);
  expect(detail.raw.submissions).toBe(submissions);
  expect(JSON.stringify(payload)).toBe(before);
  expect(submissions.map((submission) => submission.id)).toEqual([
    "authoritative-latest",
    "first-in-history",
  ]);
});

test("only a valid revision and an explicit server editing permission allow editing", () => {
  const valid = {
    contentRevision: 0,
    ...fullSubmissionFacts,
    ...storedContent,
    taskTitle: "已发布任务",
    editing: { canEdit: true, reason: null, message: null },
  };
  expect(canEditSubmission(toSubmissionDetailResponse(valid))).toBe(true);
  for (const contentRevision of [
    undefined,
    null,
    "0",
    -1,
    1.5,
    Number.NaN,
    Infinity,
  ]) {
    expect(() => toSubmissionDetailResponse({ ...valid, contentRevision }))
      .toThrow("Invalid submission response");
  }
  for (const editing of [
    undefined,
    null,
    {},
    { canEdit: "true", reason: null, message: null },
  ]) {
    expect(() => toSubmissionDetailResponse({ ...valid, editing })).toThrow();
  }
  expect(canEditSubmission(toSubmissionDetailResponse({
    ...valid, editing: { canEdit: false, reason: "REVIEW_STARTED", message: "已进入评阅" },
  }))).toBe(false);
  const times = {
    lastEditedAt: "2026-10-28T01:00:00.000Z",
    lastEditIsLate: true,
    reviewStartedAt: null,
  };
  expect(toSubmissionDetailResponse({ ...valid, ...times, contentRevision: 1 })).toMatchObject(
    times,
  );
  expect(toTeacherDetail({ ...valid, ...times, contentRevision: 1 })).toEqual(
    toSubmissionDetailResponse({ ...valid, ...times, contentRevision: 1 }),
  );
  for (const malformed of [
    { lastEditedAt: "bad" }, { lastEditIsLate: "true" }, { reviewStartedAt: 123 },
    { lastEditedAt: null }, { lastEditIsLate: null }, { reviewStartedAt: undefined },
  ]) {
    expect(() => toSubmissionDetailResponse({ ...valid, ...times, contentRevision: 1, ...malformed }))
      .toThrow();
  }
});

test("edit requests preserve text, require both captured versions and contain only the content whitelist", () => {
  const code = "  print('😀')\r\n\t ",
    note = " 说明\n ";
  const detail = toSubmissionDetailResponse(openSubmission);
  expect(buildUpdateSubmissionRequest(detail, code, "python", note)).toStrictEqual({
    expectedVersion: 9,
    expectedClassroomTaskVersion: 5,
    content: { language: "python", codeText: code, submissionNote: note },
  });
  expect(
    buildUpdateSubmissionRequest(detail, code, "auto", "").content.submissionNote,
  ).toBe("");
});

test("teacher feedback still uses the reviewed content revision after a refresh", () => {
  const text = "教师保留的评语草稿";
  const draft = { baseRevision: 2, text };
  const refreshed = toSubmissionDetailResponse(editedSubmission);
  expect(isDraftRevisionCurrent(draft.baseRevision, refreshed.contentRevision)).toBe(false);
  expect(draft).toEqual({ baseRevision: 2, text });
  expect(isDraftRevisionCurrent(draft.baseRevision, undefined)).toBe(false);
  expect(isDraftRevisionCurrent(draft.baseRevision, 2)).toBe(true);
  const confirmed = { ...draft, baseRevision: refreshed.contentRevision };
  expect(confirmed.text).toBe(text);
  expect(isDraftRevisionCurrent(confirmed.baseRevision, refreshed.contentRevision)).toBe(true);
  expect(
    getSubmissionRevisionError({ code: "SUBMISSION_REVISION_CONFLICT" }),
  ).toBe("提交状态已变化。当前输入已保留，请先在本页核对最新详情。");
  expect(
    getSubmissionRevisionError({ code: "SUBMISSION_REVIEW_STARTED" }),
  ).toBe("提交状态已变化。当前输入已保留，请先在本页核对最新详情。");
  expect(
    getSubmissionRevisionError({ message: "private stack" }),
  ).not.toContain("private stack");
});

test("an edit retains the original work and classroom versions after observing another write", () => {
  const original = toSubmissionDetailResponse(openSubmission);
  const baseline = captureSubmissionEditBaseline(original);
  if (!baseline) throw new Error("Expected an editable work");
  expect(isSubmissionEditCurrent(baseline, original)).toBe(true);
  for (const changes of [{ version: 10 }, { classroomTaskVersion: 6 }, { version: 10, contentRevision: 3 }]) {
    expect(isSubmissionEditCurrent(baseline, toSubmissionDetailResponse({ ...openSubmission, ...changes })))
      .toBe(false);
  }
  expect(baseline).toMatchObject({ version: 9, classroomTaskVersion: 5, contentRevision: 2 });
});

test("distinguishes real public 409 responses after the exception filter omits code", () => {
  const body = (message: unknown) => ({
    statusCode: 409,
    timestamp: "2026-10-28T01:00:00.000Z",
    path: "/api/learning-tasks/submissions/submission-1",
    message,
  });
  const contentChanged = "作品内容已变化，请查看最新提交并核对草稿后明确继续。";
  const reviewStarted =
    "本次提交已进入评阅，不能再修改作品；草稿仍保留，请核对提交详情。";
  const invalidState =
    "提交的版本或评阅状态无效，当前操作已停止，请联系教师核对。";
  expect(getSubmissionRevisionError(body(contentChanged))).toBe(
    "作品内容已变化，当前操作依据的是旧版作品。当前输入已保留，请在本页核对最新作品，确认后再继续。",
  );
  expect(getSubmissionRevisionError(body(reviewStarted))).toBe(
    "本次提交已进入评阅，不能再修改作品。未保存的修改已保留，请在本页核对当前作品与反馈。",
  );
  expect(getSubmissionRevisionError(body(invalidState))).toBe(
    "提交状态暂不可用。当前输入已保留，请在本页核对详情或联系教师。",
  );
  for (const message of [
    "private stack",
    contentChanged + " ",
    reviewStarted + "\nprivate stack",
    invalidState + "private stack",
    [reviewStarted],
    null,
  ]) {
    expect(getSubmissionRevisionError(body(message))).toBe(
      "提交状态已变化。当前输入已保留，请先在本页核对最新详情。",
    );
  }
});

test("saved work bridges an old page response and preserves an authoritative review lock", () => {
  const permission = { canEdit: true, reason: null, message: null };
  const old = toSubmissionDetailResponse({
    ...fullSubmissionFacts,
    ...storedContent,
    taskTitle: "已发布任务",
    contentRevision: 0,
    content: { ...storedContent.content, codeText: "A" },
    editing: permission,
  });
  const saved = toSubmissionDetailResponse({
    ...fullSubmissionFacts,
    ...editFacts,
    ...storedContent,
    taskTitle: "已发布任务",
    version: 10,
    contentRevision: 1,
    content: { ...storedContent.content, codeText: "B" },
    editing: permission,
  });
  expect(selectSubmissionDisplayDetail(old, saved)).toBe(saved);
  const locked = toSubmissionDetailResponse({
    ...saved.raw,
    version: 11,
    reviewStartedAt: "2026-10-28T01:00:00.000Z",
    editing: {
      canEdit: false,
      reason: "REVIEW_STARTED",
      message: "已进入评阅",
    },
  });
  expect(selectSubmissionDisplayDetail(locked, saved)).toBe(locked);
  expect(selectSubmissionDisplayDetail(saved, locked)).toBe(locked);
});

test("only a newly started authoritative editing read can clear an equal-revision refusal", () => {
  const open = toSubmissionDetailResponse({
    ...fullSubmissionFacts,
    ...editFacts,
    ...storedContent,
    taskTitle: "已发布任务",
    contentRevision: 3,
    content: { ...storedContent.content, codeText: "unchanged" },
    editing: { canEdit: true, reason: null, message: null },
  });
  const closed = toSubmissionDetailResponse({
    ...open.raw,
    editing: {
      canEdit: false,
      reason: "ENROLLMENT_INACTIVE",
      message: "当前已不具备该班级的参与资格，不能修改。",
    },
  });
  const afterLateRead = acceptSubmissionEditingRead(closed, open, 1, 2);
  expect(afterLateRead).toBe(closed);
  expect(selectSubmissionDisplayDetail(open, afterLateRead)).toBe(closed);

  const reopened = acceptSubmissionEditingRead(closed, open, 3, 3);
  expect(reopened).toBe(open);
  expect(selectSubmissionDisplayDetail(open, reopened)).toBe(open);
  expect(canEditSubmission(open)).toBe(true);
  expect(selectSubmissionDisplayDetail(closed, reopened)).toBe(closed);
  expect(open.contentRevision).toBe(closed.contentRevision);
  expect(open.content.codeText).toBe(closed.content.codeText);
});

test("a same-version confirmation preserves review locks and a newer save", () => {
  const open = toSubmissionDetailResponse({
    ...fullSubmissionFacts,
    ...editFacts,
    ...storedContent,
    taskTitle: "已发布任务",
    contentRevision: 3,
    editing: { canEdit: true, reason: null, message: null },
  });
  for (const reviewStartedAt of [null, "2026-10-28T01:00:00.000Z"]) {
    const reviewed = toSubmissionDetailResponse({
      ...open.raw,
      reviewStartedAt,
      editing: {
        canEdit: false,
        reason: "REVIEW_STARTED",
        message: "本次提交已进入评阅，不能修改作品。",
      },
    });
    const retained = acceptSubmissionEditingRead(reviewed, open, 4, 4);
    expect(retained).toBe(reviewed);
    expect(selectSubmissionDisplayDetail(open, retained)).toBe(reviewed);
    expect(canEditSubmission(reviewed)).toBe(false);
    expect(captureSubmissionEditBaseline(reviewed)).toBeNull();
  }
  const newerSave = toSubmissionDetailResponse({
    ...open.raw,
    version: 10,
    contentRevision: 4,
    content: { ...storedContent.content, codeText: "saved revision 4" },
  });
  expect(acceptSubmissionEditingRead(newerSave, open, 4, 4)).toBe(newerSave);

});

const otherWorkId = "a000000000000000000000ff";
const submissionWithFeedbackPath =
  `learning-tasks/submissions/${submissionId}/with-feedback`;
const openSubmission = {
  ...fullSubmissionFacts,
  ...editFacts,
  ...storedContent,
  taskTitle: "已发布任务",
  contentRevision: 2,
  content: { ...storedContent.content, codeText: "version A" },
  editing: { canEdit: true, reason: null, message: null },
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
};
const reviewedSubmission = {
  ...openSubmission,
  version: 11,
  contentRevision: 3,
  content: { ...openSubmission.content, codeText: "version B" },
  reviewStartedAt: "2026-10-28T01:00:00.000Z",
  editing: { canEdit: false, reason: "REVIEW_STARTED", message: "本次提交已进入评阅，不能修改作品。" },
  aiFeedbackStatus: "SUCCEEDED",
  aiReview: {
    ...openSubmission.aiReview,
    provider: "stub",
    canRequest: false,
    requestBlockReason: "该提交已有 AI 评阅任务，不能重复创建。",
  },
};

const editedSubmission = {
  ...openSubmission, version: 10, contentRevision: 3,
  content: { ...openSubmission.content, codeText: "version B" },
  lastEditedAt: "2026-10-28T01:00:00.000Z",
};
const editRequest = {
  expectedVersion: 9, expectedClassroomTaskVersion: 5, content: editedSubmission.content,
};

for (const wrapper of ["data", "submission"]) {
  test(`ordinary and combined work reads use their formal objects instead of ${wrapper}`, async () => {
    const viewer = { id: "a00000000000000000000002", role: "STUDENT" } as const;
    const readOrdinary = (payload: unknown) =>
      readSubmissionDetailForViewer(submissionId, viewer, async (path) =>
        path === "users/me" ? { id: viewer.id, roles: ["student"] } : payload,
      );
    const formal = { detail: openSubmission, feedback: [] };
    const badDetail = { ...openSubmission, content: { ...openSubmission.content, language: null } };
    const badFormal = { detail: badDetail, feedback: [] };

    await expect.soft(readOrdinary({ ...badDetail, [wrapper]: openSubmission }))
      .rejects.toThrow();
    await expect.soft(readOrdinary({ [wrapper]: openSubmission })).rejects.toThrow();
    await expect.soft(readOrdinary({ ...openSubmission, [wrapper]: badDetail }))
      .resolves.toMatchObject({ id: submissionId, content: openSubmission.content });
    for (const read of [toSubmissionDetailResponse, toTeacherDetail]) {
      expect.soft(() => read({ ...badDetail, [wrapper]: openSubmission })).toThrow();
      expect.soft(() => read({ ...openSubmission, [wrapper]: badDetail })).not.toThrow();
    }

    await expect.soft(submissionReadFixture({ ...badFormal, [wrapper]: formal }).read)
      .rejects.toThrow();
    await expect.soft(submissionReadFixture({ [wrapper]: formal }).read).rejects.toThrow();
    await expect.soft(submissionReadFixture({ ...formal, [wrapper]: badFormal }).read)
      .resolves.toMatchObject({ detail: { id: submissionId }, feedback: { items: [] } });
    await expect.soft(submissionReadFixture({
      ...formal,
      detail: { ...badDetail, [wrapper]: openSubmission },
    }).read).rejects.toThrow();
    await expect.soft(submissionReadFixture({
      ...formal,
      detail: { [wrapper]: openSubmission },
    }).read).rejects.toThrow();
    await expect.soft(submissionReadFixture({
      ...formal,
      detail: { ...openSubmission, [wrapper]: badDetail },
    }).read).resolves.toMatchObject({ detail: { attemptNo: 1 } });
  });

  test(`compact create and edit receipts use the root instead of ${wrapper}`, () => {
    const created = creationReceipt;
    const badCreated = { ...created, contentRevision: "0" };
    expect.soft(readCreated({ ...badCreated, [wrapper]: created })).toBeUndefined();
    expect.soft(readCreated({ [wrapper]: created })).toBeUndefined();
    expect.soft(readCreated({ ...created, [wrapper]: badCreated })).toBe(submissionId);

    const edited = editedSubmission;
    const baseline = toSubmissionDetailResponse(openSubmission);
    const badEdited = { ...edited, content: { ...edited.content, language: null } };
    expect.soft(readSubmissionEditReceipt({ ...badEdited, [wrapper]: edited }, baseline, editRequest)).toBeNull();
    expect.soft(readSubmissionEditReceipt({ [wrapper]: edited }, baseline, editRequest)).toBeNull();
    expect.soft(readSubmissionEditReceipt({ ...edited, [wrapper]: badEdited }, baseline, editRequest))
      .toMatchObject({ id: submissionId, attemptNo: 1, contentRevision: 3 });
  });
}

test("an edit receipt must identify the saved work and advance its revision", () => {
  const baseline = toSubmissionDetailResponse(openSubmission);
  expect.soft(readSubmissionEditReceipt({ ...editedSubmission, id: otherWorkId }, baseline, editRequest)).toBeNull();
  expect.soft(readSubmissionEditReceipt({ ...editedSubmission, contentRevision: 2 }, baseline, editRequest)).toBeNull();
  expect.soft(readSubmissionEditReceipt(editedSubmission, baseline, editRequest))
    .toMatchObject({ id: submissionId, attemptNo: 1, contentRevision: 3 });
});

test("malformed successful work data cannot open or confirm an edit", async () => {
  const baseline = toSubmissionDetailResponse({ ...openSubmission, attemptNo: Number.MAX_SAFE_INTEGER });
  const valid = { ...editedSubmission, attemptNo: Number.MAX_SAFE_INTEGER };
  const validReceipt = readSubmissionEditReceipt(valid, baseline, editRequest);
  expect(validReceipt).toMatchObject({ attemptNo: Number.MAX_SAFE_INTEGER });
  expect(validReceipt?.content).toEqual(valid.content);

  const viewer = { id: "a00000000000000000000002", role: "STUDENT" } as const;
  const malformed = [
    { ...valid, attemptNo: 0 },
    { ...valid, attemptNo: [Number.MAX_SAFE_INTEGER] },
    { ...valid, attemptNo: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, classroomTaskId: undefined },
    { ...valid, classroomTaskId: null },
    { ...valid, classroomTaskId: ` ${valid.classroomTaskId}` },
    { ...valid, content: undefined },
    { ...valid, content: { ...valid.content, codeText: "" } },
    { ...valid, content: { ...valid.content, codeText: null } },
    { ...valid, content: { ...valid.content, language: undefined } },
    { ...valid, content: { ...valid.content, language: "" } },
    { ...valid, content: { ...valid.content, submissionNote: undefined } },
    { ...valid, content: { ...valid.content, submissionNote: null } },
    { ...valid, content: { ...valid.content, submissionNote: 0 } },
  ];
  for (const payload of malformed) {
    expect(() => toSubmissionDetailResponse(payload)).toThrow();
    expect(() => toTeacherDetail(payload)).toThrow();
    expect(readSubmissionEditReceipt(payload, baseline, editRequest)).toBeNull();
    const paths: string[] = [];
    await expect(readSubmissionDetailForViewer(submissionId, viewer, async (path) => {
      paths.push(path);
      return payload;
    })).rejects.toThrow();
    expect(paths).toEqual([`learning-tasks/submissions/${submissionId}`]);
  }
});

test("an uncertain edit keeps one PATCH and preserves the draft when explicit verification finds another tab's save", async () => {
  const viewer = { id: "a00000000000000000000002", role: "STUDENT" } as const;
  const path = `learning-tasks/submissions/${submissionId}`;
  const original = toSubmissionDetailResponse(openSubmission);
  const baseline = captureSubmissionEditBaseline(original);
  if (!baseline) throw new Error("Expected editable work");
  const codeText = "  synthetic unsaved source\n    trailing space  \n";
  const draft = Object.freeze({ ...baseline.content, codeText });
  const request = planSubmissionEdit(baseline, draft);
  // The other tab's save won revision 3 while this tab's PATCH outcome was unknown.
  const saved = { ...editedSubmission, content: { ...openSubmission.content, codeText: "other tab's source" } };
  const requests: string[] = [];
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const method = options?.method ?? "GET";
    requests.push(`${method} ${String(url)}`);
    if (url === "/api/proxy/users/me") {
      return Response.json({ id: viewer.id, roles: ["student"] });
    }
    if (url !== `/api/proxy/${path}`) throw new Error("Unexpected work path");
    if (method === "PATCH") {
      expect(JSON.parse(String(options?.body))).toStrictEqual({
        expectedVersion: 9, expectedClassroomTaskVersion: 5, content: draft,
      });
      return new Response(null, { status: 502 });
    }
    return Response.json(saved);
  };
  const fetchJson = createPageFetch({
    expectedUserId: viewer.id,
    capture: () => () => true,
    capturePage: () => () => true,
    canWrite: () => true,
    onMismatch: () => { throw new Error("Unexpected account mismatch"); },
    onUnconfirmedSuccess: () => { throw new Error("Unexpected identity failure"); },
  });
  try {
    await expect(fetchJson(path, { method: "PATCH", body: JSON.stringify(request), expectedStatus: 200 }))
      .rejects.toMatchObject({ status: 502 });
    expect(requests).toEqual([`PATCH /api/proxy/${path}`]);
    expect(captureSubmissionEditBaseline(original, true)).toBeNull();
    expect(draft.codeText).toBe(codeText);
    const checked = await readSubmissionDetailForViewer(submissionId, viewer, fetchJson);
    const checkedBaseline = captureSubmissionEditBaseline(checked);
    if (!checkedBaseline) throw new Error("Expected editable work after explicit check");
    expect(checkedBaseline).toMatchObject({ version: 10, contentRevision: 3, content: { codeText: "other tab's source" } });
    expect(isSubmissionEditCurrent(baseline, checkedBaseline)).toBe(false);
    expect(planSubmissionEdit(checkedBaseline, checkedBaseline.content)).toBeNull();
    expect(planSubmissionEdit(checkedBaseline, { ...checkedBaseline.content, submissionNote: "new note" })).toStrictEqual({
      expectedVersion: 10, expectedClassroomTaskVersion: 5,
      content: { language: "typescript", codeText: "other tab's source", submissionNote: "new note" },
    });
    expect(draft.codeText).toBe(codeText);
    expect(requests).toEqual([`PATCH /api/proxy/${path}`, `GET /api/proxy/${path}`, "GET /api/proxy/users/me"]);
  } finally {
    globalThis.fetch = priorFetch;
  }
});

const teacherFeedbackFields = {
  id: "f00000000000000000000001",
  submissionId,
  source: "TEACHER",
  createdBy: teacherAuthor,
  severity: "INFO",
  message: "teacher feedback for version B",
  createdAt: "2026-11-01T01:00:00.000Z",
  updatedAt: "2026-11-01T01:00:00.000Z",
};
const teacherFeedback = { ...teacherFeedbackFields, version: 4 };
const aiFeedback = {
  id: "f00000000000000000000002",
  submissionId,
  source: "AI",
  severity: "ERROR",
  message: "AI feedback for version B",
  createdAt: "2026-11-01T02:00:00.000Z",
  updatedAt: "2026-11-01T02:00:00.000Z",
};

function submissionReadFixture(payload: unknown) {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const read = readSubmissionWithFeedback(
    submissionId.toUpperCase(),
    async (path, options) => {
      calls.push({ path, options });
      if (payload instanceof Error) throw payload;
      return payload;
    },
  );
  return { calls, read };
}

test("reads the displayed version, editing eligibility, AI review and ordered feedback in one response", async () => {
  const open = submissionReadFixture({ detail: openSubmission, feedback: [] });
  const pending = submissionReadFixture({
    detail: { ...reviewedSubmission, aiFeedbackStatus: "RUNNING" },
    feedback: [],
  });
  const complete = submissionReadFixture({
    detail: reviewedSubmission,
    feedback: [teacherFeedback, aiFeedback],
  });
  const initial = await open.read;
  const beforeCommit = await pending.read;
  const afterCommit = await complete.read;

  expect(initial.detail.content.codeText).toBe("version A");
  expect(canEditSubmission(initial.detail)).toBe(true);
  expect(initial.detail.aiReview?.canRequest).toBe(true);
  expect(initial.feedback.items).toEqual([]);
  expect(beforeCommit.detail.aiFeedbackStatus).toBe("RUNNING");
  expect(beforeCommit.feedback.items).toEqual([]);
  expect(afterCommit.detail).toMatchObject({
    contentRevision: 3,
    content: { codeText: "version B" },
    aiFeedbackStatus: "SUCCEEDED",
    aiReview: { canRequest: false, provider: "stub" },
  });
  expect(canEditSubmission(afterCommit.detail)).toBe(false);
  expect(afterCommit.feedback.items).toMatchObject([teacherFeedback, aiFeedback]);

  for (const fixture of [open, pending, complete]) {
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0]?.path.toLowerCase()).toBe(submissionWithFeedbackPath);
    expect(fixture.calls[0]?.options).toMatchObject({
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
  }
});

test("a student refresh adopts restored editing eligibility for the confirmed work at the same revision", async () => {
  const closed = await submissionReadFixture({
    detail: {
      ...openSubmission,
      classroomTaskVersion: 4,
      editing: {
        canEdit: false,
        reason: "CLASSROOM_TASK_CLOSED",
        message: "课堂任务已关闭，不能修改本次提交。",
      },
      aiReview: {
        ...openSubmission.aiReview,
        canRequest: false,
        requestBlockReason: "课堂任务已关闭，不能请求 AI 反馈。",
      },
    },
    feedback: [],
  }).read;
  const reopened = await submissionReadFixture({
    detail: openSubmission,
    feedback: [],
  }).read;
  const previous = { snapshot: closed, saved: closed.detail };
  expect(
    captureSubmissionEditBaseline(
      selectSubmissionDisplayDetail(closed.detail, previous.saved),
    ),
  ).toBeNull();

  const next = acceptSubmissionEditingSnapshot(previous, reopened);
  const current = selectSubmissionDisplayDetail(reopened.detail, next.saved);
  expect(next.snapshot).toBe(reopened);
  expect(current).toBe(reopened.detail);
  expect(captureSubmissionEditBaseline(current)).toMatchObject({
    version: 9, classroomTaskVersion: 5, contentRevision: 2,
    content: { codeText: "version A" },
  });
  expect(captureSubmissionEditBaseline(current, true)).toBeNull();
});

test("accepting the paired refresh preserves a later save and a same-version review lock", async () => {
  const old = await submissionReadFixture({ detail: openSubmission, feedback: [] })
    .read;
  const saved = toSubmissionDetailResponse({
    ...editedSubmission,
    content: { ...openSubmission.content, codeText: "newly saved revision" },
  });
  const readStartedBeforeSave = acceptSubmissionEditingRead(
    saved,
    old.detail,
    1,
    2,
  );
  const afterSave = acceptSubmissionEditingSnapshot(
    { snapshot: old, saved: readStartedBeforeSave },
    old,
  );
  expect(selectSubmissionDisplayDetail(old.detail, afterSave.saved)).toBe(saved);

  const reviewed = await submissionReadFixture({
    detail: { ...reviewedSubmission, contentRevision: 2, content: openSubmission.content },
    feedback: [aiFeedback],
  }).read;
  const afterRead = acceptSubmissionEditingSnapshot(
    { snapshot: reviewed, saved: reviewed.detail },
    old,
  );
  const current = selectSubmissionDisplayDetail(old.detail, afterRead.saved);
  expect(afterRead.snapshot).toBe(reviewed);
  expect(current).toBe(reviewed.detail);
  expect(captureSubmissionEditBaseline(current)).toBeNull();
});

test("preserves legitimate status and history combinations without guessing from feedback", async () => {
  const teacherReviewed = {
    ...reviewedSubmission,
    reviewStartedAt: teacherFeedback.createdAt,
    aiFeedbackStatus: "NOT_REQUESTED",
    aiReview: openSubmission.aiReview,
  };
  for (const [detail, feedback] of [
    [{
      ...reviewedSubmission,
      aiReview: {
        ...reviewedSubmission.aiReview,
        provider: "bailian",
        inputCoverage: "FULL",
        usage: {
          reservedRequests: 1,
          reportedRequests: 0,
          unreportedRequests: 1,
          promptTokens: null,
          inputTextTokens: null,
          cachedInputTokens: null,
          uncachedInputTokens: null,
          completionTokens: null,
          outputTextTokens: null,
          reasoningTokens: null,
          answerTokens: null,
          totalTokens: null,
        },
      },
    }, []],
    [{ ...reviewedSubmission, aiFeedbackStatus: "RUNNING" }, [teacherFeedback]],
    [teacherReviewed, [teacherFeedback]],
  ] as const) {
    const result = await submissionReadFixture({
      detail,
      feedback,
    }).read;
    expect(result.detail.aiFeedbackStatus).toBe(detail.aiFeedbackStatus);
    expect(result.feedback.items).toMatchObject([...feedback]);
  }
});

test("failed, incomplete and contradictory combination reads do not display empty feedback", async () => {
  const unavailable = new Error("HTTP 503");
  const failed = submissionReadFixture(unavailable);
  await expect(failed.read).rejects.toBe(unavailable);
  expect(failed.calls).toHaveLength(1);
  for (const contradictory of [
    { feedback: [] },
    { detail: reviewedSubmission },
    { detail: reviewedSubmission, feedback: { items: [] } },
    { detail: { ...reviewedSubmission, id: otherWorkId }, feedback: [] },
    { detail: { ...reviewedSubmission, contentRevision: null }, feedback: [] },
    { detail: { ...reviewedSubmission, contentRevision: undefined }, feedback: [] },
    { detail: { ...reviewedSubmission, taskTitle: undefined }, feedback: [] },
    { detail: { ...reviewedSubmission, aiReview: {} }, feedback: [] },
    {
      detail: {
        ...reviewedSubmission,
        aiReview: {
          ...reviewedSubmission.aiReview,
          usage: {
            ...reviewedSubmission.aiReview.usage,
            reasoningTokens: undefined,
          },
        },
      },
      feedback: [],
    },
    { detail: { ...reviewedSubmission, editing: {} }, feedback: [] },
    { detail: reviewedSubmission, feedback: [{ ...teacherFeedback, createdBy: null }] },
    {
      detail: reviewedSubmission,
      feedback: [{ ...aiFeedback, submissionId: otherWorkId }],
    },
  ]) {
    const fixture = submissionReadFixture(contradictory);
    await expect(fixture.read).rejects.toThrow();
    expect(fixture.calls).toHaveLength(1);
  }
});

test("browser consumers confirm account and role after the joined data read", async () => {
  const viewer = { id: "a00000000000000000000002", role: "TEACHER" as const };
  for (const [me, allowed] of [
    [{ id: viewer.id, roles: ["teacher"] }, true],
    [{ id: viewer.id, roles: ["student"] }, false],
    [{ id: "a00000000000000000000003", roles: ["teacher"] }, false],
  ] as const) {
    const paths: string[] = [];
    const read = readSubmissionForViewer(submissionId, viewer, async (path) => {
      paths.push(path);
      return path === "users/me"
        ? me
        : { detail: reviewedSubmission, feedback: [aiFeedback] };
    });
    if (allowed) {
      await expect(read).resolves.toMatchObject({
        detail: { contentRevision: 3 },
        feedback: { items: [aiFeedback] },
      });
    } else {
      await expect(read).rejects.toMatchObject({ status: 403 });
    }
    expect(paths).toEqual([submissionWithFeedbackPath, "users/me"]);
  }
});

test("the joined work check distinguishes an uncertain viewer from a failed work read", async () => {
  const viewer = { id: "a00000000000000000000002", role: "TEACHER" as const };
  const unavailable = new Error("HTTP 503");
  const ready = { detail: reviewedSubmission, feedback: [aiFeedback] };
  const read = readSubmissionForViewer(submissionId, viewer, async (path) => {
    if (path === "users/me") throw unavailable;
    return ready;
  });
  await expect(read).rejects.toBeInstanceOf(SubmissionViewerUnavailableError);
  await expect(read).rejects.toHaveProperty("cause", unavailable);
  await expect(readSubmissionForViewer(submissionId, viewer, async () => {
    throw unavailable;
  })).rejects.toBe(unavailable);
});

test("the saved work check hands over detail only after confirming the same student", async () => {
  const viewer = { id: "a00000000000000000000002", role: "STUDENT" as const };
  for (const [identity, status] of [
    [{ id: viewer.id, roles: ["student"] }, null],
    [{ id: viewer.id }, 503],
    [{ id: viewer.id, role: "student" }, 503],
    [{ id: viewer.id, roles: ["student", "unknown"] }, 503],
    [{ id: "a00000000000000000000003", roles: ["student"] }, 403],
    [{ id: viewer.id, roles: ["teacher"] }, 403],
  ] as const) {
    const paths: string[] = [];
    const read = readSubmissionDetailForViewer(submissionId, viewer, async (path) => {
      paths.push(path);
      return path === "users/me" ? identity : openSubmission;
    });
    if (status === 503) await expect(read).rejects.toBeInstanceOf(SubmissionViewerUnavailableError);
    else if (status === 403) await expect(read).rejects.toMatchObject({ status });
    else await expect(read).resolves.toMatchObject({ id: submissionId, content: openSubmission.content });
    expect(paths).toEqual([`learning-tasks/submissions/${submissionId}`, "users/me"]);
  }

  await expect(readSubmissionDetailForViewer(submissionId, viewer, async (path) => {
    expect(path).not.toBe("users/me");
    return { ...openSubmission, id: otherWorkId };
  })).rejects.toThrow("Incomplete detail");
  await expect(readSubmissionDetailForViewer(submissionId, viewer, async (path) => {
    expect(path).not.toBe("users/me");
    return {
      ...openSubmission,
      aiReview: {
        ...openSubmission.aiReview,
        usage: { ...openSubmission.aiReview.usage, reservedRequests: "0" },
      },
    };
  })).rejects.toThrow("Incomplete detail");
});

test("preserves source, independent note and declaration without trimming", () => {
  const codeText =
    "  ===== FILE: src/main.ts =====\n\tconst value = '<img>';\n  ";
  const submissionNote = "  设计与核对\n\t修订：😀  ";
  const declaration = "  使用外部 AI 讨论方案\n  ";
  expect(
    buildTextSubmissionRequest(codeText, "typescript", submissionNote, 0),
  ).toStrictEqual({ expectedClassroomTaskVersion: 0, content: { codeText, language: "typescript", submissionNote } });
  const payload = {
    ...fullSubmissionFacts,
    taskTitle: "发布标题",
    contentRevision: 0,
    language: "typescript",
    content: { codeText, language: "typescript", submissionNote },
    meta: { aiUsageDeclaration: declaration },
  };
  const student = toSubmissionDetailResponse(payload);
  expect(student.content).toEqual({
    codeText,
    language: "typescript",
    submissionNote,
  });
  expect(student.meta).toEqual({ aiUsageDeclaration: declaration });
  expect(toTeacherDetail(payload)).toEqual(student);
});

test("allows 20,000 Unicode code points including non-BMP and variation selectors", () => {
  for (const note of [
    "a".repeat(20_000),
    "😀".repeat(20_000),
    "👩\uFE0F".repeat(10_000),
  ]) {
    expect(getSubmissionTextError("code", note)).toBeNull();
    expect(getSubmissionTextError("code", note + "中")).toBe(
      "提交说明不能超过 20,000 个 Unicode 码点，请检查说明长度。",
    );
  }
  expect(countCodePoints("A中😀\n👩\uFE0F")).toBe(6);
});
test("allows an empty note and rejects whitespace-only source", () => {
  expect(getSubmissionTextError("  code\n ", "")).toBeNull();
  expect(getSubmissionTextError(" \t\n", "说明")).toBe(
    "请填写代码内容后再提交。",
  );
  expect(
    buildTextSubmissionRequest("  code\n ", "auto", "", 0).content.codeText,
  ).toBe("  code\n ");
});

test("keeps published teaching content and allowLate without projecting retired classroom settings", () => {
  const payload = {
    ...publishedInstance,
    dueAt: "2026-10-20T00:00:00.000Z",
    settings: { allowLate: false },
    task: {
      title: "发布标题",
      description: "发布说明",
      knowledgeModule: "输入与输出",
      status: "ARCHIVED",
      rubric: { dimensions: { design: 20 }, notes: "教师参考" },
    },
  };
  const detail = toClassroomTask(payload),
    list = toClassroomTaskSummary(payload);
  expect(detail).toMatchObject({
    allowLate: false,
    dueAt: "2026-10-20T00:00:00.000Z",
    title: "发布标题",
    description: "发布说明",
    rubric: { dimensions: { design: 20 }, notes: "教师参考" },
  });
  expect(list).toMatchObject({
    allowLate: false,
    title: "发布标题",
  });
  expect(detail.raw).toBe(payload);
  // Residual classroom settings remain raw facts, not formal adapter output.
  const legacy = {
    ...payload,
    maxAttempts: 99,
    settings: {
      ...payload.settings,
      maxAttempts: 2,
      aiFeedbackMode: "DISABLED",
    },
  };
  const legacyDetail = toClassroomTask(legacy);
  const legacyList = toClassroomTaskSummary(legacy);
  expect(legacyDetail).not.toHaveProperty("aiFeedbackMode");
  expect(legacyDetail).not.toHaveProperty("maxAttempts");
  expect(legacyList).not.toHaveProperty("maxAttempts");
  expect(legacyList).toEqual(list);
  expect(legacyDetail.allowLate).toBe(false);
  expect(legacyDetail.raw).toBe(legacy);
  expect(legacyDetail.raw.settings).toBe(legacy.settings);
  expect(legacyDetail.raw).toHaveProperty("settings.maxAttempts", 2);
  expect(legacyDetail.raw).toHaveProperty("maxAttempts", 99);
  const studentPayload = { ...activeStudentTask, classroomTask: legacy };
  const studentDetail = toMyTaskDetailResponse(studentPayload);
  expect(studentDetail.classroomTask.settings).toEqual({ allowLate: false });
  expect(studentDetail.raw).toBe(studentPayload);
  expect(studentDetail.raw.classroomTask).toBe(legacy);
});

test("course and classroom states require exact official values while brief course summaries can omit state", () => {
  const courseId = "64aa0011bb22cc33dd44ee01";
  const classroomId = "64aa0011bb22cc33dd44ce01";
  for (const status of ["ACTIVE", "ARCHIVED"]) {
    expect(toCourseSummary({ id: courseId, status }).status).toBe(status);
    expect(toClassroomSummary({ id: classroomId, status }).status).toBe(status);
  }
  for (const status of [undefined, null, "", "active", " ACTIVE ", "CLOSED", false]) {
    expect(() => toCourseSummary({ id: courseId, status })).toThrow("Invalid course response");
    expect(() => toClassroomSummary({ id: classroomId, status })).toThrow("Invalid classroom response");
  }
  const pagination = { total: 1, page: 1, limit: 20 };
  const response = toStudentDashboardResponse({ ...pagination, items: [
    { classroom: { id: "class-1", name: "班级", status: "ACTIVE", course: { id: "course-1", name: "课程" } }, tasks: [] },
  ] });
  expect(response.items[0]).toMatchObject({ status: "ACTIVE", course: { id: "course-1", name: "课程" } });
  expect(response.items[0].course).not.toHaveProperty("status");
  expect(() => toStudentDashboardResponse({ ...pagination, items: [
    { classroom: { id: "class-2", name: "班级", status: " ACTIVE " }, status: "ACTIVE", tasks: [] },
  ] })).toThrow("Invalid classroom response");
});

test("the instance state is independent from the template state in lists and task details", () => {
  for (const status of ["ACTIVE", "CLOSED", "RECALLED"]) {
    const instance = { ...publishedInstance, status };
    expect(toClassroomTask(instance)).toMatchObject({ status, taskStatus: "PUBLISHED" });
    expect(toClassroomTaskSummary(instance)).toMatchObject({ status, taskStatus: "PUBLISHED" });
    expect(toMyTaskDetailResponse({ ...activeStudentTask, classroomTask: instance }).classroomTask.status).toBe(status);
  }
  for (const status of [undefined, null, "", "active", " ACTIVE ", "ARCHIVED", "PUBLISHED", false]) {
    const instance = { ...publishedInstance, status };
    expect(() => toClassroomTask(instance)).toThrow("Invalid classroom task response");
    expect(() => toClassroomTaskSummary(instance)).toThrow("Invalid classroom task response");
    expect(() => toMyTaskDetailResponse({ ...activeStudentTask, classroomTask: instance })).toThrow("Invalid classroom task response");
  }
});
test("uses the formal participation flags while template status stays independent", () => {
  const detail = toMyTaskDetailResponse({
    ...activeStudentTask,
    classroomTask: {
      ...activeStudentTask.classroomTask,
      settings: { allowLate: true },
    },
    task: { ...activeStudentTask.task, status: "ARCHIVED" },
    participationStatus: {
      reason: "ACTIVE",
      readOnly: false,
      canSubmit: true,
      canRequestAiFeedback: true,
      message: null,
    },
  });
  expect(detail.classroomTask.settings).toEqual({
    allowLate: true,
  });
  expect(detail.participationStatus?.canRequestAiFeedback).toBe(true);
  expect(detail.participationStatus?.canSubmit).toBe(true);
  expect(detail.participationStatus?.readOnly).toBe(false);
});
test("keeps lifecycle read-only participation and closes incomplete participation", () => {
  for (const [classroomStatus, taskStatus, reason] of [
    ["ARCHIVED", "ACTIVE", "CLASSROOM_NOT_ACTIVE"],
    ["ACTIVE", "CLOSED", "CLASSROOM_TASK_NOT_ACTIVE"],
    ["ACTIVE", "RECALLED", "CLASSROOM_TASK_NOT_ACTIVE"],
  ] as const) {
    const participationStatus = {
      reason,
      readOnly: true,
      canSubmit: false,
      canRequestAiFeedback: false,
      message: "该任务当前仅可查看历史提交与反馈。",
    };
    const detail = toMyTaskDetailResponse({
      ...activeStudentTask,
      classroom: { ...activeStudentTask.classroom, status: classroomStatus },
      classroomTask: { ...activeStudentTask.classroomTask, status: taskStatus },
      participationStatus,
    });
    expect(detail.participationStatus).toEqual(participationStatus);
  }
  expect(toMyTaskDetailResponse(activeStudentTask).participationStatus).toBeUndefined();
  const detail = toMyTaskDetailResponse({
    ...activeStudentTask,
    participationStatus: {
      reason: "ACTIVE",
      canSubmit: "true",
      canRequestAiFeedback: 1,
    },
  });
  expect(detail.participationStatus).toBeUndefined();
});

const historySubmissionId = "65ab0011bb22cc33dd44ee55";
const otherHistorySubmissionId = "65ab0011bb22cc33dd44ee56";

test("a late empty page history cannot stand in for the explicit check after an uncertain submission", async () => {
  const studentId = "a".repeat(24);
  const classroomId = "b".repeat(24);
  const classroomTaskId = "c".repeat(24);
  const payload = {
    ...activeStudentTask,
    classroom: { id: classroomId, status: "ACTIVE" },
    classroomTask: { ...activeStudentTask.classroomTask, id: classroomTaskId, classroomId },
    me: { studentId },
    submissions: [{ id: historySubmissionId, attemptNo: 1 }],
  };
  const oldPageRead = Promise.withResolvers<unknown>();
  const paths: string[] = [];
  const checked = await readTaskSubmissionHistoryForViewer(classroomId, classroomTaskId, studentId, "includeFeedbackItems=false", async (path) => {
    paths.push(path);
    return path === "users/me" ? { id: studentId, roles: ["student"] } : payload;
  }, () => true);
  expect(paths).toEqual([
    `classrooms/${classroomId}/tasks/${classroomTaskId}/my-task-detail?includeFeedbackItems=false`,
    "users/me",
  ]);
  expect(checked).toStrictEqual({ mode: "ready", ids: [historySubmissionId], version: 4, taskId: activeStudentTask.task.id });
  if (checked?.mode !== "ready") throw new Error("Expected a verified read");
  oldPageRead.resolve({ ...payload, submissions: [] });
  const oldHistory = toMyTaskDetailResponse(await oldPageRead.promise).submissionHistoryIds;
  expect(oldHistory).toStrictEqual([]);
  const displayedHistory = toMyTaskDetailResponse(payload).submissionHistoryIds;
  expect(getTaskHistoryConfirmation(checked.ids, oldHistory, false)).toBeNull();
  expect(getTaskHistoryConfirmation(checked.ids, displayedHistory, true)).toBeNull();
  expect(getTaskHistoryConfirmation(checked.ids, displayedHistory, false)).toBe("here");

  for (const wrongScope of [
    { ...payload, me: { studentId: "d".repeat(24) } },
    { ...payload, classroom: { ...payload.classroom, id: "d".repeat(24) } },
    { ...payload, classroomTask: { ...payload.classroomTask, id: "d".repeat(24) } },
  ]) {
    await expect(readTaskSubmissionHistoryForViewer(classroomId, classroomTaskId, studentId, "", async (path) =>
      path === "users/me" ? { id: studentId, roles: ["student"] } : wrongScope,
    () => true)).resolves.toStrictEqual({ mode: "unavailable", status: 503 });
  }
});

test("local recovery can confirm an authoritative empty history, but not a missing list", () => {
  expect(canConfirmSubmissionHistory([], null, false)).toBe(false);
  for (const response of [{}, { submissions: null }]) {
    expect(toMyTaskDetailResponse({ ...activeStudentTask, ...response }).submissionHistoryIds).toBeNull();
  }
  expect(() => toMyTaskDetailResponse({ ...activeStudentTask, submissions: [null] }))
    .toThrow("Invalid submission attempt number");
  const refreshed = toMyTaskDetailResponse({ ...activeStudentTask, submissions: [] }).submissionHistoryIds;
  expect(refreshed).toStrictEqual([]);
  expect(canConfirmSubmissionHistory([], refreshed, false)).toBe(true);
  expect(getTaskHistoryConfirmation("unstarted", refreshed, false)).toBe("elsewhere");
  expect(getTaskHistoryConfirmation("unstarted", null, false)).toBeNull();
  expect(getTaskHistoryConfirmation("unstarted", refreshed, true)).toBeNull();
  expect(getTaskHistoryConfirmation("failed", refreshed, false)).toBeNull();
});

test("history confirmation compares two parsed ObjectId histories independent of order and case", () => {
  const a = historySubmissionId;
  const b = otherHistorySubmissionId;
  const readIds = (...ids: string[]) => {
    const history = toMyTaskDetailResponse({
      ...activeStudentTask,
      submissions: ids.map((id, index) => ({ id, attemptNo: index + 1 })),
    }).submissionHistoryIds;
    if (history === null) throw new Error("Expected a parsed submission history");
    return history;
  };
  const checked = readIds(a, b);
  const displayed = readIds(b.toUpperCase(), a.toUpperCase());
  expect(checked).toEqual([a, b]);
  expect(displayed).toEqual([b, a]);
  expect(canConfirmSubmissionHistory(checked, displayed, false)).toBe(true);
  expect(canConfirmSubmissionHistory(checked, readIds(a), false)).toBe(false);
  expect(canConfirmSubmissionHistory(readIds(a), displayed, false)).toBe(false);
});

const historyStudentId = "a".repeat(24);
const historyClassroomId = "b".repeat(24);
const historyTaskId = "c".repeat(24);
const sameStudent = { id: historyStudentId, roles: ["student"] };
const otherStudent = { id: "d".repeat(24), roles: ["student"] };
const historyDetails = {
  task: activeStudentTask.task,
  classroom: { id: historyClassroomId, status: "ACTIVE" },
  classroomTask: { ...activeStudentTask.classroomTask, id: historyTaskId, classroomId: historyClassroomId },
  me: { studentId: historyStudentId },
  submissions: [],
};

function readHistory(readJson: Parameters<typeof readTaskSubmissionHistoryForViewer>[4], isCurrent = () => true) {
  return readTaskSubmissionHistoryForViewer(historyClassroomId, historyTaskId, historyStudentId, "", readJson, isCurrent);
}

test("a history reread rejects invalid rows and recovers with formal unique IDs", async () => {
  const a = historySubmissionId;
  const b = otherHistorySubmissionId;
  for (const submissions of [
    [{ id: a, attemptNo: 1 }, { id: "bad-id", attemptNo: 2 }],
    [{ id: a, attemptNo: 1 }, { attemptNo: 2 }],
    [{ id: a, attemptNo: 1 }, { id: a.toUpperCase(), attemptNo: 2 }],
  ]) {
    const payload = { ...historyDetails, submissions };
    const detail = toMyTaskDetailResponse(payload);
    expect(detail.submissionHistoryIds).toBeNull();
    const paths: string[] = [];
    await expect(readHistory(async (path) => {
      paths.push(path);
      return path === "users/me" ? sameStudent : payload;
    }))
      .resolves.toStrictEqual({ mode: "unavailable", status: 503 });
    expect(paths).not.toContain("users/me");
  }
  const payload = {
    ...historyDetails,
    submissions: [{ id: b, attemptNo: 2 }, { id: a.toUpperCase(), attemptNo: 1 }],
  };
  await expect(readHistory(async (path) => path === "users/me" ? sameStudent : payload))
    .resolves.toStrictEqual({ mode: "ready", ids: [b, a], version: 4, taskId: activeStudentTask.task.id });
});

for (const status of [401, 403, 404] as const) {
  test(`the task or identity GET ${status} ends the current history check`, async () => {
    for (const failedPath of ["task", "users/me"]) {
      await expect(readHistory(async (path) => {
        if ((path === "users/me" ? "users/me" : "task") === failedPath) {
          throw new BrowserFetchJsonError(status, null);
        }
        return path === "users/me" ? sameStudent : historyDetails;
      })).resolves.toStrictEqual({ mode: "denied", status });
    }
  });
}

test("credible identity change rejects access and missing identity data keeps recovery possible", async () => {
  for (const me of [otherStudent, { id: historyStudentId, roles: ["teacher"] }]) {
    await expect(readHistory(async (path) => path === "users/me" ? me : historyDetails))
      .resolves.toStrictEqual({ mode: "denied", status: 403 });
  }
  for (const me of [{ roles: ["student"] }, { id: historyStudentId }]) {
    await expect(readHistory(async (path) => path === "users/me" ? me : historyDetails))
      .resolves.toStrictEqual({ mode: "unavailable", status: 503 });
  }
  await expect(readHistory(async (path) => path === "users/me" ? sameStudent : { ...historyDetails, submissions: [{}] }))
    .resolves.toStrictEqual({ mode: "unavailable", status: 503 });
});

test("a temporary task or identity failure can be retried by the same student with an empty history", async () => {
  const unavailable = new BrowserFetchJsonError(503, null);
  const networkError = new TypeError("network interrupted");
  for (const [step, error] of [["task", unavailable], ["identity", networkError]] as const) {
    const read = (failure?: Error) => readHistory(async (path) => {
      const identityProbe = path === "users/me";
      if (failure && identityProbe === (step === "identity")) throw failure;
      return identityProbe ? sameStudent : historyDetails;
    });
    await expect(read(error)).resolves.toStrictEqual({ mode: "unavailable", status: 503 });
    await expect(read()).resolves.toStrictEqual({ mode: "ready", ids: [], version: 4, taskId: activeStudentTask.task.id });
  }
});

test("late task failures and old identity results cannot affect the next visit", async () => {
  const oldResponse = Promise.withResolvers<unknown>();
  const oldIdentity = Promise.withResolvers<unknown>();
  const identityStarted = Promise.withResolvers<void>();
  let isOldVisit = true;
  const oldRefusal = readHistory(() => oldResponse.promise, () => isOldVisit);
  const oldEmpty = readHistory(async (path) => {
    if (path !== "users/me") return historyDetails;
    identityStarted.resolve();
    return oldIdentity.promise;
  }, () => isOldVisit);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      identityStarted.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Old identity read did not begin")), 5000);
      }),
    ]);
    isOldVisit = false;
    const latest = await readHistory(async (path) => path === "users/me" ? sameStudent : {
      ...historyDetails,
      submissions: [{ id: historySubmissionId, attemptNo: 1 }],
    });
    oldResponse.reject(new BrowserFetchJsonError(403, null));
    oldIdentity.resolve(otherStudent);
    await expect(oldRefusal).resolves.toBeNull();
    await expect(oldEmpty).resolves.toBeNull();
    expect(latest).toStrictEqual({ mode: "ready", ids: [historySubmissionId], version: 4, taskId: activeStudentTask.task.id });
  } finally {
    clearTimeout(timer);
    isOldVisit = false;
    oldResponse.resolve(historyDetails);
    oldIdentity.resolve(sameStudent);
    await Promise.allSettled([oldRefusal, oldEmpty]);
  }
});

test("a saved submission stays locked after busy ends and recovery opens that same detail", () => {
  expect(canCreateTextSubmission(false, false, null)).toBe(true);
  expect(canCreateTextSubmission(true, false, null)).toBe(false);
  expect(canCreateTextSubmission(false, true, null)).toBe(false);
  expect(canCreateTextSubmission(false, false, "saved/作品")).toBe(false);
  expect(canCreateTextSubmission(true, false, "saved/作品")).toBe(false);
  expect(getSavedSubmissionHref("saved/作品", "class one", "task/two")).toBe(
    "/student/submissions/saved%2F%E4%BD%9C%E5%93%81?classroomId=class+one&classroomTaskId=task%2Ftwo",
  );
});
test("maps only actual public messages for cooldown, conflicts and late submission", () => {
  const body = (statusCode: number, message: string) => ({
    statusCode,
    timestamp: "2026-10-11T00:00:00Z",
    path: "/api/classrooms/c/tasks/t/submissions",
    message,
  });
  const cooldown =
    "提交过于频繁。当前设置的提交冷却时间为 17 秒，请约 3 秒后再试。";
  expect(getTextSubmissionError(429, body(429, cooldown))).toBe(cooldown);
  for (const message of [
    "班级已归档，不能继续提交该任务。",
    "课堂任务已关闭，不能继续提交。",
  ])
    expect(getTextSubmissionError(409, body(409, message))).toBe(message);
  expect(
    getTextSubmissionError(
      403,
      body(403, "Late submission is not allowed for this classroom task"),
    ),
  ).toBe("已截止，禁止迟交，请联系老师。");
});
test("unknown or mismatched error messages never become user-facing raw exceptions", () => {
  const unknown = "Internal exception: synthetic stack at private-service.ts";
  expect(getTextSubmissionError(403, { message: unknown })).toBe(
    "无权限提交该课堂任务。",
  );
  for (const [status, message] of [
    [429, unknown],
    [409, unknown],
    [429, "提交过于频繁。当前设置的提交冷却时间为 17 秒，请约 3 秒后再试。\n"],
    [
      429,
      "提交过于频繁。当前设置的提交冷却时间为 17 秒，请约 3 秒后再试。 " +
        unknown,
    ],
    [429, "提交过于频繁。当前设置的提交冷却时间为 0 秒，请约 3 秒后再试。"],
    [500, "课堂任务已关闭，不能继续提交。"],
  ] as const) {
    const result = getTextSubmissionError(status, { message });
    expect(result).not.toContain(unknown);
    expect(result).not.toBe(message);
  }
  expect(
    getTextSubmissionError(403, { code: "LATE_SUBMISSION_NOT_ALLOWED" }),
  ).toBe("无权限提交该课堂任务。");
});

test("submission language labels share the unchanged option values and order", () => {
  const options = [
    { value: "auto", label: "自动识别（默认）" },
    { value: "java", label: "Java" },
    { value: "javascript", label: "JavaScript" },
    { value: "typescript", label: "TypeScript" },
    { value: "python", label: "Python" },
    { value: "c", label: "C" },
    { value: "cpp", label: "C++" },
    { value: "other", label: "Other" },
  ];
  expect(SUBMISSION_LANGUAGE_OPTIONS).toEqual(options);
  for (const { value, label } of options) {
    expect(getSubmissionLanguageLabel(value)).toBe(label);
  }
});

const customLanguages = ["CuStOm-Lang", "AUTO", " auto ", " \t\r\n "];

test("submission language labels preserve unmatched values exactly", () => {
  for (const language of customLanguages) {
    expect(getSubmissionLanguageLabel(language)).toBe(language);
  }
});

test("language labels do not replace raw request or student and teacher response values", () => {
  for (const language of [
    "auto",
    "java",
    "javascript",
    "typescript",
    "python",
    "c",
    "cpp",
    "other",
    "unknown",
    ...customLanguages,
  ]) {
    expect(buildTextSubmissionRequest("code", language, "", 5).content.language).toBe(
      language,
    );
    expect(
      buildUpdateSubmissionRequest(toSubmissionDetailResponse(openSubmission), "code", language, "").content.language,
    ).toBe(language);
    const payload = { ...fullSubmissionFacts, taskTitle: "已发布任务", contentRevision: 0, language, content: { language, codeText: "code", submissionNote: "" } };
    for (const detail of [
      toSubmissionDetailResponse(payload),
      toTeacherDetail(payload),
    ]) {
      expect(detail.language).toBe(language);
      expect(detail.content.language).toBe(language);
      expect(detail.raw).toBe(payload);
    }
  }
});

test("student and teacher adapters preserve every nonempty raw language string", () => {
  for (const { language, expected } of [
    { language: " Python ", expected: " Python " },
    { language: " CuStOm-Lang ", expected: " CuStOm-Lang " },
    { language: " \t\r\n ", expected: " \t\r\n " },
  ]) {
    const payload = {
      ...fullSubmissionFacts,
      taskTitle: "已发布任务",
      contentRevision: 0,
      language,
      content: { language, codeText: " \t\r\n ", submissionNote: "原说明" },
    };
    for (const detail of [
      toSubmissionDetailResponse(payload),
      toTeacherDetail(payload),
    ]) {
      expect(detail.language).toBe(expected);
      expect(detail.content.language).toBe(expected);
      expect(detail.content.codeText).toBe(" \t\r\n ");
      expect(detail.raw).toBe(payload);
    }
  }
});

test("editing only a submission note preserves original CRLF code in the whole request", () => {
  const detail = toSubmissionDetailResponse({
    ...fullSubmissionFacts,
    ...editFacts,
    taskTitle: "已发布任务",
    contentRevision: 2,
    language: "python",
    editing: { canEdit: true, reason: null, message: null },
    content: {
      language: "python",
      codeText: "if True:\r\n    print(1)\r\n",
      submissionNote: "原说明",
    },
  });
  const baseline = captureSubmissionEditBaseline(detail);
  expect(baseline).not.toBeNull();
  if (baseline === null) throw new Error("An editable baseline is required");

  expect(
    planSubmissionEdit(baseline, {
      language: "python",
      codeText: "if True:\n    print(1)\n",
      submissionNote: "新说明",
    }),
  ).toStrictEqual({
    expectedVersion: 9, expectedClassroomTaskVersion: 5,
    content: {
      language: "python",
      codeText: "if True:\r\n    print(1)\r\n",
      submissionNote: "新说明",
    },
  });
});

const submissionEditSource = Object.freeze({
  ...fullSubmissionFacts,
  ...editFacts,
  taskTitle: "已发布任务",
  contentRevision: 7,
  language: " CuStOm-Lang ",
  editing: Object.freeze({ canEdit: true, reason: null, message: null }),
  content: Object.freeze({
    language: " CuStOm-Lang ",
    codeText: "  first\r\n    second\rtail\n\n",
    submissionNote: "  原说明\r\n    说明缩进\r末行\n\n",
  }),
  meta: Object.freeze({ aiUsageDeclaration: "原声明" }),
});

const captureEditBaseline = (payload: unknown = submissionEditSource) => {
  const baseline = captureSubmissionEditBaseline(
    toSubmissionDetailResponse(payload),
  );
  expect(baseline).not.toBeNull();
  if (baseline === null) throw new Error("An editable baseline is required");
  return Object.freeze({
    ...baseline,
    content: Object.freeze(baseline.content),
  });
};

test("capturing an editable submission keeps its identity, three versions and exact original content", () => {
  expect(captureEditBaseline()).toMatchObject({
    id: submissionId, ...submissionTarget,
    version: 9, classroomTaskVersion: 5, contentRevision: 7,
    ...firstSubmissionFacts,
    meta: { aiUsageDeclaration: "原声明" },
    content: {
      language: " CuStOm-Lang ",
      codeText: "  first\r\n    second\rtail\n\n",
      submissionNote: "  原说明\r\n    说明缩进\r末行\n\n",
    },
  });
});

test("capturing an edit baseline requires explicit permission after parsing the revision", () => {
  for (const payload of [
    {
      ...submissionEditSource,
      editing: {
        canEdit: false,
        reason: "REVIEW_STARTED",
        message: "已进入评阅",
      },
    },
  ]) {
    expect(
      captureSubmissionEditBaseline(toSubmissionDetailResponse(payload)),
    ).toBeNull();
  }
});

test("a nonempty whitespace-only stored language stays exact when captured and compared", () => {
  const baseline = captureEditBaseline({
    ...submissionEditSource,
    language: " \t ",
    content: { ...submissionEditSource.content, language: " \t " },
  });

  expect(baseline).toMatchObject({
    version: 9, classroomTaskVersion: 5, contentRevision: 7,
    content: {
      language: " \t ",
      codeText: "  first\r\n    second\rtail\n\n",
      submissionNote: "  原说明\r\n    说明缩进\r末行\n\n",
    },
  });
  expect(
    planSubmissionEdit(baseline, {
      language: " \t ",
      codeText: "  first\n    second\ntail\n\n",
      submissionNote: "  原说明\n    说明缩进\n末行\n\n",
    }),
  ).toBeNull();
});

test("language-only edits use exact raw spelling, case and whitespace while retaining both original textarea values", () => {
  const baseline = captureEditBaseline();
  for (const { language, expected } of [
    { language: "CuStOm-Lang", expected: "CuStOm-Lang" },
    { language: " custom-lang ", expected: " custom-lang " },
    { language: " CuStOm-\r\nLang ", expected: " CuStOm-\r\nLang " },
    { language: " \t ", expected: " \t " },
    { language: "python", expected: "python" },
  ]) {
    expect(
      planSubmissionEdit(baseline, {
        language,
        codeText: "  first\n    second\ntail\n\n",
        submissionNote: "  原说明\n    说明缩进\n末行\n\n",
      }),
    ).toStrictEqual({
      expectedVersion: 9, expectedClassroomTaskVersion: 5,
      content: {
        language: expected,
        codeText: "  first\r\n    second\rtail\n\n",
        submissionNote: "  原说明\r\n    说明缩进\r末行\n\n",
      },
    });
  }
});

for (const { label, codeText, submissionNote, draftCode, draftNote } of [
  {
    label: "CRLF",
    codeText: "first\r\n\r\n    last\r\n",
    submissionNote: "说明\r\n\r\n    末行\r\n",
    draftCode: "first\n\n    last\n",
    draftNote: "说明\n\n    末行\n",
  },
  {
    label: "standalone CR",
    codeText: "first\r\r    last\r",
    submissionNote: "说明\r\r    末行\r",
    draftCode: "first\n\n    last\n",
    draftNote: "说明\n\n    末行\n",
  },
  {
    label: "existing LF",
    codeText: "first\n\n    last\n",
    submissionNote: "说明\n\n    末行\n",
    draftCode: "first\n\n    last\n",
    draftNote: "说明\n\n    末行\n",
  },
  {
    label: "mixed CRLF, CR and LF",
    codeText: "first\r\n\r    middle\nlast\r\n\n",
    submissionNote: "说明\r\n\r    中行\n末行\r\n\n",
    draftCode: "first\n\n    middle\nlast\n\n",
    draftNote: "说明\n\n    中行\n末行\n\n",
  },
  {
    label: "LF baseline and CRLF draft",
    codeText: "first\n\n    last\n",
    submissionNote: "说明\n\n    末行\n",
    draftCode: "first\r\n\r\n    last\r\n",
    draftNote: "说明\r\n\r\n    末行\r\n",
  },
]) {
  test(`unchanged multiline values with ${label} produce no edit request`, () => {
    const baseline = captureEditBaseline({
      ...submissionEditSource,
      content: {
        language: " CuStOm-Lang ",
        codeText,
        submissionNote,
      },
    });
    const draft = Object.freeze({
      language: " CuStOm-Lang ",
      codeText: draftCode,
      submissionNote: draftNote,
    });

    expect(planSubmissionEdit(baseline, draft)).toBeNull();
  });
}

for (const { label, codeText, submissionNote, expected } of [
  {
    label: "code indentation",
    codeText: "  first\n  second\ntail\n\n",
    submissionNote: "  原说明\n    说明缩进\n末行\n\n",
    expected: {
      expectedVersion: 9, expectedClassroomTaskVersion: 5,
      content: {
        language: " CuStOm-Lang ",
        codeText: "  first\n  second\ntail\n\n",
        submissionNote: "  原说明\r\n    说明缩进\r末行\n\n",
      },
    },
  },
  {
    label: "code trailing blank line",
    codeText: "  first\n    second\ntail\n\n\n",
    submissionNote: "  原说明\n    说明缩进\n末行\n\n",
    expected: {
      expectedVersion: 9, expectedClassroomTaskVersion: 5,
      content: {
        language: " CuStOm-Lang ",
        codeText: "  first\n    second\ntail\n\n\n",
        submissionNote: "  原说明\r\n    说明缩进\r末行\n\n",
      },
    },
  },
  {
    label: "note indentation",
    codeText: "  first\n    second\ntail\n\n",
    submissionNote: "  原说明\n  说明缩进\n末行\n\n",
    expected: {
      expectedVersion: 9, expectedClassroomTaskVersion: 5,
      content: {
        language: " CuStOm-Lang ",
        codeText: "  first\r\n    second\rtail\n\n",
        submissionNote: "  原说明\n  说明缩进\n末行\n\n",
      },
    },
  },
  {
    label: "note trailing blank line",
    codeText: "  first\n    second\ntail\n\n",
    submissionNote: "  原说明\n    说明缩进\n末行\n\n\n",
    expected: {
      expectedVersion: 9, expectedClassroomTaskVersion: 5,
      content: {
        language: " CuStOm-Lang ",
        codeText: "  first\r\n    second\rtail\n\n",
        submissionNote: "  原说明\n    说明缩进\n末行\n\n\n",
      },
    },
  },
  {
    label: "real raw code with mixed newlines",
    codeText: "  changed\r\n    code\rtail\n\n",
    submissionNote: "  原说明\n    说明缩进\n末行\n\n",
    expected: {
      expectedVersion: 9, expectedClassroomTaskVersion: 5,
      content: {
        language: " CuStOm-Lang ",
        codeText: "  changed\r\n    code\rtail\n\n",
        submissionNote: "  原说明\r\n    说明缩进\r末行\n\n",
      },
    },
  },
]) {
  test(`a real ${label} edit keeps the current raw draft and the other original fields`, () => {
    expect(
      planSubmissionEdit(captureEditBaseline(), {
        language: " CuStOm-Lang ",
        codeText,
        submissionNote,
      }),
    ).toStrictEqual(expected);
  });
}

test("explicitly clearing a submission note sends an empty string with the original code and language", () => {
  expect(
    planSubmissionEdit(captureEditBaseline(), {
      language: " CuStOm-Lang ",
      codeText: "  first\n    second\ntail\n\n",
      submissionNote: "",
    }),
  ).toStrictEqual({
    expectedVersion: 9, expectedClassroomTaskVersion: 5,
    content: {
      language: " CuStOm-Lang ",
      codeText: "  first\r\n    second\rtail\n\n",
      submissionNote: "",
    },
  });
});

test("a checked record matching the original draft still starts a clean edit on a new version", () => {
  const openingBaseline = captureEditBaseline();
  const draft = Object.freeze({
    language: "python",
    codeText: "fresh\n    server\n",
    submissionNote: "新的\n说明\n",
  });
  const checkedBaseline = captureEditBaseline({
    ...submissionEditSource,
    version: 13,
    contentRevision: 11,
    language: "python",
    content: {
      language: "python",
      codeText: "fresh\r\n    server\r\n",
      submissionNote: "新的\r说明\r",
    },
  });

  expect(openingBaseline).toMatchObject({ version: 9, classroomTaskVersion: 5, contentRevision: 7 });
  expect(isSubmissionEditCurrent(openingBaseline, checkedBaseline)).toBe(false);
  expect(openingBaseline.content.codeText).toBe(
    "  first\r\n    second\rtail\n\n",
  );
  expect(checkedBaseline).toMatchObject({
    version: 13, classroomTaskVersion: 5, contentRevision: 11,
    content: {
      language: "python",
      codeText: "fresh\r\n    server\r\n",
      submissionNote: "新的\r说明\r",
    },
  });
  expect(planSubmissionEdit(checkedBaseline, draft)).toBeNull();
  expect(draft).toStrictEqual({
    language: "python",
    codeText: "fresh\n    server\n",
    submissionNote: "新的\n说明\n",
  });
});

test("a note retyped on the latest record uses the new versions and preserves the latest exact source", () => {
  const draft = Object.freeze({
    language: "pyTHon ",
    codeText: "remote\n    code\ntail\n\n",
    submissionNote: "  本地未保存\n说明\n\n",
  });
  const checkedBaseline = captureEditBaseline({
    ...submissionEditSource,
    version: 14,
    classroomTaskVersion: 8,
    contentRevision: 12,
    language: "pyTHon ",
    content: {
      language: "pyTHon ",
      codeText: "remote\r\n    code\rtail\n\n",
      submissionNote: "服务端\r\n说明\r尾行\n",
    },
  });

  expect(planSubmissionEdit(checkedBaseline, checkedBaseline.content)).toBeNull();
  const retyped = { ...checkedBaseline.content, submissionNote: "  本地未保存\n说明\n\n" };
  expect(planSubmissionEdit(checkedBaseline, retyped)).toStrictEqual({
    expectedVersion: 14, expectedClassroomTaskVersion: 8,
    content: {
      language: "pyTHon ",
      codeText: "remote\r\n    code\rtail\n\n",
      submissionNote: "  本地未保存\n说明\n\n",
    },
  });
  expect(draft).toStrictEqual({
    language: "pyTHon ",
    codeText: "remote\n    code\ntail\n\n",
    submissionNote: "  本地未保存\n说明\n\n",
  });
});

test("late duration keeps the existing second, minute, hour and day boundaries", () => {
  for (const [seconds, label] of [
    [0, "超时不足 1 秒"],
    [59, "超时 59 秒"],
    [60, "超时 1 分钟"],
    [61, "超时 1 分钟 1 秒"],
    [3599, "超时 59 分钟 59 秒"],
    [3600, "超时 1 小时"],
    [3661, "超时 1 小时 1 分钟"],
    [86399, "超时 23 小时 59 分钟"],
    [86400, "超时 1 天"],
    [90061, "超时 1 天 1 小时"],
    [1438856, "超时 16 天 15 小时"],
  ] as const) {
    expect(toDisplayLateDuration(seconds)).toBe(label);
  }
});

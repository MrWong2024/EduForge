import { expect, test } from "@playwright/test";
import { toMyTaskDetailResponse, toStudentDashboardResponse } from "../../lib/api/types-student";
import { allowsClassroomTaskLateSubmission } from "../../lib/classroom-task-allow-late";
import { getStudentTaskCompletionBadge } from "../../lib/ui/status";
import { toDashboardResponse } from "../../lib/api/types-teacher";

const classroom = {
  id: "65ab0011bb22cc33dd44ee57",
  name: "正式班级",
  courseId: "65ab0011bb22cc33dd44ee58",
  status: "ACTIVE",
};
const publishedAt = "2026-10-01T00:00:00.000Z";
const submittedAt = "2026-10-01T12:00:00.000Z";
const publisher = { id: "65ab0011bb22cc33dd44ee56", name: "授课教师" };
// The recently created class has no tasks or submissions yet and is protected from archive suggestions.
const teacherDashboard = {
  classroom: { ...classroom, joinCode: "ABCD12" },
  summary: { studentsCount: 0, publishedTasksCount: 0, lateStudentsTotal: 0, lateSubmissionsTotal: 0 },
  archiveSuggestion: {
    suggested: false,
    reason: null,
    message: null,
    lastSubmissionAt: null,
    latestActiveTaskDueAt: null,
    inactiveDays: null,
  },
  tasks: [],
};

const teacherTask = {
  classroomTaskId: "65ab0011bb22cc33dd44ee59",
  classroomTaskStatus: "ACTIVE",
  taskId: "65ab0011bb22cc33dd44ee5a",
  title: "正式任务",
  publishedAt,
  dueAt: null,
  taskTemplateStatus: "PUBLISHED",
  taskPublisher: publisher,
  submissionsCount: 1,
  distinctStudentsSubmitted: 1,
  lateSubmissionsCount: 0,
  lateDistinctStudentsCount: 0,
  aiFeedback: { pending: 0, running: 0, succeeded: 1, failed: 0, dead: 0, notRequested: 0 },
  topTags: [{ tag: "correctness", count: 1 }],
};
const teacherDashboardWithTask = {
  ...teacherDashboard,
  summary: { ...teacherDashboard.summary, studentsCount: 1, publishedTasksCount: 1 },
  archiveSuggestion: { ...teacherDashboard.archiveSuggestion, lastSubmissionAt: submittedAt, inactiveDays: 0 },
  tasks: [teacherTask],
};

test("teacher dashboard keeps a formal empty task list, zero counts and nullable archive fields", () => {
  const response = toDashboardResponse({
    ...teacherDashboard,
    id: "legacy-classroom",
    name: "旧名称",
    studentsCount: 999,
    publishedTasksCount: 999,
    lateStudentsTotal: 999,
    items: [teacherTask],
    data: teacherDashboardWithTask,
  });
  expect(response).toMatchObject({
    classroom: { id: "65ab0011bb22cc33dd44ee57", name: "正式班级", status: "ACTIVE" },
    summary: { studentsCount: 0, publishedTasksCount: 0, lateStudentsTotal: 0 },
    archiveSuggestion: teacherDashboard.archiveSuggestion,
    tasks: [],
  });
});

test("teacher dashboard reads each task identity and its formal counts and tags", () => {
  const response = toDashboardResponse({
    ...teacherDashboardWithTask,
    tasks: [{
      ...teacherTask,
      id: "legacy-instance",
      name: "旧标题",
      aiFeedback: { ...teacherTask.aiFeedback, SUCCEEDED: 999 },
      aiStatusBreakdown: { SUCCEEDED: 888 },
      topTags: [{ ...teacherTask.topTags[0], name: "旧标签", label: "旧标签" }],
    }],
  });
  expect(response.tasks).toEqual([{
    classroomTaskId: "65ab0011bb22cc33dd44ee59",
    classroomTaskStatus: "ACTIVE",
    title: "正式任务",
    dueAt: null,
    taskTemplateStatus: "PUBLISHED",
    taskPublisher: { id: "65ab0011bb22cc33dd44ee56", name: "授课教师" },
    submissionsCount: 1,
    distinctStudentsSubmitted: 1,
    lateSubmissionsCount: 0,
    lateDistinctStudentsCount: 0,
    aiFeedback: { pending: 0, running: 0, succeeded: 1, failed: 0, dead: 0, notRequested: 0 },
    topTags: [{ tag: "correctness", count: 1 }],
  }]);
});

test("teacher dashboard cannot replace required facts with old list, count, ID or AI paths", () => {
  for (const payload of [
    { data: teacherDashboardWithTask },
    { ...teacherDashboard, tasks: undefined, items: [teacherTask] },
    { ...teacherDashboard, summary: {}, studentsCount: 7 },
    {
      ...teacherDashboardWithTask,
      summary: { ...teacherDashboardWithTask.summary, publishedTasksCount: 2 },
      tasks: [teacherTask, {
        ...teacherTask,
        taskId: "65ab0011bb22cc33dd44ee5c",
        classroomTaskId: null,
        id: "legacy-instance",
      }],
    },
    { ...teacherDashboardWithTask, tasks: [{ ...teacherTask, aiFeedback: { ...teacherTask.aiFeedback, succeeded: undefined, SUCCEEDED: 7 } }] },
  ]) {
    expect(() => toDashboardResponse(payload)).toThrow("Invalid classroom dashboard response");
  }
});

const submissionId = "65ab0011bb22cc33dd44ee55";
const submittedWithoutFeedback = {
  status: "NO_FEEDBACK",
  severity: null,
  source: null,
  latestSubmissionId: submissionId,
  teacherFeedbackCount: 0,
  aiFeedbackCount: 0,
  teacherWorstSeverity: null,
  aiWorstSeverity: null,
};
const notSubmitted = { ...submittedWithoutFeedback, status: "NOT_SUBMITTED", latestSubmissionId: null };

const studentTask = {
  classroomTaskId: teacherTask.classroomTaskId,
  taskId: teacherTask.taskId,
  title: "正式任务",
  publishedAt,
  dueAt: null,
  studentVisibilityStatus: "CURRENT",
  isHistorical: false,
  myLatestSubmission: {
    submissionId,
    attemptNo: 1,
    createdAt: submittedAt,
    aiFeedbackStatus: "NOT_REQUESTED",
  },
  mySubmissionsCount: 1,
  completionStatus: submittedWithoutFeedback,
};
const studentRow = {
  classroom: {
    ...classroom,
    teacher: { ...publisher, employeeNo: null },
    course: { id: classroom.courseId, name: "程序设计", term: "2026 秋", code: "CS101" },
  },
  tasks: [studentTask],
};
const studentDashboard = { items: [studentRow], total: 11, page: 2, limit: 10 };

test("dashboard dates preserve legal null and epoch without accepting malformed deadlines", () => {
  const epoch = "1970-01-01T00:00:00.000Z";
  const readStudentTask = (task: unknown) => toStudentDashboardResponse({
    ...studentDashboard,
    items: [{ ...studentRow, tasks: [task] }],
  }).items[0].tasks[0];
  expect(readStudentTask(studentTask)).toMatchObject({ publishedAt, dueAt: null });
  // A deadline can be changed after submission, including to the Unix epoch.
  expect(readStudentTask({ ...studentTask, dueAt: epoch, studentVisibilityStatus: "HISTORICAL", isHistorical: true }))
    .toMatchObject({ publishedAt, dueAt: epoch });
  expect(toDashboardResponse({ ...teacherDashboardWithTask, tasks: [{ ...teacherTask, dueAt: epoch }] }).tasks[0].dueAt)
    .toBe(epoch);
  for (const date of [undefined, false, "0", [epoch]]) {
    expect(() => readStudentTask({ ...studentTask, dueAt: date })).toThrow("Invalid student dashboard response");
    expect(() => toDashboardResponse({ ...teacherDashboardWithTask, tasks: [{ ...teacherTask, dueAt: date }] }))
      .toThrow("Invalid classroom dashboard response");
  }
});

test("student dashboard reads official nested classroom, task, submission and completion state", () => {
  const { items: [row], ...page } = toStudentDashboardResponse({
    ...studentDashboard,
    data: { items: [], total: 0, page: 7, limit: 1 },
    items: [{
      ...studentRow,
      classroomId: "legacy-classroom",
      classroomName: "旧班级",
      courseId: "legacy-course",
      status: "ARCHIVED",
      tasks: [
        {
          ...studentTask,
          id: "legacy-instance",
          name: "旧任务",
          aiFeedbackStatus: "SUCCEEDED",
          latest: { id: "legacy-submission" },
          myLatestSubmission: { ...studentTask.myLatestSubmission, id: "legacy-submission" },
        },
        {
          ...studentTask,
          classroomTaskId: "65ab0011bb22cc33dd44ee5b",
          taskId: "65ab0011bb22cc33dd44ee5c",
          publishedAt: "2026-09-30T00:00:00.000Z",
          myLatestSubmission: null,
          mySubmissionsCount: 0,
          aiFeedbackStatus: "SUCCEEDED",
          completionStatus: notSubmitted,
        },
      ],
    }],
  });
  expect(page).toEqual({ total: 11, page: 2, limit: 10 });
  expect(row).toMatchObject({
    classroomId: "65ab0011bb22cc33dd44ee57",
    classroomName: "正式班级",
    courseId: "65ab0011bb22cc33dd44ee58",
    status: "ACTIVE",
    teacher: { id: "65ab0011bb22cc33dd44ee56", name: "授课教师", employeeNo: null },
    course: { id: "65ab0011bb22cc33dd44ee58", name: "程序设计", term: "2026 秋", code: "CS101" },
  });
  expect(row.tasks[0]).toMatchObject({
    classroomTaskId: "65ab0011bb22cc33dd44ee59",
    taskId: "65ab0011bb22cc33dd44ee5a",
    title: "正式任务",
    dueAt: null,
    myLatestSubmission: {
      submissionId: "65ab0011bb22cc33dd44ee55",
      attemptNo: 1,
      createdAt: "2026-10-01T12:00:00.000Z",
      aiFeedbackStatus: "NOT_REQUESTED",
    },
    completionStatus: submittedWithoutFeedback,
  });
  expect(row.tasks[1]).toMatchObject({
    classroomTaskId: "65ab0011bb22cc33dd44ee5b",
    taskId: "65ab0011bb22cc33dd44ee5c",
    myLatestSubmission: null,
    mySubmissionsCount: 0,
    completionStatus: notSubmitted,
  });
  expect(row.tasks[0]).not.toHaveProperty("aiFeedbackStatus");
  expect(row.tasks[1]).not.toHaveProperty("aiFeedbackStatus");
});

test("student dashboard rejects legacy-only and malformed pages and preserves genuine empty pages", () => {
  for (const payload of [
    [studentRow],
    { data: studentDashboard },
    { ...studentDashboard, items: null, data: studentDashboard },
    { ...studentDashboard, page: "2", data: studentDashboard },
    { ...studentDashboard, items: [{ classroomId: classroom.id, classroomName: classroom.name, status: "ACTIVE", tasks: [] }] },
    { ...studentDashboard, items: [{ ...studentRow, tasks: [{ ...studentTask, classroomTaskId: undefined, id: "legacy-instance" }] }] },
    { ...studentDashboard, items: [{ ...studentRow, tasks: [{ ...studentTask, myLatestSubmission: { id: "legacy-submission", attemptNo: 1 } }] }] },
  ]) {
    expect(() => toStudentDashboardResponse(payload)).toThrow("Invalid student dashboard response");
  }
  expect(toStudentDashboardResponse({ items: [], total: 0, page: 2, limit: 10, data: studentDashboard }))
    .toEqual({ items: [], total: 0, page: 2, limit: 10 });
});

const emptyFeedbackSummary = { totalItems: 0, topTags: [], severityBreakdown: { INFO: 0, WARN: 0, ERROR: 0 } };
const taskDetailSubmission = {
  submissionId,
  attemptNo: 1,
  aiFeedbackStatus: "NOT_REQUESTED",
  feedbackSummary: emptyFeedbackSummary,
};
const myTask = {
  classroom,
  classroomTask: {
    id: teacherTask.classroomTaskId,
    classroomId: classroom.id,
    taskId: teacherTask.taskId,
    status: "ACTIVE",
    publishedAt,
  },
  task: { id: teacherTask.taskId, title: "正式任务", description: "任务说明", knowledgeModule: "输入与输出", status: "PUBLISHED" },
  me: { studentId: "65ab0011bb22cc33dd44ee5d" },
  submissions: [{
    id: submissionId,
    attemptNo: 1,
    createdAt: submittedAt,
    aiFeedbackStatus: "NOT_REQUESTED",
    feedbackSummary: emptyFeedbackSummary,
  }],
  latest: taskDetailSubmission,
  completionStatus: submittedWithoutFeedback,
  participationStatus: {
    reason: "ACTIVE",
    readOnly: false,
    canSubmit: true,
    canRequestAiFeedback: true,
    message: null,
  },
};

test("student task detail keeps its own latest and participation projections", () => {
  const response = toMyTaskDetailResponse({
    ...myTask,
    myLatestSubmission: { id: "legacy-submission", aiFeedbackStatus: "SUCCEEDED" },
    allowLate: true,
    data: { ...myTask, latest: null, completionStatus: notSubmitted },
  });
  expect(response.latest).toBe(myTask.latest);
  expect(response.latest).not.toHaveProperty("feedbackItems");
  expect(response.submissions[0]).not.toHaveProperty("feedbackItems");
  expect(response.classroomTask.settings.allowLate).toBeUndefined();
  expect(response.completionStatus).toEqual(submittedWithoutFeedback);
  expect(response.participationStatus).toEqual(myTask.participationStatus);

  expect(toMyTaskDetailResponse({ ...myTask, latest: null, completionStatus: notSubmitted, submissions: [] }))
    .toMatchObject({ latest: null, completionStatus: notSubmitted, submissions: [], submissionHistoryIds: [] });
  expect(toMyTaskDetailResponse({ ...myTask, latest: { id: "legacy-submission" } }).latest).toBeUndefined();
  expect(toMyTaskDetailResponse({ ...myTask, latest: undefined, myLatestSubmission: studentTask.myLatestSubmission }).latest)
    .toBeUndefined();
  expect(() => toMyTaskDetailResponse({ data: myTask })).toThrow("Invalid classroom response");
});

const readCompletionFromDashboardAndDetail = (
  completionStatus: unknown,
  submissionFeedback: Pick<typeof taskDetailSubmission, "aiFeedbackStatus" | "feedbackSummary"> | null,
) => [
  toMyTaskDetailResponse({
    ...myTask,
    latest: submissionFeedback && { ...myTask.latest, ...submissionFeedback },
    submissions: submissionFeedback ? [{ ...myTask.submissions[0], ...submissionFeedback }] : [],
    completionStatus,
  }).completionStatus,
  toStudentDashboardResponse({
    ...studentDashboard,
    items: [{
      ...studentRow,
      tasks: [{
        ...studentTask,
        myLatestSubmission: submissionFeedback && {
          ...studentTask.myLatestSubmission,
          aiFeedbackStatus: submissionFeedback.aiFeedbackStatus,
        },
        mySubmissionsCount: submissionFeedback ? 1 : 0,
        completionStatus,
      }],
    }],
  }).items[0].tasks[0].completionStatus,
];

test("student dashboard and detail read the formal completion facts", () => {
  const successfulAiReview = {
    aiFeedbackStatus: "SUCCEEDED",
    feedbackSummary: { totalItems: 1, topTags: [], severityBreakdown: { INFO: 0, WARN: 0, ERROR: 1 } },
  };
  const aiOnly = {
    ...submittedWithoutFeedback,
    status: "UNQUALIFIED",
    severity: "ERROR",
    source: "AI",
    aiFeedbackCount: 1,
    aiWorstSeverity: "ERROR",
  };
  const qualifiedByTeacher = {
    ...aiOnly,
    status: "QUALIFIED",
    severity: "INFO",
    source: "TEACHER",
    teacherFeedbackCount: 1,
    teacherWorstSeverity: "INFO",
  };
  for (const [status, submissionFeedback, badge] of [
    [notSubmitted, null, { label: "未提交" }],
    [submittedWithoutFeedback, taskDetailSubmission, { label: "暂无反馈" }],
    [aiOnly, successfulAiReview, { label: "不合格", title: "AI 反馈判定为不合格" }],
    [qualifiedByTeacher, successfulAiReview, { label: "已合格", title: "教师反馈判定为合格" }],
  ] as const) {
    const received = readCompletionFromDashboardAndDetail(status, submissionFeedback);
    expect(received).toEqual([status, status]);
    expect(received.map(getStudentTaskCompletionBadge)).toMatchObject([badge, badge]);
  }
  for (const malformed of [
    { status: "QUALIFIED" },
    { ...qualifiedByTeacher, status: "UNKNOWN" },
    { ...qualifiedByTeacher, source: "SYSTEM" },
  ]) {
    for (const status of readCompletionFromDashboardAndDetail(malformed, successfulAiReview)) {
      expect(status).toBeUndefined();
      expect(getStudentTaskCompletionBadge(status).label).toBe("暂无结论");
    }
  }
});

test("student dashboard and detail preserve feedback counts when no severity is usable", () => {
  // handoff-frontend-api-map.md documents NO_FEEDBACK when existing records yield no usable conclusion.
  const noUsableFeedback = { ...submittedWithoutFeedback, teacherFeedbackCount: 3, aiFeedbackCount: 1 };
  const received = readCompletionFromDashboardAndDetail(noUsableFeedback, {
    aiFeedbackStatus: "SUCCEEDED",
    feedbackSummary: { ...emptyFeedbackSummary, totalItems: 1 },
  });
  expect(received).toEqual([noUsableFeedback, noUsableFeedback]);
  expect(received.map(getStudentTaskCompletionBadge)).toMatchObject([{ label: "暂无反馈" }, { label: "暂无反馈" }]);
});

test("student dashboard reads formal visibility and history flags", () => {
  const readWithVisibility = (studentVisibilityStatus: unknown, isHistorical: unknown, dueAt: string | null = null) =>
    toStudentDashboardResponse({
      ...studentDashboard,
      items: [{ ...studentRow, tasks: [{ ...studentTask, dueAt, studentVisibilityStatus, isHistorical }] }],
    }).items[0].tasks[0];

  // On November 15, the two dated tasks are 5 and 35 days past their deadlines.
  for (const [status, isHistorical, dueAt] of [
    ["CURRENT", false, null],
    ["RECENTLY_EXPIRED", false, "2026-11-10T00:00:00.000Z"],
    ["HISTORICAL", true, "2026-10-11T00:00:00.000Z"],
  ] as const) {
    expect(readWithVisibility(status, isHistorical, dueAt)).toMatchObject({ studentVisibilityStatus: status, isHistorical });
  }
  for (const [status, isHistorical] of [
    ["CURRENT", null], ["CURRENT", undefined], [undefined, false],
  ]) {
    expect(() => readWithVisibility(status, isHistorical)).toThrow("Invalid student dashboard response");
  }
});

test("student task detail requires boolean participation flags and a nullable message", () => {
  for (const malformed of [
    { ...myTask.participationStatus, readOnly: undefined },
    { ...myTask.participationStatus, canSubmit: "true" },
    { ...myTask.participationStatus, canRequestAiFeedback: 1 },
    { ...myTask.participationStatus, message: [] },
  ]) {
    expect(toMyTaskDetailResponse({ ...myTask, participationStatus: malformed }).participationStatus)
      .toBeUndefined();
  }
});

test("student task detail distinguishes omitted, boolean, and invalid late settings", () => {
  const withSettings = (settings: unknown) =>
    toMyTaskDetailResponse({ ...myTask, classroomTask: { ...myTask.classroomTask, settings } });

  for (const settings of [undefined, {}]) {
    const { allowLate } = withSettings(settings).classroomTask.settings;
    expect(allowLate).toBeUndefined();
    expect(allowsClassroomTaskLateSubmission(allowLate)).toBe(true);
  }
  for (const allowLate of [true, false]) {
    const { allowLate: parsed } = withSettings({ allowLate }).classroomTask.settings;
    expect(parsed).toBe(allowLate);
    expect(allowsClassroomTaskLateSubmission(parsed)).toBe(allowLate);
  }
  for (const settings of [null, [], { allowLate: null }, { allowLate: "true" }, { allowLate: [true] }]) {
    expect(() => withSettings(settings)).toThrow("Invalid classroom task response");
  }
});

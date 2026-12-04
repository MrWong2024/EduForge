import { expect, test } from "@playwright/test";
import { toMyTaskDetailResponse, toStudentDashboardResponse } from "../../lib/api/types-student";
import { toDashboardResponse } from "../../lib/api/types-teacher";

const classroom = { id: "classroom-a", name: "正式班级", courseId: "course-a", status: "ACTIVE" };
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
  classroomTaskId: "instance-a",
  classroomTaskStatus: "ACTIVE",
  taskId: "template-a",
  title: "正式任务",
  dueAt: null,
  taskTemplateStatus: null,
  taskPublisher: null,
  submissionsCount: 0,
  distinctStudentsSubmitted: 0,
  lateSubmissionsCount: 0,
  lateDistinctStudentsCount: 0,
  aiFeedback: { pending: 0, running: 0, succeeded: 0, failed: 0, dead: 0, notRequested: 0 },
  topTags: [{ tag: "correctness", count: 0 }],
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
    data: { ...teacherDashboard, tasks: [teacherTask] },
  });
  expect(response).toMatchObject({
    classroom: { id: classroom.id, name: classroom.name, status: "ACTIVE" },
    summary: { studentsCount: 0, publishedTasksCount: 0, lateStudentsTotal: 0 },
    archiveSuggestion: teacherDashboard.archiveSuggestion,
    tasks: [],
  });
});

test("teacher dashboard reads each task identity and its formal counts and tags", () => {
  const response = toDashboardResponse({
    ...teacherDashboard,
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
    classroomTaskId: "instance-a",
    classroomTaskStatus: "ACTIVE",
    title: "正式任务",
    dueAt: null,
    taskTemplateStatus: null,
    taskPublisher: null,
    submissionsCount: 0,
    distinctStudentsSubmitted: 0,
    lateSubmissionsCount: 0,
    lateDistinctStudentsCount: 0,
    aiFeedback: teacherTask.aiFeedback,
    topTags: [{ tag: "correctness", count: 0 }],
  }]);
});

test("teacher dashboard cannot replace required facts with old list, count, ID or AI paths", () => {
  for (const payload of [
    { data: { ...teacherDashboard, tasks: [teacherTask] } },
    { ...teacherDashboard, tasks: undefined, items: [teacherTask] },
    { ...teacherDashboard, summary: {}, studentsCount: 7 },
    { ...teacherDashboard, tasks: [teacherTask, { ...teacherTask, classroomTaskId: null, id: "legacy-instance" }] },
    { ...teacherDashboard, tasks: [{ ...teacherTask, aiFeedback: { ...teacherTask.aiFeedback, succeeded: undefined, SUCCEEDED: 7 } }] },
  ]) {
    expect(() => toDashboardResponse(payload)).toThrow("Invalid classroom dashboard response");
  }
});

const submittedWithoutFeedback = {
  status: "NO_FEEDBACK",
  severity: null,
  source: null,
  latestSubmissionId: "submission-a",
  teacherFeedbackCount: 0,
  aiFeedbackCount: 0,
  teacherWorstSeverity: null,
  aiWorstSeverity: null,
};
const notSubmitted = { ...submittedWithoutFeedback, status: "NOT_SUBMITTED", latestSubmissionId: null };

const studentTask = {
  classroomTaskId: "instance-a",
  taskId: "template-a",
  title: "正式任务",
  publishedAt: null,
  dueAt: null,
  studentVisibilityStatus: "CURRENT",
  isHistorical: false,
  myLatestSubmission: {
    submissionId: "submission-a",
    attemptNo: 2,
    createdAt: "2026-10-01T12:00:00.000Z",
    aiFeedbackStatus: "NOT_REQUESTED",
  },
  mySubmissionsCount: 1,
  completionStatus: submittedWithoutFeedback,
};
const studentRow = {
  classroom: {
    ...classroom,
    teacher: { id: "teacher-a", name: null, employeeNo: null },
    course: { id: "course-a", name: null, term: null, code: null },
  },
  tasks: [studentTask],
};
const studentDashboard = { items: [studentRow], total: 23, page: 2, limit: 10 };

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
          classroomTaskId: "instance-b",
          myLatestSubmission: null,
          mySubmissionsCount: 0,
          aiFeedbackStatus: "SUCCEEDED",
          completionStatus: notSubmitted,
        },
      ],
    }],
  });
  expect(page).toEqual({ total: 23, page: 2, limit: 10 });
  expect(row).toMatchObject({
    classroomId: "classroom-a",
    classroomName: "正式班级",
    courseId: "course-a",
    status: "ACTIVE",
    teacher: studentRow.classroom.teacher,
    course: studentRow.classroom.course,
  });
  expect(row.tasks[0]).toMatchObject({
    classroomTaskId: "instance-a",
    title: "正式任务",
    dueAt: null,
    myLatestSubmission: studentTask.myLatestSubmission,
    completionStatus: submittedWithoutFeedback,
  });
  expect(row.tasks[1]).toMatchObject({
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
    { ...studentDashboard, items: [{ ...studentRow, tasks: [{ ...studentTask, myLatestSubmission: { id: "legacy-submission", attemptNo: 2 } }] }] },
  ]) {
    expect(() => toStudentDashboardResponse(payload)).toThrow("Invalid student dashboard response");
  }
  expect(toStudentDashboardResponse({ items: [], total: 0, page: 2, limit: 10, data: studentDashboard }))
    .toEqual({ items: [], total: 0, page: 2, limit: 10 });
});

const myTask = {
  classroom,
  classroomTask: { id: "instance-a", status: "ACTIVE" },
  task: { title: "正式任务", description: "任务说明", knowledgeModule: "输入与输出" },
  me: { studentId: "student-a" },
  submissions: [{ id: "submission-a", attemptNo: 2 }],
  latest: { submissionId: "submission-a", attemptNo: 2, aiFeedbackStatus: "NOT_REQUESTED" },
  completionStatus: submittedWithoutFeedback,
  participationStatus: {
    reason: "ACTIVE",
    readOnly: false,
    canSubmit: true,
    canRequestAiFeedback: true,
    message: null,
  },
};

test("student task detail keeps its own latest projection and exact participation reasons", () => {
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

  for (const reason of ["TASK_NOT_PUBLISHED", " ACTIVE ", "active", undefined]) {
    expect(toMyTaskDetailResponse({
      ...myTask,
      participationStatus: { ...myTask.participationStatus, reason },
    }).participationStatus).toBeUndefined();
  }
  expect(toMyTaskDetailResponse({ ...myTask, latest: null, completionStatus: notSubmitted, submissions: [] }))
    .toMatchObject({ latest: null, completionStatus: notSubmitted, submissions: [], submissionsAvailable: true });
  expect(toMyTaskDetailResponse({ ...myTask, latest: { id: "legacy-submission" } }).latest).toBeUndefined();
  expect(toMyTaskDetailResponse({ ...myTask, latest: undefined, myLatestSubmission: studentTask.myLatestSubmission }).latest)
    .toBeUndefined();
  expect(() => toMyTaskDetailResponse({ data: myTask })).toThrow("Invalid classroom response");
});

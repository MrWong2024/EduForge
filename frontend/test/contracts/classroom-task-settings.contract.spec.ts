import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  readPublishedClassroomTask,
  toClassroomTask,
  toClassroomTaskSummary,
  toClassroomTasksResponse,
} from "../../lib/api/types-teacher";
import {
  ClassroomTaskInstanceLabel,
  updateClassroomTaskDeletions,
} from "../../components/teacher/ClassroomTaskListInteractions";
import {
  buildClassroomTaskSettingsRequest,
  canEditClassroomTaskSettings,
  getClassroomTaskSubmissionWindowStatus,
  readSavedClassroomTaskSettings,
  toClassroomTaskDueAtLocalValue,
  toClassroomTaskSettingsBaseline,
  type ClassroomTaskSettingsDraft,
} from "../../lib/classroom-task-settings";

const teacherId = "64aa0011bb22cc33dd44ee99";
const created = {
  version: 0,
  createdBy: teacherId,
  taskPublisher: { id: "64aa0011bb22cc33dd44ee98" },
  createdAt: "2026-11-22T01:43:00.000Z",
  updatedAt: "2026-11-22T01:43:00.000Z",
};

test("publish receipt confirms the target and each explicitly sent setting", () => {
  const classroomId = "64aa0011bb22cc33dd44ee55";
  const taskId = "64aa0011bb22cc33dd44ee56";
  const id = "64aa0011bb22cc33dd44ee57";
  const request = {
    taskId: taskId.toUpperCase(), expectedTaskVersion: 5,
    dueAt: "2026-11-22T09:43:00+08:00", settings: { allowLate: false },
  };
  const receipt = {
    ...created,
    id, classroomId, taskId, dueAt: "2026-11-22T01:43:00.000Z", status: "ACTIVE",
    publishedAt: "2026-11-22T01:43:00.000Z",
    settings: { allowLate: false },
    task: { title: "新任务", description: "提交答复", knowledgeModule: "数组", status: "PUBLISHED" },
  };
  expect(readPublishedClassroomTask(receipt, classroomId.toUpperCase(), request, teacherId.toUpperCase()))
    .toEqual({ id, version: 0, dueAt: receipt.dueAt, allowLate: false });
  for (const invalid of [
    { id: "bad" }, { classroomId: id }, { taskId: id }, { status: "CLOSED" },
    { settings: {} }, { settings: { allowLate: true } }, { dueAt: undefined },
    { dueAt: "2026-11-22T01:44:00Z" }, { version: 5 }, { createdBy: created.taskPublisher.id },
  ]) {
    expect(() => readPublishedClassroomTask({ ...receipt, ...invalid }, classroomId, request, teacherId)).toThrow();
  }
  expect(readPublishedClassroomTask(
    { ...receipt, dueAt: undefined },
    classroomId,
    { taskId, expectedTaskVersion: 5, settings: { allowLate: false } },
    teacherId,
  )).toEqual({ id, version: 0, dueAt: undefined, allowLate: false });
});

test("publishing without a deadline confirms the receipt omits the deadline", () => {
  const classroomId = "64aa0011bb22cc33dd44ee51";
  const taskId = "64aa0011bb22cc33dd44ee52";
  const id = "64aa0011bb22cc33dd44ee53";
  const request = { taskId, expectedTaskVersion: 0, settings: { allowLate: true } };
  const receipt = {
    ...created,
    id, classroomId, taskId, status: "ACTIVE", settings: { allowLate: true },
    publishedAt: "2026-11-22T01:43:00.000Z",
    task: { title: "新任务", description: "提交答复", knowledgeModule: "数组", status: "PUBLISHED" },
  };
  expect(() => readPublishedClassroomTask(
    { ...receipt, dueAt: "2026-11-22T01:43:00.000Z" }, classroomId, request, teacherId,
  )).toThrow("Unexpected classroom task publish response");
  expect(readPublishedClassroomTask(receipt, classroomId, request, teacherId))
    .toEqual({ id, version: 0, dueAt: undefined, allowLate: true });
  expect(toClassroomTask({ ...receipt, task: { ...receipt.task, status: "ARCHIVED" } }).taskStatus)
    .toBe("ARCHIVED");
});

const originalTimeZone = process.env.TZ;
const baseline: ClassroomTaskSettingsDraft = {
  dueAtLocal: "2026-11-21T18:11",
  allowLate: true,
};
const changedLocalDueAt = "2026-11-22T09:43";
const task = {
  title: "已发布任务",
  description: "输入并输出结果。",
  knowledgeModule: "输入与输出",
  status: "PUBLISHED",
};
const classroomTaskId = "64aa0011bb22cc33dd44ae01";
const classroomId = "64aa0011bb22cc33dd44ce01";

const classroomTask = {
  ...created,
  id: classroomTaskId,
  classroomId,
  taskId: "64aa0011bb22cc33dd44ee01",
  status: "ACTIVE",
  publishedAt: "2026-11-22T01:43:00.000Z",
  settings: { allowLate: true },
  task,
};
const updatedTask = { ...classroomTask, version: 1, updatedAt: "2026-11-22T01:44:00.000Z" };
const changedSwitch = { ...updatedTask, settings: { allowLate: false } };

test("classroom task write receipts require an official scalar deadline when present", () => {
  const epoch = "1970-01-01T00:00:00.000Z";
  const receipt = { ...classroomTask, settings: { allowLate: false } };
  const request = { taskId: receipt.taskId, expectedTaskVersion: 5, settings: { allowLate: false } };
  expect(readPublishedClassroomTask(receipt, classroomId, request, teacherId))
    .toEqual({ id: receipt.id, version: 0, dueAt: undefined, allowLate: false });
  const withDeadline = toClassroomTaskSummary({ ...receipt, dueAt: epoch });
  const saved = readSavedClassroomTaskSettings(changedSwitch, withDeadline, { dueAt: null });
  expect(toClassroomTaskSettingsBaseline(saved))
    .toMatchObject({ dueAtLocal: "", allowLate: false });
  const opening = toClassroomTaskSummary(classroomTask);
  expect(readSavedClassroomTaskSettings(changedSwitch, opening, { allowLate: false }).version).toBe(1);
  for (const invalid of [
    { dueAt: null }, { dueAt: "0" }, { dueAt: false }, { dueAt: [epoch] },
  ]) {
    expect(() => readPublishedClassroomTask({ ...receipt, ...invalid }, classroomId, request, teacherId))
      .toThrow("Invalid classroom task response");
    expect(() => readSavedClassroomTaskSettings({ ...changedSwitch, ...invalid }, opening, { allowLate: false }))
      .toThrow("Invalid classroom task response");
  }
});

test("classroom task list, detail and publish receipts take the instance and template from their official fields", () => {
  const instance = {
    ...classroomTask,
    settings: { allowLate: false },
    classroomTaskId: "64aa0011bb22cc33dd44ae02",
    taskStatus: "ARCHIVED",
    allowLate: true,
    task: { ...task, id: "64aa0011bb22cc33dd44ee02", publishedAt: "2025-01-01T00:00:00Z" },
  };
  const page = { items: [instance], page: 2, total: 51, limit: 50 };
  const oldInstance = { ...instance, id: undefined };
  const oldTemplate = { ...instance, taskId: undefined };
  expect(toClassroomTasksResponse({ ...page, data: { ...page, items: [oldInstance] } }).items[0])
    .toMatchObject({ classroomTaskId: instance.id, taskId: instance.taskId, version: 0, taskStatus: "PUBLISHED", allowLate: false, publishedAt: instance.publishedAt });
  expect(toClassroomTask(instance).id).toBe(instance.id);
  expect(toClassroomTaskSummary(instance).classroomTaskId).toBe(instance.id);
  for (const read of [toClassroomTask, toClassroomTaskSummary]) {
    expect(read(instance)).toMatchObject({ taskId: instance.taskId, version: 0, taskStatus: "PUBLISHED", allowLate: false });
    expect(() => read({ ...instance, id: "bad" })).toThrow("Invalid classroom task response");
    expect(() => read(oldInstance)).toThrow("Invalid classroom task response");
    expect(() => read(oldTemplate)).toThrow("Invalid classroom task response");
    expect(() => read({ data: instance })).toThrow();
    expect(() => read({ ...instance, settings: undefined })).toThrow("Invalid classroom task response");
    expect(read({ ...instance, settings: {} }).allowLate).toBeUndefined();
    expect(read(instance).dueAt).toBeUndefined();
    expect(() => read({ ...instance, dueAt: [] })).toThrow("Invalid classroom task response");
  }
  expect(() => toClassroomTask({ ...instance, task: { ...instance.task, status: undefined } })).toThrow();
  expect(() => toClassroomTasksResponse([instance])).toThrow();
  expect(() => toClassroomTasksResponse({ data: page })).toThrow();
  expect(() => toClassroomTasksResponse({ ...page, total: 52, items: [instance, oldInstance] })).toThrow();
  expect(toClassroomTasksResponse({ ...page, page: 3, items: [], data: page }).items).toEqual([]);
});

test("the detail, layout and settings receipt match both mixed-case classroom task IDs", () => {
  const route = { classroomId: "64Aa0011bB22cC33dD44cE01", classroomTaskId: "64Aa0011bB22cC33dD44aE01" };
  const opening = { ...toClassroomTaskSummary(classroomTask), ...route };
  expect(toClassroomTask(changedSwitch, route)).toMatchObject({ id: classroomTaskId, classroomId, title: task.title });
  expect(readSavedClassroomTaskSettings(changedSwitch, opening, { allowLate: false }).allowLate)
    .toBe(false);
  for (const separate of [
    { ...route, classroomId: "64Aa0011bB22cC33dD44cE02" },
    { ...route, classroomTaskId: "64Aa0011bB22cC33dD44aE02" },
  ]) {
    expect(() => toClassroomTask(changedSwitch, separate)).toThrow("Invalid classroom task response");
    expect(() => readSavedClassroomTaskSettings(changedSwitch, { ...opening, ...separate }, { allowLate: false }))
      .toThrow("Unexpected classroom task settings response");
  }
});

test.beforeAll(() => {
  process.env.TZ = "Asia/Shanghai";
});

test.afterAll(() => {
  if (originalTimeZone === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = originalTimeZone;
  }
});

test("an archived classroom blocks submission on open, late-allowed, and closed tasks", () => {
  const expired = "2000-01-01T00:00:00.000Z";
  const archivedWindows = [
    getClassroomTaskSubmissionWindowStatus(true, "ACTIVE", null, false),
    getClassroomTaskSubmissionWindowStatus(true, "ACTIVE", expired, true),
    getClassroomTaskSubmissionWindowStatus(true, "CLOSED", null, true),
  ];

  for (const window of archivedWindows) {
    expect(window).toMatchObject({
      label: "不可提交",
      title: "班级已归档，学生不能新提交。",
    });
  }
});

test("an active classroom keeps the instance submission window rules", () => {
  const expired = "2000-01-01T00:00:00.000Z";
  expect(
    getClassroomTaskSubmissionWindowStatus(false, "ACTIVE", null, false).label,
  ).toBe("可提交");
  expect(
    getClassroomTaskSubmissionWindowStatus(false, "ACTIVE", expired, true).label,
  ).toBe("允许迟交");
  expect(
    getClassroomTaskSubmissionWindowStatus(false, "ACTIVE", expired, undefined).label,
  ).toBe("允许迟交");
  expect(
    getClassroomTaskSubmissionWindowStatus(false, "ACTIVE", expired, false)
      .label,
  ).toBe("不可提交");
  expect(
    getClassroomTaskSubmissionWindowStatus(false, "CLOSED", null, true).label,
  ).toBe("不可提交");
});

test("switch-only edit omits a deadline whose original instant includes seconds and milliseconds", () => {
  const dueAtLocal = toClassroomTaskDueAtLocalValue(
    "2026-11-21T10:11:37.456Z",
  );
  expect(dueAtLocal).toBe("2026-11-21T18:11");
  expect(
    buildClassroomTaskSettingsRequest(
      { dueAtLocal, allowLate: true },
      { dueAtLocal, allowLate: false },
    ),
  ).toStrictEqual({ kind: "changed", payload: { allowLate: false } });
});

test("date-only edit sends the new local minute as an ISO instant without allowLate", () => {
  expect(
    buildClassroomTaskSettingsRequest(baseline, {
      ...baseline,
      dueAtLocal: changedLocalDueAt,
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { dueAt: "2026-11-22T01:43:00.000Z" },
  });
});

test("explicitly clearing an existing deadline sends only null", () => {
  expect(
    buildClassroomTaskSettingsRequest(baseline, {
      ...baseline,
      dueAtLocal: "",
    }),
  ).toStrictEqual({ kind: "changed", payload: { dueAt: null } });
});

test("editing both settings includes both changed keys and preserves false", () => {
  expect(
    buildClassroomTaskSettingsRequest(baseline, {
      dueAtLocal: changedLocalDueAt,
      allowLate: false,
    }),
  ).toStrictEqual({
    kind: "changed",
    payload: { dueAt: "2026-11-22T01:43:00.000Z", allowLate: false },
  });
});

test("switch-only edit with no original deadline never adds dueAt", () => {
  expect(toClassroomTaskDueAtLocalValue(undefined)).toBe("");
  expect(
    buildClassroomTaskSettingsRequest(
      { dueAtLocal: "", allowLate: true },
      { dueAtLocal: "", allowLate: false },
    ),
  ).toStrictEqual({ kind: "changed", payload: { allowLate: false } });
});

test("untouched and restored drafts produce no request", () => {
  expect(buildClassroomTaskSettingsRequest(baseline, { ...baseline })).toStrictEqual(
    { kind: "unchanged" },
  );
  const edited = { dueAtLocal: changedLocalDueAt, allowLate: false };
  expect(buildClassroomTaskSettingsRequest(baseline, edited).kind).toBe("changed");
  expect(
    buildClassroomTaskSettingsRequest(baseline, {
      ...edited,
      dueAtLocal: baseline.dueAtLocal,
    }),
  ).toStrictEqual({ kind: "changed", payload: { allowLate: false } });
  const restored = { ...edited, ...baseline };
  expect(buildClassroomTaskSettingsRequest(baseline, restored)).toStrictEqual({
    kind: "unchanged",
  });
  expect(
    buildClassroomTaskSettingsRequest(
      { dueAtLocal: "", allowLate: false },
      { dueAtLocal: "", allowLate: false },
    ),
  ).toStrictEqual({ kind: "unchanged" });
});

test("reopening uses both values from the saved instance response", () => {
  const opening = toClassroomTaskSummary({ ...classroomTask, status: "CLOSED", version: 3 });
  const dueAt = "2026-11-22T01:43:00.000Z";
  const record = readSavedClassroomTaskSettings(
    { ...changedSwitch, status: "CLOSED", version: 4, dueAt },
    opening,
    { dueAt, allowLate: false },
  );
  expect(record).toMatchObject({ classroomTaskId, version: 4, status: "CLOSED", dueAt });
  const saved = toClassroomTaskSettingsBaseline(record);
  expect(saved).toStrictEqual({
    dueAtLocal: "2026-11-22T09:43",
    allowLate: false,
  });
  expect(buildClassroomTaskSettingsRequest(saved, { ...saved })).toStrictEqual({
    kind: "unchanged",
  });
  expect(
    buildClassroomTaskSettingsRequest(saved, { ...saved, allowLate: true }),
  ).toStrictEqual({ kind: "changed", payload: { allowLate: true } });
});

test("an absent deadline in the saved instance becomes an empty opening value", () => {
  const record = readSavedClassroomTaskSettings(
    changedSwitch, toClassroomTaskSummary(classroomTask), { allowLate: false },
  );
  const saved = toClassroomTaskSettingsBaseline(record);
  expect(saved).toStrictEqual({ dueAtLocal: "", allowLate: false });
  expect(buildClassroomTaskSettingsRequest(saved, { ...saved })).toStrictEqual({
    kind: "unchanged",
  });
});

test("a settings write confirms a changed switch only from the nested value", () => {
  const opening = toClassroomTaskSummary(classroomTask);
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, opening, { allowLate: false });
  expect(read({ ...changedSwitch, allowLate: true }).allowLate).toBe(false);
  expect(() => read({ ...changedSwitch, settings: undefined, allowLate: false }))
    .toThrow("Invalid classroom task response");
  for (const settings of [{}, { allowLate: true }]) {
    expect(() => read({ ...changedSwitch, settings, allowLate: false }))
      .toThrow("Unexpected classroom task settings response");
  }
  expect(() => read({ data: changedSwitch })).toThrow();
});

test("a settings write confirms the requested cutoff time from its official deadline", () => {
  const dueAt = "2026-11-22T09:43:00+08:00";
  const opening = toClassroomTaskSummary(classroomTask);
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, opening, { dueAt });
  expect(toClassroomTaskSettingsBaseline(read({ ...updatedTask, dueAt: "2026-11-22T01:43:00.000Z" })).dueAtLocal)
    .toBe("2026-11-22T09:43");
  for (const value of [undefined, null, "2026-11-22T01:44:00.000Z", "invalid", { value: dueAt }]) {
    expect(() => read({ ...updatedTask, dueAt: value, data: { dueAt } })).toThrow();
  }
});

test("a clear request is confirmed only by omission of the deadline in the full receipt", () => {
  const dueAt = "2026-11-22T01:43:00.000Z";
  const opening = toClassroomTaskSummary({ ...classroomTask, dueAt });
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, opening, { dueAt: null });
  expect(toClassroomTaskSettingsBaseline(read(updatedTask)).dueAtLocal).toBe("");
  expect(() => read({ ...updatedTask, dueAt: null })).toThrow("Invalid classroom task response");
  expect(() => read({ ...updatedTask, dueAt }))
    .toThrow("Unexpected classroom task settings response");
});

test("a response for a different instance cannot supply the opening baseline", () => {
  expect(() =>
    readSavedClassroomTaskSettings(
      { ...changedSwitch, id: "64aa0011bb22cc33dd44ae02" },
      toClassroomTaskSummary(classroomTask),
      { allowLate: false },
    ),
  ).toThrow("Unexpected classroom task settings response");
});

test("only exact active and closed instances can edit settings and accept settings receipts", () => {
  expect(canEditClassroomTaskSettings("ACTIVE")).toBe(true);
  expect(canEditClassroomTaskSettings("CLOSED")).toBe(true);
  const opening = toClassroomTaskSummary(classroomTask);
  for (const status of [undefined, null, "", " active ", "PUBLISHED", "ARCHIVED", "RECALLED"]) {
    expect(canEditClassroomTaskSettings(status)).toBe(false);
    expect(() => readSavedClassroomTaskSettings(
      { ...changedSwitch, status }, opening, { allowLate: false },
    )).toThrow(status === "RECALLED"
      ? "Unexpected classroom task settings response"
      : "Invalid classroom task response");
  }
});

test("starting and settling another classroom task's deletion keeps the first notice", () => {
  const firstNotice = { kind: "notice", text: "核对课堂任务甲" } as const;
  const secondNotice = { kind: "notice", text: "核对课堂任务乙" } as const;
  const firstUnconfirmed = updateClassroomTaskDeletions(new Map<string, never>(), {
    classroomTaskId: "instance-x",
    result: firstNotice,
  });
  const secondPending = updateClassroomTaskDeletions(firstUnconfirmed, {
    classroomTaskId: "instance-y",
    result: { kind: "pending" },
  });
  expect([...secondPending]).toEqual([
    ["instance-x", firstNotice],
    ["instance-y", { kind: "pending" }],
  ]);
  expect([...updateClassroomTaskDeletions(secondPending, {
    classroomTaskId: "instance-y",
    result: secondNotice,
  })]).toEqual([
    ["instance-x", firstNotice],
    ["instance-y", secondNotice],
  ]);
  expect([...updateClassroomTaskDeletions(secondPending, {
    classroomTaskId: "instance-y",
    result: null,
  })]).toEqual([["instance-x", firstNotice]]);
});

test("classroom tasks with identical notice text are updated by instance ID", () => {
  const notice = { kind: "notice", text: "核对同名课堂任务" } as const;
  const firstPending = updateClassroomTaskDeletions(new Map<string, never>(), {
    classroomTaskId: "instance-x",
    result: { kind: "pending" },
  });
  const secondUnconfirmed = updateClassroomTaskDeletions(firstPending, {
    classroomTaskId: "instance-y",
    result: notice,
  });
  const bothUnconfirmed = updateClassroomTaskDeletions(secondUnconfirmed, {
    classroomTaskId: "instance-x",
    result: notice,
  });
  expect([...bothUnconfirmed]).toEqual([["instance-x", notice], ["instance-y", notice]]);
  expect([...updateClassroomTaskDeletions(bothUnconfirmed, {
    classroomTaskId: "instance-x",
    result: null,
  })]).toEqual([["instance-y", notice]]);
});

test("the shared task row and deletion notice label renders the complete instance ID", () => {
  const first = renderToStaticMarkup(createElement(ClassroomTaskInstanceLabel, {
    classroomTaskId: "000000000010000000000001",
  }));
  const second = renderToStaticMarkup(createElement(ClassroomTaskInstanceLabel, {
    classroomTaskId: "000000000020000000000001",
  }));

  expect(first).toContain(">实例 ID：000000000010000000000001<");
  expect(second).toContain(">实例 ID：000000000020000000000001<");
});

for (const dueAtLocal of [
  "not-a-date",
  "2026-13-21T18:11",
  "2026-02-30T18:11",
  "2026-11-21T24:01",
  "   ",
]) {
  test(`invalid nonempty local date ${JSON.stringify(dueAtLocal)} refuses the whole request`, () => {
    expect(
      buildClassroomTaskSettingsRequest(baseline, {
        dueAtLocal,
        allowLate: false,
      }),
    ).toStrictEqual({ kind: "invalid-date" });
  });
}

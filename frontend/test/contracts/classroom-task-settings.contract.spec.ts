import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  readPublishedClassroomTask,
  toClassroomTask,
  toClassroomTasksResponse,
  toSubmitTaskResponse,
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
  type ClassroomTaskSettingsDraft,
} from "../../lib/classroom-task-settings";

test("publish receipt confirms the target and each explicitly sent setting", () => {
  const classroomId = "64aa0011bb22cc33dd44ee55";
  const taskId = "64aa0011bb22cc33dd44ee56";
  const id = "64aa0011bb22cc33dd44ee57";
  const dueAt = "2026-11-22T01:43:00.000Z";
  const request = { taskId: taskId.toUpperCase(), dueAt, settings: { allowLate: false } };
  const receipt = {
    id, classroomId, taskId, dueAt: "2026-11-22T09:43:00+08:00", status: "ACTIVE",
    publishedAt: "2026-11-22T01:43:00.000Z",
    settings: { allowLate: false },
    task: { title: "新任务", description: "提交答复", knowledgeModule: "数组", status: "PUBLISHED" },
  };
  expect(readPublishedClassroomTask(receipt, classroomId.toUpperCase(), request))
    .toEqual({ id, dueAt: receipt.dueAt, allowLate: false });
  for (const invalid of [
    { id: "bad" }, { classroomId: id }, { taskId: id }, { status: "CLOSED" },
    { settings: {} }, { settings: { allowLate: true } }, { dueAt: undefined },
    { dueAt: "2026-11-22T01:44:00Z" },
  ]) {
    expect(() => readPublishedClassroomTask({ ...receipt, ...invalid }, classroomId, request)).toThrow();
  }
  expect(readPublishedClassroomTask(
    { ...receipt, dueAt: undefined },
    classroomId,
    { taskId, settings: { allowLate: false } },
  )).toEqual({ id, dueAt: undefined, allowLate: false });
});

test("publishing without a deadline requires a published template and a receipt without a deadline", () => {
  const classroomId = "64aa0011bb22cc33dd44ee51";
  const taskId = "64aa0011bb22cc33dd44ee52";
  const id = "64aa0011bb22cc33dd44ee53";
  const request = { taskId, settings: { allowLate: true } };
  const receipt = {
    id, classroomId, taskId, status: "ACTIVE", settings: { allowLate: true },
    publishedAt: "2026-11-22T01:43:00.000Z",
    task: { title: "新任务", description: "提交答复", knowledgeModule: "数组", status: "PUBLISHED" },
  };
  expect(() => readPublishedClassroomTask(
    { ...receipt, dueAt: "2026-11-22T01:43:00.000Z" }, classroomId, request,
  )).toThrow("Unexpected classroom task publish response");
  for (const status of ["DRAFT", "ARCHIVED"]) {
    expect(() => readPublishedClassroomTask(
      { ...receipt, task: { ...receipt.task, status } }, classroomId, request,
    )).toThrow("Unexpected classroom task publish response");
  }
  expect(readPublishedClassroomTask(receipt, classroomId, request))
    .toEqual({ id, dueAt: undefined, allowLate: true });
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
  id: classroomTaskId,
  classroomId,
  taskId: "64aa0011bb22cc33dd44ee01",
  status: "ACTIVE",
  publishedAt: "2026-11-22T01:43:00.000Z",
  task,
};

test("classroom task write receipts require official scalar dates", () => {
  const publishedAt = "1970-01-01T00:00:00.000Z";
  const receipt = { ...classroomTask, publishedAt, settings: { allowLate: false } };
  expect(readPublishedClassroomTask(receipt, classroomId, { taskId: receipt.taskId })).toEqual({ id: receipt.id, dueAt: undefined, allowLate: false });
  expect(readSavedClassroomTaskSettings(receipt, classroomId, classroomTaskId, { dueAt: null }))
    .toMatchObject({ dueAtLocal: "", allowLate: false });
  for (const invalid of [
    { publishedAt: undefined }, { publishedAt: false }, { publishedAt: "0" },
    { dueAt: null }, { dueAt: "0" }, { dueAt: false }, { dueAt: [publishedAt] },
  ]) {
    const malformed = { ...receipt, ...invalid };
    expect(() => readPublishedClassroomTask(malformed, classroomId, { taskId: receipt.taskId })).toThrow();
    expect(() => readSavedClassroomTaskSettings(malformed, classroomId, classroomTaskId, { allowLate: false })).toThrow();
  }
});

test("classroom task list, detail and publish receipts take the instance and template from their official fields", () => {
  const instance = {
    ...classroomTask,
    settings: { allowLate: false },
    classroomTaskId: "legacy-instance",
    taskStatus: "ARCHIVED",
    allowLate: true,
    task: { ...task, id: "legacy-template", publishedAt: "2025-01-01T00:00:00Z" },
  };
  const page = { items: [instance], page: 2, total: 101, limit: 50 };
  const old = { ...instance, id: undefined, taskId: undefined };
  expect(toClassroomTasksResponse({ ...page, data: { ...page, items: [old] } }).items[0])
    .toMatchObject({ classroomTaskId: instance.id, taskId: instance.taskId, taskStatus: "PUBLISHED", allowLate: false, publishedAt: instance.publishedAt });
  for (const read of [toClassroomTask, toSubmitTaskResponse]) {
    expect(read(instance)).toMatchObject({ id: instance.id, taskId: instance.taskId, taskStatus: "PUBLISHED", allowLate: false });
    expect(() => read({ ...instance, id: "bad" })).toThrow("Invalid classroom task response");
    expect(() => read(old)).toThrow();
    expect(() => read({ data: instance })).toThrow();
    expect(() => read({ ...instance, task: { ...instance.task, status: undefined } })).toThrow();
    expect(read({ ...instance, settings: undefined }).allowLate).toBeUndefined();
    expect(read({ ...instance, settings: {} }).allowLate).toBeUndefined();
    expect(read(instance).dueAt).toBeUndefined();
    expect(() => read({ ...instance, dueAt: [] })).toThrow("Invalid classroom task response");
  }
  expect(() => toClassroomTasksResponse([instance])).toThrow();
  expect(() => toClassroomTasksResponse({ data: page })).toThrow();
  expect(() => toClassroomTasksResponse({ ...page, items: [instance, old] })).toThrow();
  expect(toClassroomTasksResponse({ ...page, items: [], data: page }).items).toEqual([]);
});

test("the detail, layout and settings receipt match both mixed-case classroom task IDs", () => {
  const route = { classroomId: "64Aa0011bB22cC33dD44cE01", classroomTaskId: "64Aa0011bB22cC33dD44aE01" };
  const receipt = { ...classroomTask, settings: { allowLate: false } };
  expect(toClassroomTask(receipt, route)).toMatchObject({ id: classroomTaskId, classroomId, title: task.title });
  expect(readSavedClassroomTaskSettings(receipt, route.classroomId, route.classroomTaskId, { allowLate: false }).allowLate)
    .toBe(false);
  for (const separate of [
    { ...route, classroomId: "64Aa0011bB22cC33dD44cE02" },
    { ...route, classroomTaskId: "64Aa0011bB22cC33dD44aE02" },
  ]) {
    expect(() => toClassroomTask(receipt, separate)).toThrow("Invalid classroom task response");
    expect(() => readSavedClassroomTaskSettings(receipt, separate.classroomId, separate.classroomTaskId))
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
  const saved = readSavedClassroomTaskSettings(
    {
      ...classroomTask,
      status: "CLOSED",
      dueAt: "2026-11-22T01:43:00.000Z",
      settings: { allowLate: false },
      task,
    },
    classroomId,
    classroomTaskId,
  );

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
  const saved = readSavedClassroomTaskSettings(
    { ...classroomTask, settings: { allowLate: false } },
    classroomId,
    classroomTaskId,
  );

  expect(saved).toStrictEqual({ dueAtLocal: "", allowLate: false });
  expect(buildClassroomTaskSettingsRequest(saved, { ...saved })).toStrictEqual({
    kind: "unchanged",
  });
});

test("a settings write confirms a changed switch only from the nested value", () => {
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, classroomId, classroomTaskId, { allowLate: false });
  expect(read({ ...classroomTask, settings: { allowLate: false }, allowLate: true }).allowLate).toBe(false);
  for (const settings of [undefined, {}, { allowLate: true }]) {
    expect(() => read({ ...classroomTask, settings, allowLate: false }))
      .toThrow("Unexpected classroom task settings response");
  }
  expect(() => read({ data: { ...classroomTask, settings: { allowLate: false } } })).toThrow();
});

test("a settings write confirms the requested cutoff time from its official deadline", () => {
  const dueAt = "2026-11-22T01:43:00.000Z";
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, classroomId, classroomTaskId, { dueAt });
  expect(read({ ...classroomTask, dueAt: "2026-11-22T09:43:00+08:00" }).dueAtLocal)
    .toBe("2026-11-22T09:43");
  for (const value of [undefined, null, "2026-11-22T01:44:00.000Z", "invalid", { value: dueAt }]) {
    expect(() => read({ ...classroomTask, dueAt: value, data: { dueAt } })).toThrow();
  }
});

test("a clear request is confirmed only by omission of the deadline in the full receipt", () => {
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, classroomId, classroomTaskId, { dueAt: null });
  expect(read(classroomTask).dueAtLocal).toBe("");
  expect(() => read({ ...classroomTask, dueAt: null })).toThrow("Invalid classroom task response");
  expect(() => read({ ...classroomTask, dueAt: "2026-11-22T01:43:00.000Z" }))
    .toThrow("Unexpected classroom task settings response");
});

test("a response for a different instance cannot supply the opening baseline", () => {
  expect(() =>
    readSavedClassroomTaskSettings(
      {
        ...classroomTask,
        id: "64aa0011bb22cc33dd44ae02",
        classroomId,
        status: "ACTIVE",
        settings: { allowLate: false },
        task,
      },
      classroomId,
      classroomTaskId,
    ),
  ).toThrow("Unexpected classroom task settings response");
});

test("only exact active and closed instances can edit settings and accept settings receipts", () => {
  expect(canEditClassroomTaskSettings("ACTIVE")).toBe(true);
  expect(canEditClassroomTaskSettings("CLOSED")).toBe(true);
  for (const status of [undefined, null, "", " active ", "PUBLISHED", "ARCHIVED", "RECALLED"]) {
    expect(canEditClassroomTaskSettings(status)).toBe(false);
    expect(() => readSavedClassroomTaskSettings(
      { ...classroomTask, status }, classroomId, classroomTaskId,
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

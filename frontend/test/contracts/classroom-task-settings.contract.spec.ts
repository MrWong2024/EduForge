import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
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
const classroomTask = { id: "task-1", classroomId: "class-1", taskId: "template-1", status: "ACTIVE", task };

test("classroom task list, detail and publish receipts take the instance and template from their official fields", () => {
  const instance = {
    ...classroomTask,
    publishedAt: "2026-11-22T01:43:00.000Z",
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
    expect(() => read(old)).toThrow();
    expect(() => read({ data: instance })).toThrow();
    expect(() => read({ ...instance, task: { ...instance.task, status: undefined } })).toThrow();
    expect(read({ ...instance, settings: undefined }).allowLate).toBeUndefined();
    expect(read({ ...instance, settings: {} }).allowLate).toBeUndefined();
    expect(read({ ...instance, dueAt: null }).dueAt).toBeUndefined();
    expect(() => read({ ...instance, dueAt: [] })).toThrow("Invalid classroom task response");
  }
  expect(() => toClassroomTasksResponse([instance])).toThrow();
  expect(() => toClassroomTasksResponse({ data: page })).toThrow();
  expect(() => toClassroomTasksResponse({ ...page, items: [instance, old] })).toThrow();
  expect(toClassroomTasksResponse({ ...page, items: [], data: page }).items).toEqual([]);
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
    "class-1",
    "task-1",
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
    "class-1",
    "task-1",
  );

  expect(saved).toStrictEqual({ dueAtLocal: "", allowLate: false });
  expect(buildClassroomTaskSettingsRequest(saved, { ...saved })).toStrictEqual({
    kind: "unchanged",
  });
});

test("a settings write confirms a changed switch only from the nested value", () => {
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, "class-1", "task-1", { allowLate: false });
  expect(read({ ...classroomTask, settings: { allowLate: false }, allowLate: true }).allowLate).toBe(false);
  for (const settings of [undefined, {}, { allowLate: true }]) {
    expect(() => read({ ...classroomTask, settings, allowLate: false }))
      .toThrow("Unexpected classroom task settings response");
  }
  expect(() => read({ data: { ...classroomTask, settings: { allowLate: false } } })).toThrow();
});

test("a settings write confirms the requested cutoff time from its official deadline", () => {
  const dueAt = "2026-11-22T01:43:00.000Z";
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, "class-1", "task-1", { dueAt });
  expect(read({ ...classroomTask, dueAt: "2026-11-22T09:43:00+08:00" }).dueAtLocal)
    .toBe("2026-11-22T09:43");
  for (const value of [undefined, null, "2026-11-22T01:44:00.000Z", "invalid", { value: dueAt }]) {
    expect(() => read({ ...classroomTask, dueAt: value, data: { dueAt } })).toThrow();
  }
});

test("clearing a classroom deadline accepts null and omission but cannot confirm an existing date", () => {
  const read = (payload: unknown) => readSavedClassroomTaskSettings(payload, "class-1", "task-1", { dueAt: null });
  expect(read(classroomTask).dueAtLocal).toBe("");
  expect(read({ ...classroomTask, dueAt: null }).dueAtLocal).toBe("");
  expect(() => read({ ...classroomTask, dueAt: "2026-11-22T01:43:00.000Z" }))
    .toThrow("Unexpected classroom task settings response");
});

test("a response for a different instance cannot supply the opening baseline", () => {
  expect(() =>
    readSavedClassroomTaskSettings(
      {
        ...classroomTask,
        id: "other-task",
        classroomId: "class-1",
        status: "ACTIVE",
        settings: { allowLate: false },
        task,
      },
      "class-1",
      "task-1",
    ),
  ).toThrow("Unexpected classroom task settings response");
});

test("only exact active and closed instances can edit settings and accept settings receipts", () => {
  expect(canEditClassroomTaskSettings("ACTIVE")).toBe(true);
  expect(canEditClassroomTaskSettings("CLOSED")).toBe(true);
  for (const status of [undefined, null, "", " active ", "PUBLISHED", "ARCHIVED", "RECALLED"]) {
    expect(canEditClassroomTaskSettings(status)).toBe(false);
    expect(() => readSavedClassroomTaskSettings(
      { ...classroomTask, status }, "class-1", "task-1",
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

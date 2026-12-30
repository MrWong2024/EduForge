import { expect, test } from "@playwright/test";
import { BrowserFetchJsonError, type PageFetch } from "../../lib/api/browser-client";
import {
  applyLifecycleAction,
  createTeacherResource,
  lifecycleProblem,
  lifecycleSuccessMessage,
  type LifecycleConfirmation,
} from "../../lib/teacher-resource-lifecycle";

const teacher = "aaaaaaaaaaaaaaaaaaaaaaaa";
const courseId = "bbbbbbbbbbbbbbbbbbbbbbbb";
const classroomId = "cccccccccccccccccccccccc";
const otherId = "dddddddddddddddddddddddd";
const course = { code: "CS1", name: "程序设计", term: "2026 秋", courseLabel: "通用编程" } as const;
const classroom = { courseId, name: "一班" };
const createdCourse = { ...course, id: courseId, createdBy: teacher, version: 0, status: "ACTIVE" };
const createdClassroom = {
  ...classroom, id: classroomId, teacherId: teacher, joinCode: "ABC123", version: 0, status: "ACTIVE",
};

function capture(reply: unknown) {
  const calls: { path: string; options: Parameters<PageFetch>[1] }[] = [];
  const fetchJson: PageFetch = async <T>(path: string, options?: Parameters<PageFetch>[1]) => {
    calls.push({ path, options });
    return reply as T;
  };
  return { fetchJson, calls };
}

test("creation sends only the business fields and checks owner, selected course and initial result", async () => {
  for (const [request, result, invalid] of [
    [
      { resource: "course", body: course }, createdCourse,
      [{ createdBy: otherId }, { code: "CS2" }, { term: "2027 春" }, { courseLabel: undefined }],
    ],
    [
      { resource: "classroom", body: classroom }, createdClassroom,
      [{ teacherId: otherId }, { courseId: otherId }, { joinCode: undefined }],
    ],
  ] as const) {
    const { fetchJson, calls } = capture(result);
    await expect(createTeacherResource(fetchJson, teacher.toUpperCase(), request)).resolves.toBe(result.id);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: request.resource + "s",
      options: { method: "POST", expectedStatus: 201, body: JSON.stringify(request.body) },
    });
    for (const changed of [
      ...invalid, { id: "bad" }, { status: "ARCHIVED" }, { version: 1 },
      { version: undefined }, { version: "0" }, { name: "另一条记录" },
    ]) {
      const attempt = capture({ ...result, ...changed });
      await expect(createTeacherResource(attempt.fetchJson, teacher, request)).rejects.toThrow();
      expect(attempt.calls).toHaveLength(1);
    }
  }
});

for (const resource of ["course", "classroom"] as const) {
  const entity = resource === "course" ? createdCourse : createdClassroom;
  const ownerKey = resource === "course" ? "createdBy" : "teacherId";
  const { id, name: displayName } = entity;
  const target = { resource, id, displayName, ownerId: teacher };
  const path = resource + "s/" + id;

  test(`${resource} success distinguishes the confirmed operation from a later opposite status`, () => {
    const name = resource === "course" ? "课程" : "班级";
    const subject = `${name}「${displayName}」`;
    for (const [action, status, nextStatus, normal, verb, latest] of [
      ["archive", "ACTIVE", "ARCHIVED", "已归档", "归档", "进行中"],
      ["restore", "ARCHIVED", "ACTIVE", "已恢复为进行中", "恢复", "已归档"],
    ] as const) {
      const confirmation = { ...target, action, status, version: 3 };
      const receipt = { confirmation, version: 4 };
      const updated = { id: id.toUpperCase(), status, version: 5 };
      expect(lifecycleSuccessMessage(receipt, [updated])).toBe(
        `${subject}本次${verb}操作已成功。该${name}随后又有更新，当前状态为“${latest}”。`,
      );
      for (const records of [
        undefined, [], [confirmation], [{ ...updated, id: otherId }],
        [{ id, status: nextStatus, version: 4 }], [{ id, status: nextStatus, version: 5 }],
      ]) {
        expect(lifecycleSuccessMessage(receipt, records)).toBe(`${subject}${normal}。`);
      }
    }
    const deletion = { ...target, action: "delete", status: "ACTIVE", version: 3 } as const;
    expect(lifecycleSuccessMessage({ confirmation: deletion, version: null }, [])).toBe(`${subject}已删除。`);
  });

  test(`${resource} archive and restore require the intended status and next version of the confirmed row`, async () => {
    for (const [action, status, version, nextStatus] of [
      ["archive", "ACTIVE", 0, "ARCHIVED"],
      ["restore", "ARCHIVED", 5, "ACTIVE"],
    ] as const) {
      const confirmation = { ...target, action, status, version };
      const result = { ...entity, id: id.toUpperCase(), status: nextStatus, version: version + 1 };
      const { fetchJson, calls } = capture(result);
      await expect(applyLifecycleAction(fetchJson, confirmation)).resolves.toBe(version + 1);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        path, options: { method: "PATCH", expectedStatus: 200 },
      });
      expect(JSON.parse(String(calls[0].options?.body))).toEqual({ status: nextStatus, expectedVersion: version });

      for (const changed of [
        { id: otherId }, { [ownerKey]: otherId }, { status }, { version }, { version: version + 2 },
      ]) {
        const attempt = capture({ ...result, ...changed });
        await expect(applyLifecycleAction(attempt.fetchJson, confirmation)).rejects.toThrow();
        expect(attempt.calls).toHaveLength(1);
      }
    }
  });

  test(`${resource} deletion sends one query version, no body and requires an exact pre-delete receipt`, async () => {
    for (const [status, version] of [["ACTIVE", 0], ["ARCHIVED", Number.MAX_SAFE_INTEGER]] as const) {
      const confirmation: LifecycleConfirmation = { ...target, status, version, action: "delete" };
      const result = { ok: true, id: id.toUpperCase(), version };
      const { fetchJson, calls } = capture(result);
      await expect(applyLifecycleAction(fetchJson, confirmation)).resolves.toBeNull();
      expect(calls).toEqual([{
        path: path + "?expectedVersion=" + version,
        options: { method: "DELETE", expectedStatus: 200, headers: { accept: "application/json" } },
      }]);
      for (const changed of [
        { id: otherId }, { ok: false }, { ok: 1 }, { version: undefined }, { version: version + 1 },
      ]) {
        const attempt = capture({ ...result, ...changed });
        await expect(applyLifecycleAction(attempt.fetchJson, confirmation)).rejects.toThrow();
        expect(attempt.calls).toHaveLength(1);
      }
    }
  });

  test(`${resource} deletion distinguishes stale, non-empty, unavailable, account and uncertain results`, () => {
    const confirmation: LifecycleConfirmation = { ...target, status: "ACTIVE", version: 0, action: "delete" };
    const classify = (status: number, code?: string) =>
      lifecycleProblem(confirmation, new BrowserFetchJsonError(status, { code }));
    expect(classify(409, "RECORD_VERSION_CONFLICT")?.kind).toBe("conflict");
    expect(classify(409, resource === "course" ? "COURSE_NOT_EMPTY" : "CLASSROOM_NOT_EMPTY"))
      .toMatchObject({ kind: "rejected", summary: expect.stringContaining("只能归档") });
    expect(classify(409, "PAGE_ACCOUNT_MISMATCH")).toBeNull();
    for (const status of [400, 401, 403, 404]) {
      expect(classify(status)).toMatchObject({ status, kind: "rejected" });
    }
    expect(classify(503)?.kind).toBe("unknown");
    expect(lifecycleProblem(confirmation, new TypeError("connection lost"))?.kind).toBe("unknown");
  });
}

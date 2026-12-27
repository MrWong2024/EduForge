import { expect, test } from "@playwright/test";
import {
  buildAiContextRefsPatch,
  canEditTaskTemplate,
  formatAiContextRefs,
  isTaskTemplateAuthor,
  parseAiContextRefsJson,
} from "../../lib/learning-tasks/ai-context-refs";
import {
  toLearningTaskCreateResponse,
  toLearningTaskDetailResponse,
  toLearningTaskListResponse,
  toLearningTaskUpdateResponse,
} from "../../lib/api/types-teacher";

const refs = [
  {
    archivePath: "教材/教师 C++.zip",
    entryPaths: ["正文/说明.md", "src/C++.hpp"],
  },
  { archivePath: "教材/学生.zip", entryPaths: ["work/demo.cpp"] },
];
const template = {
  id: "65cc0011bb22cc33dd44ee50",
  version: 0,
  title: "任务",
  knowledgeModule: "输入与输出",
  visibility: "PRIVATE",
  description: "任务说明",
  status: "DRAFT",
  createdBy: "65cc0011bb22cc33dd44ee51",
  createdAt: "2026-11-28T02:50:05.000Z",
  updatedAt: "2026-11-29T02:50:05.100Z",
};

test("teacher template response adapters retain exact paths and configured order", () => {
  const payload = { ...template, aiContextRefs: refs };
  for (const adapt of [
    toLearningTaskDetailResponse,
    toLearningTaskCreateResponse,
    toLearningTaskUpdateResponse,
  ]) {
    expect(adapt(payload).aiContextRefs).toEqual(refs);
    expect(adapt({ ...payload, data: { ...payload, aiContextRefs: [] } }).aiContextRefs).toEqual(refs);
    expect(() => adapt({ data: payload })).toThrow();
    expect(adapt(template).aiContextRefs).toBeUndefined();
    expect(adapt({ ...template, aiContextRefs: [] }).aiContextRefs).toEqual([]);
    for (const invalid of [
      null,
      {},
      [{ ...refs[0], entryPaths: null }],
    ]) {
      expect(() => adapt({ ...template, aiContextRefs: invalid })).toThrow();
    }
  }
  expect(
    toLearningTaskListResponse({ items: [payload], total: 1, page: 1, limit: 20 }).items[0]
      .aiContextRefs,
  ).toEqual(refs);
});

test("accepts arrays including explicit empty configuration", () => {
  expect(parseAiContextRefsJson(JSON.stringify(refs))).toEqual(refs);
  expect(parseAiContextRefsJson(" [] \n")).toEqual([]);
});

for (const [label, text] of [
  ["blank", " \n\t"],
  ["syntax", "[{]"],
  ["null", "null"],
  ["object", "{}"],
  ["string", '"refs"'],
  ["number", "1"],
  ["boolean", "false"],
  ["null item", "[null]"],
  ["array item", "[[]]"],
  ["missing archive", '[{"entryPaths":["a.md"]}]'],
  ["wrong archive", '[{"archivePath":1,"entryPaths":["a.md"]}]'],
  ["missing entries", '[{"archivePath":"book/a.zip"}]'],
  ["empty entries", '[{"archivePath":"book/a.zip","entryPaths":[]}]'],
  ["wrong entry type", '[{"archivePath":"book/a.zip","entryPaths":[1]}]'],
  ["empty entry", '[{"archivePath":"book/a.zip","entryPaths":[""]}]'],
  [
    "unknown key",
    '[{"archivePath":"book/a.zip","entryPaths":["a.md"],"language":"cpp"}]',
  ],
] as const) {
  test(`rejects ${label} without turning errors into empty references`, () => {
    expect(() => parseAiContextRefsJson(text)).toThrow(/[\u4e00-\u9fff]/);
    expect(() => buildAiContextRefsPatch(text, refs)).toThrow();
  });
}

test("matches the static path rules while retaining exact characters and case", () => {
  const exact = [
    {
      archivePath: " 教材/C++.ZIP",
      entryPaths: ["正文/ 说明.MD", "work/示例.cpp"],
    },
  ];
  expect(parseAiContextRefsJson(JSON.stringify(exact))).toEqual(exact);
  for (const invalid of [
    [{ ...refs[0], archivePath: "a.zip" }],
    [{ ...refs[0], archivePath: " 教材/week1\\C++.ZIP" }],
    [{ ...refs[0], archivePath: "/book/a.zip" }],
    [{ ...refs[0], entryPaths: ["work/../x.cpp"] }],
    [{ ...refs[0], entryPaths: ["notes.pdf"] }],
    [{ ...refs[0], entryPaths: ["a".repeat(1024) + ".md"] }],
    [refs[0], refs[0]],
    [{ ...refs[0], entryPaths: ["a.md", "a.md"] }],
    Array.from({ length: 9 }, (_, index) => ({ ...refs[0], archivePath: `book/${index}.zip` })),
    [{ ...refs[0], entryPaths: Array.from({ length: 33 }, (_, index) => `${index}.md`) }],
  ]) {
    expect(() => parseAiContextRefsJson(JSON.stringify(invalid))).toThrow();
  }
});

test("omits unchanged references despite indentation and object property order", () => {
  const text =
    '[{"entryPaths":["正文/说明.md","src/C++.hpp"],"archivePath":"教材/教师 C++.zip"},{"entryPaths":["work/demo.cpp"],"archivePath":"教材/学生.zip"}]';
  expect(buildAiContextRefsPatch(text, refs)).toEqual({});
  expect(buildAiContextRefsPatch(formatAiContextRefs(refs), refs)).toEqual({});
  expect(buildAiContextRefsPatch("[]", [])).toEqual({});
});

test("sends the full modified configuration and explicit clear, preserving significant array order", () => {
  for (const next of [
    [refs[1], refs[0]],
    [{ ...refs[0], entryPaths: ["src/C++.hpp", "正文/说明.md"] }, refs[1]],
  ]) {
    expect(buildAiContextRefsPatch(JSON.stringify(next), refs)).toEqual({
      aiContextRefs: next,
    });
  }
  expect(buildAiContextRefsPatch("[]", refs)).toEqual({ aiContextRefs: [] });
});

test("the successful response is the next baseline; subsequent unrelated saves omit references", () => {
  const saved = toLearningTaskUpdateResponse({
    ...template,
    version: 1,
    aiContextRefs: [refs[1]],
  });
  expect(buildAiContextRefsPatch(JSON.stringify([refs[1]]), refs)).toEqual({
    aiContextRefs: [refs[1]],
  });
  expect(
    buildAiContextRefsPatch(
      JSON.stringify([refs[1]]),
      saved.aiContextRefs ?? [],
    ),
  ).toEqual({});
});

test("editing requires known identity, exact author match and a mutable template status", () => {
  const author = template.createdBy;
  for (const status of ["DRAFT", "PUBLISHED"])
    expect(canEditTaskTemplate(author, author, status)).toBe(true);
  for (const [user, owner, status] of [
    [undefined, author, "DRAFT"],
    [author, undefined, "DRAFT"],
    [undefined, undefined, "DRAFT"],
    ["invalid", "invalid", "PUBLISHED"],
    [author, "65cc0011bb22cc33dd44ee52", "PUBLISHED"],
    [author, author, "ARCHIVED"],
    [author, author, undefined],
    [author, author, "UNKNOWN"],
  ])
    expect(canEditTaskTemplate(user, owner, status)).toBe(false);
});

test("an archived author remains identifiable while editing is forbidden", () => {
  expect(isTaskTemplateAuthor(template.createdBy.toUpperCase(), template.createdBy)).toBe(true);
  expect(canEditTaskTemplate(template.createdBy, template.createdBy, "ARCHIVED")).toBe(false);
  expect(isTaskTemplateAuthor(undefined, template.createdBy)).toBe(false);
});

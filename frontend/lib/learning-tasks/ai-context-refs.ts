import { isSameObjectId } from "../api/object-id";

export type TaskAiContextRef = {
  archivePath: string;
  entryPaths: string[];
};

// Match the server's static reference limits. Only the server opens ZIP files.
const MAX_ARCHIVES = 8;
const MAX_FILES = 32;
const MAX_PATH_LENGTH = 1024;
const TEXT_EXTENSIONS = new Set([
  ".md", ".markdown", ".txt", ".json", ".diff", ".patch",
  ".c", ".h", ".cc", ".hh", ".cpp", ".hpp", ".cxx", ".hxx",
  ".java", ".py", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts",
]);

function isCanonicalPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= MAX_PATH_LENGTH &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path.includes(":") &&
    path
      .split("/")
      .every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

function pathExtension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

export function readAiContextRefs(
  value: unknown,
  source: "input" | "response" = "input",
): TaskAiContextRef[] {
  if (!Array.isArray(value)) {
    throw new Error("AI 评阅参考资料必须是 JSON 数组；无引用请填写 []。");
  }
  if (value.length > MAX_ARCHIVES) {
    throw new Error("AI 评阅参考资料的 ZIP 数量超限。");
  }
  const archives = new Set<string>();
  let fileCount = 0;
  return value.map((item: unknown, index) => {
    const label = `资料引用 ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${label}必须是对象。`);
    }
    const record = item as Record<string, unknown>;
    if (
      source === "input" &&
      Object.keys(record).some(
        (key) => key !== "archivePath" && key !== "entryPaths",
      )
    ) {
      throw new Error(`${label}只能包含 archivePath 和 entryPaths 字段。`);
    }
    const { archivePath } = record;
    if (
      !isCanonicalPath(archivePath) ||
      !archivePath.includes("/") ||
      pathExtension(archivePath) !== ".zip"
    ) {
      throw new Error(`${label}的 ZIP 路径不规范。`);
    }
    if (archives.has(archivePath)) {
      throw new Error(`${label}重复引用 ZIP。`);
    }
    archives.add(archivePath);
    if (!Array.isArray(record.entryPaths) || record.entryPaths.length === 0) {
      throw new Error(`${label}的 entryPaths 必须是非空字符串数组。`);
    }
    fileCount += record.entryPaths.length;
    if (fileCount > MAX_FILES) {
      throw new Error("AI 评阅参考资料的选中文件总数超限。");
    }
    const entries = new Set<string>();
    const entryPaths = record.entryPaths.map((path: unknown, entryIndex) => {
      const entryLabel = `${label}，条目 ${entryIndex + 1}`;
      if (!isCanonicalPath(path)) {
        throw new Error(`${entryLabel}的路径不规范。`);
      }
      if (entries.has(path)) {
        throw new Error(`${entryLabel}重复引用文件。`);
      }
      if (!TEXT_EXTENSIONS.has(pathExtension(path))) {
        throw new Error(`${entryLabel}不支持该文本格式。`);
      }
      entries.add(path);
      return path;
    });
    return { archivePath, entryPaths };
  });
}

export function parseAiContextRefsJson(text: string): TaskAiContextRef[] {
  if (!text.trim()) throw new Error("请填写引用 JSON；无引用请填写 []。");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("引用 JSON 语法不正确，请检查引号、逗号和括号。");
  }
  return readAiContextRefs(value);
}

export function formatAiContextRefs(refs: TaskAiContextRef[]): string {
  return JSON.stringify(refs, null, 2);
}

export function buildAiContextRefsPatch(
  text: string,
  baseline: TaskAiContextRef[],
) {
  const next = parseAiContextRefsJson(text);
  // Rebuild each object in contract-key order; array and path order remain significant.
  return JSON.stringify(next) === JSON.stringify(readAiContextRefs(baseline))
    ? {}
    : { aiContextRefs: next };
}

export function isTaskTemplateAuthor(
  currentUserId: string | undefined,
  authorId: string | undefined,
): boolean {
  return isSameObjectId(currentUserId, authorId);
}

export function canEditTaskTemplate(
  currentUserId: string | undefined,
  authorId: string | undefined,
  status: string | undefined,
): boolean {
  return (
    isTaskTemplateAuthor(currentUserId, authorId) &&
    (status === "DRAFT" || status === "PUBLISHED")
  );
}

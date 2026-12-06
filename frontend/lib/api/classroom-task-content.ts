export type ClassroomTaskContent = Record<string, unknown> & {
  title: string;
  description: string;
  knowledgeModule: string;
};

export function requireClassroomTaskContent(value: unknown): ClassroomTaskContent {
  if (
    value && typeof value === "object" && !Array.isArray(value) &&
    "title" in value && typeof value.title === "string" && value.title.trim()
  ) {
    return value as ClassroomTaskContent;
  }
  throw new Error("Invalid classroom task teaching content");
}

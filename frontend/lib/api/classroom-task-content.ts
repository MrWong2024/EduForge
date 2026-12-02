export type ClassroomTaskContent = Record<string, unknown> & {
  title: string;
  description: string;
  knowledgeModule: string;
};

export function requireClassroomTaskContent(value: unknown): ClassroomTaskContent {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const task = value as Record<string, unknown>;
    const { title, description, knowledgeModule } = task;
    if (
      typeof title === "string" &&
      title.trim() &&
      typeof description === "string" &&
      description.trim() &&
      typeof knowledgeModule === "string" &&
      knowledgeModule.trim()
    ) {
      return task as ClassroomTaskContent;
    }
  }
  throw new Error("Invalid classroom task teaching content");
}

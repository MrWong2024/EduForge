import { readPageAccountId } from "./api/page-account";
import {
  toClassroomListResponse,
  toCourseDetailResponse,
  toCourseListResponse,
  type ClassroomSummary,
  type CourseListResponse,
  type CourseSummary,
} from "./api/types-teacher";

type CourseOptionSource = Pick<CourseSummary, "id" | "code" | "name">;
export type ClassroomCourseOption = CourseOptionSource & { id: string };
type UnverifiedCourseRead = { status: "mismatch" | "unverified" };

type ClassroomCoursePageResult =
  | { status: "ready"; courses: ClassroomCourseOption[]; nextPage?: number }
  | { status: "empty" }
  | UnverifiedCourseRead;

export type ClassroomCourseDetailResult =
  | { status: "confirmed"; course: ClassroomCourseOption }
  | UnverifiedCourseRead;

const COURSES_PAGE_SIZE = 100;

export function classroomCoursePagePath(page: number): string {
  return `courses?page=${page}&limit=${COURSES_PAGE_SIZE}`;
}

function nextClassroomCoursePage(
  response: CourseListResponse,
  page: number,
): number | undefined {
  const limit = response.limit ?? COURSES_PAGE_SIZE;
  if (limit > 0 && response.total !== undefined && response.total > page * limit) {
    return page + 1;
  }
  return undefined;
}

export function mergeClassroomCourseOptions(
  current: ClassroomCourseOption[],
  incoming: CourseOptionSource[],
): ClassroomCourseOption[] {
  const byId = new Map(current.map((course) => [course.id, course]));
  for (const { id, code, name } of incoming) {
    if (id && !byId.has(id)) {
      byId.set(id, { id, code, name });
    }
  }
  return Array.from(byId.values());
}

function courseOwnership(
  courses: CourseSummary[],
  expectedUserId: string | null,
): "confirmed" | "mismatch" | "unverified" {
  if (!expectedUserId) return "unverified";
  let status: "confirmed" | "unverified" = "confirmed";
  for (const course of courses) {
    const owner = readPageAccountId(course.createdBy);
    if (owner && owner !== expectedUserId) return "mismatch";
    if (!owner || !course.id || !course.status) status = "unverified";
  }
  return status;
}

export function checkClassroomCreationCoursePage(
  response: CourseListResponse,
  page: number,
  expectedUserId: string | null,
): ClassroomCoursePageResult {
  if (response.items.length === 0) {
    // A well-formed empty page supplies no ownership evidence for pagination.
    return response.hasItemsArray
      ? { status: "empty" }
      : { status: "unverified" };
  }
  const ownership = courseOwnership(response.items, expectedUserId);
  if (ownership !== "confirmed") return { status: ownership };
  return {
    status: "ready",
    courses: mergeClassroomCourseOptions([], response.items),
    nextPage: nextClassroomCoursePage(response, page),
  };
}

export function selectClassroomCreationCourseId(
  courses: ClassroomCourseOption[],
  preferredCourseId?: string,
): string {
  if (preferredCourseId === undefined) {
    return courses[0]?.id ?? "";
  }
  return courses.some((course) => course.id === preferredCourseId) ? preferredCourseId : "";
}

function checkClassroomCreationCourse(
  course: CourseSummary,
  requestedCourseId: string,
  expectedUserId: string | null,
): ClassroomCourseDetailResult {
  const ownership = courseOwnership([course], expectedUserId);
  if (ownership !== "confirmed") return { status: ownership };
  const { id, code, name } = course;
  return id === requestedCourseId
    ? { status: "confirmed", course: { id, code, name } }
    : { status: "unverified" };
}

export async function readClassroomCreationCourse(
  requestedCourseId: string,
  expectedUserId: string | null,
  readCourse: (id: string) => Promise<unknown>,
): Promise<ClassroomCourseDetailResult> {
  const course = toCourseDetailResponse(await readCourse(requestedCourseId));
  return checkClassroomCreationCourse(course, requestedCourseId, expectedUserId);
}

export async function resolveClassroomCreationCourses(
  firstPage: CourseListResponse,
  requestedCourseId: string | undefined,
  readCourse: (id: string) => Promise<unknown>,
) {
  let accountId = readPageAccountId(firstPage.items[0]?.createdBy);
  const page = checkClassroomCreationCoursePage(firstPage, 1, accountId);
  let courses = page.status === "ready" ? page.courses : [];
  const coursesUnverified = page.status === "unverified" || page.status === "mismatch";
  if (!coursesUnverified && requestedCourseId && !courses.some((course) => course.id === requestedCourseId)) {
    try {
      // The server reads both resources with the same incoming request cookie.
      const detail = toCourseDetailResponse(await readCourse(requestedCourseId));
      const targetAccountId = accountId ?? readPageAccountId(detail.createdBy);
      const target = checkClassroomCreationCourse(detail, requestedCourseId, targetAccountId);
      if (target.status === "confirmed") {
        accountId = targetAccountId;
        courses = mergeClassroomCourseOptions(courses, [target.course]);
      }
    } catch {
      // The classroom list remains usable when the creation target cannot be read.
    }
  }

  const initialCourseId = requestedCourseId === undefined
    ? courses[0]?.id
    : courses.find((course) => course.id === requestedCourseId)?.id;
  return {
    courses,
    accountId,
    coursesUnverified,
    initialCourseId,
    targetUnavailable: requestedCourseId !== undefined && initialCourseId === undefined,
    nextPage: page.status === "ready" ? page.nextPage : undefined,
  };
}

export type ClassroomCreationCourses = Awaited<ReturnType<typeof resolveClassroomCreationCourses>>;

function isClassroomListAccessDenied(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error &&
    (error.status === 401 || error.status === 403);
}

export async function readClassroomCreationLists(
  classroomQuery: string,
  requestedCourseId: string | undefined,
  readJson: (path: string) => Promise<unknown>,
) {
  const reads = await Promise.allSettled([
    readJson(`classrooms?${classroomQuery}`),
    readJson(classroomCoursePagePath(1)),
  ]);
  for (const read of reads) {
    if (read.status === "rejected" && isClassroomListAccessDenied(read.reason)) throw read.reason;
  }
  const [classrooms, courses] = reads;
  if (classrooms.status === "rejected") throw classrooms.reason;
  if (courses.status === "rejected") throw courses.reason;

  const response = toClassroomListResponse(classrooms.value);
  if (!response.hasItemsArray) throw new Error("Classroom response is missing its list");
  return {
    response,
    creationCourses: await resolveClassroomCreationCourses(
      toCourseListResponse(courses.value),
      requestedCourseId,
      (id) => readJson(`courses/${encodeURIComponent(id)}`),
    ),
  };
}

export function classroomCourseName(
  classroom: ClassroomSummary,
  courseNames: ReadonlyMap<string, string | undefined>,
): string {
  const fallback = classroom.courseId ? courseNames.get(classroom.courseId) : undefined;
  return classroom.course?.name?.trim() || fallback?.trim() || "未知课程";
}

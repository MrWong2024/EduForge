import type { CourseListResponse } from "@/lib/api/types-teacher";
import { TeacherLifecycleActions } from "./TeacherLifecycleActions";

export function CourseLifecycleActions({
  course,
  displayName,
  hasStatusFilter,
}: {
  course: CourseListResponse["items"][number];
  displayName: string;
  hasStatusFilter: boolean;
}) {
  return (
    <TeacherLifecycleActions
      target={{
        resource: "course",
        id: course.id,
        ownerId: course.createdBy,
        version: course.version,
        status: course.status,
        displayName,
      }}
      hasStatusFilter={hasStatusFilter}
    />
  );
}

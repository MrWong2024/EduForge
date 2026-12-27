import type { ClassroomListResponse } from "@/lib/api/types-teacher";
import { TeacherLifecycleActions } from "./TeacherLifecycleActions";

export function ClassroomLifecycleActions({
  classroom,
  displayName,
  hasStatusFilter,
}: {
  classroom: ClassroomListResponse["items"][number];
  displayName: string;
  hasStatusFilter: boolean;
}) {
  return (
    <TeacherLifecycleActions
      target={{
        resource: "classroom",
        id: classroom.id,
        ownerId: classroom.teacherId,
        version: classroom.version,
        status: classroom.status,
        displayName,
      }}
      hasStatusFilter={hasStatusFilter}
    />
  );
}

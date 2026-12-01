export const CLASSROOM_STATUSES = ["ACTIVE", "ARCHIVED"] as const;
export type ClassroomStatus = (typeof CLASSROOM_STATUSES)[number];

export const CLASSROOM_TASK_STATUSES = ["ACTIVE", "CLOSED", "RECALLED"] as const;
export type ClassroomTaskStatus = (typeof CLASSROOM_TASK_STATUSES)[number];

export const readClassroomStatus = (value: unknown): ClassroomStatus | undefined =>
  CLASSROOM_STATUSES.find((status) => status === value);

export const readClassroomTaskStatus = (value: unknown): ClassroomTaskStatus | undefined =>
  CLASSROOM_TASK_STATUSES.find((status) => status === value);

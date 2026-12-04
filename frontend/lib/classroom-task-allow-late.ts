export const readClassroomTaskAllowLate = (
  settings: unknown,
): boolean | undefined => {
  if (settings === undefined) return undefined;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Invalid classroom task response");
  }

  const { allowLate } = settings as Record<string, unknown>;
  if (allowLate !== undefined && typeof allowLate !== "boolean") {
    throw new Error("Invalid classroom task response");
  }
  return allowLate;
};

export const allowsClassroomTaskLateSubmission = (
  allowLate: boolean | undefined,
): boolean => allowLate === true || allowLate === undefined;

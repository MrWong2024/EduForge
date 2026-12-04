export const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[\da-f]{24}$/i.test(value);

export function isSameObjectId(left: unknown, right: unknown): boolean {
  return isObjectIdString(left) && isObjectIdString(right) &&
    left.toLowerCase() === right.toLowerCase();
}

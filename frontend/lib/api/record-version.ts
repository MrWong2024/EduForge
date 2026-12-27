import { BrowserFetchJsonError } from "./browser-client";
import { isSameObjectId } from "./object-id";

export function isRecordVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function requireRecordVersion(value: unknown, message = "Invalid record version"): number {
  if (!isRecordVersion(value)) throw new Error(message);
  return value;
}

export function isNextRecordVersion(before: number, after: unknown): boolean {
  return isRecordVersion(before) && isRecordVersion(after) && after === before + 1;
}

export function deleteVersionQuery(version: number): string {
  return `expectedVersion=${requireRecordVersion(version)}`;
}

export function isDeleteReceipt(value: unknown, id: string, version: number): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    "ok" in value && value.ok === true && "id" in value && isSameObjectId(value.id, id) &&
    "version" in value && isRecordVersion(version) && value.version === version;
}

export function isRecordVersionConflict(error: unknown): boolean {
  if (!(error instanceof BrowserFetchJsonError) || error.status !== 409) return false;
  const { data } = error;
  return typeof data === "object" && data !== null && !Array.isArray(data) &&
    "code" in data && data.code === "RECORD_VERSION_CONFLICT";
}

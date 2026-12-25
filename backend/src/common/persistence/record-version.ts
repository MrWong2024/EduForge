import {
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import { requirePersistedField } from './require-persisted-field';

export const isRecordVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function requirePersistedRecordVersion(value: unknown): number {
  return requirePersistedField('__v', value, isRecordVersion);
}

// Compare validated versions before accepting even an unchanged result.
export function assertRecordVersion(
  currentVersion: number,
  expectedVersion: number,
): void {
  if (currentVersion !== expectedVersion) {
    throw new ConflictException({
      code: 'RECORD_VERSION_CONFLICT',
      message: '记录版本不一致，请核对最新内容后再操作。',
    });
  }
}

// Use only after matching a valid current version, before applying a real change.
export function nextRecordVersion(currentVersion: number): number {
  if (currentVersion === Number.MAX_SAFE_INTEGER) {
    throw new InternalServerErrorException();
  }
  return currentVersion + 1;
}

// Use the validated caller version in the write's $and alongside other $expr conditions.
// Whole-value equality prevents an array element from matching the caller's version.
export function recordVersionFilter(expectedVersion: number) {
  return { $expr: { $eq: ['$__v', expectedVersion] } };
}

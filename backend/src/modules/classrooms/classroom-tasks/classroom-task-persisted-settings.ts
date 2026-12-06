import { requirePersistedField } from '../../../common/persistence/require-persisted-field';

export const persistedClassroomTaskSettingsProjection = {
  settings: {
    $cond: [
      { $eq: [{ $type: '$settings' }, 'missing'] },
      '$$REMOVE',
      { allowLate: '$settings.allowLate' },
    ],
  },
};

export function readPersistedClassroomTaskSettings(
  row: { settings?: unknown },
  { includeAllowLate = true }: { includeAllowLate?: boolean } = {},
): { allowLate?: boolean } | undefined {
  if (!Object.hasOwn(row, 'settings')) return undefined;

  const settings = requirePersistedField(
    'ClassroomTask.settings',
    row.settings,
    (candidate): candidate is Record<string, unknown> =>
      candidate !== null &&
      typeof candidate === 'object' &&
      Object.getPrototypeOf(candidate) === Object.prototype,
  );
  if (!includeAllowLate || !Object.hasOwn(settings, 'allowLate')) return {};

  return {
    allowLate: requirePersistedField(
      'ClassroomTask.settings.allowLate',
      settings.allowLate,
      (allowLate): allowLate is boolean => typeof allowLate === 'boolean',
    ),
  };
}

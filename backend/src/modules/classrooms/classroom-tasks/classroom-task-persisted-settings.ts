import { requirePersistedField } from '../../../common/persistence/require-persisted-field';

// Project the original BSON type before the driver can conflate an embedded
// DBRef-shaped document and a deprecated non-document BSON pointer.
export const persistedClassroomTaskSettingsProjection = {
  settings: {
    $switch: {
      branches: [
        {
          case: { $eq: [{ $type: '$settings' }, 'missing'] },
          then: '$$REMOVE',
        },
        {
          case: { $eq: [{ $type: '$settings' }, 'object'] },
          then: {
            $switch: {
              branches: [
                {
                  case: { $eq: [{ $type: '$settings.allowLate' }, 'missing'] },
                  then: {},
                },
                {
                  case: { $eq: [{ $type: '$settings.allowLate' }, 'bool'] },
                  then: { allowLate: '$settings.allowLate' },
                },
              ],
              default: { allowLate: null },
            },
          },
        },
      ],
      default: null,
    },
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

export function persistedClassroomTaskSettingsAreValidExpression(
  path: string,
  { includeAllowLate = true }: { includeAllowLate?: boolean } = {},
) {
  const settingsType = { $type: path };
  if (!includeAllowLate) {
    return { $in: [settingsType, ['missing', 'object']] };
  }

  return {
    $or: [
      { $eq: [settingsType, 'missing'] },
      {
        $and: [
          { $eq: [settingsType, 'object'] },
          { $in: [{ $type: `${path}.allowLate` }, ['missing', 'bool']] },
        ],
      },
    ],
  };
}

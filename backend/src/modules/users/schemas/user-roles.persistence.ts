import { requirePersistedField } from '../../../common/persistence/require-persisted-field';
import { isUserRoles, USER_ROLES, type UserRole } from './user-roles.constants';

export function requireUserRoles(value: unknown): UserRole[] {
  return requirePersistedField('User.roles', value, isUserRoles);
}

export const VALID_USER_ROLES_EXPRESSION = {
  $cond: [
    { $isArray: '$roles' },
    {
      $and: [
        { $gt: [{ $size: '$roles' }, 0] },
        { $setIsSubset: ['$roles', [...USER_ROLES]] },
        {
          $eq: [{ $size: '$roles' }, { $size: { $setUnion: ['$roles', []] } }],
        },
      ],
    },
    false,
  ],
};

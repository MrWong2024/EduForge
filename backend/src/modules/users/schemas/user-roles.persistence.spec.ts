import { InternalServerErrorException, Logger } from '@nestjs/common';
import { Mongoose } from 'mongoose';
import { isUserRoles } from './user-roles.constants';
import { requireUserRoles } from './user-roles.persistence';
import { User, UserSchema } from './user.schema';

describe('User.roles persistent contract', () => {
  const Account = new Mongoose().model(User.name, UserSchema);
  const account = {
    email: 'unit-role-check@example.invalid',
    passwordHash: 'unused-test-hash',
  };

  it.each([['user'], ['student'], ['teacher'], ['admin']])(
    'accepts the %s role',
    (role) => {
      const value = [role];
      expect(requireUserRoles(value)).toBe(value);
    },
  );

  it('preserves the existing ordering of multiple roles', async () => {
    const roles = ['teacher', 'user', 'admin', 'student'];
    const document = new Account({ ...account, roles });
    await expect(document.validate()).resolves.toBeUndefined();
    expect(requireUserRoles(document.roles)).toEqual(roles);
  });

  it.each<{ value: unknown; label: string }>([
    { value: undefined, label: 'missing' },
    { value: null, label: 'null' },
    { value: 'teacher', label: 'a scalar' },
    { value: [], label: 'empty' },
    { value: ['admin', 'admin'], label: 'a duplicate' },
    { value: ['unknown'], label: 'an unknown role' },
    { value: ['teacher', 'unknown'], label: 'mixed valid and unknown roles' },
    { value: ['Teacher'], label: 'wrong case' },
    { value: [' student '], label: 'surrounding whitespace' },
    { value: [null, 'user'], label: 'a nonstring role' },
    { value: [['teacher']], label: 'a nested array' },
  ])(
    'rejects $label and retains the actual value on hydration',
    async ({ value }) => {
      const document = Account.hydrate({ ...account, roles: value });
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      try {
        expect(document.roles).toEqual(value);
        expect(isUserRoles(document.roles)).toBe(false);
        expect(() => requireUserRoles(document.roles)).toThrow(
          InternalServerErrorException,
        );
        expect(log.mock.calls).toEqual([['User.roles']]);
        await expect(
          new Account({ ...account, roles: value }).validate(),
        ).rejects.toMatchObject({
          errors: { roles: expect.anything() as unknown },
        });
      } finally {
        log.mockRestore();
      }
    },
  );
});

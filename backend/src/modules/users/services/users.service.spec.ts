import {
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { PasswordResetToken } from '../../auth/schemas/password-reset-token.schema';
import { SessionService } from '../../auth/services/session.service';
import { hashPassword } from '../password.utils';
import { User, UserStatus } from '../schemas/user.schema';
import { UsersService } from './users.service';

function query(value: unknown) {
  return {
    select: jest.fn().mockReturnThis(),
    read: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(value),
  };
}

describe('UsersService protected writes', () => {
  const account = {
    _id: new Types.ObjectId(),
    status: UserStatus.Active,
    roles: ['teacher'],
    credentialVersion: 2,
    __v: 9,
  };
  const id = account._id.toHexString();
  const dto = { expectedVersion: 9, name: 'updated' };
  const model = {
    findById: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
  };
  let moduleRef: TestingModule;
  let service: UsersService;
  const passwords = {
    currentPassword: 'SyntheticCurrent123',
    newPassword: 'SyntheticNext123',
  };
  let passwordHash: string;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: getModelToken(User.name), useValue: model },
        { provide: getModelToken(PasswordResetToken.name), useValue: {} },
        { provide: SessionService, useValue: {} },
      ],
    }).compile();
    service = moduleRef.get(UsersService);
    passwordHash = await hashPassword(passwords.currentPassword);
  });
  afterAll(async () => {
    await moduleRef.close();
  });
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('validates the stored roles needed by the receipt before dispatch', async () => {
    model.findById.mockReturnValue(query({ ...account, roles: 'teacher' }));
    await expect(service.updateMe(id, dto, 2)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [null, NotFoundException],
    [{ ...account, __v: 10, credentialVersion: 3 }, UnauthorizedException],
    [{ ...account, __v: '10' }, InternalServerErrorException],
    [account, InternalServerErrorException],
  ] as const)(
    'rechecks a profile miss without replaying it (%#)',
    async (latest, error) => {
      const reread = query(latest);
      model.findById
        .mockReturnValueOnce(query(account))
        .mockReturnValueOnce(reread);
      model.findOneAndUpdate.mockReturnValue(query(null));
      await expect(service.updateMe(id, dto, 2)).rejects.toBeInstanceOf(error);
      expect(reread.read).toHaveBeenCalledWith('primary');
      expect(model.findOneAndUpdate).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, '9', Number.MAX_SAFE_INTEGER])(
    'does not dispatch a password change with an unusable starting version (%#)',
    async (__v) => {
      model.findById.mockReturnValue(query({ ...account, passwordHash, __v }));
      await expect(
        service.changePassword(id, passwords, {
          sessionId: new Types.ObjectId().toHexString(),
          credentialVersion: 2,
        }),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(model.updateOne).not.toHaveBeenCalled();
    },
  );
});

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import {
  hasAnyRole,
  isUserRoles,
} from '../../modules/users/schemas/user-roles.constants';
import type { AuthenticatedUser } from '../types/authenticated-user.type';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic =
      this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? false;
    if (isPublic) {
      return true;
    }

    const requiredRoles =
      this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];

    const request = context.switchToHttp().getRequest<{
      user?: AuthenticatedUser;
    }>();
    const userRoles = request.user?.roles;

    if (requiredRoles.length === 0) {
      throw new ForbiddenException('Forbidden resource');
    }

    if (isUserRoles(userRoles) && hasAnyRole(userRoles, requiredRoles)) {
      return true;
    }

    throw new ForbiddenException('Forbidden resource');
  }
}

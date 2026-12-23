import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { RoleSchema } from '@doc2u/contracts';
import type { AuthenticatedRequest } from './auth-context';

/**
 * Temporary dev-only guard matching the build plan's "fake logged-in user"
 * contract so Alfred and Jonathan can develop before Godfred merges real auth.
 *
 * Disabled automatically when NODE_ENV === 'production' or ALLOW_DEV_FAKE_AUTH !== 'true'.
 * Godfred will replace this with real session cookie/CSRF + Bearer JWT verification.
 */
@Injectable()
export class DevAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const allowFake =
      process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_FAKE_AUTH === 'true';

    if (!allowFake) {
      throw new UnauthorizedException({
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
    }

    const userId = req.header('x-dev-user-id') ?? '11111111-1111-4111-8111-111111111111';
    const hospitalId = req.header('x-dev-hospital-id') ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const roleHeader = (req.header('x-dev-role') ?? 'CLINICIAN').toUpperCase();
    const parsedRole = RoleSchema.safeParse(roleHeader);

    if (!parsedRole.success) {
      throw new UnauthorizedException({
        code: 'UNAUTHORIZED',
        message: 'Invalid actor role',
      });
    }

    req.actor = {
      userId,
      hospitalId,
      role: parsedRole.data,
      deviceId: req.header('x-dev-device-id') ?? undefined,
    };

    return true;
  }
}

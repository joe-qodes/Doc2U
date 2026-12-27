import type { IncomingMessage } from 'node:http';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { RoleSchema, SEED_IDS } from '@doc2u/contracts';
import { z } from 'zod';
import type { AuthActor, AuthenticatedRequest } from './auth-context';

const UuidSchema = z.string().uuid();

export function isDevFakeAuthAllowed(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_FAKE_AUTH === 'true';
}

export function resolveDevActorFromInputs(inputs: {
  userId?: string | null;
  hospitalId?: string | null;
  role?: string | null;
  deviceId?: string | null;
}): AuthActor {
  if (!isDevFakeAuthAllowed()) {
    throw new UnauthorizedException({
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  }

  const rawUserId = inputs.userId ?? SEED_IDS.CLINICIAN_A_ID;
  const rawHospitalId = inputs.hospitalId ?? SEED_IDS.HOSPITAL_A_ID;
  const rawRole = (inputs.role ?? 'CLINICIAN').toUpperCase();

  const parsedUser = UuidSchema.safeParse(rawUserId);
  const parsedHospital = UuidSchema.safeParse(rawHospitalId);
  const parsedRole = RoleSchema.safeParse(rawRole);

  if (!parsedUser.success || !parsedHospital.success || !parsedRole.success) {
    throw new UnauthorizedException({
      code: 'UNAUTHORIZED',
      message: 'Invalid actor identity headers',
    });
  }

  return {
    userId: parsedUser.data,
    hospitalId: parsedHospital.data,
    role: parsedRole.data,
    deviceId: inputs.deviceId && inputs.deviceId.trim().length > 0 ? inputs.deviceId.trim() : undefined,
  };
}

export function resolveDevActorFromUpgradeRequest(req?: IncomingMessage): AuthActor {
  const url = new URL(req?.url ?? '/ws', 'http://localhost');
  const headerVal = (name: string): string | undefined => {
    const v = req?.headers[name];
    return Array.isArray(v) ? v[0] : v;
  };

  return resolveDevActorFromInputs({
    userId: headerVal('x-dev-user-id') ?? url.searchParams.get('dev_user_id'),
    hospitalId: headerVal('x-dev-hospital-id') ?? url.searchParams.get('dev_hospital_id'),
    role: headerVal('x-dev-role') ?? url.searchParams.get('dev_role'),
    deviceId: headerVal('x-dev-device-id') ?? url.searchParams.get('dev_device_id'),
  });
}

/**
 * Temporary dev-only guard matching the build plan's "fake logged-in user"
 * contract so Alfred and Jonathan can develop before Godfred merges real auth.
 *
 * Disabled automatically when NODE_ENV === 'production' or ALLOW_DEV_FAKE_AUTH !== 'true'.
 */
@Injectable()
export class DevAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    req.actor = resolveDevActorFromInputs({
      userId: req.header('x-dev-user-id'),
      hospitalId: req.header('x-dev-hospital-id'),
      role: req.header('x-dev-role'),
      deviceId: req.header('x-dev-device-id'),
    });
    return true;
  }
}

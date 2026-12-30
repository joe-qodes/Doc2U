import type { IncomingMessage } from 'node:http';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { RoleSchema, SEED_IDS } from '@doc2u/contracts';
import { z } from 'zod';
import { sessionActor } from '../platform/database';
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
    deviceId:
      inputs.deviceId && inputs.deviceId.trim().length > 0 ? inputs.deviceId.trim() : undefined,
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

async function actorFromToken(token: string): Promise<AuthActor> {
  const actor = await sessionActor(token);
  if (!actor) {
    throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  return { ...actor, role: RoleSchema.parse(actor.role) };
}

/**
 * Waiting-room sign-in. Android can send an Authorization header. Browsers cannot, so they
 * open the socket with new WebSocket(url, ['bearer', token]), which keeps the token out of URLs.
 */
export async function resolveActorFromUpgradeRequest(req?: IncomingMessage): Promise<AuthActor> {
  const header = req?.headers.authorization;
  const [scheme, value] = (req?.headers['sec-websocket-protocol'] ?? '')
    .split(',')
    .map((p) => p.trim());
  if (header?.startsWith('Bearer ')) return actorFromToken(header.slice(7));
  if (scheme === 'bearer' && value) return actorFromToken(value);
  return resolveDevActorFromUpgradeRequest(req);
}

/**
 * Accepts a real session token. The x-dev-* headers still work, only when no token is sent
 * and ALLOW_DEV_FAKE_AUTH=true outside production.
 */
@Injectable()
export class DevAuthGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = req.header('authorization');
    req.actor = header?.startsWith('Bearer ')
      ? await actorFromToken(header.slice(7))
      : resolveDevActorFromInputs({
          userId: req.header('x-dev-user-id'),
          hospitalId: req.header('x-dev-hospital-id'),
          role: req.header('x-dev-role'),
          deviceId: req.header('x-dev-device-id'),
        });
    return true;
  }
}

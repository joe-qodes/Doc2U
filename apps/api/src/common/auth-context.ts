import { randomUUID } from 'node:crypto';
import type { Role } from '@doc2u/contracts';
import type { Request } from 'express';

export interface AuthActor {
  userId: string;
  hospitalId: string;
  role: Role;
  deviceId?: string;
}

export interface AuthenticatedRequest extends Request {
  actor?: AuthActor;
  requestId?: string;
  rawBody?: Buffer;
}

export function getRequestId(req: AuthenticatedRequest): string {
  if (!req.requestId) {
    const incoming = req.header('x-request-id');
    req.requestId = incoming && incoming.length <= 128 ? incoming : randomUUID();
  }
  return req.requestId;
}

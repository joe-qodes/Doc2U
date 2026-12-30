import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { ErrorCode, ErrorEnvelope } from '@doc2u/contracts';
import type { Response } from 'express';
import { type AuthenticatedRequest, getRequestId } from './auth-context';

function mapStatusToErrorCode(status: number): ErrorCode {
  switch (status) {
    case HttpStatus.UNAUTHORIZED:
      return 'UNAUTHORIZED';
    case HttpStatus.FORBIDDEN:
      return 'FORBIDDEN';
    case HttpStatus.NOT_FOUND:
      return 'NOT_FOUND';
    case HttpStatus.BAD_REQUEST:
      return 'VALIDATION_ERROR';
    case HttpStatus.CONFLICT:
      return 'INVALID_STATE';
    case HttpStatus.PRECONDITION_FAILED:
      return 'VERSION_CONFLICT';
    case HttpStatus.PRECONDITION_REQUIRED:
      return 'PRECONDITION_REQUIRED';
    case HttpStatus.PAYLOAD_TOO_LARGE:
      return 'PAYLOAD_TOO_LARGE';
    case HttpStatus.TOO_MANY_REQUESTS:
      return 'RATE_LIMITED';
    case HttpStatus.GONE:
      return 'SYNC_RESYNC_REQUIRED';
    default:
      return 'INTERNAL_ERROR';
  }
}

/** Express rejects oversized bodies with its own error type, before Nest is involved. */
function isBodyTooLarge(exception: unknown): boolean {
  return exception instanceof Error && 'type' in exception && exception.type === 'entity.too.large';
}

/**
 * Enforces Report Section 5 error contract:
 * Every error returns { code, message, request_id } with no stack traces or SQL.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<AuthenticatedRequest>();
    const res = ctx.getResponse<Response>();
    const requestId = getRequestId(req);

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: ErrorCode = 'INTERNAL_ERROR';
    let message = 'Internal server error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'object' && body !== null) {
        const record = body as Record<string, unknown>;
        code = (record.code as ErrorCode | undefined) ?? mapStatusToErrorCode(status);
        message =
          typeof record.message === 'string'
            ? record.message
            : Array.isArray(record.message)
              ? record.message.join('; ')
              : exception.message;
      } else {
        code = mapStatusToErrorCode(status);
        message = typeof body === 'string' ? body : exception.message;
      }
    } else if (isBodyTooLarge(exception)) {
      status = HttpStatus.PAYLOAD_TOO_LARGE;
      code = 'PAYLOAD_TOO_LARGE';
      message = 'Request body is too large';
    }

    const envelope: ErrorEnvelope = {
      code,
      message,
      request_id: requestId,
    };

    res.status(status).json(envelope);
  }
}

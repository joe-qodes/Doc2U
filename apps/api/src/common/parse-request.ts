import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/** Validates untrusted input. The message names fields but never echoes their values. */
export function parseRequest<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new BadRequestException({
    code: 'VALIDATION_ERROR',
    message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
  });
}

/** The key becomes the new record's id, so a repeated request finds the first one. */
export function parseIdempotencyKey(header: string | undefined): string {
  const key = z.uuid().safeParse(header);
  if (key.success) return key.data.toLowerCase();
  throw new BadRequestException({
    code: 'VALIDATION_ERROR',
    message: 'Idempotency-Key header must be a UUID',
  });
}

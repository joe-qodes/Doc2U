import { BadRequestException } from '@nestjs/common';
import type { z } from 'zod';

/** Validates untrusted input. The message names fields but never echoes their values. */
export function parseRequest<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new BadRequestException({
    code: 'VALIDATION_ERROR',
    message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
  });
}

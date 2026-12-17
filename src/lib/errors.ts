import type { z } from 'zod';
import { ErrorCode, HTTP_STATUS } from '../contracts/common.ts';

export class AppError extends Error {
  code: z.infer<typeof ErrorCode>;
  status: number;
  details?: unknown;
  constructor(code: z.infer<typeof ErrorCode>, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = HTTP_STATUS[code];
    if (details !== undefined) this.details = details;
  }
}

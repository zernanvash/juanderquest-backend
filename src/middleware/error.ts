import { Request, Response, NextFunction } from 'express';
import type * as SentryNode from '@sentry/node';
import { log } from '../utils/logger.js';

// Plan 128.3: report unhandled route errors to Sentry when it is configured (see src/instrument.ts).
// @sentry/node is required lazily so tests and local runs without SENTRY_DSN never load it.
const captureException = (err: Error) => {
  if (!process.env.SENTRY_DSN?.trim()) return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require('@sentry/node') as typeof SentryNode).captureException(err);
};

export const errorHandler = (err: Error, req: Request, res: Response, _next: NextFunction) => {
  log.error('[SERVER ERROR]', { error: err.stack || err.message });
  captureException(err);
  res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected internal error occurred.',
    },
  });
};

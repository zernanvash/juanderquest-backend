// Plan 128.3: Sentry crash reporting. server.ts imports this first, so Sentry starts before Express
// and the database client load. Without SENTRY_DSN nothing is loaded (tests and local dev).
// Privacy: no IPs, user identity, cookies or bodies (dataCollection below; IP scrubbing is also on in the project).
import type * as SentryNode from '@sentry/node';

const dsn = process.env.SENTRY_DSN?.trim();

if (dsn) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Sentry = require('@sentry/node') as typeof SentryNode;
  const production = process.env.NODE_ENV === 'production';
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT?.trim() || (production ? 'production' : 'development'),
    release: process.env.SENTRY_RELEASE?.trim() || undefined,
    // Owner 2026-12-06: errors plus a 10% sample of request timings in production.
    tracesSampleRate: production ? 0.1 : 1.0,
    // No user identity, cookies or request/response bodies (bodies hold emails and passwords).
    dataCollection: { userInfo: false, cookies: false, httpBodies: [] },
  });
}

// Plan 128.3: the 500 handler reports to Sentry only when SENTRY_DSN is set.
import request from 'supertest';
import express from 'express';

const captureException = jest.fn();
jest.mock('@sentry/node', () => ({ captureException }));

import { errorHandler } from '../src/middleware/error';

const makeApp = () => {
  const app = express();
  app.get('/boom', () => {
    throw new Error('plan128 boom');
  });
  app.use(errorHandler);
  return app;
};

describe('Plan 128.3 Sentry error capture', () => {
  const saved = process.env.SENTRY_DSN;
  afterEach(() => {
    captureException.mockClear();
    if (saved === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = saved;
  });

  it('does not report when SENTRY_DSN is unset', async () => {
    delete process.env.SENTRY_DSN;
    const res = await request(makeApp()).get('/boom');
    expect(res.status).toBe(500);
    expect(captureException).not.toHaveBeenCalled();
  });

  it('reports the error when SENTRY_DSN is set', async () => {
    process.env.SENTRY_DSN = 'https://public@example.invalid/1';
    const res = await request(makeApp()).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(captureException).toHaveBeenCalledTimes(1);
    expect((captureException.mock.calls[0][0] as Error).message).toBe('plan128 boom');
  });
});

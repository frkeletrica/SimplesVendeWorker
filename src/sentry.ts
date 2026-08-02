import * as Sentry from '@sentry/node';
import type { FastifyInstance } from 'fastify';

// Sem SENTRY_DSN (dev local, CI), o SDK não é inicializado e captureException vira no-op.
export function initSentry(dsn: string | undefined, environment: string): void {
  if (!dsn) return;
  Sentry.init({ dsn, environment, tracesSampleRate: 0.1 });
}

export function registerSentryErrorHandler(app: FastifyInstance): void {
  Sentry.setupFastifyErrorHandler(app);
}

export const captureException = Sentry.captureException;

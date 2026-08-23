import { describe, expect, it, vi } from 'vitest';

const init = vi.fn();
const setupFastifyErrorHandler = vi.fn();
const captureException = vi.fn();
vi.mock('@sentry/node', () => ({ init, setupFastifyErrorHandler, captureException }));

const { initSentry, registerSentryErrorHandler, captureException: exportedCaptureException } = await import('./sentry.js');

describe('initSentry', () => {
  it('não inicializa o SDK quando SENTRY_DSN está ausente', () => {
    initSentry(undefined, 'test');
    expect(init).not.toHaveBeenCalled();
  });

  it('inicializa o SDK com o DSN e o ambiente informados', () => {
    initSentry('https://sentry.example.com/1', 'production');
    expect(init).toHaveBeenCalledWith(
      expect.objectContaining({ dsn: 'https://sentry.example.com/1', environment: 'production' }),
    );
  });
});

describe('registerSentryErrorHandler', () => {
  it('registra o handler de erro do Fastify no app informado', () => {
    const app = {} as never;
    registerSentryErrorHandler(app);
    expect(setupFastifyErrorHandler).toHaveBeenCalledWith(app);
  });
});

describe('captureException', () => {
  it('reexporta captureException do @sentry/node', () => {
    expect(exportedCaptureException).toBe(captureException);
  });
});

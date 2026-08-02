import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

function baseEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(20),
    DOCUMENT_ENGINE_BASE_URL: 'https://document-engine.example.com',
    DOCUMENT_ENGINE_API_KEY: 'chave',
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('aceita SENTRY_DSN vazio (comum em .env sem valor preenchido)', () => {
    const config = loadConfig(baseEnv({ SENTRY_DSN: '' }));
    expect(config.SENTRY_DSN).toBeUndefined();
  });

  it('aceita SENTRY_DSN ausente', () => {
    const config = loadConfig(baseEnv());
    expect(config.SENTRY_DSN).toBeUndefined();
  });

  it('aceita uma URL valida em SENTRY_DSN', () => {
    const config = loadConfig(baseEnv({ SENTRY_DSN: 'https://sentry.example.com/1' }));
    expect(config.SENTRY_DSN).toBe('https://sentry.example.com/1');
  });

  it('rejeita SENTRY_DSN invalido e nao vazio', () => {
    expect(() => loadConfig(baseEnv({ SENTRY_DSN: 'nao-e-url' }))).toThrow();
  });

  it('aceita health URL dedicada da DocumentEngine', () => {
    const config = loadConfig(baseEnv({ DOCUMENT_ENGINE_HEALTH_URL: 'http://api:8080/health' }));
    expect(config.DOCUMENT_ENGINE_HEALTH_URL).toBe('http://api:8080/health');
  });
});

import { z } from 'zod';

// Em dev local, lê o `.env` da raiz deste repositório. Em produção (Docker na
// VPS), as variáveis já chegam via `docker run --env-file .env` direto no
// ambiente do processo; esse arquivo não existe dentro da imagem, então a
// leitura abaixo falha com ENOENT e é ignorada de propósito — não é o
// mecanismo usado lá.
function loadRootEnvFile() {
  try {
    process.loadEnvFile(new URL('../.env', import.meta.url));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

const booleanString = z.string().default('false').transform((value) => value.toLowerCase() === 'true');

// Um `.env` sem valor (ex.: `SENTRY_DSN=`) chega como string vazia, não
// `undefined` — `.optional()` sozinho não trata isso como ausente, e
// `.url()` rejeitaria a string vazia. Normaliza para undefined antes de
// validar.
const optionalUrl = z.preprocess((value) => (value === '' ? undefined : value), z.string().url().optional());

export const configSchema = z.object({
  NODE_ENV: z.string().default('production'),
  SENTRY_DSN: optionalUrl,
  DATABASE_URL: z.string().url(),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(10_000),
  DB_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(30_000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(30_000),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  WORKER_ID: z.string().min(1).default(() => `worker-${process.pid}`),
  PORT: z.coerce.number().int().positive().default(8081),
  POLL_INTERVAL_MS: z.coerce.number().int().min(250).default(2_000),
  VISIBILITY_TIMEOUT_SECONDS: z.coerce.number().int().min(30).default(300),
  LEASE_SECONDS: z.coerce.number().int().min(30).default(300),
  CLAM_SCAN_COMMAND: z.string().min(1).default('clamscan'),
  DISABLE_AV_SCAN: booleanString,
  DOCUMENT_ENGINE_BASE_URL: z.string().url(),
  DOCUMENT_ENGINE_HEALTH_URL: optionalUrl,
  DOCUMENT_ENGINE_API_KEY: z.string().min(1),
  DOCUMENT_ENGINE_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(60_000),
  DOCUMENT_ENGINE_MAX_RETRIES: z.coerce.number().int().min(0).default(2),
  DOCUMENT_ENGINE_RETRY_BASE_MS: z.coerce.number().int().min(0).default(500),
});

export type WorkerConfig = z.infer<typeof configSchema>;

export function loadConfig(env?: NodeJS.ProcessEnv) {
  if (!env) loadRootEnvFile();
  return configSchema.parse(env ?? process.env);
}

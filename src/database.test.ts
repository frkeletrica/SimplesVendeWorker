import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerConfig } from './config.js';

const query = vi.fn();
const clientQuery = vi.fn();
const release = vi.fn();
const connect = vi.fn();
const end = vi.fn();
let lastPoolOptions: Record<string, unknown> | undefined;

vi.mock('pg', () => {
  class Pool {
    query = query;
    connect = connect;
    end = end;
    constructor(options: Record<string, unknown>) {
      lastPoolOptions = options;
    }
  }
  return { default: { Pool } };
});

const { WorkerDatabase } = await import('./database.js');
type DocumentJob = import('./database.js').DocumentJob;

function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://localhost/db',
    DB_CONNECTION_TIMEOUT_MS: 10_000,
    DB_QUERY_TIMEOUT_MS: 30_000,
    DB_STATEMENT_TIMEOUT_MS: 30_000,
    SUPABASE_URL: 'https://supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(20),
    WORKER_ID: 'worker-test',
    PORT: 8081,
    POLL_INTERVAL_MS: 2_000,
    VISIBILITY_TIMEOUT_SECONDS: 300,
    LEASE_SECONDS: 300,
    CLAM_SCAN_COMMAND: 'clamscan',
    DISABLE_AV_SCAN: false,
    DOCUMENT_ENGINE_BASE_URL: 'https://json2wordpdf.frkserver.online',
    DOCUMENT_ENGINE_API_KEY: 'chave',
    DOCUMENT_ENGINE_TIMEOUT_MS: 60_000,
    DOCUMENT_ENGINE_MAX_RETRIES: 2,
    DOCUMENT_ENGINE_RETRY_BASE_MS: 500,
    ...overrides,
  };
}

function makeJob(overrides: Partial<DocumentJob> = {}): DocumentJob {
  return {
    id: 'job-1',
    company_id: 'company-1',
    entity_type: 'proposal',
    entity_id: 'entity-1',
    template_id: 'template-1',
    format: 'docx',
    input_snapshot: {},
    attempt_count: 1,
    max_attempts: 5,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  connect.mockResolvedValue({ query: clientQuery, release });
});

describe('WorkerDatabase — constructor', () => {
  it('configura o pool com os timeouts explícitos do config', () => {
    new WorkerDatabase(makeConfig({ DB_CONNECTION_TIMEOUT_MS: 1_234, DB_QUERY_TIMEOUT_MS: 5_678, DB_STATEMENT_TIMEOUT_MS: 9_012 }));
    expect(lastPoolOptions).toMatchObject({
      connectionString: 'postgres://localhost/db',
      connectionTimeoutMillis: 1_234,
      query_timeout: 5_678,
      statement_timeout: 9_012,
      application_name: 'worker-test',
    });
  });
});

describe('WorkerDatabase — leitura e claim da fila', () => {
  it('lê uma mensagem da fila pgmq com o timeout de visibilidade configurado', async () => {
    query.mockResolvedValueOnce({ rows: [{ msg_id: 1, read_ct: 1, message: { job_id: 'job-1' } }] });
    const database = new WorkerDatabase(makeConfig({ VISIBILITY_TIMEOUT_SECONDS: 120 }));

    const message = await database.readMessage();

    expect(query).toHaveBeenCalledWith(expect.stringContaining("pgmq.read('document_jobs'"), [120]);
    expect(message?.msg_id).toBe(1);
  });

  it('retorna undefined quando a fila está vazia', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    expect(await database.readMessage()).toBeUndefined();
  });

  it('reivindica um job passando o worker id e o lease configurado', async () => {
    query.mockResolvedValueOnce({ rows: [makeJob()] });
    const database = new WorkerDatabase(makeConfig({ WORKER_ID: 'worker-42', LEASE_SECONDS: 600 }));

    const job = await database.claim('job-1');

    expect(query).toHaveBeenCalledWith(expect.stringContaining("status = 'processing'"), ['job-1', 'worker-42', 600]);
    expect(job?.id).toBe('job-1');
  });

  it('retorna undefined quando o job não pode ser reivindicado (já claimed por outro worker ou esgotado)', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    expect(await database.claim('job-1')).toBeUndefined();
  });
});

describe('WorkerDatabase — modelos e artefatos', () => {
  it('retorna o object_path apenas quando o modelo está ativo, aprovado e com sha validado', async () => {
    query.mockResolvedValueOnce({ rows: [{ object_path: 'templates/modelo.docx' }] });
    const database = new WorkerDatabase(makeConfig());

    const path = await database.templatePath('template-1');

    expect(query).toHaveBeenCalledWith(expect.stringContaining("validation_status = 'approved'"), ['template-1']);
    expect(path).toBe('templates/modelo.docx');
  });

  it('retorna undefined quando não há modelo aprovado', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    expect(await database.templatePath('template-1')).toBeUndefined();
  });

  it('busca o artefato docx irmão pela combinação entidade/versão/revisão/modelRevision', async () => {
    query.mockResolvedValueOnce({ rows: [{ object_path: 'company-1/proposal/entity-1/doc.docx' }] });
    const database = new WorkerDatabase(makeConfig());
    const job = makeJob({ format: 'pdf' });

    const path = await database.docxArtifactPath(job, { version: 2, revision: 1, modelRevision: 3 });

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("format = 'docx'"),
      ['proposal', 'entity-1', 2, 1, 3],
    );
    expect(path).toBe('company-1/proposal/entity-1/doc.docx');
  });

  it('usa null para revision quando não informado (job sem revisão de versão)', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    await database.docxArtifactPath(makeJob({ format: 'pdf' }), { version: 1, modelRevision: 1 });
    expect(query).toHaveBeenCalledWith(expect.any(String), ['proposal', 'entity-1', 1, null, 1]);
  });
});

describe('WorkerDatabase — heartbeat e archive', () => {
  it('renova o lease apenas para o worker que detém o claim e status processing', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig({ WORKER_ID: 'worker-42', LEASE_SECONDS: 300 }));

    await database.heartbeat('job-1');

    expect(query).toHaveBeenCalledWith(expect.stringContaining("status='processing'"), ['job-1', 'worker-42', 300]);
  });

  it('arquiva a mensagem da fila pelo msg_id', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    await database.archive(42);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('pgmq.archive'), [42]);
  });
});

describe('WorkerDatabase — complete (transação)', () => {
  it('insere o artefato gerado, marca o job como succeeded e faz commit', async () => {
    clientQuery.mockResolvedValue({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    const job = makeJob({ entity_type: 'proposal' });
    const artifact = {
      objectPath: 'company-1/proposal/entity-1/doc.docx',
      fileName: 'doc.docx',
      version: 1,
      modelRevision: 1,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 100,
      sha256: 'abc',
    };

    await database.complete(job, artifact);

    expect(clientQuery).toHaveBeenNthCalledWith(1, 'begin');
    expect(clientQuery).toHaveBeenNthCalledWith(2, expect.stringContaining('insert into public.generated_documents'), expect.any(Array));
    expect(clientQuery).toHaveBeenNthCalledWith(3, expect.stringContaining("status='succeeded'"), expect.any(Array));
    expect(clientQuery).toHaveBeenNthCalledWith(4, 'commit');
    expect(release).toHaveBeenCalled();
  });

  it('atualiza o status do contrato apenas quando a entidade é contract', async () => {
    clientQuery.mockResolvedValue({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    const job = makeJob({ entity_type: 'contract' });
    const artifact = {
      objectPath: 'p', fileName: 'f.docx', version: 1, modelRevision: 1,
      mimeType: 'application/pdf', sizeBytes: 1, sha256: 'x',
    };

    await database.complete(job, artifact);

    expect(clientQuery).toHaveBeenCalledWith(expect.stringContaining('update public.contracts'), [job.entity_id]);
  });

  it('não toca a tabela contracts quando a entidade é proposal', async () => {
    clientQuery.mockResolvedValue({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    const job = makeJob({ entity_type: 'proposal' });
    const artifact = {
      objectPath: 'p', fileName: 'f.docx', version: 1, modelRevision: 1,
      mimeType: 'application/pdf', sizeBytes: 1, sha256: 'x',
    };

    await database.complete(job, artifact);

    expect(clientQuery).not.toHaveBeenCalledWith(expect.stringContaining('update public.contracts'), expect.anything());
  });

  it('faz rollback e propaga o erro quando a transação falha', async () => {
    clientQuery.mockImplementation((sql: string) => {
      if (sql === 'begin') return Promise.resolve({ rows: [] });
      if (sql.includes('insert into public.generated_documents')) return Promise.reject(new Error('constraint violation'));
      return Promise.resolve({ rows: [] });
    });
    const database = new WorkerDatabase(makeConfig());
    const job = makeJob();
    const artifact = {
      objectPath: 'p', fileName: 'f.docx', version: 1, modelRevision: 1,
      mimeType: 'application/pdf', sizeBytes: 1, sha256: 'x',
    };

    await expect(database.complete(job, artifact)).rejects.toThrow('constraint violation');

    expect(clientQuery).toHaveBeenCalledWith('rollback');
    expect(release).toHaveBeenCalled();
  });
});

describe('WorkerDatabase — fail', () => {
  it('marca como failed (retryable) quando ainda há tentativas disponíveis', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig({ WORKER_ID: 'worker-42' }));
    const job = makeJob({ attempt_count: 1, max_attempts: 5 });

    const deadLetter = await database.fail(job, 'DOCUMENT_ENGINE_TIMEOUT', 'timeout');

    expect(deadLetter).toBe(false);
    expect(query).toHaveBeenCalledWith(expect.any(String), ['job-1', 'worker-42', 'failed', 'DOCUMENT_ENGINE_TIMEOUT', 'timeout', null]);
  });

  it('marca como dead_letter quando attempt_count atingiu max_attempts', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    const job = makeJob({ attempt_count: 5, max_attempts: 5 });

    const deadLetter = await database.fail(job, 'DOCUMENT_TEMPLATE_UNAVAILABLE', 'sem modelo');

    expect(deadLetter).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['dead_letter']));
  });

  it('marca como dead_letter quando explicitamente não retryable, mesmo com tentativas restantes', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    const job = makeJob({ attempt_count: 1, max_attempts: 5 });

    const deadLetter = await database.fail(job, 'INVALID_DOCUMENT_PAYLOAD', 'payload inválido', { retryable: false });

    expect(deadLetter).toBe(true);
  });

  it('trunca a mensagem de erro em 2000 caracteres', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const database = new WorkerDatabase(makeConfig());
    const longMessage = 'x'.repeat(3000);

    await database.fail(makeJob(), 'ERROR', longMessage);

    const args = query.mock.calls[0]![1] as unknown[];
    expect((args[4] as string).length).toBe(2000);
  });
});

describe('WorkerDatabase — health e métricas', () => {
  it('healthy() executa select 1', async () => {
    query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    const database = new WorkerDatabase(makeConfig());
    await expect(database.healthy()).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledWith('select 1');
  });

  it('healthy() propaga erro de conexão', async () => {
    query.mockRejectedValueOnce(new Error('connection timeout'));
    const database = new WorkerDatabase(makeConfig());
    await expect(database.healthy()).rejects.toThrow('connection timeout');
  });

  it('converte as métricas operacionais de string para number, com defaults quando nulas', async () => {
    query.mockResolvedValueOnce({
      rows: [{ queue_depth: '3', oldest_job_age_seconds: null, dead_letters: '1', last_success_epoch: null }],
    });
    const database = new WorkerDatabase(makeConfig());

    const metrics = await database.operationalMetrics();

    expect(metrics).toEqual({ queueDepth: 3, oldestJobAgeSeconds: 0, deadLetters: 1, lastSuccessEpoch: 0 });
  });

  it('close() encerra o pool', async () => {
    const database = new WorkerDatabase(makeConfig());
    await database.close();
    expect(end).toHaveBeenCalled();
  });
});

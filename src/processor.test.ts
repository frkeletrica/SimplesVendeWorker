import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentJob, WorkerDatabase } from './database.js';
import type { WorkerConfig } from './config.js';

const generate = vi.fn();
const convertToPdf = vi.fn();
vi.mock('./document-engine-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./document-engine-client.js')>();
  class FakeDocumentEngineClient {
    generate = generate;
    convertToPdf = convertToPdf;
  }
  return {
    ...actual,
    DocumentEngineClient: FakeDocumentEngineClient,
  };
});

const scanFile = vi.fn();
vi.mock('./av-scan.js', () => ({ scanFile: (...args: unknown[]) => scanFile(...args) }));

const download = vi.fn();
const upload = vi.fn();
vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn().mockImplementation(() => ({
    storage: { from: () => ({ download, upload }) },
  })),
}));

const { DocumentProcessor } = await import('./processor.js');

function blob(content: string) {
  return { arrayBuffer: async () => Buffer.from(content).buffer };
}

function makeJob(overrides: Partial<DocumentJob> = {}): DocumentJob {
  return {
    id: 'job-1',
    company_id: 'company-1',
    entity_type: 'proposal',
    entity_id: 'entity-0000-1111',
    template_id: 'template-1',
    format: 'docx',
    input_snapshot: { versao: 2, revisao: 1, modeloRevisao: 1, snapshot: { proposta: { titulo: 'Proposta' } } },
    attempt_count: 1,
    max_attempts: 5,
    ...overrides,
  };
}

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

function makeDatabase(overrides: Partial<WorkerDatabase> = {}): WorkerDatabase {
  return {
    templatePath: vi.fn().mockResolvedValue('templates/modelo.docx'),
    docxArtifactPath: vi.fn().mockResolvedValue(undefined),
    complete: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as WorkerDatabase;
}

beforeEach(() => {
  vi.clearAllMocks();
  download.mockResolvedValue({ data: blob('conteudo-docx'), error: null });
  upload.mockResolvedValue({ data: { path: 'ok' }, error: null });
  generate.mockResolvedValue({ document: Buffer.from('%PDF-or-DOCX-bytes') });
  convertToPdf.mockResolvedValue(Buffer.from('%PDF-1.4 convertido'));
});

describe('DocumentProcessor — geração de Word (docx/doc)', () => {
  it('baixa o modelo, escaneia, preenche via generate-sync e grava o artefato .docx', async () => {
    const database = makeDatabase();
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), database);
    const job = makeJob({ format: 'docx' });

    await processor.process(job);

    expect(database.templatePath).toHaveBeenCalledWith('template-1');
    expect(download).toHaveBeenCalledWith('templates/modelo.docx');
    expect(scanFile).toHaveBeenCalledWith('clamscan', expect.stringContaining('template.docx'));
    expect(generate).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({ 'snapshot.proposta.titulo': { type: 'text', value: 'Proposta' } }),
      'docx',
    );
    expect(convertToPdf).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledWith(
      expect.stringContaining('proposal-entity-0-v2-01.docx'),
      expect.any(Buffer),
      expect.objectContaining({
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    );
    expect(database.complete).toHaveBeenCalledWith(
      job,
      expect.objectContaining({
        fileName: 'proposal-entity-0-v2-01.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
      undefined,
    );
  });

  it('não escaneia o modelo quando DISABLE_AV_SCAN está ativo', async () => {
    const processor = new (await import('./processor.js')).DocumentProcessor(
      makeConfig({ DISABLE_AV_SCAN: true }),
      makeDatabase(),
    );
    await processor.process(makeJob({ format: 'docx' }));
    expect(scanFile).not.toHaveBeenCalled();
  });

  it('rejeita job sem template_id', async () => {
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), makeDatabase());
    await expect(processor.process(makeJob({ template_id: null }))).rejects.toMatchObject({ code: 'INVALID_DOCUMENT_PAYLOAD' });
  });

  it('rejeita quando o modelo ativo não é encontrado', async () => {
    const database = makeDatabase({ templatePath: vi.fn().mockResolvedValue(undefined) });
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), database);
    await expect(processor.process(makeJob())).rejects.toMatchObject({ code: 'DOCUMENT_TEMPLATE_UNAVAILABLE' });
  });

  it('propaga erro de download do Storage', async () => {
    download.mockResolvedValueOnce({ data: null, error: new Error('bucket indisponível') });
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), makeDatabase());
    await expect(processor.process(makeJob())).rejects.toThrow('bucket indisponível');
  });

  it('rejeita deterministicamente quando o X-Fill-Report indica preenchimento incompleto', async () => {
    generate.mockResolvedValue({
      document: Buffer.from('%DOCX-bytes'),
      fillReport: {
        status: 'completed_with_warnings',
        fill: { FilledFields: [], MissingFields: [], UnknownFields: ['campo_fantasma'], Errors: [{ Code: 'UNKNOWN_FIELD' }], Success: false },
      },
    });
    const logger = { warn: vi.fn() };
    const database = makeDatabase();
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), database, logger);

    await expect(processor.process(makeJob({ format: 'docx' }))).rejects.toMatchObject({
      code: 'DOCUMENT_FILL_INCOMPLETE',
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1' }),
      expect.stringContaining('X-Fill-Report'),
    );
    expect(upload).not.toHaveBeenCalled();
    expect(database.complete).not.toHaveBeenCalled();
  });

  it('não registra aviso quando o X-Fill-Report não reporta problema', async () => {
    generate.mockResolvedValue({
      document: Buffer.from('%DOCX-bytes'),
      fillReport: { status: 'completed', fill: { FilledFields: ['snapshot.proposta.titulo'], MissingFields: [], UnknownFields: [], Errors: [], Success: true } },
    });
    const logger = { warn: vi.fn() };
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), makeDatabase(), logger);

    await processor.process(makeJob({ format: 'docx' }));

    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('DocumentProcessor — geração de PDF', () => {
  it('chama generate-sync?formats=pdf diretamente quando não há .docx irmão gerado', async () => {
    const database = makeDatabase({ docxArtifactPath: vi.fn().mockResolvedValue(undefined) });
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), database);
    const job = makeJob({ format: 'pdf' });

    await processor.process(job);

    expect(database.docxArtifactPath).toHaveBeenCalledWith(
      job,
      expect.objectContaining({ version: 2, revision: 1, modelRevision: 1 }),
    );
    expect(generate).toHaveBeenCalledWith(expect.any(Buffer), expect.any(Object), 'pdf');
    expect(convertToPdf).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledWith(
      expect.stringContaining('.pdf'),
      expect.any(Buffer),
      expect.objectContaining({ contentType: 'application/pdf' }),
    );
    expect(database.complete).toHaveBeenCalledWith(
      job,
      expect.objectContaining({ mimeType: 'application/pdf' }),
      undefined,
    );
  });

  it('reaproveita o .docx irmão via convert-to-pdf quando ele já existe', async () => {
    const database = makeDatabase({ docxArtifactPath: vi.fn().mockResolvedValue('company-1/proposal/entity/doc.docx') });
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), database);
    const job = makeJob({ format: 'pdf' });

    await processor.process(job);

    expect(download).toHaveBeenNthCalledWith(1, 'templates/modelo.docx');
    expect(download).toHaveBeenNthCalledWith(2, 'company-1/proposal/entity/doc.docx');
    expect(convertToPdf).toHaveBeenCalledWith(expect.any(Buffer));
    expect(generate).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledWith(
      expect.stringContaining('.pdf'),
      expect.any(Buffer),
      expect.objectContaining({ contentType: 'application/pdf' }),
    );
  });

  it('propaga erro ao baixar o .docx irmão para conversão', async () => {
    const database = makeDatabase({ docxArtifactPath: vi.fn().mockResolvedValue('company-1/proposal/entity/doc.docx') });
    download.mockResolvedValueOnce({ data: blob('modelo'), error: null });
    download.mockResolvedValueOnce({ data: null, error: new Error('docx irmão sumiu') });
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), database);

    await expect(processor.process(makeJob({ format: 'pdf' }))).rejects.toThrow('docx irmão sumiu');
    expect(convertToPdf).not.toHaveBeenCalled();
  });

  it('propaga PDF_CONVERTER_UNAVAILABLE quando o Gotenberg está fora do ar', async () => {
    const { DocumentEngineError } = await import('./document-engine-client.js');
    convertToPdf.mockRejectedValueOnce(new DocumentEngineError('Gotenberg indisponível.', 'PDF_CONVERTER_UNAVAILABLE'));
    const database = makeDatabase({ docxArtifactPath: vi.fn().mockResolvedValue('company-1/proposal/entity/doc.docx') });
    const processor = new (await import('./processor.js')).DocumentProcessor(makeConfig(), database);

    await expect(processor.process(makeJob({ format: 'pdf' }))).rejects.toMatchObject({
      code: 'PDF_CONVERTER_UNAVAILABLE',
    });
  });
});

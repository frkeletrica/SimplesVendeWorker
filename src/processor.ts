import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { WorkerConfig } from './config.js';
import type { DocumentJob, WorkerDatabase } from './database.js';
import { checkScanner, scanFile } from './av-scan.js';
import { DocumentEngineClient, type FillReport } from './document-engine-client.js';
import { buildDocumentEngineData } from './document-engine-data.js';

export type WorkerLogger = { warn: (obj: Record<string, unknown>, msg: string) => void };

const defaultLogger: WorkerLogger = { warn: (obj, msg) => console.warn(msg, obj) };

function hasFillWarnings(report: FillReport | undefined): boolean {
  const fill = report?.fill;
  if (!fill) return false;
  return fill.Success === false
    || (fill.MissingFields?.length ?? 0) > 0
    || (fill.UnknownFields?.length ?? 0) > 0
    || (fill.Errors?.length ?? 0) > 0;
}

export class DeterministicDocumentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly fillReport?: FillReport,
  ) {
    super(message);
    this.name = 'DeterministicDocumentError';
  }

}

type RenderResult = { document: Buffer; fillReport?: FillReport };

function requestMetadata(job: DocumentJob) {
  const snapshot = job.input_snapshot as {
    versao?: number;
    revisao?: number;
    modeloRevisao?: number;
    modeloNome?: string;
  };
  const version = snapshot.versao ?? 1;
  const revision = snapshot.revisao;
  const modelRevision = snapshot.modeloRevisao ?? 1;
  const printable = `${version}${revision ? `-${String(revision).padStart(2, '0')}` : ''}${modelRevision > 1 ? `-M${String(modelRevision).padStart(2, '0')}` : ''}`;
  const fileName = `${job.entity_type}-${job.entity_id.slice(0, 8)}-v${printable}.${job.format}`;
  return { version, revision, modelRevision, fileName };
}

export class DocumentProcessor {
  private readonly storage: SupabaseClient;
  private readonly documentEngine: DocumentEngineClient;

  constructor(
    private readonly config: WorkerConfig,
    private readonly database: WorkerDatabase,
    private readonly logger: WorkerLogger = defaultLogger,
  ) {
    this.storage = createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    this.documentEngine = new DocumentEngineClient(
      config.DOCUMENT_ENGINE_BASE_URL,
      config.DOCUMENT_ENGINE_API_KEY,
      fetch,
      config.DOCUMENT_ENGINE_TIMEOUT_MS,
      config.DOCUMENT_ENGINE_MAX_RETRIES,
      config.DOCUMENT_ENGINE_RETRY_BASE_MS,
      undefined,
      config.DOCUMENT_ENGINE_HEALTH_URL,
    );
  }

  async healthy() {
    const checks: Promise<unknown>[] = [
      this.documentEngine.healthy(),
      this.storage.storage.from('templates').list('', { limit: 1 }).then(({ error }) => {
        if (error) throw error;
      }),
    ];
    if (!this.config.DISABLE_AV_SCAN) checks.push(checkScanner(this.config.CLAM_SCAN_COMMAND));
    await Promise.all(checks);
  }

  async process(job: DocumentJob) {
    if (!job.template_id) throw new DeterministicDocumentError('INVALID_DOCUMENT_PAYLOAD', 'Job sem template_id.');
    const templatePath = await this.database.templatePath(job.template_id);
    if (!templatePath) throw new DeterministicDocumentError('DOCUMENT_TEMPLATE_UNAVAILABLE', 'Modelo ativo e aprovado não encontrado.');
    const downloaded = await this.storage.storage.from('templates').download(templatePath);
    if (downloaded.error) throw downloaded.error;
    const directory = await mkdtemp(join(tmpdir(), 'simplesvende-document-'));
    try {
      const template = Buffer.from(await downloaded.data.arrayBuffer());
      const templateFile = join(directory, 'template.docx');
      await writeFile(templateFile, template);
      if (!this.config.DISABLE_AV_SCAN) await scanFile(this.config.CLAM_SCAN_COMMAND, templateFile);
      const metadata = requestMetadata(job);
      const rendered = await this.render(job, template, metadata);
      const output = rendered.document;
      const objectPath = `${job.company_id}/${job.entity_type}/${job.entity_id}/${job.id}/${metadata.fileName}`;
      const mimeType = job.format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const uploaded = await this.storage.storage.from('generated').upload(objectPath, output, {
        contentType: mimeType,
        upsert: true,
      });
      if (uploaded.error) throw uploaded.error;
      await this.database.complete(job, {
        objectPath,
        fileName: metadata.fileName,
        version: metadata.version,
        versionRevision: metadata.revision,
        modelRevision: metadata.modelRevision,
        mimeType,
        sizeBytes: output.byteLength,
        sha256: createHash('sha256').update(output).digest('hex'),
      }, rendered.fillReport);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async render(
    job: DocumentJob,
    template: Buffer,
    metadata: ReturnType<typeof requestMetadata>,
  ): Promise<RenderResult> {
    if (job.format === 'pdf') {
      const docxPath = await this.database.docxArtifactPath(job, metadata);
      if (docxPath) {
        const docx = await this.storage.storage.from('generated').download(docxPath);
        if (docx.error) throw docx.error;
        return { document: await this.documentEngine.convertToPdf(Buffer.from(await docx.data.arrayBuffer())) };
      }
      // Até 31/jul/2026, `generate-sync?formats=pdf` (fill+convert combinado
      // numa chamada só) respondia 502 (Cloudflare) na DocumentEngine de forma
      // consistente — bug do lado deles, contornado gerando o .docx e
      // convertendo em duas chamadas separadas. Confirmado corrigido em
      // 01/ago/2026 (reteste ao vivo, 3/3 sucesso) — ver docs/HISTORICO.md.
      return this.fillTemplate(job, template, 'pdf');
    }
    return this.fillTemplate(job, template, 'docx');
  }

  private async fillTemplate(job: DocumentJob, template: Buffer, format: 'docx' | 'pdf'): Promise<RenderResult> {
    const data = buildDocumentEngineData(job.input_snapshot);
    const { document, fillReport } = await this.documentEngine.generate(template, data, format);
    // 200/202 não garante preenchimento completo — o contrato da DocumentEngine
    // reporta campo ausente/desconhecido ou HTML rejeitado só no X-Fill-Report,
    // sem falhar a requisição (documento sai com a tag literal no lugar do valor).
    if (hasFillWarnings(fillReport)) {
      this.logger.warn(
        { jobId: job.id, entityType: job.entity_type, entityId: job.entity_id, fillReport },
        'DocumentEngine gerou o documento com avisos de preenchimento (X-Fill-Report).',
      );
      throw new DeterministicDocumentError(
        'DOCUMENT_FILL_INCOMPLETE',
        'O modelo contém etiquetas ausentes ou desconhecidas e não pôde ser publicado.',
        fillReport,
      );
    }
    return { document, fillReport };
  }
}

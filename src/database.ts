import pg from 'pg';
import type { WorkerConfig } from './config.js';
import type { FillReport } from './document-engine-client.js';

const { Pool } = pg;

export type QueueMessage = {
  msg_id: number;
  read_ct: number;
  message: { job_id?: string; company_id?: string };
};

export type DocumentJob = {
  id: string;
  company_id: string;
  entity_type: 'proposal' | 'contract';
  entity_id: string;
  template_id: string | null;
  format: 'docx' | 'pdf';
  input_snapshot: Record<string, unknown>;
  attempt_count: number;
  max_attempts: number;
};

export type Artifact = {
  objectPath: string;
  fileName: string;
  version: number;
  versionRevision?: number;
  modelRevision: number;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
};

export class WorkerDatabase {
  readonly pool: pg.Pool;

  constructor(private readonly config: WorkerConfig) {
    this.pool = new Pool({
      connectionString: config.DATABASE_URL,
      max: 5,
      application_name: config.WORKER_ID,
      ssl: { rejectUnauthorized: false },
      // Sem isso, uma conexão que trava no handshake (ex.: circuit breaker do
      // Supavisor engolindo o pacote em vez de rejeitar) prende `preflight`/
      // `reconcile`/o worker indefinidamente — o incidente de 2026-08-01 que
      // motivou a extração deste repositório travou por 76min sem esses limites.
      connectionTimeoutMillis: config.DB_CONNECTION_TIMEOUT_MS,
      query_timeout: config.DB_QUERY_TIMEOUT_MS,
      statement_timeout: config.DB_STATEMENT_TIMEOUT_MS,
    });
  }

  async readMessage(): Promise<QueueMessage | undefined> {
    const result = await this.pool.query<QueueMessage>(
      `select msg_id, read_ct, message
         from pgmq.read('document_jobs', $1, 1)`,
      [this.config.VISIBILITY_TIMEOUT_SECONDS],
    );
    return result.rows[0];
  }

  async claim(jobId: string): Promise<DocumentJob | undefined> {
    const result = await this.pool.query<DocumentJob>(
      `update public.document_jobs
          set status = 'processing',
              claimed_by = $2,
              lease_expires_at = now() + make_interval(secs => $3),
              heartbeat_at = now(),
              attempt_count = attempt_count + 1,
              error_code = null,
              error_message = null,
              updated_at = now()
        where id = $1
          and status in ('queued', 'failed', 'claimed', 'processing')
          and (claimed_by is null or lease_expires_at is null or lease_expires_at < now() or claimed_by = $2)
          and attempt_count < max_attempts
      returning id, company_id, entity_type, entity_id, template_id, format,
                input_snapshot, attempt_count, max_attempts`,
      [jobId, this.config.WORKER_ID, this.config.LEASE_SECONDS],
    );
    return result.rows[0];
  }

  async templatePath(templateId: string) {
    const result = await this.pool.query<{ object_path: string }>(
      `select object_path from public.document_templates
        where id = $1
          and active = true
          and validation_status = 'approved'
          and validated_sha256 = sha256`,
      [templateId],
    );
    return result.rows[0]?.object_path;
  }

  async docxArtifactPath(
    job: DocumentJob,
    metadata: { version: number; revision?: number; modelRevision: number },
  ) {
    const result = await this.pool.query<{ object_path: string }>(
      `select object_path
         from public.generated_documents
        where entity_type = $1
          and entity_id = $2
          and format = 'docx'
          and version = $3
          and version_revision is not distinct from $4
          and model_revision = $5
        order by created_at desc
        limit 1`,
      [job.entity_type, job.entity_id, metadata.version, metadata.revision ?? null, metadata.modelRevision],
    );
    return result.rows[0]?.object_path;
  }

  async heartbeat(jobId: string) {
    await this.pool.query(
      `update public.document_jobs
          set heartbeat_at=now(),
              lease_expires_at=now() + make_interval(secs => $3),
              updated_at=now()
        where id=$1 and claimed_by=$2 and status='processing'`,
      [jobId, this.config.WORKER_ID, this.config.LEASE_SECONDS],
    );
  }

  async complete(job: DocumentJob, artifact: Artifact, fillReport?: FillReport) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into public.generated_documents (
           company_id, job_id, entity_type, entity_id, template_id, object_path,
           file_name, version, version_revision, model_revision, format,
           mime_type, size_bytes, sha256
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         on conflict (job_id) do update set
           object_path = excluded.object_path,
           file_name = excluded.file_name,
           mime_type = excluded.mime_type,
           size_bytes = excluded.size_bytes,
           sha256 = excluded.sha256`,
        [
          job.company_id, job.id, job.entity_type, job.entity_id, job.template_id,
          artifact.objectPath, artifact.fileName, artifact.version,
          artifact.versionRevision ?? null, artifact.modelRevision, job.format,
          artifact.mimeType, artifact.sizeBytes, artifact.sha256,
        ],
      );
      await client.query(
        `update public.document_jobs
            set status='succeeded', completed_at=now(), updated_at=now(),
                fill_report=$3,
                lease_expires_at=null, heartbeat_at=now()
          where id=$1 and claimed_by=$2`,
        [job.id, this.config.WORKER_ID, fillReport ?? null],
      );
      if (job.entity_type === 'contract') {
        await client.query(
          `update public.contracts c
              set status='generated', generated_at=now(), updated_at=now()
            where c.id=$1
              and exists (
                select 1 from public.generated_documents d
                 where d.entity_type='contract' and d.entity_id=c.id and d.format='docx'
              )
              and exists (
                select 1 from public.generated_documents d
                 where d.entity_type='contract' and d.entity_id=c.id and d.format='pdf'
              )`,
          [job.entity_id],
        );
      }
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async fail(
    job: DocumentJob,
    code: string,
    message: string,
    options: { retryable?: boolean; fillReport?: FillReport } = {},
  ) {
    const deadLetter = options.retryable === false || job.attempt_count >= job.max_attempts;
    await this.pool.query(
      `update public.document_jobs
          set status=$3, error_code=$4, error_message=$5,
              claimed_by=null, lease_expires_at=null, updated_at=now(),
              completed_at=case when $3='dead_letter' then now() else null end,
              fill_report=$6
        where id=$1 and claimed_by=$2`,
      [job.id, this.config.WORKER_ID, deadLetter ? 'dead_letter' : 'failed', code, message.slice(0, 2000), options.fillReport ?? null],
    );
    return deadLetter;
  }

  async archive(messageId: number) {
    await this.pool.query(`select pgmq.archive('document_jobs', $1)`, [messageId]);
  }

  async healthy() {
    await this.pool.query('select 1');
  }

  async operationalMetrics() {
    const result = await this.pool.query<{
      queue_depth: string;
      oldest_job_age_seconds: string | null;
      dead_letters: string;
      last_success_epoch: string | null;
    }>(
      `select
         count(*) filter (where status in ('queued','failed','claimed','processing'))::text as queue_depth,
         extract(epoch from now() - min(created_at) filter (where status in ('queued','failed')))::text as oldest_job_age_seconds,
         count(*) filter (where status='dead_letter')::text as dead_letters,
         extract(epoch from max(completed_at) filter (where status='succeeded'))::text as last_success_epoch
       from public.document_jobs`,
    );
    const row = result.rows[0]!;
    return {
      queueDepth: Number(row.queue_depth),
      oldestJobAgeSeconds: Number(row.oldest_job_age_seconds ?? 0),
      deadLetters: Number(row.dead_letters),
      lastSuccessEpoch: Number(row.last_success_epoch ?? 0),
    };
  }

  async close() {
    await this.pool.end();
  }
}

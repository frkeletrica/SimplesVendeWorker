import { loadConfig } from './config.js';
import { WorkerDatabase } from './database.js';

export type InvalidJob = { id: string; reason: string };

export async function findInvalidJobs(database: WorkerDatabase) {
  const result = await database.pool.query<InvalidJob>(
    `select j.id,
       case
         when t.id is null then 'TEMPLATE_NOT_FOUND'
         when not t.active then 'TEMPLATE_INACTIVE'
         when t.validation_status <> 'approved' then 'TEMPLATE_NOT_APPROVED'
         when t.validated_sha256 is distinct from t.sha256 then 'TEMPLATE_SHA_NOT_VALIDATED'
         else 'UNKNOWN'
       end as reason
     from public.document_jobs j
     left join public.document_templates t on t.id=j.template_id
     where j.status in ('queued','failed','claimed','processing')
       and (t.id is null or not t.active or t.validation_status <> 'approved' or t.validated_sha256 is distinct from t.sha256)`,
  );
  return result.rows;
}

export async function deadLetterJobs(database: WorkerDatabase, ids: string[]) {
  if (!ids.length) return;
  await database.pool.query(
    `update public.document_jobs j
        set status='dead_letter',
            error_code='DOCUMENT_TEMPLATE_UNAVAILABLE',
            error_message='Job reconciliado antes do deploy: modelo ausente, inativo ou não aprovado.',
            completed_at=now(), updated_at=now(), claimed_by=null, lease_expires_at=null
      where j.id = any($1::uuid[])`,
    [ids],
  );
}

async function main() {
  const apply = process.argv.includes('--apply');
  const database = new WorkerDatabase(loadConfig());
  try {
    const invalid = await findInvalidJobs(database);
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', invalidJobs: invalid }, null, 2));
    if (apply && invalid.length) {
      await deadLetterJobs(database, invalid.map((row) => row.id));
    }
  } finally {
    await database.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}

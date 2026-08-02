import { loadConfig } from './config.js';
import { WorkerDatabase } from './database.js';

const apply = process.argv.includes('--apply');
const database = new WorkerDatabase(loadConfig());

try {
  const invalid = await database.pool.query<{
    id: string;
    reason: string;
  }>(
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

  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', invalidJobs: invalid.rows }, null, 2));
  if (apply && invalid.rowCount) {
    const ids = invalid.rows.map((row) => row.id);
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
} finally {
  await database.close();
}

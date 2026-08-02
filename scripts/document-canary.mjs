import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';

const required = ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'CANARY_COMPANY_ID', 'CANARY_PROPOSAL_ID', 'CANARY_NATIVE_TEMPLATE_ID', 'CANARY_OWN_TEMPLATE_ID'];
for (const name of required) if (!process.env[name]) throw new Error(`Variável canário ausente: ${name}`);
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 1,
  // Ver nota em src/database.ts: sem timeout, uma conexão travada no
  // handshake prende o canário (e o deploy que o chama) indefinidamente.
  connectionTimeoutMillis: Number(process.env.DB_CONNECTION_TIMEOUT_MS ?? 10_000),
  query_timeout: Number(process.env.DB_QUERY_TIMEOUT_MS ?? 30_000),
  statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 30_000),
});
const storage = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const runId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
let baseSnapshot;

async function loadBaseSnapshot() {
  if (process.env.CANARY_SNAPSHOT_JSON) return JSON.parse(process.env.CANARY_SNAPSHOT_JSON);
  const result = await pool.query(
    `select row_to_json(p) proposal, row_to_json(c) client, row_to_json(co) company,
            row_to_json(sc) category, row_to_json(pr) profile, u.email profile_email
       from public.proposals p
       join public.clients c on c.id=p.client_id
       join public.companies co on co.id=p.company_id
       join public.company_service_categories sc on sc.id=p.category_id
       join public.profiles pr on pr.id=p.owner_id
       join auth.users u on u.id=p.owner_id
      where p.id=$1 and p.company_id=$2`,
    [process.env.CANARY_PROPOSAL_ID, process.env.CANARY_COMPANY_ID],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Proposta canário não encontrada na empresa configurada.');
  const { proposal, client, company, category, profile, profile_email: profileEmail } = row;
  return {
    versaoContrato: '1.0', tipoEntidade: 'Proposta', entidadeId: proposal.id,
    modeloId: '', modeloRevisao: 1, modeloNome: '', formato: 'DOCX', versao: 1,
    snapshot: {
      capturadoEm: new Date().toISOString(),
      proposta: {
        id: proposal.id, numero: proposal.number, titulo: proposal.title,
        descricao: proposal.description, escopoHtml: proposal.scope, prazo: proposal.deadline,
        valorCentavos: proposal.price_cents, moeda: 'BRL',
        condicoesPagamentoHtml: proposal.payment_terms, status: proposal.status,
        dataStatus: proposal.status_date, origemPreco: proposal.price_origin,
        precificacoes: proposal.pricing_snapshots, proveniencia: proposal.provenance,
        criadoEm: proposal.created_at, atualizadoEm: proposal.updated_at,
      },
      cliente: {
        id: client.id, nome: client.name, empresa: client.legal_name,
        cnpj: client.cnpj ?? '', telefone: client.phone ?? '', email: client.email ?? '',
        endereco: client.address ?? '',
      },
      empresa: {
        id: company.id, razaoSocial: company.legal_name, nomeFantasia: company.trade_name,
        cnpj: company.cnpj ?? '', telefone: company.phone ?? '', logoDataUrl: '',
        endereco: {
          cep: company.postal_code ?? '', estado: company.state ?? '', cidade: company.city ?? '',
          bairro: company.neighborhood ?? '', logradouro: company.street ?? '',
          numero: company.street_number ?? '', complemento: company.address_complement ?? '',
        },
      },
      categoria: { id: category.id, nome: category.name },
      responsavel: { id: profile.id, nome: profile.full_name, email: profileEmail ?? '', funcao: 'Administrador' },
    },
  };
}

function zipText(bytes) {
  const chunks = [];
  let offset = 0;
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extraLength;
    const compressed = bytes.subarray(start, start + size);
    if (method === 0) chunks.push(compressed.toString('utf8'));
    if (method === 8) chunks.push(inflateRawSync(compressed).toString('utf8'));
    offset = start + size;
  }
  return chunks.join('\n');
}

async function enqueueAndWait(templateId, templateName, format) {
  const id = randomUUID();
  const template = (await pool.query(`select name,revision from public.document_templates where id=$1 and active and validation_status='approved' and validated_sha256=sha256`, [templateId])).rows[0];
  if (!template) throw new Error(`Modelo canário não está ativo e aprovado: ${templateName}.`);
  const snapshot = { ...baseSnapshot, entidadeId: process.env.CANARY_PROPOSAL_ID, modeloId: templateId, modeloRevisao: template.revision, modeloNome: template.name, formato: format.toUpperCase() };
  await pool.query(
    `insert into public.document_jobs(id,company_id,entity_type,entity_id,requested_by,template_id,format,idempotency_key,input_snapshot,status)
     values($1,$2,'proposal',$3,(select user_id from public.company_memberships where company_id=$2 and active order by (role='administrator') desc limit 1),$4,$5,$6,$7,'queued')`,
    [id, process.env.CANARY_COMPANY_ID, process.env.CANARY_PROPOSAL_ID, templateId, format, `canary:${runId}:${templateId}:${format}`, snapshot],
  );
  await pool.query(`select pgmq.send('document_jobs',jsonb_build_object('job_id',$1::text,'company_id',$2::text))`, [id, process.env.CANARY_COMPANY_ID]);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const result = await pool.query(`select status,error_code,error_message,fill_report from public.document_jobs where id=$1`, [id]);
    const job = result.rows[0];
    if (job.status === 'succeeded') {
      const artifact = (await pool.query(`select * from public.generated_documents where job_id=$1`, [id])).rows[0];
      const signed = await storage.storage.from('generated').createSignedUrl(artifact.object_path, 300);
      if (signed.error) throw signed.error;
      const response = await fetch(signed.data.signedUrl);
      if (!response.ok) throw new Error(`Download canário HTTP ${response.status}.`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw new Error('SHA-256 do canário divergente.');
      if (format === 'docx') {
        if (bytes.readUInt32LE(0) !== 0x04034b50) throw new Error('DOCX canário sem assinatura ZIP.');
        if (/\{\{|snapshot\./i.test(zipText(bytes))) throw new Error('DOCX canário ainda contém etiquetas literais.');
      } else if (!bytes.subarray(0, 4).equals(Buffer.from('%PDF'))) throw new Error('PDF canário sem assinatura %PDF.');
      if (job.fill_report?.fill && job.fill_report.fill.Success === false) throw new Error('Fill report canário incompleto.');
      return artifact;
    }
    if (['dead_letter', 'cancelled'].includes(job.status)) throw new Error(`${job.error_code}: ${job.error_message}`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Timeout do job canário ${id}.`);
}

try {
  baseSnapshot = await loadBaseSnapshot();
  for (const [templateId, name] of [[process.env.CANARY_NATIVE_TEMPLATE_ID, 'Canário nativo'], [process.env.CANARY_OWN_TEMPLATE_ID, 'Canário próprio']]) {
    await enqueueAndWait(templateId, name, 'docx');
    await enqueueAndWait(templateId, name, 'pdf');
  }
  const stale = await pool.query(`select id from public.document_jobs where idempotency_key like 'canary:%' order by created_at desc offset 40`);
  if (stale.rowCount) {
    const ids = stale.rows.map((row) => row.id);
    const artifacts = await pool.query(`select object_path from public.generated_documents where job_id=any($1::uuid[])`, [ids]);
    if (artifacts.rowCount) await storage.storage.from('generated').remove(artifacts.rows.map((row) => row.object_path));
    await pool.query(`delete from public.generated_documents where job_id=any($1::uuid[])`, [ids]);
    await pool.query(`delete from public.document_jobs where id=any($1::uuid[])`, [ids]);
  }
  console.log(JSON.stringify({ status: 'ok', runId, templates: 2, formats: ['docx', 'pdf'] }));
} finally {
  await pool.end();
}

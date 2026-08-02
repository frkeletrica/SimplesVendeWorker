import Fastify from 'fastify';
import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';
import { loadConfig } from './config.js';
import { WorkerDatabase } from './database.js';
import { DocumentProcessor } from './processor.js';
import { classifyDocumentFailure } from './failure-classification.js';
import { captureException, initSentry, registerSentryErrorHandler } from './sentry.js';

const config = loadConfig();
initSentry(config.SENTRY_DSN, config.NODE_ENV);
const database = new WorkerDatabase(config);
const app = Fastify({ logger: true });
const processor = new DocumentProcessor(config, database, app.log);
registerSentryErrorHandler(app);
const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'simplesvende_document_' });
const completed = new Counter({ name: 'simplesvende_document_jobs_completed_total', help: 'Jobs concluídos', registers: [registry] });
const failed = new Counter({ name: 'simplesvende_document_jobs_failed_total', help: 'Tentativas com falha', registers: [registry] });
const active = new Gauge({ name: 'simplesvende_document_jobs_active', help: 'Jobs ativos', registers: [registry] });
const queueDepth = new Gauge({ name: 'simplesvende_document_queue_depth', help: 'Profundidade da fila documental', registers: [registry] });
const oldestJobAge = new Gauge({ name: 'simplesvende_document_oldest_job_age_seconds', help: 'Idade do job pendente mais antigo', registers: [registry] });
const deadLetters = new Gauge({ name: 'simplesvende_document_dead_letters', help: 'Jobs em dead letter', registers: [registry] });
const lastSuccess = new Gauge({ name: 'simplesvende_document_last_success_timestamp_seconds', help: 'Timestamp do último sucesso', registers: [registry] });
const dependencyHealth = new Gauge({ name: 'simplesvende_document_dependencies_ready', help: 'Dependências prontas (1/0)', registers: [registry] });

let stopping = false;
let ready = false;

app.get('/health', async () => ({ status: 'ok' }));
app.get('/ready', async (_request, reply) => {
  try {
    if (!ready) return reply.code(503).send({ status: 'starting' });
    await Promise.all([database.healthy(), processor.healthy()]);
    dependencyHealth.set(1);
    return { status: 'ready' };
  } catch (error) {
    dependencyHealth.set(0);
    return reply.code(503).send({ status: 'unavailable', reason: error instanceof Error ? error.message : 'dependency check failed' });
  }
});
app.get('/metrics', async (_request, reply) => {
  const metrics = await database.operationalMetrics();
  queueDepth.set(metrics.queueDepth);
  oldestJobAge.set(metrics.oldestJobAgeSeconds);
  deadLetters.set(metrics.deadLetters);
  lastSuccess.set(metrics.lastSuccessEpoch);
  reply.type(registry.contentType);
  return registry.metrics();
});

async function work() {
  ready = true;
  while (!stopping) {
    try {
      const message = await database.readMessage();
      const jobId = message?.message?.job_id;
      if (!message || !jobId) {
        await new Promise((resolve) => setTimeout(resolve, config.POLL_INTERVAL_MS));
        continue;
      }
      const job = await database.claim(jobId);
      if (!job) {
        await database.archive(message.msg_id);
        continue;
      }
      active.inc();
      const heartbeat = setInterval(
        () => void database.heartbeat(job.id).catch((error) => app.log.error({ err: error, jobId: job.id }, 'heartbeat failed')),
        Math.max(10_000, Math.floor(config.LEASE_SECONDS * 1_000 / 3)),
      );
      try {
        await processor.process(job);
        await database.archive(message.msg_id);
        completed.inc();
      } catch (error) {
        const messageText = error instanceof Error ? error.message : 'Falha desconhecida.';
        const classification = classifyDocumentFailure(error);
        const deadLetter = await database.fail(job, classification.code, messageText, {
          retryable: classification.retryable,
          fillReport: classification.fillReport,
        });
        if (deadLetter) await database.archive(message.msg_id);
        failed.inc();
        app.log.error({ err: error, jobId: job.id }, 'document job failed');
        captureException(error, { extra: { jobId: job.id } });
      } finally {
        clearInterval(heartbeat);
        active.dec();
      }
    } catch (error) {
      ready = false;
      app.log.error({ err: error }, 'worker loop failed');
      captureException(error);
      await new Promise((resolve) => setTimeout(resolve, config.POLL_INTERVAL_MS));
      ready = true;
    }
  }
}

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  ready = false;
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await database.close();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: config.PORT, host: '0.0.0.0' });
void work();

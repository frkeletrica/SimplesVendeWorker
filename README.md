# SimplesVendeWorker

> Extraído de `SimplesVendeCodex/worker` em 2026-08-02 para ter deploy, CI e
> runner próprios, isolados do frontend — ver `DEPLOY.md` para o runbook de
> deploy/rollback e o histórico da extração.

Consome a fila durável `document_jobs` do Supabase Queues/PGMQ, bloqueia cada
job com lease, verifica o modelo com ClamAV, envia o `.docx` e os dados para a
[DocumentEngine API](https://json2wordpdf.frkserver.online) via
`generate-sync` e grava o artefato retornado no bucket privado `generated`.
Quando um job de PDF tem um `.docx` irmão (mesma entidade, versão, revisão e
revisão de modelo) já gerado, o worker reaproveita esse artefato e chama
`convert-to-pdf` em vez de preencher o modelo novamente — garante que o DOCX e
o PDF publicados sejam idênticos e evita re-renderizar o Docxtemplater. Cada
chamada à DocumentEngine tem um timeout (`DOCUMENT_ENGINE_TIMEOUT_MS`, padrão
60000ms); se a API externa travar, o job falha em vez de prender o worker
indefinidamente, e a mensagem volta para a fila após o visibility timeout.

Campos do snapshot são achatados e tipados conforme o contrato da DocumentEngine
(`document-engine-data.ts`): HTML (`*Html`) vira `richText`, arrays viram
`collection`, texto livre com quebra de linha (`\n`, ex.: descrição digitada em
textarea) vira `multilineText` — só texto sem quebra de linha permanece `text`.
Um `200`/`202` da DocumentEngine **não garante preenchimento completo**: campo
ausente/desconhecido ou HTML fora do subconjunto aceito por `richText` não falha
a requisição, só aparece no header `X-Fill-Report` (a tag some, mas o documento
sai com o nome da tag no lugar do valor). O worker decodifica esse header a cada
`generate-sync` e registra um `warn` estruturado (com `jobId`/`entityId`) quando
há campo ausente, desconhecido ou erro de preenchimento — o job ainda é marcado
`succeeded`, então esse log é o único sinal de que o documento pode ter saído
incompleto.

O processo usa três credenciais exclusivas da VPS: `DATABASE_URL` para
transações e consumo da fila, `SUPABASE_SERVICE_ROLE_KEY` para Storage e
`DOCUMENT_ENGINE_API_KEY` para a API de geração de documentos. Nunca exponha
essas variáveis no frontend ou no Vercel.

Em dev local, `src/config.ts` carrega automaticamente o `.env` da raiz deste
repositório (`process.loadEnvFile`):

```sh
cp .env.example .env   # se ainda não existir; preencha com valores reais
npm run dev
```

Em produção, execute o `Dockerfile` atrás da rede privada, com um `.env`
próprio na VPS (`cp .env.example .env`, preenchido com as credenciais reais)
via `docker run --env-file .env` — esse arquivo não é lido em dev local, só
dentro do container. Exponha somente `/health`, `/ready` e `/metrics` para a
infraestrutura de observabilidade. Atualize regularmente as assinaturas do
ClamAV (por `freshclam` no host ou volume de definições gerenciado) antes de
iniciar os workers.

As conexões PostgreSQL (worker, `preflight`, `reconcile` e o canário) têm
timeouts explícitos (`DB_CONNECTION_TIMEOUT_MS`/`DB_QUERY_TIMEOUT_MS`/
`DB_STATEMENT_TIMEOUT_MS`, ver `.env.example`) — sem isso, uma conexão que
trava no handshake (ex.: circuit breaker do pooler do Supabase) prende o
processo indefinidamente em vez de falhar rápido. O deploy também tem
`timeout-minutes: 20` no workflow, para nunca mais ficar preso por horas
como o incidente de 2026-08-01 que motivou esta extração.

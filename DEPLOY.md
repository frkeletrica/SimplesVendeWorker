# Deploy do worker na VPS

Extraído de `SimplesVendeCodex/worker` em 2026-08-02. Motivo: o job de deploy
antigo (`deploy-worker-production` em `SimplesVendeCodex/.github/workflows/ci.yml`)
ficou preso ~76min sem nenhum `timeout-minutes` e sem timeout de conexão
PostgreSQL, bloqueando a fila de deploy via `concurrency.group` para qualquer
outra alteração no repo do frontend. Este repositório isola o worker com CI,
deploy e runner próprios, e adiciona os limites de tempo que faltavam.

## Preparação (migração do runner existente)

1. Confirme se o runner atual (`github-runner-simplesvende`, label
   `simplesvende-worker-production`) está registrado por repositório ou por
   organização — isso decide se precisa ser removido do `SimplesVendeCodex` e
   re-registrado aqui, ou se já serve os dois.
2. Novo clone em `/opt/simplesvende-worker` (mantenha `/opt/simplesvende`
   intocado até a validação abaixo terminar).
3. `worker/.env` antigo vira `.env` na raiz do novo clone, mesmo conteúdo,
   permissão 600, dono `root`.
4. Backup do script atual antes de sobrescrever:
   `cp /usr/local/sbin/deploy-simplesvende-worker{,.bak-$(date +%Y%m%d)}`,
   depois publicar a versão deste repo (`deploy/deploy-simplesvende-worker`)
   no mesmo caminho.
5. Registre a imagem/container atualmente em produção antes de qualquer
   mudança, para rollback rápido:
   `docker inspect --format '{{.Config.Image}}' simplesvende-document-worker`.
6. `sudoers.d` já autoriza esse caminho de script — não muda.

## Primeiro deploy (manual, valida a extração)

Disparar `Deploy production (manual)` (`workflow_dispatch`, informar o SHA de
`origin/main`) e confirmar, nesta ordem: build da imagem, `preflight`
(conexão Postgres + DocumentEngine), `reconcile` (dry-run e `--apply`), troca
do container, `/ready` verde, canário completo (2 modelos × 2 formatos).

## Rollback

- Qualquer etapa falha (inclusive por timeout) antes da troca do container:
  nada em produção muda, `/opt/simplesvende` e o `deploy-worker-production`
  antigo continuam ativos.
- Falha depois da troca do container: o `trap rollback ERR` do script já
  restaura a imagem anterior automaticamente.
- Não remover `worker/**`, `deploy-worker-production` nem
  `document-canary.yml` do `SimplesVendeCodex` até este pipeline ter
  completado um canário de verdade com sucesso.

## Limites de tempo (o que este repo adiciona sobre o original)

- `timeout-minutes: 20` no job de deploy, `15` no canário e na CI.
- `connectionTimeoutMillis`/`query_timeout`/`statement_timeout` em toda
  conexão PostgreSQL (worker, `preflight`, `reconcile`, canário) —
  ver `DB_CONNECTION_TIMEOUT_MS`/`DB_QUERY_TIMEOUT_MS`/`DB_STATEMENT_TIMEOUT_MS`
  em `.env.example`.
- `timeout 180s` (coreutils) envolvendo cada `docker run` que toca o banco no
  script de deploy, como segunda camada de defesa.

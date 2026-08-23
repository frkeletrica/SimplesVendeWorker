import { describe, expect, it, vi } from 'vitest';
import type { WorkerDatabase } from './database.js';
import { deadLetterJobs, findInvalidJobs } from './reconcile.js';

function makeDatabase(rows: unknown[] = []): { database: WorkerDatabase; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn().mockResolvedValue({ rows });
  const database = { pool: { query } } as unknown as WorkerDatabase;
  return { database, query };
}

describe('findInvalidJobs', () => {
  it('busca jobs ativos cujo modelo está ausente, inativo, não aprovado ou com sha divergente', async () => {
    const invalid = [{ id: 'job-1', reason: 'TEMPLATE_INACTIVE' }];
    const { database, query } = makeDatabase(invalid);

    const rows = await findInvalidJobs(database);

    expect(query).toHaveBeenCalledWith(expect.stringContaining("j.status in ('queued','failed','claimed','processing')"));
    expect(rows).toEqual(invalid);
  });

  it('retorna array vazio quando não há jobs inválidos', async () => {
    const { database } = makeDatabase([]);
    expect(await findInvalidJobs(database)).toEqual([]);
  });
});

describe('deadLetterJobs', () => {
  it('marca os ids informados como dead_letter com o motivo padrão', async () => {
    const { database, query } = makeDatabase();

    await deadLetterJobs(database, ['job-1', 'job-2']);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("status='dead_letter'"),
      [['job-1', 'job-2']],
    );
  });

  it('não executa update quando a lista de ids está vazia (evita where id = any($1) com array vazio desnecessário)', async () => {
    const { database, query } = makeDatabase();

    await deadLetterJobs(database, []);

    expect(query).not.toHaveBeenCalled();
  });
});

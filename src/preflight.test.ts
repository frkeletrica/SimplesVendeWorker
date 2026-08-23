import { describe, expect, it, vi } from 'vitest';
import type { WorkerDatabase } from './database.js';
import type { DocumentProcessor } from './processor.js';
import { runPreflight } from './preflight.js';

function makeDatabase(overrides: Partial<WorkerDatabase> = {}): WorkerDatabase {
  return { healthy: vi.fn().mockResolvedValue(undefined), ...overrides } as unknown as WorkerDatabase;
}

function makeProcessor(overrides: Partial<DocumentProcessor> = {}): DocumentProcessor {
  return { healthy: vi.fn().mockResolvedValue(undefined), ...overrides } as unknown as DocumentProcessor;
}

describe('runPreflight', () => {
  it('verifica a saúde do banco e do processor, nessa ordem', async () => {
    const calls: string[] = [];
    const database = makeDatabase({ healthy: vi.fn().mockImplementation(async () => { calls.push('database'); }) });
    const processor = makeProcessor({ healthy: vi.fn().mockImplementation(async () => { calls.push('processor'); }) });

    await runPreflight(database, processor);

    expect(calls).toEqual(['database', 'processor']);
  });

  it('propaga erro quando o banco está indisponível (ex.: circuit breaker do pooler)', async () => {
    const database = makeDatabase({ healthy: vi.fn().mockRejectedValue(new Error('connection timeout')) });
    const processor = makeProcessor();

    await expect(runPreflight(database, processor)).rejects.toThrow('connection timeout');
    expect(processor.healthy).not.toHaveBeenCalled();
  });

  it('propaga erro quando a DocumentEngine está indisponível', async () => {
    const database = makeDatabase();
    const processor = makeProcessor({ healthy: vi.fn().mockRejectedValue(new Error('DocumentEngine indisponível')) });

    await expect(runPreflight(database, processor)).rejects.toThrow('DocumentEngine indisponível');
  });
});

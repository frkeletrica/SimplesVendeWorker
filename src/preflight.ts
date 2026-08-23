import { loadConfig } from './config.js';
import { WorkerDatabase } from './database.js';
import { DocumentProcessor } from './processor.js';

export async function runPreflight(database: WorkerDatabase, processor: DocumentProcessor) {
  await database.healthy();
  await processor.healthy();
}

async function main() {
  const config = loadConfig();
  const database = new WorkerDatabase(config);
  try {
    const processor = new DocumentProcessor(config, database);
    await runPreflight(database, processor);
    console.log(JSON.stringify({ status: 'ready', workerId: config.WORKER_ID }));
  } finally {
    await database.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}

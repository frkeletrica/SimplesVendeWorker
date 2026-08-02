import { loadConfig } from './config.js';
import { WorkerDatabase } from './database.js';
import { DocumentProcessor } from './processor.js';

const config = loadConfig();
const database = new WorkerDatabase(config);

try {
  await database.healthy();
  const processor = new DocumentProcessor(config, database);
  await processor.healthy();
  console.log(JSON.stringify({ status: 'ready', workerId: config.WORKER_ID }));
} finally {
  await database.close();
}

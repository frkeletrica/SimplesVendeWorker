import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function scanFile(command: string, path: string) {
  await execFileAsync(command, ['--no-summary', path], { timeout: 120_000 });
}

export async function checkScanner(command: string) {
  await execFileAsync(command, ['--version'], { timeout: 10_000 });
}

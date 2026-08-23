import { describe, expect, it, vi } from 'vitest';

const execFile = vi.fn();
vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => execFile(...args) }));

const { scanFile, checkScanner } = await import('./av-scan.js');

function mockExecFileSuccess() {
  execFile.mockImplementation((_cmd, _args, _opts, callback) => callback(null, { stdout: '', stderr: '' }));
}

function mockExecFileFailure(error: Error) {
  execFile.mockImplementation((_cmd, _args, _opts, callback) => callback(error));
}

describe('scanFile', () => {
  it('chama o binário do scanner com --no-summary e o caminho do arquivo', async () => {
    mockExecFileSuccess();
    await scanFile('clamscan', '/tmp/modelo.docx');
    expect(execFile).toHaveBeenCalledWith(
      'clamscan',
      ['--no-summary', '/tmp/modelo.docx'],
      expect.objectContaining({ timeout: 120_000 }),
      expect.any(Function),
    );
  });

  it('propaga erro quando o scanner detecta vírus ou falha', async () => {
    mockExecFileFailure(new Error('Modelo.docx: Eicar-Test-Signature FOUND'));
    await expect(scanFile('clamscan', '/tmp/infectado.docx')).rejects.toThrow('Eicar-Test-Signature FOUND');
  });
});

describe('checkScanner', () => {
  it('chama o binário do scanner com --version', async () => {
    mockExecFileSuccess();
    await checkScanner('clamscan');
    expect(execFile).toHaveBeenCalledWith(
      'clamscan',
      ['--version'],
      expect.objectContaining({ timeout: 10_000 }),
      expect.any(Function),
    );
  });

  it('propaga erro quando o binário não existe', async () => {
    mockExecFileFailure(new Error('command not found: clamscan'));
    await expect(checkScanner('clamscan')).rejects.toThrow('command not found');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { DocumentEngineClient, DocumentEngineError } from './document-engine-client.js';

describe('DocumentEngineClient.generate', () => {
  it('envia template+data como multipart e devolve o documento com o X-Fill-Report decodificado', async () => {
    const docxBytes = Buffer.from('PK...docx');
    const fillReport = { status: 'completed', fill: { FilledFields: ['cliente_nome'], MissingFields: [], UnknownFields: [], Errors: [], Success: true } };
    const headers = new Map([['X-Fill-Report', JSON.stringify(fillReport)]]);
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: (name: string) => headers.get(name) ?? null },
      arrayBuffer: async () => docxBytes.buffer.slice(docxBytes.byteOffset, docxBytes.byteOffset + docxBytes.byteLength),
    });
    const client = new DocumentEngineClient('https://json2wordpdf.frkserver.online', 'chave', fetcher as unknown as typeof fetch);

    const result = await client.generate(Buffer.from('template'), { cliente_nome: { type: 'text', Value: 'X' } }, 'docx');

    expect(result.document).toEqual(docxBytes);
    expect(result.fillReport).toEqual(fillReport);
    expect(fetcher).toHaveBeenCalledWith(
      'https://json2wordpdf.frkserver.online/api/v1/documents/generate-sync?formats=docx',
      expect.objectContaining({ method: 'POST', headers: { 'X-Api-Key': 'chave' } }),
    );
  });

  it('não quebra quando a resposta tem sucesso mas sem header X-Fill-Report', async () => {
    const docxBytes = Buffer.from('PK...docx');
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: async () => docxBytes.buffer.slice(docxBytes.byteOffset, docxBytes.byteOffset + docxBytes.byteLength),
    });
    const client = new DocumentEngineClient('https://json2wordpdf.frkserver.online', 'chave', fetcher as unknown as typeof fetch);

    const result = await client.generate(Buffer.from('template'), {}, 'pdf');

    expect(result.document).toEqual(docxBytes);
    expect(result.fillReport).toBeUndefined();
  });
});

describe('DocumentEngineClient.convertToPdf', () => {
  it('envia o docx como multipart e retorna o PDF binário', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4');
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
    });
    const client = new DocumentEngineClient('https://json2wordpdf.frkserver.online', 'chave', fetcher as unknown as typeof fetch);

    const result = await client.convertToPdf(Buffer.from('docx'));

    expect(result).toEqual(pdfBytes);
    expect(fetcher).toHaveBeenCalledWith(
      'https://json2wordpdf.frkserver.online/api/v1/documents/convert-to-pdf',
      expect.objectContaining({ method: 'POST', headers: { 'X-Api-Key': 'chave' } }),
    );
  });

  it('lança DocumentEngineError com o problem+json quando a conversão falha', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ code: 'PDF_CONVERTER_UNAVAILABLE', detail: 'Gotenberg indisponível.', traceId: 'abc' }),
    });
    const client = new DocumentEngineClient('https://json2wordpdf.frkserver.online', 'chave', fetcher as unknown as typeof fetch);

    await expect(client.convertToPdf(Buffer.from('docx'))).rejects.toMatchObject({
      name: 'DocumentEngineError',
      code: 'PDF_CONVERTER_UNAVAILABLE',
      traceId: 'abc',
    } satisfies Partial<DocumentEngineError>);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('tenta novamente em erro 5xx (retryable) até o limite e então lança', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ code: 'DOCUMENT_ENGINE_UNAVAILABLE', detail: 'Indisponível.' }),
    });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const client = new DocumentEngineClient(
      'https://json2wordpdf.frkserver.online',
      'chave',
      fetcher as unknown as typeof fetch,
      60_000,
      2,
      500,
      sleep,
    );

    await expect(client.convertToPdf(Buffer.from('docx'))).rejects.toMatchObject({
      code: 'DOCUMENT_ENGINE_UNAVAILABLE',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 500);
    expect(sleep).toHaveBeenNthCalledWith(2, 1000);
  });

  it('não tenta novamente em erro 4xx não retentável', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ code: 'INVALID_TEMPLATE', detail: 'Template inválido.' }),
    });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const client = new DocumentEngineClient(
      'https://json2wordpdf.frkserver.online',
      'chave',
      fetcher as unknown as typeof fetch,
      60_000,
      2,
      500,
      sleep,
    );

    await expect(client.convertToPdf(Buffer.from('docx'))).rejects.toMatchObject({ code: 'INVALID_TEMPLATE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('se recupera após falha transitória de rede seguida de sucesso', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4');
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const client = new DocumentEngineClient(
      'https://json2wordpdf.frkserver.online',
      'chave',
      fetcher as unknown as typeof fetch,
      60_000,
      2,
      500,
      sleep,
    );

    const result = await client.convertToPdf(Buffer.from('docx'));

    expect(result).toEqual(pdfBytes);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe('DocumentEngineClient.healthy', () => {
  it('permite health URL dedicada para evitar dependência circular de readiness', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const client = new DocumentEngineClient(
      'http://api:8080',
      'chave',
      fetcher as unknown as typeof fetch,
      60_000,
      2,
      500,
      undefined,
      'http://api:8080/health',
    );

    await client.healthy();

    expect(fetcher).toHaveBeenCalledWith('http://api:8080/health', expect.objectContaining({
      headers: { 'X-Api-Key': 'chave' },
    }));
  });
});

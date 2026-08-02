type Problem = { code?: string; detail?: string; traceId?: string };

export type FillReport = {
  status?: string;
  fill?: {
    FilledFields?: string[];
    MissingFields?: string[];
    UnknownFields?: string[];
    Errors?: { Code?: string; Detail?: string; Field?: string }[];
    Success?: boolean;
  };
};

export type GenerateResult = { document: Buffer; fillReport?: FillReport };

const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

function parseFillReport(response: Response): FillReport | undefined {
  const header = response.headers.get('X-Fill-Report');
  if (!header) return undefined;
  try {
    return JSON.parse(header) as FillReport;
  } catch {
    return undefined;
  }
}

export class DocumentEngineError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly traceId?: string,
    readonly retryable: boolean = false,
  ) {
    super(message);
    this.name = 'DocumentEngineError';
  }
}

export class DocumentEngineClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs: number = 60_000,
    private readonly maxRetries: number = 2,
    private readonly retryBaseDelayMs: number = 500,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly healthUrl?: string,
  ) {}

  async healthy() {
    const response = await this.fetcher(this.healthUrl ?? `${this.baseUrl}/health/ready`, {
      headers: { 'X-Api-Key': this.apiKey },
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)),
    });
    if (!response.ok) throw new Error(`DocumentEngine indisponível (HTTP ${response.status}).`);
  }

  async generate(template: Buffer, data: Record<string, unknown>, format: 'docx' | 'pdf'): Promise<GenerateResult> {
    return this.withRetry(async () => {
      const form = new FormData();
      form.append('template', new Blob([new Uint8Array(template)]), 'template.docx');
      form.append('data', JSON.stringify(data));
      const response = await this.fetcher(`${this.baseUrl}/api/v1/documents/generate-sync?formats=${format}`, {
        method: 'POST',
        headers: { 'X-Api-Key': this.apiKey },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const document = await this.readBufferOrThrow(response);
      return { document, fillReport: parseFillReport(response) };
    });
  }

  async convertToPdf(docx: Buffer): Promise<Buffer> {
    return this.withRetry(async () => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(docx)]), 'documento.docx');
      const response = await this.fetcher(`${this.baseUrl}/api/v1/documents/convert-to-pdf`, {
        method: 'POST',
        headers: { 'X-Api-Key': this.apiKey },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return this.readBufferOrThrow(response);
    });
  }

  private async readBufferOrThrow(response: Response): Promise<Buffer> {
    if (!response.ok) {
      const problem = (await response.json().catch(() => undefined)) as Problem | undefined;
      throw new DocumentEngineError(
        problem?.detail ?? `DocumentEngine respondeu HTTP ${response.status}.`,
        problem?.code ?? 'DOCUMENT_ENGINE_ERROR',
        problem?.traceId,
        RETRYABLE_STATUS_CODES.has(response.status),
      );
    }
    return Buffer.from(await response.arrayBuffer());
  }

  // Chamadas de rede podem falhar por motivos transitórios (timeout, conexão
  // recusada, 5xx). Erros de validação (4xx não listados) não são retentados
  // pois repetir a mesma requisição só reproduziria a mesma falha.
  private async withRetry<T>(attempt: () => Promise<T>): Promise<T> {
    for (let attemptNumber = 0; ; attemptNumber += 1) {
      try {
        return await attempt();
      } catch (error) {
        const retryable = error instanceof DocumentEngineError ? error.retryable : true;
        if (!retryable || attemptNumber >= this.maxRetries) throw error;
        await this.sleep(this.retryBaseDelayMs * 2 ** attemptNumber);
      }
    }
  }
}

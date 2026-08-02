import { describe, expect, it } from 'vitest';
import { DocumentEngineError } from './document-engine-client.js';
import { DeterministicDocumentError } from './processor.js';
import { classifyDocumentFailure } from './failure-classification.js';

describe('classificação de falhas documentais', () => {
  it('envia preenchimento incompleto para dead letter imediato', () => {
    expect(classifyDocumentFailure(new DeterministicDocumentError('DOCUMENT_FILL_INCOMPLETE', 'incompleto'))).toMatchObject({ retryable: false, code: 'DOCUMENT_FILL_INCOMPLETE' });
  });

  it('mantém timeout/5xx da DocumentEngine retentável', () => {
    expect(classifyDocumentFailure(new DocumentEngineError('timeout', 'DOCUMENT_ENGINE_TIMEOUT', undefined, true))).toMatchObject({ retryable: true });
  });

  it('não retenta payload inválido da DocumentEngine', () => {
    expect(classifyDocumentFailure(new DocumentEngineError('payload', 'INVALID_DOCUMENT_PAYLOAD', undefined, false))).toMatchObject({ retryable: false });
  });
});

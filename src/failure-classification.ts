import { DocumentEngineError } from './document-engine-client.js';
import { DeterministicDocumentError } from './processor.js';

export function classifyDocumentFailure(error: unknown) {
  if (error instanceof DeterministicDocumentError) {
    return { code: error.code, retryable: false, fillReport: error.fillReport };
  }
  if (error instanceof DocumentEngineError) {
    return { code: error.code, retryable: error.retryable, fillReport: undefined };
  }
  return { code: 'DOCUMENT_PROCESSING_FAILED', retryable: true, fillReport: undefined };
}

// Nomes de propriedade em minúsculas, conforme o contrato oficial da
// DocumentEngine (CONTRATO_JSON.md seção 2) — a API aceita maiúsculas ou
// minúsculas indiferentemente desde a correção de 2026-07-29, mas a forma
// documentada/canônica hoje é minúscula; usamos ela diretamente em vez de
// depender da tolerância de case.
type FieldValue =
  | { type: 'text'; value: string }
  | { type: 'multilineText'; value: string; lineBreakMode: 'line' }
  | { type: 'richText'; html: string }
  | { type: 'collection'; items: Record<string, unknown>[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function flatten(value: unknown, prefix: string, output: Record<string, unknown>) {
  if (Array.isArray(value)) {
    output[prefix] = value;
  } else if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, output);
    }
  } else if (prefix) {
    output[prefix] = value ?? '';
  }
  return output;
}

// Mesma convenção de formatação usada na SPA (ProposalDetailPage.tsx): moeda em
// pt-BR/BRL e data curta pt-BR. A DocumentEngine não formata valores no
// servidor — envia-se o texto já pronto para os modelos que esperam
// "R$ 1.000,00"/"dd/mm/aaaa" em vez do centavo bruto ou do instant ISO.
const MONEY_FORMATTER = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const DATE_FORMATTER = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short' });

function addComputedFields(flat: Record<string, unknown>) {
  for (const [key, value] of Object.entries(flat)) {
    if (typeof value !== 'number') continue;
    if (key === 'valorCentavos' || key.endsWith('.valorCentavos')) {
      const prefix = key.slice(0, key.length - 'valorCentavos'.length);
      flat[`${prefix}precoFormatado`] = MONEY_FORMATTER.format(value / 100);
    }
  }
  const capturadoEm = flat['snapshot.capturadoEm'];
  if (typeof capturadoEm === 'string') {
    const parsed = new Date(capturadoEm);
    if (!Number.isNaN(parsed.getTime())) {
      flat['snapshot.dataFormatada'] = DATE_FORMATTER.format(parsed);
    }
  }
}

function toFieldValue(key: string, value: unknown): FieldValue {
  if (Array.isArray(value)) {
    return { type: 'collection', items: value.filter(isPlainObject) };
  }
  if (key.toLowerCase().endsWith('html')) {
    return { type: 'richText', html: String(value ?? '') };
  }
  const text = String(value ?? '');
  // "text" não interpreta quebra de linha (contrato DocumentEngine); campos
  // livres de textarea (ex.: descrição) usam \n real e precisam de multilineText
  // para não perder a formatação no documento gerado.
  if (text.includes('\n')) {
    return { type: 'multilineText', value: text, lineBreakMode: 'line' };
  }
  return { type: 'text', value: text };
}

/**
 * Converte o snapshot interno (versaoContrato "1.0") no contrato de campos
 * esperado pela DocumentEngine API: tags achatadas por ponto, cada uma
 * tipada como text/richText/collection.
 */
export function buildDocumentEngineData(snapshot: Record<string, unknown>): Record<string, FieldValue> {
  const flat = flatten(snapshot, '', {});
  addComputedFields(flat);
  const data: Record<string, FieldValue> = {};
  for (const [key, value] of Object.entries(flat)) {
    data[key] = toFieldValue(key, value);
  }
  return data;
}

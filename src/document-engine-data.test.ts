import { describe, expect, it } from 'vitest';
import { buildDocumentEngineData } from './document-engine-data.js';

describe('buildDocumentEngineData', () => {
  it('achata campos aninhados e tipa como text', () => {
    const data = buildDocumentEngineData({ snapshot: { proposta: { titulo: 'Proposta Solar' } } });
    expect(data['snapshot.proposta.titulo']).toEqual({ type: 'text', value: 'Proposta Solar' });
  });

  it('tipa campos terminados em Html como richText', () => {
    const data = buildDocumentEngineData({ snapshot: { proposta: { escopoHtml: '<p>Escopo</p>' } } });
    expect(data['snapshot.proposta.escopoHtml']).toEqual({ type: 'richText', html: '<p>Escopo</p>' });
  });

  it('tipa arrays como collection', () => {
    const data = buildDocumentEngineData({
      snapshot: { proposta: { precificacoes: [{ descricao: 'Item A', valor: 100 }] } },
    });
    expect(data['snapshot.proposta.precificacoes']).toEqual({
      type: 'collection',
      items: [{ descricao: 'Item A', valor: 100 }],
    });
  });

  it('tipa texto com quebra de linha como multilineText', () => {
    const data = buildDocumentEngineData({
      snapshot: { proposta: { descricao: 'Primeira linha.\nSegunda linha.' } },
    });
    expect(data['snapshot.proposta.descricao']).toEqual({
      type: 'multilineText',
      value: 'Primeira linha.\nSegunda linha.',
      lineBreakMode: 'line',
    });
  });

  it('não tipa como multilineText um campo Html com quebra de linha (continua richText)', () => {
    const data = buildDocumentEngineData({
      snapshot: { proposta: { escopoHtml: '<p>Linha 1</p>\n<p>Linha 2</p>' } },
    });
    expect(data['snapshot.proposta.escopoHtml']).toEqual({
      type: 'richText',
      html: '<p>Linha 1</p>\n<p>Linha 2</p>',
    });
  });

  const money = (reais: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(reais);

  it('computa precoFormatado em BRL a partir de valorCentavos (a DocumentEngine não formata moeda)', () => {
    const data = buildDocumentEngineData({
      snapshot: { proposta: { valorCentavos: 12500000 } },
    });
    expect(data['snapshot.proposta.precoFormatado']).toEqual({
      type: 'text',
      value: money(125000),
    });
    expect(data['snapshot.proposta.valorCentavos']).toEqual({ type: 'text', value: '12500000' });
  });

  it('computa precoFormatado também para contrato.valorCentavos', () => {
    const data = buildDocumentEngineData({
      snapshot: { contrato: { valorCentavos: 5000 } },
    });
    expect(data['snapshot.contrato.precoFormatado']).toEqual({ type: 'text', value: money(50) });
  });

  it('computa dataFormatada em dd/mm/aaaa a partir de snapshot.capturadoEm (ISO)', () => {
    const data = buildDocumentEngineData({
      snapshot: { capturadoEm: '2026-07-26T15:30:00.000Z', proposta: { titulo: 'X' } },
    });
    expect(data['snapshot.dataFormatada']).toEqual({ type: 'text', value: '26/07/2026' });
  });

  it('não computa dataFormatada quando capturadoEm está ausente ou inválido', () => {
    const data = buildDocumentEngineData({ snapshot: { capturadoEm: 'nao-e-uma-data' } });
    expect(data['snapshot.dataFormatada']).toBeUndefined();
  });
});

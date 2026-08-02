import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDocumentEngineData } from './document-engine-data.js';

describe('catálogo versionado de etiquetas de proposta', () => {
  it('contém todas as chaves produzidas pelo snapshot documental completo', async () => {
    // Cópia vendorizada de SimplesVendeCodex/supabase/functions/_shared/
    // document-template-fields.v1.json — os dois repositórios têm que
    // conter o mesmo conteúdo; nada sincroniza isso automaticamente desde a
    // extração deste worker para um repositório próprio (2026-08-02).
    const catalog = new Set<string>(JSON.parse(await readFile(resolve(
      import.meta.dirname,
      'document-template-fields.v1.json',
    ), 'utf8')));
    const request = {
      versaoContrato: '1.0', tipoEntidade: 'Proposta', entidadeId: 'p', modeloId: 'm', modeloRevisao: 1,
      modeloNome: 'Modelo', formato: 'DOCX', versao: 1, revisao: 1,
      snapshot: {
        capturadoEm: '2026-08-01T12:00:00.000Z',
        proposta: {
          id: 'p', numero: 'PROP-1', titulo: 'Título', descricao: 'Descrição', escopoHtml: '<p>Escopo</p>', prazo: '10 dias',
          valorCentavos: 10000, moeda: 'BRL', condicoesPagamentoHtml: '<p>À vista</p>', status: 'Elaborada', dataStatus: '2026-08-01',
          origemPreco: 'Manual', precificacoes: [{ id: 'x' }], proveniencia: [{ campo: 'x' }], criadoEm: '2026-08-01', atualizadoEm: '2026-08-01',
        },
        cliente: { id: 'c', nome: 'Canário', empresa: 'Empresa', cnpj: '00', telefone: '00', email: 'a@b.test', endereco: 'Rua' },
        empresa: { id: 'e', razaoSocial: 'Empresa', nomeFantasia: 'Empresa', cnpj: '00', telefone: '00', logoDataUrl: 'data:image/png;base64,AA==', endereco: { cep: '0', estado: 'CE', cidade: 'Fortaleza', bairro: 'Centro', logradouro: 'Rua', numero: '1', complemento: 'A' } },
        categoria: { id: 'cat', nome: 'Serviço' },
        responsavel: { id: 'u', nome: 'Usuário', email: 'u@example.test', funcao: 'Administrador' },
      },
    };
    const generated = Object.keys(buildDocumentEngineData(request));
    expect(generated.filter((key) => !catalog.has(key))).toEqual([]);
  });
});

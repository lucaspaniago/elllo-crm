/**
 * Fork elllo (lote7, migration 9011): excluir e editar peças do acervo EM LOTE, com o Postgres de verdade.
 *
 * O dublê dos testes de unidade não roda SQL; aqui o gravar roda inteiro no banco efêmero do `test:db`. Prova:
 * 30 peças saem (e são editadas) numa ida só ao banco; repetir o gravar devolve `repetido: true`; uma peça com
 * reserva barra o lote todo; e a CORRIDA que o desenho existe para fechar: a reserva gravada enquanto o gravar do
 * excluir esperava a trava da peça não some no cascade (o gravar recusa e a reserva fica).
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  gravarPrevia,
  previaCadastroLote,
  previaEditar,
  previaEditarLote,
  previaExcluir,
  previaExcluirLote,
  type Armazem,
} from "@/lib/acervo/acervo";

const pool = new pg.Pool({
  host: "127.0.0.1",
  port: Number(process.env.TEST_DB_PORT),
  database: "postgres",
  user: "postgres",
  password: "postgres",
  max: 4,
});
const ORG = randomUUID();
const armazem: Armazem = { subir: async () => true, apagar: async () => undefined };

/** O pool, contando os envios ao banco (o que custa ~120 ms cada na loja). */
let envios = 0;
const contado = {
  query: (...a: Parameters<pg.Pool["query"]>) => (envios++, pool.query(...a)),
  connect: () => (envios++, pool.connect()),
} as unknown as pg.Pool;

const idDe = (r: unknown) => (r as { id_previa: string }).id_previa;
const um = async (q: string, p: unknown[] = []) => (await pool.query(q, p)).rows[0] as Record<string, unknown>;

async function criar(prefixo: string, n: number): Promise<string[]> {
  const codigos = Array.from({ length: n }, (_, i) => `${prefixo}-${i + 1}`);
  const pv = await previaCadastroLote(
    pool,
    armazem,
    ORG,
    { pecas: codigos.map((codigo) => ({ codigo, modelo: "Vestido Teste", cor: "Azul", tamanho: "38", uso: "locacao" as const, preco_locacao_centavos: 50_000 })) },
    new Map(),
    null,
  );
  expect(pv).toMatchObject({ ok: true });
  expect(await gravarPrevia(pool, ORG, idDe(pv))).toMatchObject({ ok: true, repetido: false });
  return codigos;
}

const contar = async (prefixo: string) =>
  um(
    `select (select count(*) from public.acervo_pecas where organization_id = $1 and codigo like $2)::int as pecas,
            (select count(*) from public.catalog_products where organization_id = $1 and codigo like $2)::int as catalogo`,
    [ORG, `${prefixo}-%`],
  );

beforeAll(async () => {
  await pool.query(`insert into public.organizations (id, slug, legal_name, display_name) values ($1, $2, 'Loja do lote7', 'Lote7')`, [
    ORG,
    `lote7-${ORG.slice(0, 8)}`,
  ]);
});
afterAll(() => pool.end());

describe("excluir em lote", () => {
  it("30 peças: a prévia guarda a lista; o gravar tira todas numa ida só; repetir devolve repetido", async () => {
    const codigos = await criar("EX30", 30);
    const pv = await previaExcluirLote(pool, ORG, codigos.map((c) => c.toLowerCase()), null);
    expect(pv).toMatchObject({ ok: true, vai_gravar: { quantidade: 30, codigos, excluidas: true } });
    expect(await contar("EX30")).toEqual({ pecas: 30, catalogo: 30 });

    envios = 0;
    const g = await gravarPrevia(contado, ORG, idDe(pv));
    expect(envios).toBe(1);
    expect(g).toMatchObject({ ok: true, acao: "excluir_lote", repetido: false, excluidas: 30 });
    expect((g as unknown as { pecas: Array<{ codigo: string }> }).pecas.map((p) => p.codigo)).toEqual(codigos);
    expect(await contar("EX30")).toEqual({ pecas: 0, catalogo: 0 });

    envios = 0;
    expect(await gravarPrevia(contado, ORG, idDe(pv))).toMatchObject({ ok: true, acao: "excluir_lote", repetido: true, excluidas: 30 });
    expect(envios).toBe(1);
  });

  it("uma peça com reserva (até cancelada) barra o lote: nada sai e a resposta diz qual", async () => {
    const codigos = await criar("EXR", 3);
    const alvo = await um(`select id from public.acervo_pecas where organization_id = $1 and codigo = $2`, [ORG, codigos[1]]);
    await pool.query(
      `insert into public.acervo_reservas (organization_id, peca_id, data_evento, retirada, devolucao, status, cancelada_em)
       values ($1, $2, '2027-03-10', '2027-03-09', '2027-03-11', 'cancelada', now())`,
      [ORG, alvo.id],
    );
    expect(await previaExcluirLote(pool, ORG, codigos, null)).toMatchObject({ ok: false, erro: "peca_com_historico", status: 409, extra: { codigos: [codigos[1]] } });
    expect(await previaExcluirLote(pool, ORG, [...codigos, "NAO-EXISTE"], null)).toMatchObject({ ok: false, erro: "peca_inexistente", extra: { codigos: ["NAO-EXISTE"] } });
    expect(await contar("EXR")).toEqual({ pecas: 3, catalogo: 3 });
  });

  it("CORRIDA: a reserva gravada enquanto o gravar esperava a trava fica, e nenhuma peça sai", async () => {
    const codigos = await criar("EXC", 2);
    const pv = await previaExcluirLote(pool, ORG, codigos, null);
    expect(pv).toMatchObject({ ok: true });
    const alvo = await um(`select id from public.acervo_pecas where organization_id = $1 and codigo = $2`, [ORG, codigos[0]]);
    // Como o `aplicarReserva`: trava a peça, grava a reserva e só então confirma.
    const outro = await pool.connect();
    try {
      await outro.query("begin");
      await outro.query(`select id from public.acervo_pecas where organization_id = $1 and id = $2 for update`, [ORG, alvo.id]);
      await outro.query(
        `insert into public.acervo_reservas (organization_id, peca_id, data_evento, retirada, devolucao) values ($1, $2, '2027-04-10', '2027-04-09', '2027-04-12')`,
        [ORG, alvo.id],
      );
      const gravar = gravarPrevia(pool, ORG, idDe(pv)); // fica esperando a trava da peça
      await new Promise((r) => setTimeout(r, 400));
      await outro.query("commit");
      expect(await gravar).toMatchObject({ ok: false, erro: "mudou_desde_a_previa", status: 409, extra: { codigos: [codigos[0]] } });
    } finally {
      outro.release();
    }
    expect(await contar("EXC")).toEqual({ pecas: 2, catalogo: 2 });
    expect(await um(`select count(*)::int as n from public.acervo_reservas where organization_id = $1 and peca_id = $2`, [ORG, alvo.id])).toEqual({ n: 1 });
  });

  it("uma peça (previa_excluir de antes): o gravar também é uma ida só e a resposta não muda", async () => {
    const [codigo] = await criar("EX1", 1);
    const pv = await previaExcluir(pool, ORG, codigo!, null);
    envios = 0;
    const g = await gravarPrevia(contado, ORG, idDe(pv));
    expect(envios).toBe(1);
    expect(g).toMatchObject({ ok: true, acao: "excluir", repetido: false, peca: { codigo, excluida: true } });
    expect(await contar("EX1")).toEqual({ pecas: 0, catalogo: 0 });
  });

  it("prévia que este processo não guardou (outro processo, ou antes de reiniciar): duas idas, mesmo resultado", async () => {
    const codigos = await criar("EXO", 2);
    const ids = await pool.query(`select id, codigo from public.acervo_pecas where organization_id = $1 and codigo = any($2) order by codigo`, [ORG, codigos]);
    const previa = await um(
      `insert into public.acervo_previas (organization_id, acao, dados) values ($1, 'excluir_lote', $2::jsonb) returning id`,
      [ORG, JSON.stringify({ pecas: ids.rows.map((r) => ({ peca_id: r.id, codigo: r.codigo })) })],
    );
    envios = 0;
    expect(await gravarPrevia(contado, ORG, String(previa.id))).toMatchObject({ ok: true, acao: "excluir_lote", excluidas: 2 });
    expect(envios).toBe(2);
    expect(await contar("EXO")).toEqual({ pecas: 0, catalogo: 0 });
  });
});

describe("editar em lote", () => {
  it("30 peças: preço e descrição novos numa ida só, com o espelho do catálogo; repetir devolve repetido", async () => {
    const codigos = await criar("ED30", 30);
    const pv = await previaEditarLote(pool, ORG, { pecas: codigos.map((codigo) => ({ codigo, preco_locacao_centavos: 60_000, descricao: "Bordado à mão" })) }, null);
    expect(pv).toMatchObject({ ok: true, vai_gravar: { quantidade: 30, sem_mudanca: [] } });
    envios = 0;
    const g = await gravarPrevia(contado, ORG, idDe(pv));
    expect(envios).toBe(1);
    expect(g).toMatchObject({ ok: true, acao: "editar_lote", repetido: false, editadas: 30 });
    expect(
      await um(
        `select count(*) filter (where ap.preco_locacao_cents = 60000 and ap.descricao = 'Bordado à mão')::int as pecas,
                count(*) filter (where cp.preco_cents = 60000 and cp.descricao like 'Bordado à mão%Locação: R$ 600,00')::int as catalogo
           from public.acervo_pecas ap join public.catalog_products cp on cp.id = ap.id
          where ap.organization_id = $1 and ap.codigo like 'ED30-%'`,
        [ORG],
      ),
    ).toEqual({ pecas: 30, catalogo: 30 });
    expect(await gravarPrevia(pool, ORG, idDe(pv))).toMatchObject({ ok: true, repetido: true, editadas: 30 });
  });

  it("uma peça: muda só o que veio; mudou desde a prévia = nada grava", async () => {
    const [codigo] = await criar("ED1", 1);
    const pv = await previaEditar(pool, ORG, { codigo: codigo!, cor: "Dourado", uso: "ambos", preco_venda_centavos: 249_000 }, null);
    expect(pv).toMatchObject({
      ok: true,
      vai_gravar: { codigo, muda: { cor: { de: "Azul", para: "Dourado" }, uso: { de: "locacao", para: "ambos" }, preco_venda_centavos: { de: null, para: 249_000 } } },
    });
    await pool.query(`update public.acervo_pecas set tamanho = '40' where organization_id = $1 and codigo = $2`, [ORG, codigo]);
    expect(await gravarPrevia(pool, ORG, idDe(pv))).toMatchObject({ ok: false, erro: "mudou_desde_a_previa" });
    expect(await um(`select cor, uso from public.acervo_pecas where organization_id = $1 and codigo = $2`, [ORG, codigo])).toEqual({ cor: "Azul", uso: "locacao" });

    const deNovo = await previaEditar(pool, ORG, { codigo: codigo!, cor: "Dourado", uso: "ambos", preco_venda_centavos: 249_000 }, null);
    expect(await gravarPrevia(pool, ORG, idDe(deNovo))).toMatchObject({ ok: true, acao: "editar", peca: { codigo, muda: ["cor", "uso", "preco_venda_centavos"] } });
    expect(
      await um(
        `select ap.cor, ap.uso, ap.preco_venda_cents::int as venda, cp.nome, cp.preco_cents::int as preco from public.acervo_pecas ap
           join public.catalog_products cp on cp.id = ap.id where ap.organization_id = $1 and ap.codigo = $2`,
        [ORG, codigo],
      ),
    ).toEqual({ cor: "Dourado", uso: "ambos", venda: 249_000, nome: "Vestido Teste · Dourado · tam. 40", preco: 50_000 });
  });
});

/**
 * Fork elllo (lote7, migration 9011): excluir e editar peças do acervo EM LOTE (`previa_excluir_lote`,
 * `previa_editar`, `previa_editar_lote`). Prova a regra das prévias (tudo ou nada, quais peças barram, o que muda) e
 * que o gravar é UM envio ao banco, para 1 ou 30 peças. O banco é um dublê em memória: ele entende as leituras das
 * prévias e imita o envio do gravar (`-- acervo lote7: gravar com trava`); o SQL desse envio roda de verdade em
 * `tests/invariants/acervo-lote7-com-postgres.test.ts`. Mais a CERCA da 9011.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { gravarPrevia, LOTE_MAXIMO, previaEditar, previaEditarLote, previaExcluirLote } from "@/lib/acervo/acervo";

const ORG = "a1b2c3d4-0000-4000-8000-000000000007";

type Peca = {
  id: string;
  codigo: string;
  modelo: string;
  cor: string;
  tamanho: string;
  uso: string;
  preco_venda_cents: string | null;
  preco_locacao_cents: string | null;
  descricao: string | null;
  observacoes: string | null;
  status: string;
  vezes_alugada: number;
  vendida_com_entrega_em: string | null;
  publicada: boolean;
  nome_no_catalogo: string;
  preco_cents: number;
};
let pecas: Peca[];
let reservas: Set<string>;
let previas: Map<string, { acao: string; dados: Record<string, unknown>; gravada_em: Date | null; resultado: unknown }>;
let n = 0;
const uuid = () => `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`;

const historico = (x: Peca) => x.status === "vendida" || x.vezes_alugada > 0 || x.vendida_com_entrega_em != null || reservas.has(x.id);
const linha = (x: Peca) => ({ ...x, n_fotos: 0 });
const ANTES: Array<[keyof Peca, string, (v: unknown) => unknown]> = [
  ["modelo", "modelo", String],
  ["cor", "cor", String],
  ["tamanho", "tamanho", String],
  ["uso", "uso", String],
  ["preco_venda_cents", "preco_venda_centavos", (v) => (v == null ? null : String(v))],
  ["preco_locacao_cents", "preco_locacao_centavos", (v) => (v == null ? null : String(v))],
  ["descricao", "descricao", (v) => v ?? null],
  ["observacoes", "observacoes", (v) => v ?? null],
];

/** O envio do gravar: as duas travas e o passo 3, imitado sobre o estado (a regra do SQL, não o SQL). */
function gravarComTrava(sql: string) {
  const id = /and id = '([0-9a-f-]{36})'::uuid for update;/.exec(sql)![1]!;
  const v = previas.get(id);
  const tres = (rows: unknown[]) => [{ rows: [] }, { rows: [] }, { rows }];
  if (!v) return tres([]);
  const base = { acao: v.acao, gravada_em: v.gravada_em, resultado: v.resultado, vencida: false, pronta: !v.gravada_em, sumidas: [] as string[], barradas: [] as string[], vendidas: [] as string[], novo: null as unknown, marcadas: "0" };
  if (v.gravada_em) return tres([base]);
  const excluir = sql.includes("delete from public.catalog_products");
  const lote = (v.acao === "excluir" ? [v.dados] : (v.dados.pecas as Array<Record<string, unknown>>)) as Array<Record<string, unknown>>;
  const estado = lote.map((l) => {
    const x = pecas.find((q) => q.id === l.peca_id);
    const mudou = !excluir && x != null && ANTES.some(([col, campo, f]) => f(x[col]) !== f((l.antes as Record<string, unknown>)[campo]));
    return { l, x, barrada: x != null && (excluir ? historico(x) : x.status === "vendida" || mudou), vendida: x?.status === "vendida" };
  });
  base.sumidas = estado.filter((e) => !e.x).map((e) => String(e.l.codigo));
  base.barradas = estado.filter((e) => e.x && e.barrada).map((e) => String(e.l.codigo));
  base.vendidas = estado.filter((e) => e.x && e.vendida).map((e) => String(e.l.codigo));
  if (base.sumidas.length || base.barradas.length) return tres([base]);
  let novo: Record<string, unknown>;
  if (excluir) {
    pecas = pecas.filter((q) => !lote.some((l) => l.peca_id === q.id));
    novo = v.acao === "excluir"
      ? { peca: { id: lote[0]!.peca_id, codigo: lote[0]!.codigo, excluida: true } }
      : { excluidas: lote.length, pecas: lote.map((l) => ({ id: l.peca_id, codigo: l.codigo })) };
  } else {
    for (const { l, x } of estado) {
      const d = l.depois as Record<string, unknown>;
      for (const [col, campo] of ANTES) (x as Record<string, unknown>)[col] = col.startsWith("preco_") ? (d[campo] == null ? null : String(d[campo])) : d[campo];
      x!.nome_no_catalogo = String(l.nome_no_catalogo);
      x!.preco_cents = Number(l.preco_cents);
    }
    novo = v.acao === "editar"
      ? { peca: { id: lote[0]!.peca_id, codigo: lote[0]!.codigo, muda: lote[0]!.muda } }
      : { editadas: lote.length, pecas: lote.map((l) => ({ id: l.peca_id, codigo: l.codigo, muda: l.muda })) };
  }
  v.gravada_em = new Date();
  v.resultado = novo;
  return tres([{ ...base, novo, marcadas: "1" }]);
}

function query(sql: string, p: unknown[] = []): unknown {
  const s = sql.replace(/\s+/g, " ").trim();
  if (s.startsWith("-- acervo lote7: gravar com trava")) return gravarComTrava(sql);
  if (s.startsWith("select ap.id, ap.codigo, (ap.status = 'vendida'")) {
    const codigos = p[1] as string[];
    return { rows: pecas.filter((x) => codigos.includes(x.codigo)).map((x) => ({ id: x.id, codigo: x.codigo, com_historico: historico(x) })) };
  }
  if (s.startsWith("select ap.id, ap.codigo, ap.modelo") && s.includes("ap.codigo = any($2::text[])")) {
    const codigos = p[1] as string[];
    return { rows: pecas.filter((x) => codigos.includes(x.codigo)).map(linha) };
  }
  if (s.startsWith("insert into public.acervo_previas")) {
    const id = uuid();
    previas.set(id, { acao: String(p[1]), dados: JSON.parse(String(p[2])), gravada_em: null, resultado: null });
    return { rows: [{ id, expira_em: new Date(Date.now() + 30 * 60_000) }] };
  }
  throw new Error(`consulta não esperada no dublê: ${s.slice(0, 90)}`);
}

let envios = 0;
const db = {
  query: async (sql: string, p?: unknown[]) => (envios++, query(sql, p)),
  connect: async () => {
    throw new Error("o lote7 não abre transação pelo cliente");
  },
} as never;

const peca = (codigo: string, extra: Partial<Peca> = {}): Peca => ({
  id: uuid(),
  codigo,
  modelo: "Vestido Aurora",
  cor: "Azul",
  tamanho: "38",
  uso: "locacao",
  preco_venda_cents: null,
  preco_locacao_cents: "50000",
  descricao: "Bordado",
  observacoes: null,
  status: "disponivel",
  vezes_alugada: 0,
  vendida_com_entrega_em: null,
  publicada: true,
  nome_no_catalogo: "Vestido Aurora · Azul · tam. 38",
  preco_cents: 50_000,
  ...extra,
});
const modelo = (prefixo: string, quantas: number) => Array.from({ length: quantas }, (_, i) => peca(`${prefixo}-${i + 1}`));
const idDe = (r: unknown) => (r as { id_previa: string }).id_previa;

beforeEach(() => {
  pecas = [];
  reservas = new Set();
  previas = new Map();
});

describe("previa_excluir_lote", () => {
  it("30 peças de um modelo: 2 envios na prévia, 1 no gravar; repetir devolve repetido: true", async () => {
    const doModelo = modelo("M-0001", 30);
    pecas.push(...doModelo, peca("M-0002-1"));
    envios = 0;
    const pv = await previaExcluirLote(db, ORG, doModelo.map((x) => x.codigo.toLowerCase()), "tok");
    expect(envios).toBe(2);
    expect(pv).toMatchObject({ ok: true, vai_gravar: { quantidade: 30, codigos: doModelo.map((x) => x.codigo), excluidas: true } });
    expect(pecas).toHaveLength(31);
    envios = 0;
    const g = await gravarPrevia(db, ORG, idDe(pv));
    expect(envios).toBe(1);
    expect(g).toMatchObject({ ok: true, acao: "excluir_lote", repetido: false, excluidas: 30 });
    expect(pecas.map((x) => x.codigo)).toEqual(["M-0002-1"]);
    envios = 0;
    expect(await gravarPrevia(db, ORG, idDe(pv))).toEqual({ ...g, repetido: true });
    expect(envios).toBe(1);
  });

  it("tudo ou nada: peça com reserva, venda, locação ou entrega depois barra o lote e a resposta diz quais", async () => {
    const [a, b, c, d, e] = [peca("A-1"), peca("A-2", { status: "vendida" }), peca("A-3", { vezes_alugada: 2 }), peca("A-4", { vendida_com_entrega_em: "2026-12-01" }), peca("A-5")];
    pecas.push(a!, b!, c!, d!, e!);
    reservas.add(e!.id);
    const r = await previaExcluirLote(db, ORG, ["A-1", "A-2", "A-3", "A-4", "A-5"], "tok");
    expect(r).toMatchObject({ ok: false, erro: "peca_com_historico", status: 409, extra: { codigos: ["A-2", "A-3", "A-4", "A-5"] } });
    expect(previas.size).toBe(0);
  });

  it("código que não existe: 404 com quais; código fora da forma: 422; repetido conta uma vez", async () => {
    pecas.push(peca("A-1"));
    expect(await previaExcluirLote(db, ORG, ["A-1", "X-9", "Y-9"], "tok")).toMatchObject({ ok: false, erro: "peca_inexistente", status: 404, extra: { codigos: ["X-9", "Y-9"] } });
    expect(await previaExcluirLote(db, ORG, ["A-1", "ç!"], "tok")).toMatchObject({ ok: false, erro: "codigo_invalido", status: 422 });
    expect(await previaExcluirLote(db, ORG, ["A-1", "a-1"], "tok")).toMatchObject({ ok: true, vai_gravar: { quantidade: 1, codigos: ["A-1"] } });
    expect(await previaExcluirLote(db, ORG, [], "tok")).toMatchObject({ ok: false, erro: "lote_invalido" });
    expect(await previaExcluirLote(db, ORG, Array.from({ length: LOTE_MAXIMO + 1 }, (_, i) => `Z-${i}`), "tok")).toMatchObject({ ok: false, erro: "lote_invalido" });
  });

  it("ganhou reserva depois da prévia: o gravar recusa, diz quais e nenhuma peça sai", async () => {
    const [a, b] = [peca("B-1"), peca("B-2")];
    pecas.push(a!, b!);
    const pv = await previaExcluirLote(db, ORG, ["B-1", "B-2"], "tok");
    reservas.add(b!.id);
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: false, erro: "mudou_desde_a_previa", status: 409, extra: { codigos: ["B-2"] } });
    expect(pecas).toHaveLength(2);
    expect([...previas.values()][0]!.gravada_em).toBeNull();
  });

  it("uma peça sumiu depois da prévia: peca_inexistente com quais, e as outras ficam", async () => {
    const [a, b] = [peca("C-1"), peca("C-2")];
    pecas.push(a!, b!);
    const pv = await previaExcluirLote(db, ORG, ["C-1", "C-2"], "tok");
    pecas = pecas.filter((x) => x.id !== a!.id);
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: false, erro: "peca_inexistente", extra: { codigos: ["C-1"] } });
    expect(pecas.map((x) => x.codigo)).toEqual(["C-2"]);
  });
});

describe("previa_editar e previa_editar_lote", () => {
  it("uma peça: muda só o que veio, mostra de/para e o gravar é 1 envio", async () => {
    pecas.push(peca("A-0007"));
    const pv = await previaEditar(db, ORG, { codigo: "a-0007", cor: "Dourado", uso: "ambos", preco_venda_centavos: 249_000, descricao: "Bordado" }, "tok");
    expect(pv).toMatchObject({
      ok: true,
      vai_gravar: { codigo: "A-0007", muda: { cor: { de: "Azul", para: "Dourado" }, uso: { de: "locacao", para: "ambos" }, preco_venda_centavos: { de: null, para: 249_000 } } },
    });
    expect(Object.keys((pv as unknown as { vai_gravar: { muda: object } }).vai_gravar.muda)).toEqual(["cor", "uso", "preco_venda_centavos"]);
    envios = 0;
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: true, acao: "editar", repetido: false, peca: { codigo: "A-0007", muda: ["cor", "uso", "preco_venda_centavos"] } });
    expect(envios).toBe(1);
    expect(pecas[0]).toMatchObject({ cor: "Dourado", uso: "ambos", preco_venda_cents: "249000", nome_no_catalogo: "Vestido Aurora · Dourado · tam. 38", preco_cents: 50_000 });
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: true, repetido: true });
  });

  it("as regras de preço do cadastro valem para o resultado; null apaga a descrição; vazio não vale", async () => {
    pecas.push(peca("A-1"));
    expect(await previaEditar(db, ORG, { codigo: "A-1", uso: "ambos" }, "tok")).toMatchObject({ ok: false, erro: "falta_preco", status: 422 });
    expect(await previaEditar(db, ORG, { codigo: "A-1", modelo: "   " }, "tok")).toMatchObject({ ok: false, erro: "faltam_dados" });
    expect(await previaEditar(db, ORG, { codigo: "A-1", uso: "venda", preco_venda_centavos: 300_000 }, "tok")).toMatchObject({
      ok: true,
      vai_gravar: { muda: { uso: { para: "venda" }, preco_venda_centavos: { para: 300_000 }, preco_locacao_centavos: { de: 50_000, para: null } } },
    });
    expect(await previaEditar(db, ORG, { codigo: "A-1", descricao: null }, "tok")).toMatchObject({ ok: true, vai_gravar: { muda: { descricao: { de: "Bordado", para: null } } } });
  });

  it("nada diferente: nada_muda; peça vendida: peca_vendida; não existe: 404", async () => {
    pecas.push(peca("A-1"), peca("V-1", { status: "vendida" }));
    expect(await previaEditar(db, ORG, { codigo: "A-1", cor: "Azul", descricao: "Bordado" }, "tok")).toMatchObject({ ok: false, erro: "nada_muda", status: 422 });
    expect(await previaEditar(db, ORG, { codigo: "V-1", cor: "Rosa" }, "tok")).toMatchObject({ ok: false, erro: "peca_vendida", status: 409 });
    expect(await previaEditar(db, ORG, { codigo: "NADA-1", cor: "Rosa" }, "tok")).toMatchObject({ ok: false, erro: "peca_inexistente", status: 404 });
    expect(previas.size).toBe(0);
  });

  it("30 peças de um modelo: o nome e o preço novos em 2 envios na prévia e 1 no gravar; quem já tinha fica de fora", async () => {
    const doModelo = modelo("M-0003", 30);
    doModelo[4]!.descricao = "Própria";
    doModelo[29]!.modelo = "Aurora Longo";
    doModelo[29]!.preco_locacao_cents = "65000";
    doModelo[29]!.preco_cents = 65_000;
    doModelo[29]!.descricao = "Bordado";
    pecas.push(...doModelo);
    envios = 0;
    const pv = await previaEditarLote(
      db,
      ORG,
      { pecas: doModelo.map((x) => ({ codigo: x.codigo, modelo: "Aurora Longo", uso: "locacao" as const, preco_venda_centavos: null, preco_locacao_centavos: 65_000, descricao: x.descricao })) },
      "tok",
    );
    expect(envios).toBe(2);
    expect(pv).toMatchObject({ ok: true, vai_gravar: { quantidade: 29, sem_mudanca: ["M-0003-30"] } });
    envios = 0;
    const g = await gravarPrevia(db, ORG, idDe(pv));
    expect(envios).toBe(1);
    expect(g).toMatchObject({ ok: true, acao: "editar_lote", editadas: 29 });
    expect(pecas.every((x) => x.modelo === "Aurora Longo" && x.preco_locacao_cents === "65000" && x.preco_cents === 65_000)).toBe(true);
    expect(pecas[4]!.descricao).toBe("Própria");
  });

  it("lote: erro numa peça aponta o índice; código repetido no lote recusa; vendida no lote diz quais", async () => {
    pecas.push(peca("A-1"), peca("A-2"), peca("V-1", { status: "vendida" }));
    expect(await previaEditarLote(db, ORG, { pecas: [{ codigo: "A-1", cor: "Rosa" }, { codigo: "A-2", uso: "ambos" }] }, "tok")).toMatchObject({ ok: false, erro: "falta_preco", extra: { peca: 1 } });
    expect(await previaEditarLote(db, ORG, { pecas: [{ codigo: "A-1", cor: "Rosa" }, { codigo: "a-1", cor: "Verde" }] }, "tok")).toMatchObject({ ok: false, erro: "codigo_repetido_no_lote", extra: { peca: 1 } });
    expect(await previaEditarLote(db, ORG, { pecas: [{ codigo: "A-1", cor: "Rosa" }, { codigo: "V-1", cor: "Rosa" }] }, "tok")).toMatchObject({ ok: false, erro: "peca_vendida", extra: { codigos: ["V-1"] } });
    expect(await previaEditarLote(db, ORG, { pecas: [{ codigo: "A-1", cor: "Azul" }] }, "tok")).toMatchObject({ ok: false, erro: "nada_muda" });
  });

  it("mudou depois da prévia (qualquer campo): o gravar recusa, diz quais e nada grava", async () => {
    pecas.push(peca("A-1"), peca("A-2"));
    const pv = await previaEditarLote(db, ORG, { pecas: [{ codigo: "A-1", preco_locacao_centavos: 1 }, { codigo: "A-2", preco_locacao_centavos: 1 }] }, "tok");
    pecas[1]!.observacoes = "manchinha na barra";
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: false, erro: "mudou_desde_a_previa", extra: { codigos: ["A-2"] } });
    expect(pecas.map((x) => x.preco_locacao_cents)).toEqual(["50000", "50000"]);
  });
});

describe("CERCA: 9011 (lote7)", () => {
  const RAIZ = process.cwd();
  const nome = readdirSync(path.join(RAIZ, "supabase/migrations")).find((x) => /_9011_acervo_excluir_e_editar_em_lote/.test(x));
  const sql = readFileSync(path.join(RAIZ, "supabase/migrations", nome ?? "inexistente"), "utf8");
  const baseline = readFileSync(path.join(RAIZ, "supabase/baseline.sql"), "utf8");
  const acervo = readFileSync(path.join(RAIZ, "lib/acervo/acervo.ts"), "utf8");
  it("a CHECK das ações ganha as três sem perder as de antes (uma CHECK só no baseline)", () => {
    const todas = "'venda_com_entrega', 'excluir', 'fotos', 'excluir_lote', 'editar', 'editar_lote'";
    for (const fonte of [sql, baseline]) expect(fonte).toContain(todas);
    expect(baseline.match(/add constraint acervo_previas_acao_check/g)).toHaveLength(1);
    expect(baseline).toContain("fork elllo: excluir e editar em lote no acervo (migration 9011)");
  });
  it("o gravar com trava só põe uuid no texto do SQL", () => {
    expect(acervo).toMatch(/if \(!UUID\.test\(org\) \|\| !UUID\.test\(idPrevia\)\)/);
  });
});

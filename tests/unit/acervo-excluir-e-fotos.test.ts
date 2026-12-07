/**
 * Fork elllo (lote4, migration 9009): tirar peça do acervo (`previa_excluir`) e fotos depois do cadastro
 * (`previa_fotos`), no esquema prévia e gravar. Prova: as travas do excluir (reserva, venda, locação, entrega depois),
 * a reconferência no gravar, o acrescentar/trocar com o teto de fotos, o gravar das fotos em UM comando e a CERCA da
 * 9009. O banco é um dublê em memória que entende só as consultas de `lib/acervo/acervo.ts` usadas aqui, com
 * begin/rollback de verdade.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { gravarPrevia, previaExcluir, previaFotos, type Armazem } from "@/lib/acervo/acervo";
import { FOTO_BYTES_MAXIMO } from "@/lib/acervo/fotos-do-acervo";

const ORG = "a1b2c3d4-0000-4000-8000-000000000001";

type Peca = { id: string; codigo: string; status: string; vezes_alugada: number; vendida_com_entrega_em: string | null; fotos: string[] };
type Estado = { pecas: Peca[]; reservas: string[] };
let estado: Estado;
let salvo: string | null;
let previas: Map<string, { acao: string; dados: Record<string, unknown>; fotos: string[]; gravada_em: Date | null; resultado: unknown }>;
let n = 0;
const uuid = () => `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`;

function query(sql: string, p: unknown[] = []): { rows: unknown[] } | Array<{ rows: unknown[] }> {
  const s = sql.replace(/\s+/g, " ").trim();
  if (s.startsWith("-- acervo lote7: gravar com trava")) {
    // O gravar do excluir desde o lote7: as travas e a conferência num envio só (o SQL roda de verdade em
    // tests/invariants/acervo-lote7-com-postgres.test.ts); aqui, a regra dele sobre o estado.
    const v = previas.get(/and id = '([0-9a-f-]{36})'::uuid for update;/.exec(sql)![1]!);
    const tres = (rows: unknown[]) => [{ rows: [] }, { rows: [] }, { rows }];
    if (!v) return tres([]);
    const base = { acao: v.acao, gravada_em: v.gravada_em, resultado: v.resultado, vencida: false, pronta: true, sumidas: [] as string[], barradas: [] as string[], novo: null as unknown, marcadas: "0" };
    if (v.gravada_em) return tres([base]);
    const x = estado.pecas.find((q) => q.id === v.dados.peca_id);
    if (!x) return tres([{ ...base, sumidas: [String(v.dados.codigo)] }]);
    if (x.status === "vendida" || x.vezes_alugada > 0 || x.vendida_com_entrega_em != null || estado.reservas.includes(x.id)) {
      return tres([{ ...base, barradas: [x.codigo] }]);
    }
    estado.pecas = estado.pecas.filter((q) => q.id !== x.id);
    const novo = { peca: { id: x.id, codigo: x.codigo, excluida: true } };
    v.gravada_em = new Date();
    v.resultado = novo;
    return tres([{ ...base, novo, marcadas: "1" }]);
  }
  if (s === "begin") {
    salvo = JSON.stringify(estado);
    return { rows: [] };
  }
  if (s === "commit") {
    salvo = null;
    return { rows: [] };
  }
  if (s === "rollback") {
    if (salvo) estado = JSON.parse(salvo) as Estado;
    salvo = null;
    return { rows: [] };
  }
  if (s.startsWith("delete from public.acervo_previas")) return { rows: [] };
  if (s.startsWith("select ap.id, ap.codigo, ap.status, ap.vezes_alugada, ap.vendida_com_entrega_em, exists (")) {
    const x = estado.pecas.find((q) => q.codigo === p[1]);
    return { rows: x ? [{ ...x, tem_reserva: estado.reservas.includes(x.id) }] : [] };
  }
  if (s.startsWith("select ap.id, ap.codigo, ap.modelo")) {
    const x = estado.pecas.find((q) => (s.includes("ap.codigo = $2") ? q.codigo === p[1] : q.id === p[1]));
    return { rows: x ? [{ ...x, modelo: "Vestido Aurora", cor: "Azul", tamanho: "38", uso: "locacao", publicada: true, n_fotos: x.fotos.length }] : [] };
  }
  if (s.startsWith("insert into public.acervo_previas")) {
    const id = uuid();
    previas.set(id, { acao: String(p[1]), dados: JSON.parse(String(p[2])), fotos: p[3] as string[], gravada_em: null, resultado: null });
    return { rows: [{ id, expira_em: new Date(Date.now() + 30 * 60_000) }] };
  }
  if (s.startsWith("select id, acao, dados, fotos, gravada_em, resultado")) {
    const v = previas.get(String(p[1]));
    return { rows: v ? [{ ...v, vencida: false }] : [] };
  }
  if (s.startsWith("update public.acervo_previas set gravada_em")) {
    const v = previas.get(String(p[0]))!;
    v.gravada_em = new Date();
    v.resultado = JSON.parse(String(p[1]));
    return { rows: [] };
  }
  if (s.startsWith("with p as (")) {
    // O comando único do gravar: aqui, o ramo das fotos (o excluir vai pelo gravar com trava, acima).
    const v = previas.get(String(p[1]));
    if (!v) return { rows: [] };
    const base = { acao: v.acao, gravada_em: v.gravada_em, resultado: v.resultado, vencida: false, pronta: false, tomado: null, tomado_codigo: null, gravadas: "0", novo: null as unknown, marcadas: "0", fotos_peca_existe: false };
    if (v.gravada_em || v.acao !== "fotos") return { rows: [base] };
    const x = estado.pecas.find((q) => q.id === v.dados.peca_id);
    if (!x) return { rows: [{ ...base, pronta: true }] };
    x.fotos = v.dados.modo === "trocar" ? [...v.fotos] : [...x.fotos, ...v.fotos];
    const novo = { peca: { id: x.id, codigo: x.codigo, fotos: x.fotos.length } };
    v.gravada_em = new Date();
    v.resultado = novo;
    return { rows: [{ ...base, pronta: true, fotos_peca_existe: true, novo, marcadas: "1" }] };
  }
  throw new Error(`consulta não esperada no dublê: ${s.slice(0, 90)}`);
}

let comandos = 0;
const db = {
  query: async (sql: string, p?: unknown[]) => (comandos++, query(sql, p)),
  connect: async () => ({ query: async (sql: string, p?: unknown[]) => (comandos++, query(sql, p)), release: () => undefined }),
} as never;

let subidas: string[];
let apagadas: string[];
let falharNaSubida: number | null;
const armazem: Armazem = {
  async subir(caminho) {
    if (falharNaSubida !== null && subidas.length === falharNaSubida) return false;
    subidas.push(caminho);
    return true;
  },
  async apagar(caminhos) {
    apagadas.push(...caminhos);
  },
};

function png(tamanho = 64): Uint8Array {
  const b = new Uint8Array(tamanho);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, 1200);
  new DataView(b.buffer).setUint32(20, 1600);
  return b;
}
const peca = (codigo: string, extra: Partial<Peca> = {}): Peca => ({ id: uuid(), codigo, status: "disponivel", vezes_alugada: 0, vendida_com_entrega_em: null, fotos: [], ...extra });
const idDe = (r: unknown) => (r as { id_previa: string }).id_previa;

beforeEach(() => {
  estado = { pecas: [], reservas: [] };
  salvo = null;
  previas = new Map();
  subidas = [];
  apagadas = [];
  falharNaSubida = null;
});

describe("previa_excluir", () => {
  it("peça sem história: a prévia não muda nada; o gravar apaga e diz qual", async () => {
    const x = peca("M-0012-1");
    estado.pecas.push(x, peca("M-0012-2"));
    const pv = await previaExcluir(db, ORG, "m-0012-1", "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { codigo: "M-0012-1", excluida: true } });
    expect(estado.pecas).toHaveLength(2);
    comandos = 0;
    const g = await gravarPrevia(db, ORG, idDe(pv));
    expect(comandos).toBe(1); // lote7: era begin, prévia, trava, delete, marca e commit (6 idas, ~735 ms na loja)
    expect(g).toEqual({ ok: true, acao: "excluir", repetido: false, peca: { id: x.id, codigo: "M-0012-1", excluida: true } });
    expect(estado.pecas.map((q) => q.codigo)).toEqual(["M-0012-2"]);
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: true, acao: "excluir", repetido: true, peca: { excluida: true } });
  });

  it("reserva (até cancelada), venda, locação ou entrega depois: peca_com_historico, sem prévia", async () => {
    const comReserva = peca("R-1");
    estado.pecas.push(comReserva, peca("V-1", { status: "vendida" }), peca("L-1", { vezes_alugada: 1 }), peca("E-1", { vendida_com_entrega_em: "2026-12-01" }));
    estado.reservas.push(comReserva.id);
    for (const c of ["R-1", "V-1", "L-1", "E-1"]) {
      expect(await previaExcluir(db, ORG, c, "tok")).toEqual({ ok: false, erro: "peca_com_historico", status: 409, detalhe: "A peça já teve reserva ou venda." });
    }
    expect(previas.size).toBe(0);
  });

  it("código que não existe: 404", async () => {
    expect(await previaExcluir(db, ORG, "NADA-1", "tok")).toMatchObject({ ok: false, erro: "peca_inexistente", status: 404 });
  });

  it("ganhou reserva ou venda depois da prévia: o gravar recusa e a peça fica", async () => {
    const a = peca("A-1");
    const b = peca("B-1");
    estado.pecas.push(a, b);
    const pa = await previaExcluir(db, ORG, "A-1", "tok");
    const pb = await previaExcluir(db, ORG, "B-1", "tok");
    estado.reservas.push(a.id);
    estado.pecas.find((q) => q.id === b.id)!.status = "vendida";
    expect(await gravarPrevia(db, ORG, idDe(pa))).toMatchObject({ ok: false, erro: "mudou_desde_a_previa", status: 409 });
    expect(await gravarPrevia(db, ORG, idDe(pb))).toMatchObject({ ok: false, erro: "mudou_desde_a_previa", status: 409 });
    expect(estado.pecas).toHaveLength(2);
    expect([...previas.values()].every((v) => v.gravada_em === null)).toBe(true);
  });
});

describe("previa_fotos", () => {
  it("acrescentar: soma às fotos da peça, guardadas na pasta dela; o gravar é UM comando", async () => {
    const x = peca("M-0012-1", { fotos: ["a", "b"] });
    estado.pecas.push(x);
    const pv = await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "acrescentar" }, [png(), png()], "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { codigo: "M-0012-1", modo: "acrescentar", fotos: 4 } });
    expect(subidas).toHaveLength(2);
    expect(subidas.every((c) => c.startsWith(`${ORG}/${x.id}/`))).toBe(true);
    comandos = 0;
    const g = await gravarPrevia(db, ORG, idDe(pv));
    expect(comandos).toBe(1);
    expect(g).toEqual({ ok: true, acao: "fotos", repetido: false, peca: { id: x.id, codigo: "M-0012-1", fotos: 4 } });
    expect(estado.pecas[0]!.fotos).toEqual(["a", "b", ...subidas]);
  });

  it("trocar: estas no lugar das de antes", async () => {
    const x = peca("M-0012-1", { fotos: ["a", "b", "c", "d"] });
    estado.pecas.push(x);
    const pv = await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "trocar" }, [png(), png(), png(), png(), png()], "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { fotos: 5 } });
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: true, peca: { fotos: 5 } });
    expect(estado.pecas[0]!.fotos).toEqual(subidas);
  });

  it("trocar sem foto nenhuma (lote5): tira todas, sem subir nada; o gravar deixa a peça com 0", async () => {
    const x = peca("M-0012-2", { fotos: ["a", "b", "c"] });
    estado.pecas.push(x);
    const pv = await previaFotos(db, armazem, ORG, { codigo: "M-0012-2", modo: "trocar" }, [], "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { codigo: "M-0012-2", modo: "trocar", fotos: 0 } });
    expect(subidas).toHaveLength(0);
    expect(estado.pecas[0]!.fotos).toEqual(["a", "b", "c"]);
    comandos = 0;
    expect(await gravarPrevia(db, ORG, idDe(pv))).toEqual({ ok: true, acao: "fotos", repetido: false, peca: { id: x.id, codigo: "M-0012-2", fotos: 0 } });
    expect(comandos).toBe(1);
    expect(estado.pecas[0]!.fotos).toEqual([]);
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: true, repetido: true, peca: { fotos: 0 } });
  });

  it("mais de 5 fotos (lote6): acrescentar passa de 5 sem teto, e o gravar soma todas", async () => {
    const x = peca("M-0012-1", { fotos: ["a", "b", "c", "d"] });
    estado.pecas.push(x);
    const sete = Array.from({ length: 7 }, () => png());
    const pv = await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "acrescentar" }, sete, "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { codigo: "M-0012-1", modo: "acrescentar" } });
    expect(subidas).toHaveLength(7);
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: true, acao: "fotos", peca: { fotos: 11 } });
    expect(estado.pecas[0]!.fotos).toEqual(["a", "b", "c", "d", ...subidas]);
    const doze = Array.from({ length: 12 }, () => png());
    const troca = await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "trocar" }, doze, "tok");
    expect(await gravarPrevia(db, ORG, idDe(troca))).toMatchObject({ ok: true, peca: { fotos: 12 } });
    expect(estado.pecas[0]!.fotos).toHaveLength(12);
  });

  it("sem foto, foto grande ou que não é imagem: recusa antes de subir", async () => {
    estado.pecas.push(peca("M-0012-1", { fotos: ["a", "b", "c", "d"] }));
    expect(await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "acrescentar" }, [], "tok")).toMatchObject({ ok: false, erro: "sem_fotos" });
    expect(await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "trocar" }, [png(FOTO_BYTES_MAXIMO + 1)], "tok")).toMatchObject({ ok: false, erro: "foto_grande", status: 413 });
    expect(await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "trocar" }, [new Uint8Array(64)], "tok")).toMatchObject({ ok: false, status: 415 });
    expect(await previaFotos(db, armazem, ORG, { codigo: "NADA-1", modo: "trocar" }, [png()], "tok")).toMatchObject({ ok: false, erro: "peca_inexistente", status: 404 });
    expect(subidas).toHaveLength(0);
    expect(previas.size).toBe(0);
  });

  it("falha ao guardar uma foto: apaga as que subiram e não guarda a prévia", async () => {
    estado.pecas.push(peca("M-0012-1"));
    falharNaSubida = 1;
    expect(await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "acrescentar" }, [png(), png(), png()], "tok")).toMatchObject({ ok: false, erro: "falhou_foto" });
    expect(apagadas).toEqual(subidas);
    expect(previas.size).toBe(0);
  });

  it("ganhou fotos depois da prévia (lote6): acrescentar soma às de agora, sem teto", async () => {
    const x = peca("M-0012-1", { fotos: ["a", "b"] });
    estado.pecas.push(x);
    const pv = await previaFotos(db, armazem, ORG, { codigo: "M-0012-1", modo: "acrescentar" }, [png(), png(), png()], "tok");
    estado.pecas[0]!.fotos = ["a", "b", "c"];
    expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: true, peca: { fotos: 6 } });
    expect(estado.pecas[0]!.fotos).toEqual(["a", "b", "c", ...subidas]);
  });
});

describe("CERCA: 9009", () => {
  const RAIZ = process.cwd();
  const nome = readdirSync(path.join(RAIZ, "supabase/migrations")).find((x) => /_9009_acervo/.test(x));
  const sql = readFileSync(path.join(RAIZ, "supabase/migrations", nome ?? "inexistente"), "utf8");
  const baseline = readFileSync(path.join(RAIZ, "supabase/baseline.sql"), "utf8");
  it("a CHECK das ações aceita 'excluir' e 'fotos' sem perder as de antes (uma CHECK só no baseline)", () => {
    const todas = "'cadastro', 'cadastro_lote', 'publicar', 'status', 'reserva', 'cancelar_reserva', 'datas_reserva', 'venda_com_entrega', 'excluir', 'fotos'";
    for (const fonte of [sql, baseline]) expect(fonte).toContain(todas);
    expect(baseline.match(/add constraint acervo_previas_acao_check/g)).toHaveLength(1);
  });
});

describe("CERCA: 9010 (lote6, fotos sem teto)", () => {
  const RAIZ = process.cwd();
  const nome = readdirSync(path.join(RAIZ, "supabase/migrations")).find((x) => /_9010_acervo_fotos_sem_teto/.test(x));
  const sql = readFileSync(path.join(RAIZ, "supabase/migrations", nome ?? "inexistente"), "utf8");
  const baseline = readFileSync(path.join(RAIZ, "supabase/baseline.sql"), "utf8");
  const acervo = readFileSync(path.join(RAIZ, "lib/acervo/acervo.ts"), "utf8");
  it("a migration tira o CHECK de 5 e o baseline não o recria em lugar nenhum", () => {
    expect(sql).toContain("drop constraint if exists catalog_products_fotos_no_maximo_5");
    expect(baseline).toContain("drop constraint if exists catalog_products_fotos_no_maximo_5");
    expect(baseline).not.toMatch(/add constraint catalog_products_fotos_no_maximo_5/);
    expect(baseline).toContain("fork elllo: fotos sem teto por peça (migration 9010)");
  });
  it("o acervo não conta mais fotos por peça (nem na prévia, nem no gravar)", () => {
    expect(acervo).not.toMatch(/FOTOS_POR_PECA|fotos_demais|cardinality\(cp\.fotos\), 0\) \+/);
  });
});

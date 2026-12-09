/**
 * Fork elllo (lote1, migration 9008): cadastro em LOTE no acervo — 22 peças de um modelo em 2
 * chamadas (prévia + gravar), não 88. Prova: lote válido com fotos e publicar; erro na peça i
 * devolve o índice e nada guarda; código repetido no lote; código já ocupado; códigos sugeridos
 * em sequência; tudo ou nada no gravar (`mudou_desde_a_previa`, nenhuma peça fica); gravar
 * repetido; e a CERCA da 9008 (migration e baseline). O banco é um dublê em memória que
 * entende só as consultas de `lib/acervo/acervo.ts` usadas aqui, com begin/rollback de verdade.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { gravarPrevia, LOTE_MAXIMO, previaCadastroLote, type Armazem } from "@/lib/acervo/acervo";
import { FOTO_BYTES_MAXIMO } from "@/lib/acervo/fotos-do-acervo";

const ORG = "a1b2c3d4-0000-4000-8000-000000000001";

type Estado = {
  catalogo: Array<{ id: string; codigo: string; ativo: boolean; fotos: string[] }>;
  pecas: Array<{ id: string; codigo: string; modelo: string; cor: string; tamanho: string; uso: string; publicada: boolean }>;
  historico: number;
};
let estado: Estado;
let salvo: string | null;
let previas: Map<string, { acao: string; dados: Record<string, unknown>; fotos: string[]; gravada_em: Date | null; resultado: unknown }>;
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

function query(sql: string, p: unknown[] = []): { rows: unknown[] } {
  const s = sql.replace(/\s+/g, " ").trim();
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
  if (s.startsWith("with limpas as (")) {
    const codigos = p[1] as string[];
    const modelos = p[2] as string[];
    const ns = estado.catalogo.map((c) => /^A-(\d{1,9})$/.exec(c.codigo)?.[1]).filter(Boolean).map(Number);
    return {
      rows: [
        {
          fotos_limpas: [],
          tomados: estado.catalogo.filter((c) => codigos.includes(c.codigo)).map((c) => c.codigo),
          maior_a: String(ns.length ? Math.max(...ns) : 0),
          existentes: estado.pecas
            .filter((x) => modelos.includes(x.modelo.toLowerCase()))
            .map((x) => ({ codigo: x.codigo, modelo: x.modelo.toLowerCase(), cor: x.cor.toLowerCase(), tamanho: x.tamanho.toLowerCase() }))
            .sort((a, b) => a.codigo.localeCompare(b.codigo)),
        },
      ],
    };
  }
  if (s.startsWith("with p as (")) {
    // O comando único do gravar (lote3), com a mesma regra: tudo ou nada.
    const v = previas.get(String(p[1]));
    if (!v) return { rows: [] };
    const pecas = (Array.isArray(v.dados.pecas) ? v.dados.pecas : []) as Array<Record<string, unknown>>;
    const pronta = v.acao === "cadastro_lote" && !v.gravada_em && pecas.every((x) => "nome_no_catalogo" in x);
    const base = { acao: v.acao, gravada_em: v.gravada_em, resultado: v.resultado, vencida: false, pronta, tomado: null as string | null, tomado_codigo: null as string | null, gravadas: "0", novo: null as unknown, marcadas: "0" };
    if (!pronta) return { rows: [base] };
    const t = pecas.findIndex((x) => estado.catalogo.some((c) => c.codigo === x.codigo));
    if (t >= 0) return { rows: [{ ...base, tomado: String(t + 1), tomado_codigo: String(pecas[t]!.codigo) }] };
    const publicar = v.dados.publicar === true;
    for (const x of pecas) {
      estado.catalogo.push({ id: String(x.peca_id), codigo: String(x.codigo), ativo: publicar, fotos: x.fotos as string[] });
      estado.pecas.push({ id: String(x.peca_id), codigo: String(x.codigo), modelo: String(x.modelo), cor: String(x.cor), tamanho: String(x.tamanho), uso: String(x.uso), publicada: publicar });
      estado.historico++;
    }
    const novo = { publicadas: publicar, pecas: pecas.map((x) => ({ id: String(x.peca_id), codigo: String(x.codigo) })) };
    v.gravada_em = new Date();
    v.resultado = novo;
    return { rows: [{ ...base, gravadas: String(pecas.length), novo, marcadas: "1" }] };
  }
  if (s.startsWith("select codigo from public.catalog_products where organization_id = $1 and codigo = any")) {
    const lista = p[1] as string[];
    return { rows: estado.catalogo.filter((c) => lista.includes(c.codigo)).map((c) => ({ codigo: c.codigo })) };
  }
  if (s.startsWith("select 1 from public.catalog_products")) return { rows: estado.catalogo.filter((c) => c.codigo === p[1]).map(() => ({ "?column?": 1 })) };
  if (s.startsWith("select coalesce(max(substring(codigo")) {
    const ns = estado.catalogo.map((c) => /^A-(\d{1,9})$/.exec(c.codigo)?.[1]).filter(Boolean).map(Number);
    return { rows: [{ n: String(ns.length ? Math.max(...ns) : 0) }] };
  }
  if (s.startsWith("select codigo, lower(modelo) as modelo")) {
    const modelos = p[1] as string[];
    return {
      rows: estado.pecas
        .filter((x) => modelos.includes(x.modelo.toLowerCase()))
        .map((x) => ({ codigo: x.codigo, modelo: x.modelo.toLowerCase(), cor: x.cor.toLowerCase(), tamanho: x.tamanho.toLowerCase() })),
    };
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
  if (s.startsWith("insert into public.catalog_products") && s.includes("jsonb_to_recordset")) {
    const linhas = JSON.parse(String(p[1])) as Array<{ id: string; codigo: string; fotos: string[] }>;
    if (linhas.some((l) => estado.catalogo.some((c) => c.codigo === l.codigo))) throw Object.assign(new Error("duplicate key"), { code: "23505" });
    for (const l of linhas) estado.catalogo.push({ id: l.id, codigo: l.codigo, ativo: p[2] === true, fotos: l.fotos });
    return { rows: [] };
  }
  if (s.startsWith("insert into public.acervo_pecas") && s.includes("jsonb_to_recordset")) {
    const linhas = JSON.parse(String(p[1])) as Array<{ id: string; codigo: string; modelo: string; cor: string; tamanho: string; uso: string }>;
    for (const l of linhas) estado.pecas.push({ id: l.id, codigo: l.codigo, modelo: l.modelo, cor: l.cor, tamanho: l.tamanho, uso: l.uso, publicada: p[2] === true });
    return { rows: [] };
  }
  if (s.startsWith("insert into public.acervo_status_historico") && s.includes("jsonb_to_recordset")) {
    estado.historico += (JSON.parse(String(p[1])) as unknown[]).length;
    return { rows: [] };
  }
  if (s.startsWith("insert into public.catalog_products")) {
    if (estado.catalogo.some((c) => c.codigo === p[2])) throw Object.assign(new Error("duplicate key"), { code: "23505" });
    estado.catalogo.push({ id: String(p[0]), codigo: String(p[2]), ativo: false, fotos: p[6] as string[] });
    return { rows: [] };
  }
  if (s.startsWith("insert into public.acervo_pecas")) {
    estado.pecas.push({ id: String(p[0]), codigo: String(p[2]), modelo: String(p[3]), cor: String(p[4]), tamanho: String(p[5]), uso: String(p[6]), publicada: false });
    return { rows: [] };
  }
  if (s.startsWith("insert into public.acervo_status_historico")) {
    estado.historico++;
    return { rows: [] };
  }
  if (s.includes("from public.acervo_pecas ap join public.catalog_products cp")) {
    const x = estado.pecas.find((q) => q.id === p[1]);
    const c = estado.catalogo.find((q) => q.id === p[1]);
    return {
      rows: x && c ? [{ ...x, preco_venda_cents: null, preco_locacao_cents: "15000", descricao: null, observacoes: null, status: "disponivel", vezes_alugada: 0, vendida_com_entrega_em: null, n_fotos: c.fotos.length }] : [],
    };
  }
  if (s.startsWith("update public.acervo_pecas set publicada = true")) {
    for (const x of estado.pecas) if ((p[1] as string[]).includes(x.id)) x.publicada = true;
    return { rows: [] };
  }
  if (s.startsWith("update public.catalog_products set ativo = true")) {
    for (const c of estado.catalogo) if ((p[1] as string[]).includes(c.id)) c.ativo = true;
    return { rows: [] };
  }
  throw new Error(`consulta não esperada no dublê: ${s.slice(0, 90)}`);
}
const db = {
  query: async (sql: string, p?: unknown[]) => query(sql, p),
  connect: async () => ({ query: async (sql: string, p?: unknown[]) => query(sql, p), release: () => undefined }),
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
const peca = (tamanho: string, extra: Record<string, unknown> = {}) => ({
  modelo: "Vestido Aurora",
  cor: "Azul",
  tamanho,
  uso: "locacao" as const,
  preco_locacao_centavos: 15000,
  ...extra,
});
const tamanhos = (k: number) => Array.from({ length: k }, (_, i) => peca(String(34 + 2 * (i % 8)), { codigo: `AUR-${i + 1}` }));
const idDe = (r: unknown) => (r as { id_previa: string }).id_previa;

beforeEach(() => {
  estado = { catalogo: [{ id: "p-velha", codigo: "A-0007", ativo: true, fotos: [] }], pecas: [], historico: 0 };
  salvo = null;
  previas = new Map();
  subidas = [];
  apagadas = [];
  falharNaSubida = null;
});

describe("cadastro em lote: a prévia", () => {
  it("lote válido de 22 peças: uma prévia, fotos só onde vieram, nada no acervo ainda", async () => {
    const r = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(22), publicar: true }, new Map([[0, [png(), png()]], [8, [png()]]]), "tok");
    expect(r).toMatchObject({ ok: true, vai_gravar: { quantidade: 22, publicar: true } });
    const vai = (r as unknown as { vai_gravar: { pecas: Array<{ codigo: string; fotos: number; publicada: boolean }> } }).vai_gravar.pecas;
    expect(vai.map((x) => x.codigo)).toEqual(Array.from({ length: 22 }, (_, i) => `AUR-${i + 1}`));
    expect(vai[0]).toMatchObject({ fotos: 2, publicada: true });
    expect(vai[8]).toMatchObject({ fotos: 1 });
    expect(vai[1]).toMatchObject({ fotos: 0 });
    expect(previas.size).toBe(1);
    expect([...previas.values()][0]).toMatchObject({ acao: "cadastro_lote" });
    expect(subidas).toHaveLength(3);
    expect(estado.pecas).toHaveLength(0);
  });

  it("erro na peça i: devolve o índice, nada guardado e nenhuma foto sobe", async () => {
    const pecas = tamanhos(5);
    pecas[3] = peca("40", { codigo: "AUR-4", preco_locacao_centavos: null });
    const r = await previaCadastroLote(db, armazem, ORG, { pecas }, new Map([[0, [png()]]]), "tok");
    expect(r).toMatchObject({ ok: false, erro: "falta_preco", status: 422, extra: { peca: 3 } });
    expect((r as { detalhe: string }).detalhe).toMatch(/^\[peça 3\]/);
    expect(previas.size).toBe(0);
    expect(subidas).toHaveLength(0);
  });

  it("foto ruim na peça i também diz qual peça", async () => {
    const r = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(3) }, new Map([[2, [png(FOTO_BYTES_MAXIMO + 1)]]]), "tok");
    expect(r).toMatchObject({ ok: false, erro: "foto_grande", extra: { peca: 2 } });
  });

  it("mais de 5 fotos numa peça passa (lote6); foto para peça que não existe, não", async () => {
    const nove = Array.from({ length: 9 }, () => png());
    expect(await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(2) }, new Map([[1, nove]]), "tok")).toMatchObject({ ok: true });
    expect(subidas).toHaveLength(9);
    expect(await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(2) }, new Map([[2, [png()]]]), "tok")).toMatchObject({ ok: false, erro: "foto_sem_peca", extra: { peca: 2 } });
  });

  it("código repetido dentro do lote: aponta a segunda peça e cita a primeira", async () => {
    const pecas = tamanhos(4);
    pecas[2] = peca("38", { codigo: "aur-1" });
    const r = await previaCadastroLote(db, armazem, ORG, { pecas }, new Map(), "tok");
    expect(r).toMatchObject({ ok: false, erro: "codigo_repetido_no_lote", extra: { peca: 2 } });
    expect((r as { detalhe: string }).detalhe).toContain("já na peça 0");
  });

  it("código que já é de outra peça: 409 com o índice", async () => {
    const pecas = tamanhos(3);
    pecas[1] = peca("36", { codigo: "A-0007" });
    expect(await previaCadastroLote(db, armazem, ORG, { pecas }, new Map(), "tok")).toMatchObject({ ok: false, erro: "codigo_ocupado", status: 409, extra: { peca: 1 } });
  });

  it("sem código: sugere A-NNNN em sequência, pulando o que o próprio lote já usa", async () => {
    const r = await previaCadastroLote(db, armazem, ORG, { pecas: [peca("36"), peca("38", { codigo: "A-0009" }), peca("40"), peca("42")] }, new Map(), "tok");
    const vai = (r as unknown as { vai_gravar: { pecas: Array<{ codigo: string; codigo_sugerido: boolean }> } }).vai_gravar.pecas;
    expect(vai.map((x) => x.codigo)).toEqual(["A-0008", "A-0009", "A-0010", "A-0011"]);
    expect(vai.map((x) => x.codigo_sugerido)).toEqual([true, false, true, true]);
  });

  it("de 1 a 120 peças", async () => {
    expect(LOTE_MAXIMO).toBe(120);
    expect(await previaCadastroLote(db, armazem, ORG, { pecas: [] }, new Map(), "tok")).toMatchObject({ ok: false, erro: "lote_invalido" });
    expect(await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(121) }, new Map(), "tok")).toMatchObject({ ok: false, erro: "lote_invalido" });
  });

  it("falha ao guardar uma foto: apaga as que subiram e não guarda a prévia", async () => {
    falharNaSubida = 2;
    const r = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(3) }, new Map([[0, [png(), png()]], [2, [png()]]]), "tok");
    expect(r).toMatchObject({ ok: false, erro: "falhou_foto", extra: { peca: 2 } });
    expect(apagadas).toEqual(subidas);
    expect(previas.size).toBe(0);
  });

  it("peça igual já no acervo vira aviso, nunca recusa", async () => {
    estado.pecas.push({ id: "x", codigo: "A-0007", modelo: "Vestido Aurora", cor: "azul", tamanho: "36", uso: "locacao", publicada: true });
    const r = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(2) }, new Map(), "tok");
    expect(r).toMatchObject({ ok: true, avisos_de_duplicada: [{ peca: 1, iguais: ["A-0007"] }] });
  });
});

describe("cadastro em lote: o gravar é tudo ou nada", () => {
  it("grava todas, na ordem do lote, publicadas, com as fotos de cada uma; repetido não grava de novo", async () => {
    const pv = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(22), publicar: true }, new Map([[0, [png()]]]), "tok");
    const g = await gravarPrevia(db, ORG, idDe(pv));
    expect(g).toMatchObject({ ok: true, acao: "cadastro_lote", repetido: false });
    const feitas = (g as unknown as { pecas: Array<{ id: string; codigo: string }> }).pecas;
    expect(feitas.map((x) => x.codigo)).toEqual(Array.from({ length: 22 }, (_, i) => `AUR-${i + 1}`));
    expect(estado.pecas).toHaveLength(22);
    expect(estado.pecas.every((x) => x.publicada)).toBe(true);
    expect(estado.catalogo.filter((c) => c.codigo.startsWith("AUR-")).every((c) => c.ativo)).toBe(true);
    expect(estado.catalogo.find((c) => c.codigo === "AUR-1")!.fotos).toHaveLength(1);
    expect(estado.catalogo.find((c) => c.codigo === "AUR-2")!.fotos).toHaveLength(0);
    expect(estado.historico).toBe(22);
    const de_novo = await gravarPrevia(db, ORG, idDe(pv));
    expect(de_novo).toMatchObject({ ok: true, acao: "cadastro_lote", repetido: true, pecas: feitas });
    expect(estado.pecas).toHaveLength(22);
  });

  it("sem publicar: nascem fora do catálogo", async () => {
    const pv = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(3) }, new Map(), "tok");
    await gravarPrevia(db, ORG, idDe(pv));
    expect(estado.pecas.some((x) => x.publicada)).toBe(false);
  });

  it("código tomado depois da prévia: mudou_desde_a_previa com o índice e NENHUMA peça gravada", async () => {
    const pv = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(5) }, new Map(), "tok");
    estado.catalogo.push({ id: "outra", codigo: "AUR-4", ativo: false, fotos: [] });
    const g = await gravarPrevia(db, ORG, idDe(pv));
    expect(g).toMatchObject({ ok: false, erro: "mudou_desde_a_previa", status: 409, extra: { peca: 3 } });
    expect(estado.pecas).toHaveLength(0);
    expect(estado.catalogo.map((c) => c.codigo).sort()).toEqual(["A-0007", "AUR-4"]);
    expect([...previas.values()][0]!.gravada_em).toBeNull();
  });

  it("corrida no gravar (chave duplicada): o comando inteiro falha, nada fica e a resposta é mudou_desde_a_previa", async () => {
    const pv = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(4) }, new Map(), "tok");
    const alvo = db as unknown as { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }> };
    const original = alvo.query;
    alvo.query = async (s: string, p?: unknown[]) => {
      if (s.replace(/\s+/g, " ").trim().startsWith("with p as (")) throw Object.assign(new Error("duplicate key"), { code: "23505" });
      return original(s, p);
    };
    try {
      expect(await gravarPrevia(db, ORG, idDe(pv))).toMatchObject({ ok: false, erro: "mudou_desde_a_previa" });
    } finally {
      alvo.query = original;
    }
    expect(estado.pecas).toHaveLength(0);
    expect(estado.catalogo.map((c) => c.codigo)).toEqual(["A-0007"]);
  });

  it("prévia do formato antigo (feita antes do lote3) ainda grava, pelo caminho de antes", async () => {
    const pv = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(3), publicar: true }, new Map(), "tok");
    const v = previas.get(idDe(pv))!;
    v.dados = { ...v.dados, pecas: (v.dados.pecas as Array<Record<string, unknown>>).map(({ nome_no_catalogo: _n, descricao_no_catalogo: _d, preco_cents: _p, fotos: _f, ...x }) => x) };
    const g = await gravarPrevia(db, ORG, idDe(pv));
    expect(g).toMatchObject({ ok: true, acao: "cadastro_lote", repetido: false, publicadas: true });
    expect(estado.pecas).toHaveLength(3);
    expect(estado.pecas.every((x) => x.publicada)).toBe(true);
  });
});

describe("cadastro em lote: o gravar em poucas idas ao banco (lote2)", () => {
  it("o gravar é UM comando ao banco, de 3 a 120 peças; a prévia, dois (o banco fica a ~120 ms da VPS)", async () => {
    type Alvo = { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }>; connect: () => Promise<{ query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }>; release: () => void }> };
    const alvo = db as unknown as Alvo;
    const contar = async (fazer: () => Promise<unknown>) => {
      const [q0, c0] = [alvo.query, alvo.connect];
      let comandos = 0;
      alvo.query = async (s: string, p?: unknown[]) => (comandos++, q0(s, p));
      alvo.connect = async () => {
        const c = await c0();
        return { ...c, query: async (s: string, p?: unknown[]) => (comandos++, c.query(s, p)) };
      };
      try {
        await fazer();
      } finally {
        alvo.query = q0;
        alvo.connect = c0;
      }
      return comandos;
    };
    for (const k of [3, LOTE_MAXIMO]) {
      estado = { catalogo: [{ id: "p-velha", codigo: "A-0007", ativo: true, fotos: [] }], pecas: [], historico: 0 };
      let pv: unknown;
      expect(await contar(async () => (pv = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(k), publicar: true }, new Map(), "tok")))).toBe(2);
      let g: unknown;
      expect(await contar(async () => (g = await gravarPrevia(db, ORG, idDe(pv))))).toBe(1);
      expect(g).toMatchObject({ ok: true, repetido: false, publicadas: true });
      expect(estado.pecas).toHaveLength(k);
      expect(estado.historico).toBe(k);
      expect(await contar(() => gravarPrevia(db, ORG, idDe(pv)))).toBe(1);
    }
  });

  it("muitas fotos sobem em paralelo e, se uma falha, apagam as que subiram e apontam a peça", async () => {
    const fotos = new Map(Array.from({ length: 8 }, (_, i): [number, Uint8Array[]] => [i, [png(), png(), png(), png(), png()]]));
    const ok = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(8) }, fotos, "tok");
    expect(ok).toMatchObject({ ok: true });
    expect(subidas).toHaveLength(40);
    subidas = [];
    falharNaSubida = 13;
    const r = await previaCadastroLote(db, armazem, ORG, { pecas: tamanhos(8) }, fotos, "tok");
    expect(r).toMatchObject({ ok: false, erro: "falhou_foto", extra: { peca: 2 } });
    expect([...apagadas].sort()).toEqual([...subidas].sort());
  });
});

describe("CERCA: 9008", () => {
  const RAIZ = process.cwd();
  const nome = readdirSync(path.join(RAIZ, "supabase/migrations")).find((x) => /_9008_acervo/.test(x));
  const sql = readFileSync(path.join(RAIZ, "supabase/migrations", nome ?? "inexistente"), "utf8");
  const baseline = readFileSync(path.join(RAIZ, "supabase/baseline.sql"), "utf8");
  it("a CHECK das ações aceita 'cadastro_lote' na migration e no baseline (uma CHECK só no baseline)", () => {
    for (const fonte of [sql, baseline]) expect(fonte).toContain("'cadastro', 'cadastro_lote', 'publicar'");
    expect(baseline.match(/add constraint acervo_previas_acao_check/g)).toHaveLength(1);
  });
});

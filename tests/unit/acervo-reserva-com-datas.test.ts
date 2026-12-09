/**
 * Fork elllo (foto2, migration 9007): reserva com datas combinadas, mudança de datas de uma
 * reserva ativa e a peça vendida com entrega depois das locações já marcadas. O banco é um
 * dublê em memória que entende só as consultas de `lib/acervo/acervo.ts` usadas aqui.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/agent-engine/agent/fuso-da-org", () => ({ fusoDaOrganizacao: vi.fn(async () => "America/Campo_Grande") }));

import {
  datasCombinadasValidas,
  gravarPrevia,
  previaDatasReserva,
  previaPublicar,
  previaReserva,
  previaVendaComEntrega,
} from "@/lib/acervo/acervo";

const ORG = "a1b2c3d4-0000-4000-8000-000000000001";
const PECA = "c1c2c3d4-0000-4000-8000-000000000003";
const AGORA = new Date("2026-12-03T15:00:00Z");

type Reserva = { id: string; peca_id: string; status: string; data_evento: string; retirada: string; devolucao: string; cliente: string | null };
let peca: Record<string, unknown>;
let reservas: Reserva[];
let previas: Map<string, { acao: string; dados: Record<string, unknown>; gravada_em: Date | null; resultado: unknown }>;
let catalogoAtivo: boolean;
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

function query(sql: string, p: unknown[] = []): { rows: unknown[] } {
  const s = sql.replace(/\s+/g, " ").trim();
  if (/^(begin|commit|rollback)$/.test(s)) return { rows: [] };
  if (s.includes("from public.acervo_pecas ap join public.catalog_products cp")) {
    const ok = s.includes("ap.codigo = $2") ? p[1] === peca.codigo : p[1] === peca.id;
    return { rows: ok ? [{ ...peca }] : [] };
  }
  if (s.startsWith("insert into public.acervo_previas")) {
    const id = uuid();
    previas.set(id, { acao: String(p[1]), dados: JSON.parse(String(p[2])), gravada_em: null, resultado: null });
    return { rows: [{ id, expira_em: new Date(AGORA.getTime() + 30 * 60_000) }] };
  }
  if (s.startsWith("with p as (")) {
    // O comando único do gravar (lote3): para estas ações só devolve o estado da prévia (pronta = só lote).
    const v = previas.get(String(p[1]));
    return { rows: v ? [{ acao: v.acao, gravada_em: v.gravada_em, resultado: v.resultado, vencida: false, pronta: false, tomado: null, tomado_codigo: null, gravadas: "0", novo: null, marcadas: "0" }] : [] };
  }
  if (s.startsWith("select id, acao, dados, fotos, gravada_em, resultado")) {
    const v = previas.get(String(p[1]));
    return { rows: v ? [{ ...v, fotos: [], vencida: false }] : [] };
  }
  if (s.startsWith("update public.acervo_previas set gravada_em")) {
    const v = previas.get(String(p[0]))!; v.gravada_em = new Date(); v.resultado = JSON.parse(String(p[1]));
    return { rows: [] };
  }
  if (s.includes("from public.acervo_reservas r join public.acervo_pecas ap")) {
    const r = reservas.find((x) => x.id === p[1]);
    return { rows: r ? [{ ...r, codigo: peca.codigo }] : [] };
  }
  if (s.startsWith("select id, peca_id, status, retirada::text, devolucao::text from public.acervo_reservas")) {
    const r = reservas.find((x) => x.id === p[1]);
    return { rows: r ? [{ ...r }] : [] };
  }
  if (s.includes("from public.acervo_reservas") && s.includes("retirada <= $4::date")) {
    const [, pecaId, retirada, devolucao, ignorar] = p as [unknown, string, string, string, string | null];
    return {
      rows: reservas
        .filter((x) => x.peca_id === pecaId && x.status === "ativa" && x.retirada <= devolucao && x.devolucao >= retirada && x.id !== ignorar)
        .map((x) => ({ reserva_id: x.id, data_evento: x.data_evento, retirada: x.retirada, devolucao: x.devolucao, cliente: x.cliente })),
    };
  }
  if (s.includes("from public.acervo_reservas") && s.includes("status = 'ativa' order by retirada")) {
    return { rows: reservas.filter((x) => x.peca_id === p[1] && x.status === "ativa").map((x) => ({ reserva_id: x.id, ...x })) };
  }
  if (s.startsWith("insert into public.acervo_reservas")) {
    const id = uuid();
    reservas.push({ id, peca_id: String(p[1]), status: "ativa", data_evento: String(p[2]), retirada: String(p[3]), devolucao: String(p[4]), cliente: (p[5] as string) ?? null });
    return { rows: [{ id }] };
  }
  if (s.startsWith("update public.acervo_reservas set retirada")) {
    const r = reservas.find((x) => x.id === p[1])!; r.retirada = String(p[2]); r.devolucao = String(p[3]);
    return { rows: [] };
  }
  if (s.startsWith("update public.acervo_pecas set vendida_com_entrega_em")) {
    peca.vendida_com_entrega_em = p[2] ? AGORA.toISOString() : null;
    peca.publicada = p[3]; return { rows: [] };
  }
  if (s.startsWith("update public.catalog_products set ativo = false")) { catalogoAtivo = false; return { rows: [] }; }
  throw new Error(`consulta não esperada no dublê: ${s.slice(0, 120)}`);
}
const db = { query: vi.fn(async (sql: string, p?: unknown[]) => query(sql, p)), connect: vi.fn(async () => ({ query: async (sql: string, p?: unknown[]) => query(sql, p), release: () => undefined })) } as never;

const reservaDe = (id: string, retirada: string, devolucao: string, data_evento: string, status = "ativa"): Reserva =>
  ({ id, peca_id: PECA, status, data_evento, retirada, devolucao, cliente: "Cliente X" });

beforeEach(() => {
  n = 100;
  peca = { id: PECA, codigo: "A-0007", modelo: "Longo", cor: "azul", tamanho: "M", uso: "ambos", preco_venda_cents: "90000", preco_locacao_cents: "25000", descricao: null, observacoes: null, status: "disponivel", publicada: true, vezes_alugada: 0, vendida_com_entrega_em: null, n_fotos: 1 };
  reservas = [];
  previas = new Map();
  catalogoAtivo = true;
});

describe("datas combinadas (previa_reserva com retirada e devolução)", () => {
  it("a régua é a da CHECK da 9006: retirada <= festa < devolução", () => {
    expect(datasCombinadasValidas("2026-12-12", "2026-12-09", "2026-12-14")).toBe(true);
    expect(datasCombinadasValidas("2026-12-12", "2026-12-12", "2026-12-13")).toBe(true);
    expect(datasCombinadasValidas("2026-12-12", "2026-12-13", "2026-12-14"), "retirada depois da festa").toBe(false);
    expect(datasCombinadasValidas("2026-12-12", "2026-12-09", "2026-12-12"), "devolução no dia da festa").toBe(false);
    expect(datasCombinadasValidas("2026-12-12", "2026-12-14", "2026-12-09"), "devolução antes da retirada").toBe(false);
  });

  it("quarta para a festa de sábado: grava as datas combinadas, não as da regra", async () => {
    const pv = await previaReserva(db, ORG, { codigo: "a-0007", data_evento: "2026-12-12", retirada: "2026-12-09", devolucao: "2026-12-14" }, "tok", AGORA);
    expect(pv).toMatchObject({ ok: true, vai_gravar: { retirada: "2026-12-09", devolucao: "2026-12-14", datas_combinadas: true } });
    const g = await gravarPrevia(db, ORG, (pv as { id_previa: string }).id_previa);
    expect(g).toMatchObject({ ok: true, acao: "reserva", repetido: false });
    expect(reservas[0]).toMatchObject({ retirada: "2026-12-09", devolucao: "2026-12-14", data_evento: "2026-12-12" });
  });

  it("sem as datas, segue a regra de sempre (retira 1 dia antes)", async () => {
    const pv = await previaReserva(db, ORG, { codigo: "A-0007", data_evento: "2026-12-12" }, "tok", AGORA);
    expect(pv).toMatchObject({ ok: true, vai_gravar: { retirada: "2026-12-11", datas_combinadas: false } });
  });

  it("datas inválidas dão 422 datas_invalidas (devolução antes da retirada, só uma das duas)", async () => {
    for (const e of [{ retirada: "2026-12-14", devolucao: "2026-12-09" }, { retirada: "2026-12-09" }, { devolucao: "2026-12-14" }, { retirada: "2026-12-09", devolucao: "2026-12-12" }]) {
      const r = await previaReserva(db, ORG, { codigo: "A-0007", data_evento: "2026-12-12", ...e }, "tok", AGORA);
      expect(r, JSON.stringify(e)).toMatchObject({ ok: false, erro: "datas_invalidas", status: 422 });
    }
    expect(previas.size).toBe(0);
  });

  it("choque com outra reserva nas datas combinadas: 409 peca_ocupada com os conflitos", async () => {
    reservas.push(reservaDe("r-outra", "2026-12-13", "2026-12-16", "2026-12-15"));
    const r = await previaReserva(db, ORG, { codigo: "A-0007", data_evento: "2026-12-12", retirada: "2026-12-09", devolucao: "2026-12-14" }, "tok", AGORA);
    expect(r).toMatchObject({ ok: false, erro: "peca_ocupada", status: 409 });
    expect((r as unknown as { extra: { conflitos: unknown[] } }).extra.conflitos).toHaveLength(1);
  });
});

describe("previa_datas_reserva", () => {
  beforeEach(() => reservas.push(reservaDe("r-1", "2026-12-11", "2026-12-14", "2026-12-12")));

  it("muda as datas de uma reserva ativa; a própria reserva não conta como choque", async () => {
    const pv = await previaDatasReserva(db, ORG, { reserva_id: "r-1", retirada: "2026-12-09", devolucao: "2026-12-14" }, "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { antes: { retirada: "2026-12-11" }, depois: { retirada: "2026-12-09" } } });
    const id = (pv as { id_previa: string }).id_previa;
    expect(await gravarPrevia(db, ORG, id)).toMatchObject({ ok: true, acao: "datas_reserva", repetido: false });
    expect(reservas[0]).toMatchObject({ retirada: "2026-12-09", devolucao: "2026-12-14" });
    expect(await gravarPrevia(db, ORG, id), "gravar de novo não muda nada").toMatchObject({ ok: true, repetido: true });
  });

  it("erros: reserva inexistente ou cancelada 404, nada_muda, datas_invalidas e peca_ocupada", async () => {
    expect(await previaDatasReserva(db, ORG, { reserva_id: "nao-existe", retirada: "2026-12-09", devolucao: "2026-12-14" }, "tok")).toMatchObject({ erro: "reserva_inexistente", status: 404 });
    reservas.push(reservaDe("r-cancelada", "2026-12-20", "2026-12-22", "2026-12-21", "cancelada"));
    expect(await previaDatasReserva(db, ORG, { reserva_id: "r-cancelada", retirada: "2026-12-19", devolucao: "2026-12-22" }, "tok")).toMatchObject({ erro: "reserva_inexistente" });
    expect(await previaDatasReserva(db, ORG, { reserva_id: "r-1", retirada: "2026-12-11", devolucao: "2026-12-14" }, "tok")).toMatchObject({ erro: "nada_muda", status: 422 });
    expect(await previaDatasReserva(db, ORG, { reserva_id: "r-1", retirada: "2026-12-14", devolucao: "2026-12-10" }, "tok")).toMatchObject({ erro: "datas_invalidas", status: 422 });
    reservas.push(reservaDe("r-2", "2026-12-15", "2026-12-17", "2026-12-16"));
    expect(await previaDatasReserva(db, ORG, { reserva_id: "r-1", retirada: "2026-12-11", devolucao: "2026-12-15" }, "tok")).toMatchObject({ erro: "peca_ocupada", status: 409 });
  });

  it("se outra reserva entrou no período depois da prévia, o gravar recusa", async () => {
    const pv = await previaDatasReserva(db, ORG, { reserva_id: "r-1", retirada: "2026-12-11", devolucao: "2026-12-16" }, "tok");
    reservas.push(reservaDe("r-nova", "2026-12-15", "2026-12-17", "2026-12-16"));
    expect(await gravarPrevia(db, ORG, (pv as { id_previa: string }).id_previa)).toMatchObject({ ok: false, erro: "mudou_desde_a_previa" });
    expect(reservas[0]!.devolucao).toBe("2026-12-14");
  });
});

describe("peça vendida com entrega depois (marca da 9007)", () => {
  it("marcar: despublica, mostra as reservas que seguem e barra reserva nova", async () => {
    reservas.push(reservaDe("r-1", "2026-12-11", "2026-12-14", "2026-12-12"));
    const pv = await previaVendaComEntrega(db, ORG, "A-0007", true, "vendida para a Ana, entrega dia 15", "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { marcar: true, despublica: true } });
    expect((pv as unknown as { vai_gravar: { reservas_que_seguem: unknown[] } }).vai_gravar.reservas_que_seguem).toHaveLength(1);
    expect(await gravarPrevia(db, ORG, (pv as { id_previa: string }).id_previa)).toMatchObject({ ok: true, acao: "venda_com_entrega" });
    expect(peca.vendida_com_entrega_em).not.toBeNull();
    expect(peca.publicada).toBe(false);
    expect(catalogoAtivo).toBe(false);

    const nova = await previaReserva(db, ORG, { codigo: "A-0007", data_evento: "2026-12-20" }, "tok", AGORA);
    expect(nova).toMatchObject({ ok: false, erro: "peca_vendida", status: 409 });
    expect(await previaPublicar(db, ORG, "A-0007", true, "tok")).toMatchObject({ ok: false, erro: "peca_vendida" });
    // a locação que já existia segue, e pode até mudar de datas
    expect(reservas[0]!.status).toBe("ativa");
    expect(await previaDatasReserva(db, ORG, { reserva_id: "r-1", retirada: "2026-12-10", devolucao: "2026-12-14" }, "tok")).toMatchObject({ ok: true });
  });

  it("reserva com prévia feita antes da marca não grava depois dela", async () => {
    const pv = await previaReserva(db, ORG, { codigo: "A-0007", data_evento: "2026-12-20" }, "tok", AGORA);
    peca.vendida_com_entrega_em = AGORA.toISOString();
    expect(await gravarPrevia(db, ORG, (pv as { id_previa: string }).id_previa)).toMatchObject({ ok: false, erro: "mudou_desde_a_previa" });
    expect(reservas).toHaveLength(0);
  });

  it("nada_muda, só de locação e desmarcar", async () => {
    expect(await previaVendaComEntrega(db, ORG, "A-0007", false, null, "tok")).toMatchObject({ erro: "nada_muda" });
    peca.uso = "locacao";
    expect(await previaVendaComEntrega(db, ORG, "A-0007", true, null, "tok")).toMatchObject({ erro: "peca_so_de_locacao" });
    peca.uso = "ambos"; peca.vendida_com_entrega_em = AGORA.toISOString();
    const pv = await previaVendaComEntrega(db, ORG, "A-0007", false, "a venda desfez", "tok");
    expect(pv).toMatchObject({ ok: true, vai_gravar: { marcar: false, despublica: false } });
    await gravarPrevia(db, ORG, (pv as { id_previa: string }).id_previa);
    expect(peca.vendida_com_entrega_em).toBeNull();
  });
});

describe("CERCA: 9007 e rota", () => {
  const RAIZ = process.cwd();
  const nome = readdirSync(path.join(RAIZ, "supabase/migrations")).find((x) => /_9007_acervo/.test(x));
  const sql = readFileSync(path.join(RAIZ, "supabase/migrations", nome ?? "inexistente"), "utf8");
  const baseline = readFileSync(path.join(RAIZ, "supabase/baseline.sql"), "utf8");
  it("a CHECK das ações e a coluna da marca estão na migration e no baseline", () => {
    for (const fonte of [sql, baseline]) {
      expect(fonte).toContain("'datas_reserva', 'venda_com_entrega'");
      expect(fonte).toContain("add column if not exists vendida_com_entrega_em timestamptz");
    }
  });
  it("a rota aceita as ações novas e as datas na previa_reserva", () => {
    const rota = readFileSync(path.join(RAIZ, "app/api/v1/acervo/route.ts"), "utf8");
    expect(rota).toContain('z.literal("previa_datas_reserva")');
    expect(rota).toContain('z.literal("previa_venda_com_entrega")');
    expect(rota).toMatch(/retirada: data\.nullable\(\)\.optional\(\)/);
  });
});

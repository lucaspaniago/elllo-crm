import { describe, expect, it, vi } from "vitest";

/**
 * O CONTATO INDICADO: número escrito pelo contato, procura sem duplicar (com e sem o 9,
 * ficha com vários telefones, fila da prospecção), entra na campanha do MESMO canal com
 * o contexto de quem indicou, e a campanha terminada volta a andar.
 */
vi.mock("@/lib/leads/agent-activity", () => ({
  emitAgentActivityForContact: vi.fn(async () => ({ routed: true, leadId: "lead-1" })),
}));

const { registrarIndicacao, telefoneDoTexto, telefonesNoTexto } = await import("./indicado");
const { dispensaAprovacaoDaPrevia, ehIndicacao } = await import("./indicacao-na-fila");

type Chamada = { sql: string; params: unknown[] };

function banco(opcoes: {
  recebidas?: string[];
  contatoExistente?: boolean;
  naFila?: boolean;
  campanha?: { id: string; status: string } | null;
}) {
  const chamadas: Chamada[] = [];
  const db = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      chamadas.push({ sql, params });
      if (sql.includes("direction = 'inbound'")) {
        return { rows: (opcoes.recebidas ?? []).map((body) => ({ body, media_derived_text: null })) };
      }
      if (sql.includes("select ct.email_normalized")) return { rows: [] };
      if (sql.includes("from contact_phones")) return { rows: opcoes.contatoExistente ? [{ id: "ct-velho" }] : [] };
      if (sql.includes("from prospecting_candidates where")) return { rows: opcoes.naFila ? [{ id: "pc-1" }] : [] };
      if (sql.includes("from prospecting_campaigns pc")) return { rows: opcoes.campanha ? [opcoes.campanha] : [] };
      if (sql.includes("insert into prospecting_candidates")) return { rows: [{ id: "pc-novo" }] };
      return { rows: [] };
    }),
  };
  return { db: db as never, chamadas };
}

const base = {
  organizationId: "org-1",
  conversationId: "cv-1",
  contactId: "ct-1",
  agentId: "ag-1",
  quemPassou: "a Rafaela, da recepção da Integrare",
  agora: new Date("2026-12-03T17:05:00Z"),
};

describe("telefone escrito", () => {
  it("normaliza com DDD e põe o nono dígito", () => {
    expect(telefoneDoTexto("(67) 9999-1234")).toBe("+5567999991234");
    expect(telefoneDoTexto("67 99999-1234")).toBe("+5567999991234");
    expect(telefoneDoTexto("1234")).toBeNull();
    expect(telefonesNoTexto("o dono é o Carlos, 67 99999-1234, chama ele")).toEqual(["+5567999991234"]);
  });
});

describe("registrarIndicacao", () => {
  it("número que o contato não escreveu é recusado", async () => {
    const { db } = banco({ recebidas: ["fala com a direção"], campanha: { id: "camp", status: "running" } });
    const r = await registrarIndicacao(db, { ...base, telefone: "67999991234" });
    expect(r).toMatchObject({ ok: false, codigo: "telefone_desconhecido" });
  });

  it("número novo entra na fila da campanha com o contexto de quem indicou", async () => {
    const { db, chamadas } = banco({
      recebidas: ["O dono é o Carlos: (67) 9999-1234"],
      campanha: { id: "camp", status: "running" },
    });
    const r = await registrarIndicacao(db, { ...base, telefone: "(67) 99999-1234", nome: "Carlos", cargo: "dono" });
    expect(r).toEqual({ ok: true, caminho: "na_fila", telefone: "+5567999991234", candidatoId: "pc-novo", campanha: "camp" });
    const ins = chamadas.find((c) => c.sql.includes("insert into prospecting_candidates"))!;
    expect(ins.params.slice(0, 4)).toEqual(["org-1", "camp", "indicacao:+5567999991234", "+5567999991234"]);
    const data = JSON.parse(String(ins.params[4]));
    expect(data.contexto_da_equipe.contexto).toContain("a Rafaela, da recepção da Integrare passou este contato");
    expect(ehIndicacao(data)).toBe(true);
    // a busca usou as DUAS grafias (com e sem o 9)
    const busca = chamadas.find((c) => c.sql.includes("from contact_phones"))!;
    expect(busca.params[1]).toEqual(["+5567999991234", "+556799991234"]);
    expect(chamadas.some((c) => c.sql.includes("update prospecting_campaigns"))).toBe(false);
  });

  it("já é contato (por outra grafia): não aborda e anota", async () => {
    const { db, chamadas } = banco({
      recebidas: ["liga no 67 99999-1234"],
      contatoExistente: true,
      campanha: { id: "camp", status: "running" },
    });
    const r = await registrarIndicacao(db, { ...base, telefone: "6799991234" });
    expect(r).toMatchObject({ ok: true, caminho: "ja_existe", onde: "contato", contatoId: "ct-velho" });
    expect(chamadas.some((c) => c.sql.includes("insert into prospecting_candidates"))).toBe(false);
  });

  it("já está na fila da prospecção: não duplica", async () => {
    const { db, chamadas } = banco({ recebidas: ["67999991234"], naFila: true, campanha: { id: "camp", status: "running" } });
    expect(await registrarIndicacao(db, { ...base, telefone: "67999991234" })).toMatchObject({ caminho: "ja_existe", onde: "prospeccao" });
    expect(chamadas.some((c) => c.sql.includes("insert into prospecting_candidates"))).toBe(false);
  });

  it("campanha que terminou a fila volta a andar; pausada continua pausada", async () => {
    const terminada = banco({ recebidas: ["67999991234"], campanha: { id: "camp", status: "completed" } });
    await registrarIndicacao(terminada.db, { ...base, telefone: "67999991234" });
    expect(terminada.chamadas.some((c) => c.sql.includes("set status = 'running'"))).toBe(true);
    const pausada = banco({ recebidas: ["67999991234"], campanha: { id: "camp", status: "paused" } });
    await registrarIndicacao(pausada.db, { ...base, telefone: "67999991234" });
    expect(pausada.chamadas.some((c) => c.sql.includes("update prospecting_campaigns"))).toBe(false);
  });

  it("sem campanha no canal: recusa", async () => {
    const { db } = banco({ recebidas: ["67999991234"], campanha: null });
    expect(await registrarIndicacao(db, { ...base, telefone: "67999991234" })).toMatchObject({ ok: false, codigo: "sem_campanha" });
  });

  it("e-mail que o contato não escreveu é recusado", async () => {
    const { db } = banco({ recebidas: ["manda pra direção"] });
    expect(await registrarIndicacao(db, { ...base, email: "direcao@x.com.br" })).toMatchObject({
      ok: false,
      codigo: "endereco_desconhecido",
    });
  });
});

describe("fila da prospecção", () => {
  it("só dispensa a prévia de indicado na organização ligada", () => {
    const data = { indicacao: { quem_passou: "x" } };
    expect(dispensaAprovacaoDaPrevia("org-1", data, { CONTATO_INDICADO_ORGS: "org-1" } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(dispensaAprovacaoDaPrevia("org-2", data, { CONTATO_INDICADO_ORGS: "org-1" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(dispensaAprovacaoDaPrevia("org-1", { name: "x" }, { CONTATO_INDICADO_ORGS: "org-1" } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });
});

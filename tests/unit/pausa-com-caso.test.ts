import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A PAUSA COM CASO (fork elllo, pausa-com-caso): na organização em
 * `PAUSA_COM_CASO_ORGS`, a passagem pedida pelo modelo vira caso para o dono + pausa só
 * naquela conversa, e a resposta do dono ao caso solta a pausa antes do `case_reply_turn`.
 * Fora da chave, nada muda.
 */

vi.mock("@/lib/atendimento/fronteira-server", () => ({
  guardServiceEffect: async () => {},
  currentExecutionBoundary: () => null,
}));

const runAgentTurn = vi.fn(async (..._a: unknown[]) => {});
vi.mock("@/lib/agent-engine/agent/inbound-turn", () => ({
  runAgentTurn: (...a: unknown[]) => runAgentTurn(...a),
  ritualBlocks: () => [],
}));

import { pausaComCaso } from "@/lib/escalacao/passagem-vira-caso";
import {
  CHAVE_DA_PAUSA_COM_CASO,
  MOTIVO_DA_PAUSA_COM_CASO,
  abrirCasoEPausar,
  aplicaADescricaoDaPausa,
  casoDaPausa,
  descricaoDaFerramentaDePausa,
  soltarPausaDoCaso,
} from "@/lib/agent-engine/agent/pausa-com-caso";
import { createCaseReplyTurnHandler } from "@/lib/agent-engine/agent/case-reply-turn";

const LUCAS = "4d9f40e1-e122-45a8-8693-7c3527d0fe78";
const OUTRA = "11111111-1111-4111-8111-111111111111";
const CONVERSA = "22222222-2222-4222-8222-222222222222";
const CASO = "33333333-3333-4333-8333-333333333333";

type Consulta = { sql: string; params: unknown[] };

/** Um pool que registra as consultas e responde por um roteiro simples. */
function poolFalso(roteiro: {
  avisoLigado?: boolean;
  casoAberto?: string | null;
  conversaPausada?: boolean;
  pausaSolta?: boolean;
  casoDoReply?: { status: string } | null;
}) {
  const consultas: Consulta[] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      consultas.push({ sql, params });
      if (sql.includes("from config_aviso_de_caso")) {
        return { rows: roteiro.avisoLigado === undefined ? [] : [{ ligado: roteiro.avisoLigado }] };
      }
      if (sql.includes("insert into agent_cases")) {
        return { rows: roteiro.casoAberto ? [{ case_id: roteiro.casoAberto }] : [] };
      }
      if (sql.includes("set bot_silenced_until = 'infinity'")) {
        return { rows: roteiro.conversaPausada === false ? [] : [{ id: CONVERSA }] };
      }
      if (sql.includes("set bot_silenced_until = null")) {
        return { rows: roteiro.pausaSolta ? [{ id: CONVERSA }] : [] };
      }
      if (sql.includes("from agent_cases ac")) {
        const c = roteiro.casoDoReply;
        return {
          rows: c ? [{ status: c.status, conversation_id: CONVERSA, channel_session_id: "sessao-1" }] : [],
        };
      }
      return { rows: [] };
    },
    // Desde a v1.151 (#6247) o `openCase` do autor abre o caso numa transação com trava
    // por conversa (`db.connect()`); o cliente do dublê registra no mesmo roteiro.
    async connect() {
      return { query: pool.query, release() {} };
    },
  };
  return { pool, consultas };
}

const DECLARADO = {
  motivo_codigo: "requested_human",
  por_que: "o cliente ameaçou processar a empresa",
  cliente_quer: "o reembolso do pedido",
  o_que_tentei: [{ o_que: "expliquei a política", desfecho: "ele não aceitou" }],
};

describe("a chave PAUSA_COM_CASO_ORGS", () => {
  it("liga só para quem está na lista", () => {
    const env = { PAUSA_COM_CASO_ORGS: ` ${LUCAS} ,` } as unknown as NodeJS.ProcessEnv;
    expect(pausaComCaso(LUCAS, env)).toBe(true);
    expect(pausaComCaso(OUTRA, env)).toBe(false);
  });
  it("vazia ou ausente = o comportamento de sempre", () => {
    expect(pausaComCaso(LUCAS, {} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(pausaComCaso(LUCAS, { PAUSA_COM_CASO_ORGS: "" } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("a descrição da ferramenta", () => {
  it("ligada: troca a descrição e mantém o resto da ferramenta", () => {
    const schema = { campos: true };
    const rawTools: Record<string, unknown> = {
      request_human_handoff: { description: "Passa a conversa para um ATENDENTE HUMANO", inputSchema: schema },
    };
    aplicaADescricaoDaPausa(rawTools);
    const f = rawTools.request_human_handoff as { description: string; inputSchema: unknown };
    expect(f.description).toBe(descricaoDaFerramentaDePausa());
    expect(f.description).toMatch(/PAUSA você nesta conversa/);
    expect(f.description).toMatch(/ameaça ou ofensa, reclamação séria, assunto jurídico/);
    expect(f.inputSchema).toBe(schema);
  });
  it("sem a ferramenta no turno (tela desligou a passagem): não cria nada", () => {
    const rawTools: Record<string, unknown> = {};
    aplicaADescricaoDaPausa(rawTools);
    expect(rawTools).toEqual({});
  });
});

describe("os campos do caso", () => {
  it("leva o porquê, o que a pessoa quer e o que já foi tentado; o aviso ao dono pede decisão", () => {
    const c = casoDaPausa(DECLARADO as never);
    expect(c.title).toBe("Conversa pausada: o cliente ameaçou processar a empresa");
    expect(c.summary).toContain("O que a pessoa quer: o reembolso do pedido");
    expect(c.summary).toContain("O que já tentei: expliquei a política (ele não aceitou)");
    expect(c.blocker).toBe("o cliente ameaçou processar a empresa");
    expect(c.avisoAoDono).toMatchObject({
      aviso_ao_dono: "Pausei a conversa e espero a sua orientação: o cliente ameaçou processar a empresa",
      aviso_acao: "decidir",
    });
  });
  it("sem nada declarado ainda abre um caso legível", () => {
    const c = casoDaPausa({} as never);
    expect(c.title).toBe("Conversa pausada à espera da sua orientação");
    expect(c.summary).toBe("A assistente pausou a conversa.");
    expect(c.blocker.length).toBeGreaterThan(0);
  });
});

describe("abrirCasoEPausar", () => {
  const ids = { tenantId: LUCAS, conversationId: CONVERSA, agentId: "agente-1" };

  it("abre o caso e pausa SÓ a conversa — sem force_human, sem fila e sem linha de passagem", async () => {
    const { pool, consultas } = poolFalso({ avisoLigado: true, casoAberto: CASO });
    const r = await abrirCasoEPausar(pool as never, ids, DECLARADO, { contact_name: "Maria" });
    expect(r).toEqual({ ok: true, caseId: CASO, pausada: true });

    const insercao = consultas.find((c) => c.sql.includes("insert into agent_cases"));
    expect(insercao?.params[0]).toBe(LUCAS);
    expect(insercao?.params[1]).toBe(CONVERSA);
    const snapshot = JSON.parse(String(insercao?.params[6])) as Record<string, unknown>;
    expect(snapshot).toMatchObject({ contact_name: "Maria", aviso_acao: "decidir", pausa_com_caso: true });

    const pausa = consultas.find((c) => c.sql.includes("set bot_silenced_until = 'infinity'"));
    expect(pausa?.params).toEqual([LUCAS, CONVERSA, MOTIVO_DA_PAUSA_COM_CASO, CHAVE_DA_PAUSA_COM_CASO, CASO]);
    // Não pisa num silêncio sem prazo de outra pessoa.
    expect(pausa?.sql).toMatch(/bot_silenced_until is null or bot_silenced_until < 'infinity'/);

    const tudo = consultas.map((c) => c.sql).join("\n");
    expect(tudo).not.toMatch(/force_human/);
    expect(tudo).not.toMatch(/passagens_de_atendimento/);
    expect(tudo).not.toMatch(/'pending'/);
    expect(tudo).not.toMatch(/agent_inbox_items/);
  });

  it("aviso de caso desligado: não abre caso nem pausa — a passagem de sempre segue", async () => {
    const { pool, consultas } = poolFalso({ avisoLigado: false });
    const r = await abrirCasoEPausar(pool as never, ids, DECLARADO, {});
    expect(r).toEqual({ ok: false, fallback: "aviso_de_caso_desligado" });
    expect(consultas.some((c) => c.sql.includes("insert into agent_cases"))).toBe(false);
    expect(consultas.some((c) => c.sql.includes("update conversations"))).toBe(false);
  });

  it("caso já aberto na conversa: não pausa — a passagem de sempre segue", async () => {
    const { pool, consultas } = poolFalso({ avisoLigado: true, casoAberto: null });
    const r = await abrirCasoEPausar(pool as never, ids, DECLARADO, {});
    expect(r).toEqual({ ok: false, fallback: "caso_ja_aberto" });
    expect(consultas.some((c) => c.sql.includes("update conversations"))).toBe(false);
  });

  it("silêncio sem prazo já em vigor: o caso abre, a pausa não é gravada", async () => {
    const { pool } = poolFalso({ avisoLigado: true, casoAberto: CASO, conversaPausada: false });
    expect(await abrirCasoEPausar(pool as never, ids, DECLARADO, {})).toEqual({
      ok: true,
      caseId: CASO,
      pausada: false,
    });
  });

  it("payload fora da whitelist vira erro de ensino, sem tocar no banco", async () => {
    const { pool, consultas } = poolFalso({ avisoLigado: true, casoAberto: CASO });
    const r = await abrirCasoEPausar(pool as never, ids, { ...DECLARADO, lead_id: "x" }, {});
    expect(r).toMatchObject({ ok: false, error: { code: "invalid_payload" } });
    expect(consultas).toHaveLength(0);
  });
});

describe("soltarPausaDoCaso", () => {
  it("só solta a PRÓPRIA pausa: mesmo caso e o motivo da pausa ainda gravado", async () => {
    const { pool, consultas } = poolFalso({ pausaSolta: true });
    expect(
      await soltarPausaDoCaso(pool as never, { organizationId: LUCAS, conversationId: CONVERSA, caseId: CASO }),
    ).toBe(true);
    const q = consultas[0]!;
    expect(q.sql).toMatch(/last_handoff_reason = \$4/);
    expect(q.sql).toMatch(/metadata -> \$3::text ->> 'case_id' = \$5::text/);
    expect(q.params).toEqual([LUCAS, CONVERSA, CHAVE_DA_PAUSA_COM_CASO, MOTIVO_DA_PAUSA_COM_CASO, CASO]);
  });
});

describe("a resposta do dono ao caso (case_reply_turn)", () => {
  const ORIGINAL = process.env.PAUSA_COM_CASO_ORGS;
  const deps = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as never;
  const job = (org: string) =>
    ({
      id: "job-1",
      organization_id: org,
      contact_id: "contato-1",
      kind: "case_reply_turn",
      payload: { case_id: CASO, action: "resolved", body: "Pode oferecer o reembolso." },
    }) as never;

  beforeEach(() => runAgentTurn.mockClear());
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.PAUSA_COM_CASO_ORGS;
    else process.env.PAUSA_COM_CASO_ORGS = ORIGINAL;
  });

  it("ligada: a pausa do caso sai ANTES de o turno rodar", async () => {
    process.env.PAUSA_COM_CASO_ORGS = LUCAS;
    const { pool, consultas } = poolFalso({ casoDoReply: { status: "resolved" }, pausaSolta: true });
    let soltaAntesDoTurno = false;
    runAgentTurn.mockImplementationOnce(async () => {
      soltaAntesDoTurno = consultas.some((c) => c.sql.includes("set bot_silenced_until = null"));
    });
    await createCaseReplyTurnHandler(deps)(job(LUCAS), pool as never, { workerId: "w" });
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
    expect(soltaAntesDoTurno).toBe(true);
    const solta = consultas.find((c) => c.sql.includes("set bot_silenced_until = null"));
    expect(solta?.params).toEqual([LUCAS, CONVERSA, CHAVE_DA_PAUSA_COM_CASO, MOTIVO_DA_PAUSA_COM_CASO, CASO]);
  });

  it("desligada: nenhuma consulta a mais, o turno de sempre", async () => {
    delete process.env.PAUSA_COM_CASO_ORGS;
    const { pool, consultas } = poolFalso({ casoDoReply: { status: "resolved" } });
    await createCaseReplyTurnHandler(deps)(job(OUTRA), pool as never, { workerId: "w" });
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
    expect(consultas.some((c) => c.sql.includes("update conversations"))).toBe(false);
  });

  it("ligada, mas o caso não está no estado da resposta: no-op, sem soltar nada", async () => {
    process.env.PAUSA_COM_CASO_ORGS = LUCAS;
    const { pool, consultas } = poolFalso({ casoDoReply: { status: "awaiting_human" } });
    await createCaseReplyTurnHandler(deps)(job(LUCAS), pool as never, { workerId: "w" });
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(consultas.some((c) => c.sql.includes("update conversations"))).toBe(false);
  });
});

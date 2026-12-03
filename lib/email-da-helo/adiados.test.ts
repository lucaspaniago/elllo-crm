import { describe, expect, it, vi } from "vitest";

/**
 * O ADIADO: o e-mail que não saiu fica guardado, sai sozinho em horário útil, e o que não
 * adianta repetir (ou que falhou 5 vezes) muda de estado em vez de sumir.
 */
vi.mock("./config", async () => {
  const real = await vi.importActual<typeof import("./config")>("./config");
  return {
    ...real,
    carregarConfigDoEmail: vi.fn(async () => ({ ok: true, config: { fuso: "America/Campo_Grande" } })),
  };
});

const { emHorarioUtil, registrarAdiado, rodadaDosAdiados, EVENTO_ADIADO } = await import("./adiados");

const LIGADO = { EMAIL_DA_HELO_ORGS: "org-1" } as unknown as NodeJS.ProcessEnv;
// quinta 03/12/2026 14:00 em Campo Grande (UTC-4)
const UTIL = new Date("2026-12-03T18:00:00Z");

function banco(abertos: Array<{ id: string; tentativas?: number }>, jaAberto = false) {
  const chamadas: { sql: string; params: unknown[] }[] = [];
  const db = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      chamadas.push({ sql, params });
      if (sql.includes("metadata->>'estado' = 'aberto'") && sql.includes("payload->>'conversation_id'")) {
        return { rows: jaAberto ? [{ id: "a-velho" }] : [] };
      }
      if (sql.includes("select id, organization_id, payload, metadata")) {
        return {
          rows: abertos.map((a) => ({
            id: a.id,
            organization_id: "org-1",
            payload: { conversation_id: "cv-1", contact_id: "ct-1", agent_id: "ag-1", para: "x@y.com", motivo: "abordagem" },
            metadata: { tentativas: a.tentativas ?? 0 },
          })),
        };
      }
      return { rows: [] };
    }),
  };
  return { db: db as never, chamadas };
}

const dados = {
  tenantId: "org-1", agentId: "ag-1", conversationId: "cv-1", contactId: "ct-1",
  para: "x@y.com", motivo: "abordagem" as const, instrucao: null, emRespostaA: null,
};

describe("horário útil", () => {
  it("seg-sex, 9h-17h no fuso", () => {
    expect(emHorarioUtil(UTIL, "America/Campo_Grande")).toBe(true);
    expect(emHorarioUtil(new Date("2026-12-03T22:30:00Z"), "America/Campo_Grande")).toBe(false); // 18h30
    expect(emHorarioUtil(new Date("2026-12-05T15:00:00Z"), "America/Campo_Grande")).toBe(false); // sábado
  });
});

describe("registrarAdiado", () => {
  it("grava um adiado aberto; o mesmo pedido aberto não duplica", async () => {
    const novo = banco([]);
    expect(await registrarAdiado(novo.db, dados, "limite_do_dia")).toBe("novo");
    const ins = novo.chamadas.find((c) => c.sql.includes("insert into event_log"))!;
    expect(ins.params[1]).toBe(EVENTO_ADIADO);
    expect(JSON.parse(String(ins.params[4]))).toMatchObject({ estado: "aberto", tentativas: 0, primeiro_codigo: "limite_do_dia" });
    const dup = banco([], true);
    expect(await registrarAdiado(dup.db, dados, "limite_do_dia")).toBe("ja_aberto");
    expect(dup.chamadas.some((c) => c.sql.includes("insert into event_log"))).toBe(false);
  });
});

describe("rodadaDosAdiados", () => {
  it("fora do horário útil ou em ensaio: não tenta", async () => {
    const { db } = banco([{ id: "a1" }]);
    const executar = vi.fn();
    await rodadaDosAdiados(db, executar, { fonte: LIGADO, agora: new Date("2026-12-05T15:00:00Z") });
    await rodadaDosAdiados(db, executar, { fonte: { ...LIGADO, EMAIL_DA_HELO_ENSAIO: "1" } as NodeJS.ProcessEnv, agora: UTIL });
    expect(executar).not.toHaveBeenCalled();
  });

  it("saiu: enviado; não adianta repetir: descartado; 5ª falha: falhou", async () => {
    const { db, chamadas } = banco([{ id: "a1" }, { id: "a2" }, { id: "a3", tentativas: 4 }]);
    const executar = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, codigo: "ja_abordado", mensagem: "" })
      .mockResolvedValueOnce({ ok: false, codigo: "entrega_falhou", mensagem: "" });
    const r = await rodadaDosAdiados(db, executar, { fonte: LIGADO, agora: UTIL });
    expect(r).toEqual({ enviados: 1, descartados: 1, falhos: 1, esperando: 0 });
    expect(executar.mock.calls[0]?.[0]).toMatchObject({ deAdiado: true, para: "x@y.com", conversationId: "cv-1" });
    const estados = chamadas.filter((c) => c.sql.startsWith("update event_log")).map((c) => JSON.parse(String(c.params[1])).estado);
    expect(estados).toEqual(["enviado", "descartado", "falhou"]);
  });

  it("limite do dia: para a rodada e o adiado continua aberto", async () => {
    const { db } = banco([{ id: "a1" }, { id: "a2" }]);
    const executar = vi.fn().mockResolvedValue({ ok: false, codigo: "limite_do_dia", mensagem: "" });
    const r = await rodadaDosAdiados(db, executar, { fonte: LIGADO, agora: UTIL });
    expect(executar).toHaveBeenCalledTimes(1);
    expect(r.esperando).toBe(1);
  });
});

import { describe, expect, it, vi } from "vitest";

/**
 * O RASTRO do e-mail: livro-caixa primeiro (é dele que saem os limites), linha de
 * sistema na conversa que não emite evento, contato do destinatário achado ou criado
 * sem duplicar, atividade pelo roteador do motor e vínculo ao negócio.
 */
vi.mock("@/lib/leads/agent-activity", () => ({
  emitAgentActivityForContact: vi.fn(async () => ({ routed: true, leadId: "lead-1" })),
}));

const { emitAgentActivityForContact } = await import("@/lib/leads/agent-activity");
const { acharOuCriarContatoPorEmail, contarEnvios, registrarEnvio, EVENTO_ENVIADO } = await import("./registro");

type Chamada = { sql: string; params: unknown[] };

function bancoFalso(respostas: (sql: string, params: unknown[]) => { rows: unknown[] } | Error) {
  const chamadas: Chamada[] = [];
  const db = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      chamadas.push({ sql, params });
      const r = respostas(sql, params);
      if (r instanceof Error) throw r;
      return r;
    }),
  };
  return { db: db as never, chamadas };
}

const dados = {
  organizationId: "org-1",
  conversationId: "cv-1",
  contactId: "ct-1",
  agentId: "ag-1",
  para: "contato@cliente.com.br",
  assunto: "A apresentação",
  corpo: "Bom dia!\n\nTexto.",
  motivo: "abordagem" as const,
  idDoProvedor: "re-1",
  ensaio: false,
};

describe("registrarEnvio", () => {
  it("grava livro-caixa, conversa (sem evento), contato novo, atividade e vínculo", async () => {
    let criou = false;
    const { db, chamadas } = bancoFalso((sql) => {
      if (sql.includes("from contacts where organization_id = $1 and id = $2")) return { rows: [] };
      if (sql.includes("select id from contacts")) return { rows: criou ? [{ id: "ct-2" }] : [] };
      if (sql.includes("insert into contacts")) {
        criou = true;
        return { rows: [{ id: "ct-2" }] };
      }
      return { rows: [] };
    });
    const r = await registrarEnvio(db, dados);
    expect(r).toEqual({ leadId: "lead-1", destinoContatoId: "ct-2" });

    expect(chamadas[0]?.sql).toContain("insert into event_log");
    expect(chamadas[0]?.params[1]).toBe(EVENTO_ENVIADO);
    expect(chamadas[0]?.sql).toContain("'done'");

    const msg = chamadas.find((c) => c.sql.includes("insert into messages"));
    expect(msg?.sql).toContain("'system', 'outbound', 'sent'");
    const meta = JSON.parse(String(msg?.params[3]));
    expect(meta.historico_importado).toBe("true");
    expect(String(msg?.params[2])).toContain("E-mail enviado para contato@cliente.com.br");

    expect(vi.mocked(emitAgentActivityForContact)).toHaveBeenCalledWith(
      expect.objectContaining({ type: "email_sent", contactId: "ct-1", organizationId: "org-1" }),
    );
    const link = chamadas.find((c) => c.sql.includes("insert into crm_lead_links"));
    expect(link?.params).toEqual(["org-1", "lead-1", "ct-2"]);
  });

  it("e-mail do próprio contato da conversa: não cria outro nem liga a si mesmo", async () => {
    const { db, chamadas } = bancoFalso((sql) =>
      sql.includes("from contacts where organization_id = $1 and id = $2") ? { rows: [{ id: "ct-1" }] } : { rows: [] },
    );
    const r = await registrarEnvio(db, dados);
    expect(r.destinoContatoId).toBe("ct-1");
    expect(chamadas.some((c) => c.sql.includes("insert into contacts"))).toBe(false);
    expect(chamadas.some((c) => c.sql.includes("insert into crm_lead_links"))).toBe(false);
  });

  it("ensaio aparece como ensaio na conversa", async () => {
    const { db, chamadas } = bancoFalso(() => ({ rows: [{ id: "ct-9" }] }));
    await registrarEnvio(db, { ...dados, ensaio: true, idDoProvedor: null });
    const msg = chamadas.find((c) => c.sql.includes("insert into messages"));
    expect(String(msg?.params[2])).toMatch(/^\[ENSAIO, não enviado\]/);
  });
});

describe("acharOuCriarContatoPorEmail", () => {
  it("corrida no índice único (23505): relê e usa o que já existe", async () => {
    let tentativas = 0;
    const { db } = bancoFalso((sql) => {
      if (sql.includes("select id from contacts")) {
        tentativas += 1;
        return { rows: tentativas === 1 ? [] : [{ id: "ct-existente" }] };
      }
      if (sql.includes("insert into contacts")) return Object.assign(new Error("dup"), { code: "23505" });
      return { rows: [] };
    });
    expect(
      await acharOuCriarContatoPorEmail(db, { organizationId: "org-1", email: "a@b.com.br", origemContatoId: "ct-1" }),
    ).toBe("ct-existente");
  });
});

describe("contarEnvios", () => {
  it("lê o livro-caixa da organização, sem ensaio, com o dia do fuso", async () => {
    const { db, chamadas } = bancoFalso(() => ({ rows: [{ destino: "1", hoje_abord: "2", hoje: "4" }] }));
    const c = await contarEnvios(db, { organizationId: "org-1", para: "x@y.com", fuso: "America/Campo_Grande" });
    expect(c).toEqual({ abordagensAoDestino: 1, abordagensHoje: 2, emailsHoje: 4 });
    expect(chamadas[0]?.sql).toContain("'ensaio', 'false') <> 'true'");
    expect(chamadas[0]?.params).toEqual(["org-1", "x@y.com", "America/Campo_Grande", EVENTO_ENVIADO]);
  });
});

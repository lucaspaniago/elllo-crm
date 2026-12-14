import { describe, expect, it, vi } from "vitest";

/**
 * A ENTRADA: e-mail de contato do CRM vira mensagem de entrada na conversa certa (pela
 * ordem: último e-mail enviado, contato com o e-mail, pessoa relacionada ao negócio),
 * uma vez só, com o mesmo pós-entrada do canal; fora da organização ligada, nada.
 */
vi.mock("@/lib/leads/agent-activity", () => ({
  emitAgentActivityForContact: vi.fn(async () => ({ routed: true, leadId: "lead-1" })),
}));
vi.mock("@/lib/channels/pos-entrada", () => ({ aplicarEfeitosPosEntrada: vi.fn(async () => undefined) }));

const { aplicarEfeitosPosEntrada } = await import("@/lib/channels/pos-entrada");
const { emitAgentActivityForContact } = await import("@/lib/leads/agent-activity");
const { conversaDoEmail, corpoDaEntrada, entregarEmail, turnoDeEmail } = await import("./entrada");

const LIGADO = { EMAIL_DA_HELO_ORGS: "org-1" } as unknown as NodeJS.ProcessEnv;
const CONV = { id: "cv-1", contact_id: "ct-1", channel_session_id: "cs-1" };

const email = {
  message_id: "<abc@mail.cliente.com.br>",
  de: "Contato@Cliente.com.br",
  de_nome: "Direção Cliente",
  assunto: "Re: Grade Pronta",
  texto: "Olá Helô, gostamos. Podemos conversar na sexta?",
  recebido_em: "2026-12-04T13:00:00Z",
};

function banco(passo: 1 | 2 | 3 | 0, opcoes: { repetido?: boolean } = {}) {
  const chamadas: { sql: string; params: unknown[] }[] = [];
  let consultas = 0;
  const db = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      chamadas.push({ sql, params });
      if (sql.includes("from conversations cv")) {
        consultas += 1;
        return { rows: consultas === passo ? [CONV] : [] };
      }
      if (sql.includes("insert into messages")) {
        if (opcoes.repetido) throw Object.assign(new Error("dup"), { code: "23505" });
        return { rows: [{ id: "msg-1" }] };
      }
      return { rows: [] };
    }),
  };
  return { db: db as never, chamadas };
}

describe("conversaDoEmail", () => {
  it.each([1, 2, 3] as const)("acha pelo passo %i", async (passo) => {
    const { db } = banco(passo);
    expect(await conversaDoEmail(db, "org-1", "x@y.com")).toEqual({
      conversationId: "cv-1",
      contactId: "ct-1",
      channelSessionId: "cs-1",
    });
  });
  it("ninguém: null", async () => {
    const { db } = banco(0);
    expect(await conversaDoEmail(db, "org-1", "x@y.com")).toBeNull();
  });
});

describe("entregarEmail", () => {
  it("grava a entrada com o e-mail, atividade e o pós-entrada do canal", async () => {
    const { db, chamadas } = banco(1);
    expect(await entregarEmail(db, {} as never, "org-1", email, LIGADO)).toBe("gravado");
    const ins = chamadas.find((c) => c.sql.includes("insert into messages"))!;
    expect(ins.sql).toContain("'text', 'inbound', 'received'");
    expect(ins.params.slice(0, 5)).toEqual(["org-1", "cv-1", "cs-1", "ct-1", "email:<abc@mail.cliente.com.br>"]);
    expect(String(ins.params[5])).toBe(corpoDaEntrada(email));
    expect(String(ins.params[5])).toContain("[E-mail recebido de Direção Cliente <Contato@Cliente.com.br>]");
    expect(JSON.parse(String(ins.params[7])).email_da_helo.recebido.de).toBe("contato@cliente.com.br");
    expect(vi.mocked(emitAgentActivityForContact)).toHaveBeenCalledWith(expect.objectContaining({ type: "email_received" }));
    expect(vi.mocked(aplicarEfeitosPosEntrada)).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ messageId: "msg-1", conversationId: "cv-1", origem: "email_da_helo" }),
    );
  });

  it("repetido (mesmo Message-ID): não grava de novo nem acorda ninguém", async () => {
    vi.mocked(aplicarEfeitosPosEntrada).mockClear();
    const { db } = banco(1, { repetido: true });
    expect(await entregarEmail(db, {} as never, "org-1", email, LIGADO)).toBe("repetido");
    expect(vi.mocked(aplicarEfeitosPosEntrada)).not.toHaveBeenCalled();
  });

  it("organização fora da lista: nada", async () => {
    const { db, chamadas } = banco(1);
    expect(await entregarEmail(db, {} as never, "org-2", email, LIGADO)).toBe("desligado");
    expect(chamadas).toHaveLength(0);
  });

  it("sem conversa: não grava", async () => {
    const { db, chamadas } = banco(0);
    expect(await entregarEmail(db, {} as never, "org-1", email, LIGADO)).toBe("sem_conversa");
    expect(chamadas.some((c) => c.sql.includes("insert into messages"))).toBe(false);
  });
});

describe("turnoDeEmail", () => {
  it("lê o remetente da mensagem que disparou o turno", async () => {
    const db = { query: vi.fn(async () => ({ rows: [{ de: "contato@cliente.com.br", mid: "<abc>" }] })) };
    expect(await turnoDeEmail(db as never, { tenantId: "org-1", inboundMessageId: "msg-1" })).toEqual({
      de: "contato@cliente.com.br",
      messageId: "<abc>",
    });
    const vazio = { query: vi.fn(async () => ({ rows: [{ de: null, mid: null }] })) };
    expect(await turnoDeEmail(vazio as never, { tenantId: "org-1", inboundMessageId: "msg-1" })).toBeNull();
    expect(await turnoDeEmail(vazio as never, { tenantId: "org-1", inboundMessageId: null })).toBeNull();
  });
});

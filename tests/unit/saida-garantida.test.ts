/**
 * Fork elllo (robo1): a saída garantida. Com `SAIDA_GARANTIDA_ORGS`, a contagem usa a consulta
 * que também cobre o modo da 1ª mensagem com a saída pendente, e a saída sai com o texto LIVRE
 * da campanha. Fora da lista, a consulta de sempre, byte a byte.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

import {
  contarEnvioAutomatico,
  enviarComSaidaConfiguravel,
  SQL_CONTAR_ENVIO_AUTOMATICO,
  SQL_CONTAR_ENVIO_AUTOMATICO_SAIDA_GARANTIDA,
  SQL_MENSAGEM_GUARDADA,
} from "@/lib/prospecting/saida-configuravel";

const ORG = "4d9f40e1-e122-45a8-8693-7c3527d0fe78";
const LIVRE = "Se não for o momento ou não tiver interesse, é só me dizer que eu paro de mandar mensagens.";

function banco(linha: Record<string, unknown> | null) {
  const chamadas: { sql: string; params: unknown[] }[] = [];
  return {
    chamadas,
    db: {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        chamadas.push({ sql, params });
        if (sql === SQL_CONTAR_ENVIO_AUTOMATICO || sql === SQL_CONTAR_ENVIO_AUTOMATICO_SAIDA_GARANTIDA) return { rows: linha ? [linha] : [] };
        if (sql === SQL_MENSAGEM_GUARDADA) return { rows: [] };
        if (sql.includes("send_ledger")) return { rows: [{ id: "m1" }] };
        return { rows: [] };
      }),
    },
  };
}
const linhaPendente = {
  candidato_id: "c1", campanha_id: "k1", exit_offered_at: new Date(), leva_a_saida: true, numero_da_mensagem: 2,
  locale: "pt-BR", reservada_em_texto: "2026-12-03 20:04:41.1+00", texto_da_saida: LIVRE, livre: true,
};

afterEach(() => vi.unstubAllEnvs());

describe("saída garantida", () => {
  it("fora da lista: a consulta de sempre", async () => {
    vi.stubEnv("SAIDA_GARANTIDA_ORGS", "");
    const { db, chamadas } = banco(null);
    await contarEnvioAutomatico(db as never, ORG, "conv");
    expect(chamadas[0]!.sql).toBe(SQL_CONTAR_ENVIO_AUTOMATICO);
  });
  it("na lista: a consulta cobre a 1ª mensagem com a saída pendente", async () => {
    vi.stubEnv("SAIDA_GARANTIDA_ORGS", ORG);
    const { db, chamadas } = banco(null);
    await contarEnvioAutomatico(db as never, ORG, "conv");
    expect(chamadas[0]!.sql).toBe(SQL_CONTAR_ENVIO_AUTOMATICO_SAIDA_GARANTIDA);
    expect(SQL_CONTAR_ENVIO_AUTOMATICO_SAIDA_GARANTIDA).toContain("c.config->>'exit_offer' = 'first_message' and antes.exit_offered_at is null");
  });
  it("a próxima resposta da Helô leva a saída livre no fim, uma vez", async () => {
    vi.stubEnv("SAIDA_GARANTIDA_ORGS", ORG);
    const { db } = banco(linhaPendente);
    const enviados: string[] = [];
    await enviarComSaidaConfiguravel(
      { db: db as never, organizationId: ORG, conversationId: "conv", via: "inbound_turn", mensagem: { jobId: "j1", seq: 1 }, avisar: () => {} },
      "Obrigada por encaminhar, ajudou muito!",
      async (corpo) => { enviados.push(corpo); return { kind: "sent" } as never; },
    );
    expect(enviados[0]).toBe(`Obrigada por encaminhar, ajudou muito!\n\n${LIVRE}`);
  });
});

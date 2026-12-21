/**
 * estouro1: turno que terminou sem mensagem (resposta cortada no limite de tamanho, ou a
 * correção automática também falhou) nunca fica só no log.
 *
 * - casos desligados: aviso crítico na Central (como antes);
 * - casos ligados e nenhum caso aberto: abre caso para o time (como antes);
 * - casos ligados e JÁ há caso aberto na conversa: o caso novo não abre, e antes o turno
 *   não caía em nenhum dos dois ramos. Agora vira o mesmo aviso crítico na Central.
 *
 * Teste estrutural, no molde de saida-truncada-nao-vai-parcial.test.ts: o bloco fica no
 * meio do closure do turno, sem ponto de injeção barato.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const turno = readFileSync(join(process.cwd(), "lib/agent-engine/agent/inbound-turn.ts"), "utf8");
const i = turno.indexOf("output_truncated_recovered_failed");
const fim = turno.indexOf("ROTEIRO: a pergunta pendente", i);
const bloco = turno.slice(i, fim);

describe("estouro1: falha terminal com caso já aberto avisa na Central", () => {
  it("o bloco existe e consulta se há caso aberto só com casos ligados", () => {
    expect(i).toBeGreaterThan(0);
    expect(fim).toBeGreaterThan(i);
    expect(bloco).toContain("const haCasoAberto =");
    expect(bloco).toContain("hasOpenCaseForContact(pool, tenantId, input.conversationId)");
  });

  it("caso novo continua só com casos ligados e sem caso aberto", () => {
    expect(bloco).toContain("if (agentConfig?.casesEnabled === true && !estadoDoTurno.openedCaseThisTurn && !haCasoAberto) {");
  });

  it("o aviso na Central cobre casos desligados E caso já aberto", () => {
    expect(bloco).toContain("if (agentConfig?.casesEnabled !== true || aberturaDoCasoLancou || haCasoAberto) {");
    expect(bloco).not.toContain("if (agentConfig?.casesEnabled !== true || aberturaDoCasoLancou) {");
    const j = bloco.indexOf("if (agentConfig?.casesEnabled !== true || aberturaDoCasoLancou || haCasoAberto) {");
    const ramo = bloco.slice(j);
    expect(ramo).toContain("insertInboxItem(");
    expect(ramo).toContain("severity: 'critical'");
    expect(ramo).toContain("'kind_ref_e_titulo'");
  });
});

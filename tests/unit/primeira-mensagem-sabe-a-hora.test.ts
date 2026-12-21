/**
 * A 1ª mensagem (prospecção, formulário, automação) recebe o bloco `## Agora` no
 * fuso da organização, no instante em que é escrita. Medido em 03/12/2026: sem o
 * bloco, a Helô respondeu "não recebi data nem hora no contexto", e a saudação
 * vinha da instrução da campanha ("bom dia") mesmo quando a mensagem saía às 13h.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const chamadas: { system: string }[] = [];
vi.mock("@/lib/agent-engine/agent/agent-config", () => ({
  loadPublishedAgentConfigById: vi.fn(async () => ({
    systemPrompt: "Você é a Helô.",
    model: "m",
    provider: "anthropic",
    credentialId: null,
  })),
}));
vi.mock("@/lib/agent-engine/edge/llm/run-model-call", () => ({
  runModelCall: vi.fn(async (_db: unknown, _cfg: unknown, args: { system: string }) => {
    chamadas.push({ system: args.system });
    return { result: { text: "Oi, boa tarde! Tudo bem?" } };
  }),
}));
vi.mock("@/lib/agent-engine/agent/fuso-da-org", () => ({
  fusoDaOrganizacao: vi.fn(async () => "America/Campo_Grande"),
}));

import { gerarAbordagemDeFormulario } from "@/lib/agent-engine/agent/abordagem-de-formulario";

const ENTRADA = {
  tenantId: "4d9f40e1-e122-45a8-8693-7c3527d0fe78",
  agentId: "946af905-f0ad-41e0-8883-1bb01e077a9f",
  leadId: null,
  instrucao: "Apresentar o Grade Pronta.",
  origem: "Pesquisa de empresas",
  dados: { Empresa: "Academia X" },
  origemDaAbordagem: "prospeccao_fria" as const,
};

describe("a primeira mensagem sabe a hora de parede da organização", () => {
  beforeEach(() => {
    chamadas.length = 0;
    vi.stubEnv("SAUDACAO_PELA_HORA_ORGS", ENTRADA.tenantId);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("organização fora da lista: o system é o de sempre, sem ## Agora", async () => {
    vi.stubEnv("SAUDACAO_PELA_HORA_ORGS", "");
    await gerarAbordagemDeFormulario({} as never, {} as never, { ...ENTRADA, agora: new Date("2026-12-03T17:00:00.000Z") });
    expect(chamadas[0]!.system).not.toContain("## Agora");
  });

  it("13h de Campo Grande (17h UTC) entra no system como ## Agora", async () => {
    const r = await gerarAbordagemDeFormulario({} as never, {} as never, {
      ...ENTRADA,
      agora: new Date("2026-12-03T17:00:00.000Z"),
    });
    expect(r.ok).toBe(true);
    expect(chamadas).toHaveLength(1);
    const system = chamadas[0]!.system;
    expect(system).toContain("## Agora");
    expect(system).toContain("quinta-feira, 03/12/2026, 13:00 (America/Campo_Grande)");
    // O bloco vem DEPOIS do prompt do agente e do modo: o prefixo estável não muda.
    expect(system.indexOf("Você é a Helô.")).toBe(0);
    expect(system.indexOf("## Agora")).toBeGreaterThan(system.indexOf("[MODO ABORDAGEM INICIAL]"));
  });

  it("sem relógio injetado usa o instante atual (não fica sem hora)", async () => {
    await gerarAbordagemDeFormulario({} as never, {} as never, ENTRADA);
    expect(chamadas[0]!.system).toMatch(/## Agora\n[a-zç-]+, \d{2}\/\d{2}\/\d{4}, \d{2}:\d{2} \(America\/Campo_Grande\)/);
  });
});

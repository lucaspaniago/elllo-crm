import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  enviarAvisoDeSaida,
  textoDoAvisoDeSaida,
  type DepsDoAvisoDeSaida,
} from "@/lib/escalacao/aviso-de-saida-ao-dono";

/**
 * O AVISO DE SAÍDA AO DONO (fork elllo, pausa-com-caso): quem pede para sair é bloqueado
 * como sempre, e o dono recebe uma nota pelo número de avisos. Nada sai para a pessoa.
 */

const ORG = "4d9f40e1-e122-45a8-8693-7c3527d0fe78";
const CONVERSA = "22222222-2222-4222-8222-222222222222";

function deps(over: {
  config?: Partial<{ ligado: boolean; channel_session_id: string | null; telefone_destino: string }> | null;
  canal?: Partial<{ status: string; archived_at: string | null; aceitaMensagemLivre: boolean; desativado: boolean }> | null;
  pacing?: { liberado: true } | { liberado: false; motivo: "espacamento" | "teto_diario"; liberaEm: Date };
  urlPublica?: string | null;
} = {}) {
  const envios: Array<{ to: string; body: string }> = [];
  const registrados: string[] = [];
  const d: DepsDoAvisoDeSaida = {
    canais: {
      carregaConfig: async () =>
        over.config === null
          ? null
          : ({
              organization_id: ORG,
              channel_session_id: "sessao-aviso",
              telefone_destino: "5567999990000",
              destino_jid: null,
              ligado: true,
              resposta_whatsapp_habilitada: true,
              ...over.config,
            } as never),
      carregaCanal: async () =>
        over.canal === null
          ? null
          : { id: "sessao-aviso", status: "WORKING", archived_at: null, aceitaMensagemLivre: true, ...over.canal },
      destinoEhDaPropriaOrganizacao: async () => false,
      nomeDoContato: async () => "Maria Souza",
      marcaDaOrganizacao: async () => ({ nome: "Grade Pronta", idioma: "pt-BR" as never }),
      registraJidDoAviso: async (_org, jid) => {
        registrados.push(jid);
      },
    },
    transporte: {
      configurado: async () => true,
      resolveDestino: async (_o, _c, tel) => `${tel}@c.us`,
      envia: async (_o, _c, to, body) => {
        envios.push({ to, body });
        return { externalId: "ext-1" };
      },
    },
    pacing: {
      decide: async () => over.pacing ?? { liberado: true },
      registraEnvio: async () => {},
    },
    urlPublica: over.urlPublica === undefined ? "https://crm.exemplo.com.br" : over.urlPublica,
    clock: () => new Date("2026-12-01T12:00:00Z"),
  };
  return { d, envios, registrados };
}

const ENTRADA = { organizationId: ORG, contactId: "contato-1", conversationId: CONVERSA, texto: "PARAR" };

describe("textoDoAvisoDeSaida", () => {
  it("diz quem pediu para sair, que nada foi mandado, a mensagem e o link", () => {
    expect(
      textoDoAvisoDeSaida({
        marca: "Grade Pronta",
        nomeDoCliente: "Maria Souza",
        mensagem: "PARAR",
        link: "https://crm/app/inbox?id=1",
      }),
    ).toBe(
      [
        "🔕 Grade Pronta: Maria pediu para sair",
        "Bloqueei o contato e não mandei nada para ele.",
        'Mensagem: "PARAR"',
        "Abrir: https://crm/app/inbox?id=1",
      ].join("\n"),
    );
  });
  it("sem nome e sem link ainda é uma nota inteira", () => {
    const t = textoDoAvisoDeSaida({ marca: "X", nomeDoCliente: null, mensagem: null, link: null });
    expect(t).toBe("🔕 X: um contato pediu para sair\nBloqueei o contato e não mandei nada para ele.");
  });
});

describe("enviarAvisoDeSaida", () => {
  it("envia UMA nota ao número do dono, pela conexão de avisos", async () => {
    const { d, envios, registrados } = deps();
    expect(await enviarAvisoDeSaida(d, ENTRADA)).toBe("enviado");
    expect(envios).toHaveLength(1);
    expect(envios[0]!.to).toBe("5567999990000@c.us");
    expect(envios[0]!.body).toContain("Maria pediu para sair");
    expect(envios[0]!.body).toContain(`https://crm.exemplo.com.br/app/inbox?id=${CONVERSA}`);
    expect(registrados).toEqual(["5567999990000@c.us"]);
  });

  it.each([
    ["aviso desligado", { config: { ligado: false } }, "aviso_desligado"],
    ["sem configuração", { config: null }, "aviso_desligado"],
    ["conexão desconectada", { canal: { status: "STOPPED" } }, "canal_desconectado"],
    ["conexão só de modelo", { canal: { aceitaMensagemLivre: false } }, "canal_indisponivel"],
    [
      "espaçamento do número",
      { pacing: { liberado: false, motivo: "espacamento", liberaEm: new Date() } },
      "espacamento",
    ],
  ] as const)("%s: não envia nada", async (_nome, over, esperado) => {
    const { d, envios } = deps(over as never);
    expect(await enviarAvisoDeSaida(d, ENTRADA)).toBe(esperado);
    expect(envios).toHaveLength(0);
  });

  it("endereço público inutilizável: a nota sai sem link", async () => {
    const { d, envios } = deps({ urlPublica: "http://localhost:3000" });
    expect(await enviarAvisoDeSaida(d, ENTRADA)).toBe("enviado");
    expect(envios[0]!.body).not.toContain("Abrir:");
  });
});

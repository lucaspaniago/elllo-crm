import { describe, expect, it, vi } from "vitest";

/**
 * Fork elllo (saidalib1, 08/12/2026): com o canal em PRÉ-GO-LIVE, só o contato da lista
 * de testadores do canal é LIDO pela IA — a régua (`leitura-pre-go-live.ts`) e o Jev de
 * propaganda na entrada (`silencio-de-disparo.ts`). A derivação de mídia está em
 * `tests/unit/media-derive-pre-go-live.test.ts`. Números fictícios.
 */
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

import {
  decidirLeituraDoPreGoLive,
  lerLeituraDoPreGoLive,
} from "@/lib/ai/elegibilidade/leitura-pre-go-live";
import {
  jevDePropagandaLeForaDaLista,
  silenciarDisparoAutomatico,
  type PortaDoSilencio,
} from "@/lib/waha/silencio-de-disparo";

const LISTA = ["+5567991231111"];
const PRE = { ai_gate: "allowlist", ai_gate_mode: "pre_go_live", ai_test_phone_numbers: LISTA };
const linha = (telefone: string | null, metadata: Record<string, unknown> | null) => ({
  contacts: { phone_number: telefone, social_identity: null },
  channel_sessions: { metadata },
});

describe("a régua da leitura no pré-go-live", () => {
  it("pré-go-live: só o contato da lista (com e sem o nono dígito) é lido", () => {
    expect(decidirLeituraDoPreGoLive(linha("+5567991231111", PRE))).toBe(true);
    expect(decidirLeituraDoPreGoLive(linha("+556791231111", PRE))).toBe(true);
    expect(decidirLeituraDoPreGoLive(linha("+5567900002222", PRE))).toBe(false);
    expect(decidirLeituraDoPreGoLive(linha(null, PRE))).toBe(false);
    expect(decidirLeituraDoPreGoLive(linha("+5567991231111", { ...PRE, ai_test_phone_numbers: [] }))).toBe(false);
  });
  it("fora do pré-go-live (aberto, allowlist por origem, sem metadata): nada muda", () => {
    expect(decidirLeituraDoPreGoLive(linha("+5567900002222", { ai_gate: "open" }))).toBe(true);
    expect(decidirLeituraDoPreGoLive(linha("+5567900002222", { ai_gate: "allowlist" }))).toBe(true);
    expect(decidirLeituraDoPreGoLive(linha("+5567900002222", null))).toBe(true);
    expect(decidirLeituraDoPreGoLive(null)).toBe(true);
  });

  const admin = (r: { data?: unknown; error?: { message: string } | null; lanca?: boolean }) => {
    const filtros: Array<[string, unknown]> = [];
    const chain = {
      select: () => chain,
      eq: (c: string, v: unknown) => (filtros.push([c, v]), chain),
      maybeSingle: async () => {
        if (r.lanca) throw new Error("rede caiu");
        return { data: r.data ?? null, error: r.error ?? null };
      },
    };
    return { a: { from: () => chain } as never, filtros };
  };

  it("leitura que falha FECHA (permite: false, com o erro); que lança, também", async () => {
    expect(await lerLeituraDoPreGoLive(admin({ error: { message: "x" } }).a, { organizationId: "o", conversationId: "c" }))
      .toEqual({ permite: false, erro: "x" });
    expect((await lerLeituraDoPreGoLive(admin({ lanca: true }).a, { organizationId: "o", conversationId: "c" })).permite)
      .toBe(false);
  });
  it("lê pela organização e pela conversa; decide pela linha", async () => {
    const { a, filtros } = admin({ data: linha("+5567900002222", PRE) });
    expect(await lerLeituraDoPreGoLive(a, { organizationId: "org-1", conversationId: "conv-1" }))
      .toEqual({ permite: false, erro: null });
    expect(filtros).toEqual([["organization_id", "org-1"], ["id", "conv-1"]]);
    expect((await lerLeituraDoPreGoLive(admin({ data: linha("+5567991231111", PRE) }).a, {
      organizationId: "o", conversationId: "c",
    })).permite).toBe(true);
  });
});

describe("o Jev de propaganda respeita a lista do pré-go-live", () => {
  const TEXTO =
    "*RASGUE O BOLETO. NÃO O SEU LUCRO!* Sua academia ainda paga ECAD para tocar música? Você sabia que esse custo retira lucro?";
  const ENTRADA = { organizationId: "org-1", contactId: "contato-1", conversationId: "conversa-1", messageId: "m1",
    disparo: null, texto: TEXTO, requestId: "r1" };
  const porta = (leitura: PortaDoSilencio["leituraPermitida"]) => ({
    settingsDaOrganizacao: vi.fn(async () => ({})),
    jaEscrevemosAoContato: vi.fn(async () => false),
    contatoPessoal: vi.fn(async () => false),
    etiquetarContato: vi.fn(async () => {}),
    encerrarConversa: vi.fn(async () => {}),
    encerrarNegociosAbertos: vi.fn(async () => {}),
    propagandaPeloJev: vi.fn(async () => ({ propaganda: true, probabilidade: 0.99 })),
    leituraPermitida: leitura,
  });

  it("fora da lista: o Jev nem é perguntado e nada é silenciado", async () => {
    const p = porta(vi.fn(async () => false));
    await expect(silenciarDisparoAutomatico({} as never, ENTRADA, p)).resolves.toBe(false);
    expect(p.leituraPermitida).toHaveBeenCalledWith("org-1", "conversa-1");
    expect(p.propagandaPeloJev).not.toHaveBeenCalled();
    expect(p.etiquetarContato).not.toHaveBeenCalled();
  });
  it("leitura da régua que falha: o Jev também não é perguntado (fecha)", async () => {
    const p = porta(vi.fn(async () => { throw new Error("banco fora"); }));
    await expect(silenciarDisparoAutomatico({} as never, ENTRADA, p)).resolves.toBe(false);
    expect(p.propagandaPeloJev).not.toHaveBeenCalled();
  });
  it("a chave própria do Jev (desligada por padrão): só o booleano true o deixa ler fora da lista", async () => {
    expect(jevDePropagandaLeForaDaLista(null)).toBe(false);
    expect(jevDePropagandaLeForaDaLista({ crm: { jev_do_fork: { propaganda: true } } })).toBe(false);
    expect(jevDePropagandaLeForaDaLista({ crm: { jev_do_fork: { propaganda_fora_da_lista_de_teste: "true" } } })).toBe(false);
    expect(jevDePropagandaLeForaDaLista({ crm: { jev_do_fork: { propaganda_fora_da_lista_de_teste: true } } })).toBe(true);
    const ligada = { crm: { jev_do_fork: { propaganda: true, propaganda_fora_da_lista_de_teste: true } } };
    const p = { ...porta(vi.fn(async () => false)), settingsDaOrganizacao: vi.fn(async () => ligada) };
    await expect(silenciarDisparoAutomatico({} as never, ENTRADA, p)).resolves.toBe(true);
    expect(p.propagandaPeloJev).toHaveBeenCalledTimes(1);
    expect(p.leituraPermitida).not.toHaveBeenCalled();
  });

  it("na lista (ou canal aberto): o Jev segue como antes", async () => {
    const p = porta(vi.fn(async () => true));
    await expect(silenciarDisparoAutomatico({} as never, ENTRADA, p)).resolves.toBe(true);
    expect(p.propagandaPeloJev).toHaveBeenCalledTimes(1);
  });
});

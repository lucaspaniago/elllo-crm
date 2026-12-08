import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fork elllo (saidalib1, 08/12/2026): com o canal em PRÉ-GO-LIVE, a mídia de quem NÃO está
 * na lista de testadores do canal não é transcrita, descrita nem mandada a provedor — nem
 * baixada do Storage. Pedido do dono: a loja liga o WhatsApp PESSOAL da dona ao CRM, e a IA
 * não pode ler nem gastar com as conversas dela. A reabertura do cron de leitura adiada
 * passa por este mesmo worker. Mesmo dublê de `media-derive-pessoal.test.ts`, mas que sabe
 * QUAL consulta de `conversations` é (a do dono ou a do canal).
 *
 * SABOTAGEM: tirar o corte de `deriveMessageMedia` derruba os 4 casos "fora da lista" e o
 * de falha de leitura.
 */

const downloadMock = vi.fn();
const storageFromMock = vi.fn(() => ({ download: downloadMock }));
const updateEqMock = vi.fn();

type Linha = Record<string, unknown> | null;
let mensagem: Record<string, unknown> = {};
let canal: Record<string, unknown> | null = null;
let telefoneDoContato: string | null = null;
let erroDoCanal: { message: string } | null = null;

const LISTA = ["+5567991231111"];
const PRE = { ai_gate: "allowlist", ai_gate_mode: "pre_go_live", ai_test_phone_numbers: LISTA };

function linhaDa(tabela: string, colunas: string): { data: Linha; error: { message: string } | null } {
  switch (tabela) {
    case "messages":
      return { data: mensagem, error: null };
    case "conversations":
      if (colunas.includes("channel_sessions")) {
        return erroDoCanal
          ? { data: null, error: erroDoCanal }
          : {
              data: { contacts: { phone_number: telefoneDoContato, social_identity: null }, channel_sessions: { metadata: canal } },
              error: null,
            };
      }
      return { data: { contact_id: "contato-1" }, error: null };
    case "contacts":
      return { data: { is_personal: false }, error: null };
    case "ai_agent_versions":
      return { data: { id: "versao-1" }, error: null };
    default:
      return { data: null, error: null };
  }
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (tabela: string) => {
      let colunas = "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const terminais: any = {
        select: (c: string) => {
          colunas = String(c ?? "");
          return chain;
        },
        maybeSingle: async () => linhaDa(tabela, colunas),
        single: async () => linhaDa(tabela, colunas),
        insert: async () => ({ error: null }),
        update: (patch: Record<string, unknown>) => {
          updateEqMock(patch);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const c2: any = new Proxy(
            {
              then: (ok: (v: unknown) => void, nok?: (e: unknown) => void) =>
                Promise.resolve({ data: [{ id: mensagem.id }], error: null }).then(ok, nok),
            },
            { get: (alvo, prop) => (prop in alvo ? alvo[prop as keyof typeof alvo] : () => c2) },
          );
          return c2;
        },
        then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain: any = new Proxy(terminais, {
        get: (alvo, prop) => (prop in alvo ? alvo[prop as keyof typeof alvo] : () => chain),
      });
      return chain;
    },
    storage: { from: storageFromMock },
  }),
}));

vi.mock("@/lib/messaging/media/derive", () => ({ deriveMediaText: vi.fn(async () => "texto derivado") }));
vi.mock("@/lib/agent-engine/edge/llm/credentials", () => ({
  resolveOrgLlmConfig: vi.fn(async () => ({
    provider: "openai",
    apiKey: "chave-da-organizacao",
    origemDaChave: "credencial_da_organizacao",
    defaultModel: "gpt-5",
    params: {},
    enabledModels: [],
    orcamento: { modo: "off", tetoCents: 0, efetivoEm: null, limiarPct: 80 },
    orcamentoIndisponivelPorque: null,
    baseUrl: null,
  })),
}));
vi.mock("@/lib/escalacao/handoff-tecnico", () => ({ reagirAConclusaoDeDerivacao: vi.fn(async () => {}) }));
vi.mock("@/workers/media-derive-worker.pedidos", () => ({ avaliarPedidosFalados: vi.fn(async () => {}) }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { deriveMessageMedia } from "@/workers/media-derive-worker";
import { deriveMediaText } from "@/lib/messaging/media/derive";
import { resolveOrgLlmConfig } from "@/lib/agent-engine/edge/llm/credentials";

const TIPOS = ["audio", "image", "video", "document"] as const;
const MIME: Record<(typeof TIPOS)[number], string> = {
  audio: "audio/ogg",
  image: "image/jpeg",
  video: "video/mp4",
  document: "application/pdf",
};
const evento = () => ({
  id: "ev-pgl",
  organization_id: "org1",
  event_type: "media.derive_requested",
  entity_kind: "message",
  entity_id: "msg1",
  payload: { message_id: "msg1" },
  metadata: {},
  consumed_by: [],
  attempts: 0,
});

beforeEach(() => {
  downloadMock.mockReset().mockResolvedValue({ data: new Blob([new Uint8Array([1, 2, 3])]), error: null });
  storageFromMock.mockClear();
  updateEqMock.mockReset();
  erroDoCanal = null;
  canal = PRE;
  telefoneDoContato = "+5567900002222";
  mensagem = {
    id: "msg1",
    organization_id: "org1",
    conversation_id: "conv1",
    type: "audio",
    media_mime: "audio/ogg",
    media_storage_path: "org1/conv1/msg1.ogg",
    media_derived_status: null,
    metadata: {},
    direction: "inbound",
    sent_via: "waha",
    created_at: "2026-12-08T12:00:00.000Z",
  };
  vi.mocked(deriveMediaText).mockClear();
  vi.mocked(resolveOrgLlmConfig).mockClear();
});

describe("pré-go-live: a mídia de quem está fora da lista não é lida", () => {
  it.each(TIPOS)("%s de número FORA da lista: skipped, sem download, credencial ou provedor", async (tipo) => {
    mensagem.type = tipo;
    mensagem.media_mime = MIME[tipo];
    const r = await deriveMessageMedia(evento());
    expect(r).toEqual({ consumer_key: "media_derive_v1", status: "skipped", detail: "fora da lista de teste do canal" });
    expect(storageFromMock).not.toHaveBeenCalled();
    expect(downloadMock).not.toHaveBeenCalled();
    expect(resolveOrgLlmConfig).not.toHaveBeenCalled();
    expect(deriveMediaText).not.toHaveBeenCalled();
    expect(updateEqMock).toHaveBeenCalledExactlyOnceWith({ media_derived_status: "skipped" });
  });

  it.each(TIPOS)("%s do número DA lista (sem o nono dígito no contato): deriva como sempre", async (tipo) => {
    telefoneDoContato = "+556791231111";
    mensagem.type = tipo;
    mensagem.media_mime = MIME[tipo];
    const r = await deriveMessageMedia(evento());
    expect(r).toEqual({ consumer_key: "media_derive_v1", status: "ok" });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(deriveMediaText).toHaveBeenCalled();
  });

  it("canal ABERTO (fora do pré-go-live): qualquer número deriva, como antes", async () => {
    canal = { ai_gate: "open" };
    const r = await deriveMessageMedia(evento());
    expect(r).toEqual({ consumer_key: "media_derive_v1", status: "ok" });
    expect(deriveMediaText).toHaveBeenCalled();
  });

  it("falha ao ler o canal NÃO gasta: error (o dreno tenta de novo), sem download e sem marcar", async () => {
    erroDoCanal = { message: "detalhe-interno" };
    const r = await deriveMessageMedia(evento());
    expect(r).toEqual({ consumer_key: "media_derive_v1", status: "error", detail: "pre_go_live_check_failed" });
    expect(JSON.stringify(r)).not.toContain("detalhe-interno");
    expect(downloadMock).not.toHaveBeenCalled();
    expect(deriveMediaText).not.toHaveBeenCalled();
    expect(updateEqMock).not.toHaveBeenCalled();
  });
});

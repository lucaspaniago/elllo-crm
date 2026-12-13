import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as PkceDaAssinatura from "@/lib/ai/pontos/pkce-da-assinatura";

/**
 * Fork elllo (pkce2) — DEPOIS DE UM `invalid_grant`, O LINK NOVO USA O
 * CLIENT_ID EMITIDO.
 *
 * A doc da OpenAI (siwc/token-sharing-open-source/sign-in.md): "If code
 * exchange returns `invalid_grant`, discard that code and start a fresh
 * authorization with the issued client ID retained for this attempt." Antes a
 * tela voltava ao `dynamic_agent_client` e cada tentativa registrava outro
 * cliente; na Martinica a troca foi recusada várias vezes seguidas.
 *
 * Sabotagem que confirma a guarda: tirar o bloco `invalid_grant` da action
 * deixa "devolve o link" vermelho; montar o link sem `clientId` deixa "o link
 * usa o oaiapp" vermelho; trocar o `authSessionId` do state novo pelo
 * dinâmico deixa "o retorno do link novo troca com o oaiapp" vermelho.
 */

const { SEGREDO, ORG, PESSOA } = vi.hoisted(() => ({
  SEGREDO: "segredo-de-teste-com-mais-de-16-caracteres",
  ORG: "org-da-sessao",
  PESSOA: "pessoa-da-sessao",
}));

vi.mock("@/lib/env", () => ({ env: { INTERNAL_SECRET: SEGREDO } }));
vi.mock("@/lib/auth/server", () => ({
  loadAuthUser: vi.fn(async () => ({ id: PESSOA, support: null })),
  resolveActiveOrg: vi.fn(async () => ({ orgId: ORG, role: "admin" })),
  mfaEmDivida: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/pode-administrar-empresa", () => ({ podeAdministrarEmpresa: () => true }));
vi.mock("@/lib/impersonate/support", () => ({ supportWriteError: () => null }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({ insert: async () => ({ error: null }) }),
  }),
}));
vi.mock("next/headers", () => ({ headers: async () => new Map<string, string>() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(async () => ({ payload: { nonce: "nonce-test", sub: "siwc-subject" } })),
}));
vi.mock("@/lib/ai/credenciais/host-siwc", () => ({
  lerOuCriarHostIdSiwc: vi.fn(async () => "urn:uuid:host-test"),
}));
vi.mock("@/lib/ai/credenciais/login-codex", () => ({
  guardarLoginCodex: vi.fn(async () => ({ ok: true as const, id: "cred-1" })),
  desconectarLoginCodex: vi.fn(async () => true),
  lerLoginCodex: vi.fn(async () => null),
}));

const trocar = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/pontos/pkce-da-assinatura", async (importOriginal) => ({
  ...(await importOriginal<typeof PkceDaAssinatura>()),
  trocarCodigoPorTokens: trocar,
}));

import { conectarLoginCodex } from "@/app/actions/settings/conectarLoginCodex";
import { emitirEstado, verificarEstado } from "@/lib/agenda/google/estado";
import {
  CLIENTE_DINAMICO_SIWC,
  ErroDeToken,
  codeChallengeS256,
} from "@/lib/ai/pontos/pkce-da-assinatura";

const VERIFIER = "v".repeat(60);
const CODE = "codigo-secreto-da-openai";
const CLIENTE = "oaiapp_cliente_de_teste";

function estado(authSessionId: string, nonce = "nonce-test"): string {
  return emitirEstado(
    { organizationId: ORG, userId: PESSOA, authSessionId },
    { segredo: SEGREDO, agora: new Date(), nonce },
  );
}

function colado(state: string, comClientId = true): string {
  return `http://127.0.0.1:1455/auth/callback?code=${CODE}&state=${encodeURIComponent(state)}${
    comClientId ? `&client_id=${CLIENTE}` : ""
  }`;
}

let avisos: { mock: { calls: unknown[][] } };
beforeEach(() => {
  trocar.mockReset();
  avisos = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

type Recusa = { ok: false; error: string; novoLink?: { url: string; codeVerifier: string } };

describe("invalid_grant na troca: o link novo usa o client_id emitido", () => {
  it("devolve o link de reautorização junto com a recusa", async () => {
    trocar.mockRejectedValueOnce(new ErroDeToken("recusado", 400, undefined, { error: "invalid_grant" }));
    const r = (await conectarLoginCodex({
      codigo: colado(estado(CLIENTE_DINAMICO_SIWC)),
      codeVerifier: VERIFIER,
    })) as Recusa;
    expect(r.ok).toBe(false);
    expect(r.error).toBe("refazer_com_cliente_emitido");
    expect(r.novoLink).toBeTruthy();
  });

  it("o link usa o oaiapp, sem agent_name_hint, com PKCE e state novos", async () => {
    trocar.mockRejectedValueOnce(new ErroDeToken("recusado", 400, undefined, { error: "invalid_grant" }));
    const stateAntigo = estado(CLIENTE_DINAMICO_SIWC);
    const r = (await conectarLoginCodex({ codigo: colado(stateAntigo), codeVerifier: VERIFIER })) as Recusa;
    const url = new URL(r.novoLink!.url);
    expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(url.searchParams.get("client_id")).toBe(CLIENTE);
    expect(url.searchParams.has("agent_name_hint")).toBe(false);
    expect(url.searchParams.get("ext_agent_host_id")).toBe("urn:uuid:host-test");
    expect(url.searchParams.get("code_challenge")).toBe(codeChallengeS256(r.novoLink!.codeVerifier));
    expect(r.novoLink!.codeVerifier).not.toBe(VERIFIER);
    const stateNovo = url.searchParams.get("state")!;
    expect(stateNovo).not.toBe(stateAntigo);
    const lido = verificarEstado(stateNovo, { segredo: SEGREDO, agora: new Date() });
    expect(lido).toMatchObject({ organizationId: ORG, userId: PESSOA, authSessionId: CLIENTE });
    expect(url.searchParams.get("nonce")).toBe(lido!.nonce);
  });

  it("o retorno do link novo (sem client_id no endereço) troca com o oaiapp", async () => {
    trocar.mockRejectedValueOnce(new ErroDeToken("recusado", 400, undefined, { error: "invalid_grant" }));
    const r = (await conectarLoginCodex({
      codigo: colado(estado(CLIENTE_DINAMICO_SIWC)),
      codeVerifier: VERIFIER,
    })) as Recusa;
    const stateNovo = new URL(r.novoLink!.url).searchParams.get("state")!;

    trocar.mockRejectedValueOnce(new ErroDeToken("recusado", 400, undefined, { error: "invalid_grant" }));
    const r2 = (await conectarLoginCodex({
      codigo: colado(stateNovo, false),
      codeVerifier: r.novoLink!.codeVerifier,
    })) as Recusa;
    expect(trocar.mock.calls[1]![0]).toMatchObject({ clientId: CLIENTE, codeVerifier: r.novoLink!.codeVerifier });
    // Recusou de novo: outro link, com o MESMO cliente emitido.
    expect(r2.error).toBe("refazer_com_cliente_emitido");
    expect(new URL(r2.novoLink!.url).searchParams.get("client_id")).toBe(CLIENTE);
  });

  it("outras recusas seguem como antes: troca_recusada, sem link", async () => {
    trocar.mockRejectedValueOnce(new ErroDeToken("recusado", 400, undefined, { error: "invalid_request" }));
    expect(
      await conectarLoginCodex({ codigo: colado(estado(CLIENTE_DINAMICO_SIWC)), codeVerifier: VERIFIER }),
    ).toEqual({ ok: false, error: "troca_recusada" });
    trocar.mockRejectedValueOnce(new ErroDeToken("rede", null, "fetch failed"));
    expect(
      await conectarLoginCodex({
        codigo: colado(estado(CLIENTE_DINAMICO_SIWC, "nonce-2")),
        codeVerifier: VERIFIER,
      }),
    ).toEqual({ ok: false, error: "troca_recusada" });
  });

  it("o link novo e o verifier novo não vão ao log", async () => {
    trocar.mockRejectedValueOnce(new ErroDeToken("recusado", 400, undefined, { error: "invalid_grant" }));
    const r = (await conectarLoginCodex({
      codigo: colado(estado(CLIENTE_DINAMICO_SIWC)),
      codeVerifier: VERIFIER,
    })) as Recusa;
    const tudo = avisos.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(tudo).toContain("[login-codex]");
    expect(tudo).not.toContain(r.novoLink!.codeVerifier);
    expect(tudo).not.toContain(new URL(r.novoLink!.url).searchParams.get("state")!);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as PkceDaAssinatura from "@/lib/ai/pontos/pkce-da-assinatura";

/**
 * Fork elllo (pkce1) — QUANDO A TROCA FALHA, O LOG DO SERVIDOR DIZ POR QUÊ.
 *
 * O catch da troca em `conectarLoginCodex` devolvia `troca_recusada` e jogava
 * fora a resposta da OpenAI: no iPhone da Martinica deu "A OpenAI recusou o
 * código" de novo e ninguém sabia o motivo. Agora o `ErroDeToken` guarda o que
 * o provedor disse (sem segredo) e a action registra, com `console.warn` e o
 * prefixo `[login-codex]`, só o que não é segredo. Um 200 sem `refresh_token`
 * vira `sem_refresh`, com texto próprio na tela.
 *
 * Sabotagem que confirma a guarda: voltar o `catch {}` sem log deixa os casos
 * do log vermelhos; tirar o `semRefresh` deixa o `sem_refresh` vermelho; pôr o
 * code, o verifier, o state ou um token no log deixa "nada de segredo" vermelho.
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
import { emitirEstado } from "@/lib/agenda/google/estado";
import { CLIENTE_DINAMICO_SIWC, ErroDeToken } from "@/lib/ai/pontos/pkce-da-assinatura";

const VERIFIER = "v".repeat(60);
const CODE = "codigo-secreto-da-openai";
const CLIENTE = "oaiapp_cliente_de_teste";

function estado(agora = new Date()): string {
  return emitirEstado(
    { organizationId: ORG, userId: PESSOA, authSessionId: CLIENTE_DINAMICO_SIWC },
    { segredo: SEGREDO, agora, nonce: "nonce-test" },
  );
}

function colado(state: string): string {
  return `http://127.0.0.1:1455/auth/callback?code=${CODE}&state=${encodeURIComponent(state)}&client_id=${CLIENTE}`;
}

let avisos: { mock: { calls: unknown[][] } };
beforeEach(() => {
  trocar.mockReset();
  avisos = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

function logDaTroca(): Record<string, unknown> {
  const chamada = avisos.mock.calls.find((c) => String(c[0]).startsWith("[login-codex]"));
  expect(chamada).toBeTruthy();
  return JSON.parse(String(chamada![1])) as Record<string, unknown>;
}

async function importarPkceDeVerdade() {
  return vi.importActual<typeof PkceDaAssinatura>("@/lib/ai/pontos/pkce-da-assinatura");
}

describe("o ErroDeToken guarda o que a OpenAI disse, sem segredo", () => {
  it("400: guarda error e error_description (cortados)", async () => {
    const { trocarCodigoPorTokens, ErroDeToken: Erro } = await importarPkceDeVerdade();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "x".repeat(900) }), { status: 400 }),
    );
    const erro = await trocarCodigoPorTokens({ code: CODE, codeVerifier: VERIFIER, clientId: CLIENTE, fetchImpl }).catch(
      (e: unknown) => e,
    );
    expect(erro).toBeInstanceOf(Erro);
    const e = erro as InstanceType<typeof Erro>;
    expect(e.motivo).toBe("recusado");
    expect(e.status).toBe(400);
    expect(e.fala.error).toBe("invalid_grant");
    expect(e.fala.errorDescription).toHaveLength(300);
    expect(e.fala.camposRecebidos).toBeUndefined();
  });

  it("200 sem refresh_token: semRefresh e só os NOMES dos campos", async () => {
    const { trocarCodigoPorTokens } = await importarPkceDeVerdade();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: "token-secreto", id_token: "idt", expires_in: 3600 }), { status: 200 }),
    );
    const erro = (await trocarCodigoPorTokens({ code: CODE, codeVerifier: VERIFIER, clientId: CLIENTE, fetchImpl }).catch(
      (e: unknown) => e,
    )) as ErroDeToken;
    expect(erro.fala.semRefresh).toBe(true);
    expect(erro.fala.semAccess).toBe(false);
    expect(erro.fala.camposRecebidos).toEqual(["access_token", "id_token", "expires_in"]);
    expect(JSON.stringify(erro.fala)).not.toContain("token-secreto");
  });

  it("a troca manda exatamente os parâmetros da doc da OpenAI (sem ext_agent_host_id)", async () => {
    const { trocarCodigoPorTokens, REDIRECT_URI_SIWC, RECURSO_SIWC } = await importarPkceDeVerdade();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ access_token: "a", refresh_token: "r" }), { status: 200 }),
    );
    await trocarCodigoPorTokens({ code: CODE, codeVerifier: VERIFIER, clientId: CLIENTE, fetchImpl });
    const corpo = new URLSearchParams(String(fetchImpl.mock.calls[0]![1]!.body));
    expect([...corpo.keys()].sort()).toEqual(
      ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"].sort(),
    );
    expect(corpo.get("client_id")).toBe(CLIENTE);
    expect(corpo.get("redirect_uri")).toBe(REDIRECT_URI_SIWC);
    expect(corpo.get("resource")).toBe(RECURSO_SIWC);
  });
});

describe("conectarLoginCodex registra o porquê da recusa", () => {
  it("recusa da OpenAI: loga motivo, status, error, verifier (só o tamanho), origem e client_id", async () => {
    trocar.mockRejectedValueOnce(
      new ErroDeToken("recusado", 400, undefined, { error: "invalid_grant", errorDescription: "PKCE verification failed" }),
    );
    const emitido = new Date(Date.now() - 95_000);
    const r = await conectarLoginCodex({
      codigo: colado(estado(emitido)),
      codeVerifier: VERIFIER,
      verifierDoStorage: true,
      entradaNoStorage: "usada",
    });
    // Fork elllo (pkce2): invalid_grant devolve o link de reautorização.
    expect(r).toMatchObject({ ok: false, error: "refazer_com_cliente_emitido" });

    const log = logDaTroca();
    expect(log).toMatchObject({
      organizationId: ORG,
      motivo: "recusado",
      status: 400,
      error: "invalid_grant",
      error_description: "PKCE verification failed",
      tamanho_do_verifier: 60,
      verifier_do_storage: true,
      entrada_no_storage: "usada",
      client_id: CLIENTE,
      client_id_da_autorizacao: CLIENTE_DINAMICO_SIWC,
    });
    expect(log.segundos_desde_o_link).toBeGreaterThanOrEqual(94);
    expect(log.segundos_desde_o_link).toBeLessThanOrEqual(100);
  });

  it("nada de segredo no log: nem code, nem verifier, nem state", async () => {
    trocar.mockRejectedValueOnce(new ErroDeToken("recusado", 400, undefined, { error: "invalid_grant" }));
    const state = estado();
    await conectarLoginCodex({ codigo: colado(state), codeVerifier: VERIFIER });
    const tudo = avisos.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(tudo).toContain("[login-codex]");
    expect(tudo).not.toContain(CODE);
    expect(tudo).not.toContain(VERIFIER);
    expect(tudo).not.toContain(state);
    // Sem o booleano (cliente antigo), o log diz null em vez de inventar.
    expect(logDaTroca()).toMatchObject({ verifier_do_storage: null, entrada_no_storage: null });
  });

  it("200 sem refresh_token vira sem_refresh, com os nomes dos campos no log", async () => {
    trocar.mockRejectedValueOnce(
      new ErroDeToken("recusado", 200, undefined, {
        semRefresh: true,
        semAccess: false,
        camposRecebidos: ["access_token", "id_token"],
      }),
    );
    const r = await conectarLoginCodex({ codigo: colado(estado()), codeVerifier: VERIFIER, verifierDoStorage: false });
    expect(r).toEqual({ ok: false, error: "sem_refresh" });
    expect(logDaTroca()).toMatchObject({ sem_refresh_token: true, campos_recebidos: ["access_token", "id_token"] });
  });

  it("falha de rede também vai ao log, como antes vira troca_recusada", async () => {
    trocar.mockRejectedValueOnce(new ErroDeToken("rede", null, "fetch failed"));
    const r = await conectarLoginCodex({ codigo: colado(estado()), codeVerifier: VERIFIER });
    expect(r).toEqual({ ok: false, error: "troca_recusada" });
    expect(logDaTroca()).toMatchObject({ motivo: "rede", status: null, rede: "fetch failed" });
  });

  it("um campo a mais do cliente que não é booleano é recusado pelo schema", async () => {
    const r = await conectarLoginCodex({
      codigo: colado(estado()),
      codeVerifier: VERIFIER,
      verifierDoStorage: "sim" as unknown as boolean,
    });
    expect(r).toEqual({ ok: false, error: "invalid_input" });
    expect(trocar).not.toHaveBeenCalled();
  });
});

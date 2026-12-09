// @vitest-environment node
/**
 * POST /api/v1/acervo, ações do lote7 (fork elllo, 9011): `previa_excluir_lote`, `previa_editar` e
 * `previa_editar_lote`, a ROTA. Prova o contrato do corpo (limites de 1 a 120, campo ausente continua ausente até a
 * regra, `null` passa), o erro com `codigos` no corpo e que um modelo inteiro gasta 2 escritas no teto do token
 * (prévia + gravar), não 2 por peça. A regra é de `lib/acervo/acervo.ts` (dublê aqui; provada em
 * acervo-lote7-excluir-e-editar.test.ts e, com o Postgres, em tests/invariants/acervo-lote7-com-postgres.test.ts).
 */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => {
    throw new Error("cliente de sessão usado no ramo do token");
  }),
}));
vi.mock("@/lib/auth/server", () => ({ loadAuthUser: vi.fn() }));
const tetos: string[] = [];
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({
  checkRateLimit: vi.fn(async (chave: string) => {
    tetos.push(chave);
    return { allowed: true };
  }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(), isServiceRoleConfigured: vi.fn(() => true) }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async () => ({ ok: true, organizationId: ORG, userId: "u1", role: "owner" })),
  orgAtivaDaApi: vi.fn(),
}));
vi.mock("@/lib/mcp/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mcp/auth")>("@/lib/mcp/auth");
  return { ...actual, validateBearerToken: vi.fn() };
});
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({}) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => ({ storage: { from: vi.fn() } })) }));
const previaExcluirLote = vi.fn();
const previaEditar = vi.fn();
const previaEditarLote = vi.fn();
const gravarPrevia = vi.fn();
vi.mock("@/lib/acervo/acervo", async () => {
  const actual = await vi.importActual<typeof import("@/lib/acervo/acervo")>("@/lib/acervo/acervo");
  return { ...actual, previaExcluirLote, previaEditar, previaEditarLote, gravarPrevia };
});

const { validateBearerToken } = await import("@/lib/mcp/auth");
const { POST } = await import("@/app/api/v1/acervo/route");

const ORG = "a1b2c3d4-0000-4000-8000-000000000001";
const PREVIA = "e1e2e3e4-0000-4000-8000-000000000007";
const json = (corpo: unknown) =>
  POST(
    new NextRequest("http://crm.local/api/v1/acervo", {
      method: "POST",
      headers: { authorization: "Bearer dsk_teste", "content-type": "application/json" },
      body: JSON.stringify(corpo),
    }),
  );
const codigos = (k: number) => Array.from({ length: k }, (_, i) => `M-0001-${i + 1}`);

describe("POST /api/v1/acervo — excluir e editar em lote (rota)", () => {
  beforeEach(() => {
    vi.stubEnv("ACERVO_ORGS", ORG);
    tetos.length = 0;
    vi.mocked(validateBearerToken).mockResolvedValue({
      organizationId: ORG,
      role: "agent",
      actor: { type: "api_token", id: "tok-1", role: "agent" },
      apiTokenId: "tok-1",
      scopes: ["mcp:write"],
    } as never);
    const previa = { ok: true, id_previa: PREVIA, expira_em: "2026-12-07T22:00:00.000Z", vai_gravar: {} };
    previaExcluirLote.mockReset().mockResolvedValue(previa);
    previaEditar.mockReset().mockResolvedValue(previa);
    previaEditarLote.mockReset().mockResolvedValue(previa);
    gravarPrevia.mockReset().mockResolvedValue({ ok: true, acao: "excluir_lote", repetido: false, excluidas: 22, pecas: [] });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("excluir um modelo de 22 peças: prévia + gravar = 2 escritas no teto do token", async () => {
    expect((await json({ acao: "previa_excluir_lote", codigos: codigos(22) })).status).toBe(200);
    expect(previaExcluirLote).toHaveBeenCalledWith({}, ORG, codigos(22), "tok-1");
    const r = await json({ acao: "gravar", id_previa: PREVIA });
    expect(await r.json()).toMatchObject({ ok: true, acao: "excluir_lote", excluidas: 22 });
    expect(tetos.filter((k) => k.startsWith("acervo:tok:"))).toHaveLength(2);
  });

  it("limites: de 1 a 120 peças, código de até 40", async () => {
    for (const corpo of [
      { acao: "previa_excluir_lote", codigos: [] },
      { acao: "previa_excluir_lote", codigos: codigos(121) },
      { acao: "previa_excluir_lote", codigos: ["x".repeat(41)] },
      { acao: "previa_editar_lote", pecas: [] },
      { acao: "previa_editar_lote", pecas: codigos(121).map((codigo) => ({ codigo, cor: "Azul" })) },
      { acao: "previa_editar", codigo: "A-1", uso: "aluguel" },
      { acao: "previa_editar", codigo: "A-1", modelo: "" },
    ]) {
      const r = await json(corpo);
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ ok: false, erro: "corpo_invalido" });
    }
    expect(previaExcluirLote).not.toHaveBeenCalled();
    expect(previaEditarLote).not.toHaveBeenCalled();
    expect(previaEditar).not.toHaveBeenCalled();
  });

  it("editar: campo ausente chega ausente, null chega null, e a ação fica de fora", async () => {
    expect((await json({ acao: "previa_editar", codigo: "A-0007", preco_locacao_centavos: 69000, descricao: null })).status).toBe(200);
    expect(previaEditar).toHaveBeenCalledWith({}, ORG, { codigo: "A-0007", preco_locacao_centavos: 69000, descricao: null }, "tok-1");
    expect((await json({ acao: "previa_editar_lote", pecas: [{ codigo: "A-1", modelo: "Aurora" }, { codigo: "A-2", observacoes: null }] })).status).toBe(200);
    expect(previaEditarLote.mock.calls[0]![2]).toMatchObject({ pecas: [{ codigo: "A-1", modelo: "Aurora" }, { codigo: "A-2", observacoes: null }] });
  });

  it("o erro do lote leva no corpo quais peças barraram (codigos)", async () => {
    previaExcluirLote.mockResolvedValue({ ok: false, erro: "peca_com_historico", status: 409, detalhe: "Já tiveram reserva ou venda: M-0001-3.", extra: { codigos: ["M-0001-3"] } });
    const r = await json({ acao: "previa_excluir_lote", codigos: codigos(5) });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ ok: false, erro: "peca_com_historico", detalhe: "Já tiveram reserva ou venda: M-0001-3.", codigos: ["M-0001-3"] });
  });
});

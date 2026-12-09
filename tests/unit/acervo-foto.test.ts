// @vitest-environment node
/**
 * GET /api/v1/acervo/foto (fork elllo, foto1): a foto de uma peça por token, para o site da
 * loja, que não leva a chave mestra. Prova: sem token 401; escopo errado 403; sessão 403;
 * organização fora de ACERVO_ORGS 404; foto inexistente 404 (peça, posição, caminho alheio);
 * so_publicada; e o 302 com link assinado de 10 min e Cache-Control. Nada é gravado.
 */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => {
    throw new Error("cliente de sessão usado no ramo do token");
  }),
}));
vi.mock("@/lib/auth/server", () => ({ loadAuthUser: vi.fn() }));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(), isServiceRoleConfigured: vi.fn(() => true) }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async () => ({ ok: true, organizationId: ORG, userId: "u1", role: "owner" })),
  orgAtivaDaApi: vi.fn(),
}));
vi.mock("@/lib/mcp/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mcp/auth")>("@/lib/mcp/auth");
  return { ...actual, validateBearerToken: vi.fn() };
});
const consultas: { sql: string; params: unknown[] }[] = [];
let linhas: Record<string, unknown>[] = [];
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => ({
    query: vi.fn(async (sql: string, params: unknown[]) => {
      consultas.push({ sql, params });
      return { rows: linhas };
    }),
  }),
}));
const assinar = vi.fn();
const from = vi.fn(() => ({ createSignedUrl: assinar }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => ({ storage: { from } })) }));

const { validateBearerToken } = await import("@/lib/mcp/auth");
const { GET } = await import("@/app/api/v1/acervo/foto/route");

const ORG = "a1b2c3d4-0000-4000-8000-000000000001";
const OUTRA = "b1b2c3d4-0000-4000-8000-000000000002";
const PECA = "c1c2c3d4-0000-4000-8000-000000000003";
const ARQ = "d1d2d3d4-0000-4000-8000-000000000004";
const CAMINHO = `${ORG}/${PECA}/${ARQ}.jpg`;
const ASSINADO = "https://storage.exemplo/catalog-photos/assinado?token=x";

function token(escopos: string[], org = ORG) {
  vi.mocked(validateBearerToken).mockResolvedValue({
    organizationId: org,
    role: "agent",
    actor: { type: "api_token", id: "tok-1", role: "agent" },
    apiTokenId: "tok-1",
    scopes: escopos,
  } as never);
}
const pedir = (qs: string, comToken = true) =>
  GET(new NextRequest(`http://crm.local/api/v1/acervo/foto?${qs}`, {
    headers: comToken ? { authorization: "Bearer dsk_teste" } : {},
  }));
const peca = (o: Partial<{ fotos: string[] | null; publicada: boolean; status: string }> = {}) => {
  linhas = [{ id: PECA, fotos: [CAMINHO], publicada: true, status: "disponivel", ...o }];
};

describe("GET /api/v1/acervo/foto", () => {
  beforeEach(() => {
    vi.stubEnv("ACERVO_ORGS", ORG);
    consultas.length = 0;
    assinar.mockReset().mockResolvedValue({ data: { signedUrl: ASSINADO }, error: null });
    from.mockClear();
    peca();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sem token: 401, sem tocar no banco", async () => {
    const r = await pedir("codigo=A-0007&n=0", false);
    expect(r.status).toBe(401);
    expect(consultas).toHaveLength(0);
  });

  it("escopo errado: 403", async () => {
    token(["config:write"]);
    const r = await pedir("codigo=A-0007&n=0");
    expect(r.status).toBe(403);
    expect(consultas).toHaveLength(0);
  });

  it("organização fora de ACERVO_ORGS: 404 acervo_desligado", async () => {
    token(["mcp:read"], OUTRA);
    const r = await pedir("codigo=A-0007&n=0");
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ erro: "acervo_desligado" });
    expect(consultas).toHaveLength(0);
  });

  it("302 para o link assinado de 10 minutos, com Cache-Control privado", async () => {
    token(["mcp:read"]);
    const r = await pedir("codigo=a-0007&n=0");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(ASSINADO);
    expect(r.headers.get("cache-control")).toBe("private, max-age=300");
    expect(from).toHaveBeenCalledWith("catalog-photos");
    expect(assinar).toHaveBeenCalledWith(CAMINHO, 600);
    // A organização vem do TOKEN e o código chega normalizado.
    expect(consultas[0]!.params).toEqual([ORG, "A-0007"]);
    expect(consultas.every((c) => /^\s*select/i.test(c.sql))).toBe(true);
  });

  it("token só de escrita (mcp:write) também lê", async () => {
    token(["mcp:write"]);
    expect((await pedir("codigo=A-0007&n=0")).status).toBe(302);
  });

  it("foto inexistente: peça que não existe, posição vazia e caminho de outra peça dão 404", async () => {
    token(["mcp:read"]);
    linhas = [];
    expect((await pedir("codigo=A-0099&n=0")).status).toBe(404);
    peca();
    const vazia = await pedir("codigo=A-0007&n=3");
    expect(vazia.status).toBe(404);
    expect(await vazia.json()).toMatchObject({ erro: "foto_inexistente" });
    peca({ fotos: [`${OUTRA}/${PECA}/${ARQ}.jpg`] });
    expect((await pedir("codigo=A-0007&n=0")).status).toBe(404);
    expect(assinar).not.toHaveBeenCalled();
  });

  it("so_publicada=1: só peça publicada e não vendida", async () => {
    token(["mcp:read"]);
    peca({ publicada: false });
    expect((await pedir("codigo=A-0007&n=0&so_publicada=1")).status).toBe(404);
    peca({ status: "vendida" });
    expect((await pedir("codigo=A-0007&n=0&so_publicada=1")).status).toBe(404);
    peca({ publicada: false });
    expect((await pedir("codigo=A-0007&n=0")).status, "sem o filtro, a loja vê a foto").toBe(302);
    peca();
    expect((await pedir("codigo=A-0007&n=0&so_publicada=1")).status).toBe(302);
  });

  it("mais de 5 fotos (lote6): a 6ª em diante também sai; posição além da lista, 404", async () => {
    token(["mcp:read"]);
    peca({ fotos: Array.from({ length: 12 }, () => CAMINHO) });
    expect((await pedir("codigo=A-0007&n=5")).status).toBe(302);
    expect((await pedir("codigo=A-0007&n=11")).status).toBe(302);
    expect((await pedir("codigo=A-0007&n=12")).status).toBe(404);
  });

  it("parâmetro inválido: 400", async () => {
    token(["mcp:read"]);
    for (const qs of ["n=0", "codigo=A-0007&n=10000", "codigo=A-0007&n=x", "codigo=A-0007&n=-1", "codigo=A-0007&so_publicada=sim"]) {
      expect((await pedir(qs)).status, qs).toBe(400);
    }
  });

  it("link que não assina: 404, sem caminho de arquivo na resposta", async () => {
    token(["mcp:read"]);
    assinar.mockResolvedValue({ data: null, error: { message: "Object not found" } });
    const r = await pedir("codigo=A-0007&n=0");
    expect(r.status).toBe(404);
    expect(JSON.stringify(await r.json())).not.toContain(PECA);
  });
});

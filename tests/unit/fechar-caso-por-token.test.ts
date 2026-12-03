// @vitest-environment node
/**
 * POST /api/v1/ai/cases/{id}/close por TOKEN (fork elllo, foto2): a ponte da loja fecha o caso
 * "Família e amigos" depois do "sim" da dona, sem avisar o cliente. Token `dsk_` com `mcp:write`
 * e papel manager; organização da linha do token; evento `system` sem pessoa; avisos do sino
 * resolvidos; auditoria com `actorApiTokenId`. A sessão segue como sempre.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => { throw new Error("cliente de sessão no ramo do token"); }) }));
vi.mock("@/lib/auth/server", () => ({ loadAuthUser: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => ({})) }));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined), isServiceRoleConfigured: vi.fn(() => true) }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn(), orgAtivaDaApi: vi.fn() }));
vi.mock("@/lib/mcp/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mcp/auth")>("@/lib/mcp/auth");
  return { ...actual, validateBearerToken: vi.fn() };
});
const chamadas: { sql: string; params: unknown[] }[] = [];
let casos: { org: string; id: string; status: string }[] = [];
function query(sql: string, params: unknown[] = []) {
  chamadas.push({ sql, params });
  const s = sql.replace(/\s+/g, " ").trim();
  if (s.startsWith("select status from agent_cases")) {
    return { rows: casos.filter((c) => c.org === params[0] && c.id === params[1]).map((c) => ({ status: c.status })), rowCount: 1 };
  }
  if (s.startsWith("with updated as ( update agent_cases")) {
    const c = casos.find((x) => x.org === params[0] && x.id === params[1] && x.status === "awaiting_human");
    if (!c) return { rows: [], rowCount: 0 };
    c.status = String(params[2]);
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("update agent_inbox_items")) return { rows: [], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => ({
    query: async (sql: string, p?: unknown[]) => query(sql, p),
    connect: async () => ({ query: async (sql: string, p?: unknown[]) => query(sql, p), release: () => undefined }),
  }),
}));

const { validateBearerToken } = await import("@/lib/mcp/auth");
const { audit } = await import("@/lib/audit");
const { requireRole } = await import("@/lib/auth/require-role");
const { POST } = await import("@/app/api/v1/ai/cases/[id]/close/route");

const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CASO = "c3333333-3333-4333-8333-333333333333";

function token(o: { org?: string; papel?: string; escopos?: string[] } = {}) {
  vi.mocked(validateBearerToken).mockResolvedValue({
    organizationId: o.org ?? ORG_A,
    role: o.papel ?? "manager",
    actor: { type: "api_token", id: "tok-1", role: o.papel ?? "manager" },
    apiTokenId: "tok-1",
    scopes: o.escopos ?? ["mcp:write"],
  } as never);
}
const fechar = (comToken = true) =>
  POST(new NextRequest(`http://crm.local/api/v1/ai/cases/${CASO}/close`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(comToken ? { authorization: "Bearer dsk_teste" } : {}) },
    body: JSON.stringify({ note: "A Izaura disse que é da família; fecho sem avisar." }),
  }), { params: Promise.resolve({ id: CASO }) });

beforeEach(() => {
  vi.clearAllMocks();
  chamadas.length = 0;
  casos = [{ org: ORG_A, id: CASO, status: "awaiting_human" }];
});

describe("fechar caso por token", () => {
  it("o token de A fecha o caso de A: system, sem pessoa, avisos resolvidos, auditoria com o token", async () => {
    token();
    const r = await fechar();
    expect(r.status).toBe(200);
    expect(casos[0]!.status).toBe("cancelled");
    const evento = chamadas.find((c) => c.sql.includes("insert into agent_case_events"))!;
    expect(evento.params[6]).toBeNull();
    expect(evento.sql).toContain("'system'");
    expect(chamadas.some((c) => c.sql.includes("update agent_inbox_items"))).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: null, actorApiTokenId: "tok-1", organizationId: ORG_A }));
    expect(requireRole).not.toHaveBeenCalled();
  });
  it("token de outra org não alcança o caso (404) e não fecha nada", async () => {
    token({ org: ORG_B });
    expect((await fechar()).status).toBe(404);
    expect(casos[0]!.status).toBe("awaiting_human");
  });
  it("escopo mcp:read e papel agent são recusados (403)", async () => {
    token({ escopos: ["mcp:read"] });
    expect((await fechar()).status).toBe(403);
    token({ papel: "agent" });
    expect((await fechar()).status).toBe(403);
    expect(casos[0]!.status).toBe("awaiting_human");
  });
  it("caso que não está aguardando: 409", async () => {
    token();
    casos[0]!.status = "cancelled";
    expect((await fechar()).status).toBe(409);
  });
  it("sem token segue a sessão (requireRole), com a pessoa como autora", async () => {
    vi.mocked(requireRole).mockResolvedValue({ ok: true, user: { id: "u1", idioma: "pt-BR" }, org: { orgId: ORG_A } } as never);
    const r = await fechar(false);
    expect(r.status).toBe(200);
    const evento = chamadas.find((c) => c.sql.includes("insert into agent_case_events"))!;
    expect(evento.params[6]).toBe("u1");
    expect(evento.sql).toContain("'human'");
  });
});

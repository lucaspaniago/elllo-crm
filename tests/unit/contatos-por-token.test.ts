// @vitest-environment node
/**
 * POST /api/v1/contacts por TOKEN, "encontra ou cria" (fork elllo, foto2). O localizador
 * roda contra o cliente falso por organização (`../helpers/cliente-admin-falso`), que só
 * devolve a linha quando a cadeia filtra a organização do token. O handler de criação é
 * um dublê: o que se prova aqui é a porta (escopo, papel, org, módulo) e a regra de não
 * duplicar (com e sem o 9, telefone extra, LID, e-mail, corrida no insert) e o is_personal.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cadeiasForaDaOrganizacao, criarClienteAdminFalso } from "./helpers/cliente-admin-falso";

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => { throw new Error("cliente de sessão usado no ramo do token"); }) }));
vi.mock("@/lib/auth/server", () => ({ loadAuthUser: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(), isServiceRoleConfigured: vi.fn(() => true) }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn(), orgAtivaDaApi: vi.fn() }));
vi.mock("@/lib/legal/perfil-do-pais", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/legal/perfil-do-pais")>();
  return { ...real, perfilDaOrganizacao: vi.fn(async () => real.perfilDoPais("BR")) };
});
vi.mock("@/lib/mcp/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mcp/auth")>("@/lib/mcp/auth");
  return { ...actual, validateBearerToken: vi.fn() };
});
const lid = vi.fn(async () => null as string | null);
vi.mock("@/lib/waha/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/waha/client")>()),
  getWahaClient: vi.fn(() => ({ resolveLidForPhone: lid })),
}));
const criar = vi.fn();
vi.mock("@/app/api/v1/contacts/_handler", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/v1/contacts/_handler")>()),
  createContactHandler: (...a: unknown[]) => criar(...a),
}));

const { validateBearerToken } = await import("@/lib/mcp/auth");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { ApiError } = await import("@/lib/api/types");
const { POST } = await import("@/app/api/v1/contacts/route");

const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EXISTENTE = "a1111111-1111-4111-8111-111111111111";
const NOVO = "a2222222-2222-4222-8222-222222222222";

let falso: ReturnType<typeof criarClienteAdminFalso>;
function cenario(linhas: Record<string, Record<string, unknown>[]> = {}) {
  falso = criarClienteAdminFalso({
    orgDona: ORG_A,
    linhas: {
      contacts: [],
      contact_phones: [],
      channel_sessions: [{ organization_id: ORG_A, provider: "waha", archived_at: null, status: "WORKING", waha_session_name: "org_a" }],
      organizations: [{ id: ORG_A, country: "BR" }],
      ...linhas,
    },
  });
  vi.mocked(createAdminClient).mockReturnValue(falso.cliente as never);
}
const contato = (o: Record<string, unknown>) => ({ organization_id: ORG_A, is_merged_into: null, name: "Fulana", ...o });
function token(o: { org?: string; papel?: string; escopos?: string[]; tipo?: string } = {}) {
  vi.mocked(validateBearerToken).mockResolvedValue({
    organizationId: o.org ?? ORG_A,
    role: o.papel ?? "manager",
    actor: { type: o.tipo ?? "api_token", id: "tok-1", role: o.papel ?? "manager" },
    apiTokenId: "tok-1",
    scopes: o.escopos ?? ["mcp:write"],
  } as never);
}
const pedir = (corpo: Record<string, unknown>) =>
  POST(new NextRequest("http://crm.local/api/v1/contacts", {
    method: "POST",
    headers: { authorization: "Bearer dsk_teste", "content-type": "application/json" },
    body: JSON.stringify(corpo),
  }));
const corpoDe = async (r: Response) => (await r.json()) as { data?: Record<string, unknown> } & Record<string, unknown>;
const dados = (j: Record<string, unknown>) => (j.data ?? j) as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  lid.mockResolvedValue(null);
  criar.mockImplementation(async (_sb: unknown, ctx: { organization_id: string }, input: Record<string, unknown>) => ({ id: NOVO, organization_id: ctx.organization_id, ...input }));
  cenario();
});

describe("a porta", () => {
  it("escopo mcp:read é recusado (403) e não cria", async () => {
    token({ escopos: ["mcp:read"] });
    expect((await pedir({ name: "X", phone_number: "+5567999990001" })).status).toBe(403);
    expect(criar).not.toHaveBeenCalled();
  });
  it("papel abaixo de manager é recusado (403)", async () => {
    token({ papel: "agent" });
    expect((await pedir({ name: "X", phone_number: "+5567999990001" })).status).toBe(403);
  });
  it("token de módulo é recusado", async () => {
    token({ tipo: "module" });
    expect((await pedir({ name: "X" })).status).toBe(403);
    expect(criar).not.toHaveBeenCalled();
  });
  it("token de outra org não acha o contato de A: cria na org DO TOKEN", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: "+5567999990001" })] });
    token({ org: ORG_B });
    const r = await pedir({ name: "X", phone_number: "+5567999990001" });
    expect(r.status).toBe(201);
    expect(criar.mock.calls[0]![1]).toMatchObject({ organization_id: ORG_B });
  });
});

describe("encontra antes de criar (sem mexer no achado)", () => {
  beforeEach(() => token());
  it("mesmo telefone: 200, ja_existia e o contato de sempre", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: "+5567999990001" })] });
    const r = await pedir({ name: "Outra", phone_number: "+5567999990001" });
    expect(r.status).toBe(200);
    expect(dados(await corpoDe(r))).toMatchObject({ id: EXISTENTE, ja_existia: true, achado_por: "telefone" });
    expect(criar).not.toHaveBeenCalled();
    expect(falso.cadeias.filter((c) => c.operacao !== "select")).toEqual([]);
    expect(cadeiasForaDaOrganizacao(falso.cadeias, ORG_A)).toEqual([]);
  });
  it("sem o 9 acha o que está com o 9, e vice-versa", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: "+5567999990001" })] });
    expect(dados(await corpoDe(await pedir({ name: "X", phone_number: "+556799990001" })))).toMatchObject({ id: EXISTENTE, ja_existia: true });
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: "+556799990001" })] });
    expect(dados(await corpoDe(await pedir({ name: "X", phone_number: "+5567999990001" })))).toMatchObject({ id: EXISTENTE, ja_existia: true });
  });
  it("telefone extra da ficha conta", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: "+5567988887777" })], contact_phones: [{ organization_id: ORG_A, contact_id: EXISTENTE, phone_number: "+5567999990001" }] });
    expect(dados(await corpoDe(await pedir({ name: "X", phone_number: "+5567999990001" })))).toMatchObject({ id: EXISTENTE, achado_por: "telefone_extra" });
  });
  it("LID: o canal sabe o LID do telefone e a ficha só tem o LID", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: null, wa_lid: "123456789012345" })] });
    lid.mockResolvedValue("123456789012345");
    const r = await pedir({ name: "X", phone_number: "+5567999990001" });
    expect(dados(await corpoDe(r))).toMatchObject({ id: EXISTENTE, achado_por: "lid" });
    expect(lid).toHaveBeenCalledWith("org_a", expect.stringMatching(/^\+55679/));
  });
  it("e-mail igual (sem telefone) também é o mesmo contato", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, email: "Ana@Loja.com", email_normalized: "ana@loja.com" })] });
    expect(dados(await corpoDe(await pedir({ name: "X", email: "ANA@Loja.com" })))).toMatchObject({ id: EXISTENTE, achado_por: "email" });
  });
  it("ficha fundida em outra não é achada: cria", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: "+5567999990001", is_merged_into: NOVO })] });
    expect((await pedir({ name: "X", phone_number: "+5567999990001" })).status).toBe(201);
  });
  it("corrida: o insert bate na trava única (409 contact_exists) e volta o existente", async () => {
    cenario({ contacts: [contato({ id: EXISTENTE, phone_number: "+5567999990009" })] });
    criar.mockRejectedValue(new ApiError(409, "contact_exists", { contact_id: EXISTENTE }, "req"));
    const r = await pedir({ name: "X", phone_number: "+5567999990001" });
    expect(r.status).toBe(200);
    expect(dados(await corpoDe(r))).toMatchObject({ id: EXISTENTE, ja_existia: true });
  });
});

describe("cria", () => {
  beforeEach(() => token());
  it("novo: 201, ja_existia false, porta manual e ator token", async () => {
    const r = await pedir({ name: "Nova", phone_number: "+5567999990001" });
    expect(r.status).toBe(201);
    expect(dados(await corpoDe(r))).toMatchObject({ id: NOVO, ja_existia: false });
    expect(criar.mock.calls[0]![1]).toMatchObject({ organization_id: ORG_A, actor: { type: "api_token", id: "tok-1" } });
    expect(criar.mock.calls[0]![4]).toEqual({ porta: "manual" });
    expect(criar.mock.calls[0]![2]).not.toHaveProperty("is_personal");
  });
  it("is_personal: nasce pessoal, sem dono pessoa e pela porta que não abre conversa", async () => {
    cenario({ contacts: [] });
    criar.mockImplementation(async (_sb: unknown, ctx: { organization_id: string }) => {
      falso.linhas.contacts!.push(contato({ id: NOVO, organization_id: ctx.organization_id, is_personal: false }));
      return { id: NOVO };
    });
    const r = await pedir({ name: "Amiga da Izaura", phone_number: "+5567999990001", is_personal: true });
    expect(r.status).toBe(201);
    expect(dados(await corpoDe(r))).toMatchObject({ id: NOVO, is_personal: true, ja_existia: false });
    expect(criar.mock.calls[0]![4]).toEqual({ porta: "pessoal" });
    expect(falso.linhas.contacts!.find((c) => c.id === NOVO)).toMatchObject({ is_personal: true, personal_owner_user_id: null });
    expect(cadeiasForaDaOrganizacao(falso.cadeias, ORG_A)).toEqual([]);
  });
});

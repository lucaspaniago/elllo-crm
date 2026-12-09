// @vitest-environment node
/**
 * POST /api/v1/acervo, ação `previa_cadastro_lote` (fork elllo, lote1): a ROTA. Prova o
 * contrato do corpo (JSON e multipart com `fotos_<i>`), os limites (1 a 120 peças, foto até
 * 800 KB, campos de foto no lugar certo, teto do corpo do lote e o de uma peça), que o erro
 * numa peça chega com o índice em `peca`, e que o lote inteiro gasta 2 escritas no teto do
 * token (prévia + gravar), não 2 por peça. A regra do lote é de `lib/acervo/acervo.ts`
 * (dublê aqui; provada em acervo-cadastro-lote.test.ts).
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
const previaCadastroLote = vi.fn();
const previaExcluir = vi.fn();
const previaFotos = vi.fn();
const previaCadastro = vi.fn();
const gravarPrevia = vi.fn();
vi.mock("@/lib/acervo/acervo", async () => {
  const actual = await vi.importActual<typeof import("@/lib/acervo/acervo")>("@/lib/acervo/acervo");
  return { ...actual, previaCadastroLote, previaCadastro, gravarPrevia, previaExcluir, previaFotos };
});

const { validateBearerToken } = await import("@/lib/mcp/auth");
const { POST } = await import("@/app/api/v1/acervo/route");
const { FOTO_BYTES_MAXIMO, TETO_DO_CORPO_DO_ACERVO } = await import("@/lib/acervo/fotos-do-acervo");

const ORG = "a1b2c3d4-0000-4000-8000-000000000001";
const URL_DA_ROTA = "http://crm.local/api/v1/acervo";
const PREVIA = "e1e2e3e4-0000-4000-8000-000000000005";

const peca = (i: number) => ({ codigo: `AUR-${i + 1}`, modelo: "Vestido Aurora", cor: "Azul", tamanho: String(34 + i), uso: "locacao", preco_locacao_centavos: 15000 });
const lote = (k: number, extra: Record<string, unknown> = {}) => ({ acao: "previa_cadastro_lote", pecas: Array.from({ length: k }, (_, i) => peca(i)), publicar: true, ...extra });
const json = (corpo: unknown) =>
  POST(new NextRequest(URL_DA_ROTA, { method: "POST", headers: { authorization: "Bearer dsk_teste", "content-type": "application/json" }, body: JSON.stringify(corpo) }));
const multipart = (dados: unknown, arquivos: Array<[string, number]>) => {
  const form = new FormData();
  form.set("dados", JSON.stringify(dados));
  for (const [campo, tamanho] of arquivos) form.append(campo, new File([new Uint8Array(tamanho)], "f.jpg", { type: "image/jpeg" }));
  return POST(new NextRequest(URL_DA_ROTA, { method: "POST", headers: { authorization: "Bearer dsk_teste" }, body: form }));
};

describe("POST /api/v1/acervo — previa_cadastro_lote (rota)", () => {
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
    previaCadastroLote.mockReset().mockResolvedValue({ ok: true, id_previa: PREVIA, expira_em: "2026-12-04T20:00:00.000Z", vai_gravar: { quantidade: 22 } });
    previaCadastro.mockReset().mockResolvedValue({ ok: true, id_previa: PREVIA, expira_em: "x", vai_gravar: {} });
    gravarPrevia.mockReset().mockResolvedValue({ ok: true, acao: "cadastro_lote", repetido: false, pecas: [{ id: "p1", codigo: "AUR-1" }] });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("22 peças em 2 chamadas: prévia + gravar = 2 escritas no teto do token", async () => {
    const r1 = await json(lote(22));
    expect(r1.status).toBe(200);
    expect(previaCadastroLote).toHaveBeenCalledTimes(1);
    const [, , org, entrada, fotos] = previaCadastroLote.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect((entrada as { pecas: unknown[] }).pecas).toHaveLength(22);
    expect((fotos as Map<number, unknown>).size).toBe(0);
    const r2 = await json({ acao: "gravar", id_previa: PREVIA });
    expect(await r2.json()).toMatchObject({ ok: true, acao: "cadastro_lote", repetido: false, pecas: [{ id: "p1", codigo: "AUR-1" }] });
    expect(tetos.filter((k) => k.startsWith("acervo:tok:"))).toHaveLength(2);
  });

  it("multipart: as fotos de cada peça chegam pelo índice de fotos_<i>", async () => {
    const r = await multipart(lote(10), [["fotos_0", 1000], ["fotos_0", 1000], ["fotos_7", 1000]]);
    expect(r.status).toBe(200);
    const fotos = previaCadastroLote.mock.calls[0]![4] as Map<number, Uint8Array[]>;
    expect([...fotos.keys()].sort()).toEqual([0, 7]);
    expect(fotos.get(0)).toHaveLength(2);
    expect(fotos.get(7)).toHaveLength(1);
  });

  it("erro numa peça chega com o índice em 'peca'", async () => {
    previaCadastroLote.mockResolvedValue({ ok: false, erro: "falta_preco", status: 422, detalhe: "[peça 3] Falta o preço", extra: { peca: 3 } });
    const r = await json(lote(5));
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ ok: false, erro: "falta_preco", detalhe: "[peça 3] Falta o preço", peca: 3 });
  });

  it("limites do corpo: 1 a 120 peças; foto até 800 KB; campos de foto no lugar certo", async () => {
    expect((await json(lote(121))).status).toBe(400);
    expect((await json(lote(0))).status).toBe(400);
    expect((await json(lote(120))).status).toBe(200);
    const grande = await multipart(lote(2), [["fotos_1", FOTO_BYTES_MAXIMO + 1]]);
    expect(grande.status).toBe(413);
    expect(await grande.json()).toMatchObject({ erro: "foto_grande" });
    expect((await multipart(lote(2), [["fotos", 1000]])).status).toBe(400);
    expect((await multipart(lote(2), [["foto_1", 1000]])).status).toBe(400);
    expect((await multipart({ acao: "previa_cadastro", ...peca(0) }, [["fotos_0", 1000]])).status).toBe(400);
    expect(previaCadastroLote).toHaveBeenCalledTimes(1);
  });

  it("um teto só (lote6): 8 cores × 5 fotos no lote passa, e 12 fotos de 800 KB numa peça só também", async () => {
    const quarenta = Array.from({ length: 40 }, (_, k): [string, number] => [`fotos_${Math.floor(k / 5) * 3}`, FOTO_BYTES_MAXIMO - 1024]);
    const r = await multipart(lote(24), quarenta);
    expect(r.status).toBe(200);
    expect((previaCadastroLote.mock.calls[0]![4] as Map<number, unknown[]>).size).toBe(8);
    previaFotos.mockReset().mockResolvedValue({ ok: true, id_previa: PREVIA, expira_em: "x", vai_gravar: { codigo: "AUR-1", fotos: 12 } });
    const doze = Array.from({ length: 12 }, (): [string, number] => ["fotos", FOTO_BYTES_MAXIMO]);
    const umaPeca = await multipart({ acao: "previa_fotos", codigo: "AUR-1", modo: "trocar" }, doze);
    expect(umaPeca.status).toBe(200);
    expect(previaFotos.mock.calls[0]![4] as unknown[]).toHaveLength(12);
    expect(TETO_DO_CORPO_DO_ACERVO).toBe(48 * 1024 * 1024);
  });

  it("loga início e fim de cada ação com status e duração, sem dado de cliente", async () => {
    const linhas: string[] = [];
    const espiao = vi.spyOn(console, "log").mockImplementation((x: unknown) => void linhas.push(String(x)));
    try {
      await json(lote(35));
    } finally {
      espiao.mockRestore();
    }
    const doAcervo = linhas.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => String(l.msg).startsWith("[acervo]"));
    expect(doAcervo.map((l) => l.msg)).toEqual(["[acervo] início", "[acervo] fim"]);
    expect(doAcervo[1]).toMatchObject({ acao: "previa_cadastro_lote", pecas: 35, status: 200, organizationId: ORG });
    expect(typeof doAcervo[1]!.ms).toBe("number");
    expect(JSON.stringify(doAcervo)).not.toContain("Vestido Aurora");
  });

  it("previa_excluir (lote4): só o código chega à regra", async () => {
    previaExcluir.mockReset().mockResolvedValue({ ok: true, id_previa: PREVIA, expira_em: "x", vai_gravar: { codigo: "AUR-1", excluida: true } });
    const r = await json({ acao: "previa_excluir", codigo: "AUR-1" });
    expect(r.status).toBe(200);
    expect(previaExcluir.mock.calls[0]!.slice(1, 3)).toEqual([ORG, "AUR-1"]);
    expect((await json({ acao: "previa_excluir" })).status).toBe(400);
  });

  it("previa_fotos (lote4): fotos no campo 'fotos' do multipart, com o modo", async () => {
    previaFotos.mockReset().mockResolvedValue({ ok: true, id_previa: PREVIA, expira_em: "x", vai_gravar: { codigo: "AUR-1", fotos: 3 } });
    const r = await multipart({ acao: "previa_fotos", codigo: "AUR-1", modo: "acrescentar" }, [["fotos", 1000], ["fotos", 1000]]);
    expect(r.status).toBe(200);
    const [, , org, entrada, fotos] = previaFotos.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect(entrada).toMatchObject({ codigo: "AUR-1", modo: "acrescentar" });
    expect(fotos as unknown[]).toHaveLength(2);
    expect((await multipart({ acao: "previa_fotos", codigo: "AUR-1", modo: "apagar" }, [["fotos", 1000]])).status).toBe(400);
    expect((await multipart({ acao: "previa_publicar", codigo: "AUR-1" }, [["fotos", 1000]])).status).toBe(400);
  });

  it("previa_fotos trocar sem foto (lote5): JSON puro chega à regra com a lista vazia", async () => {
    previaFotos.mockReset().mockResolvedValue({ ok: true, id_previa: PREVIA, expira_em: "x", vai_gravar: { codigo: "AUR-1", modo: "trocar", fotos: 0 } });
    const r = await json({ acao: "previa_fotos", codigo: "AUR-1", modo: "trocar" });
    expect(r.status).toBe(200);
    const [, , org, entrada, fotos] = previaFotos.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect(entrada).toMatchObject({ codigo: "AUR-1", modo: "trocar" });
    expect(fotos as unknown[]).toHaveLength(0);
    expect(await r.json()).toMatchObject({ ok: true, vai_gravar: { fotos: 0 } });
  });

  it("acima do teto (48 MiB), em qualquer ação: 413 sem chegar à regra", async () => {
    const n = Math.floor(TETO_DO_CORPO_DO_ACERVO / FOTO_BYTES_MAXIMO) + 1;
    const demais = Array.from({ length: n }, (_, k): [string, number] => [`fotos_${k % 8}`, FOTO_BYTES_MAXIMO]);
    const r = await multipart(lote(8), demais);
    expect(r.status).toBe(413);
    expect(previaCadastroLote).not.toHaveBeenCalled();
    previaFotos.mockReset();
    const naPeca = await multipart({ acao: "previa_fotos", codigo: "AUR-1", modo: "trocar" }, demais.map((): [string, number] => ["fotos", FOTO_BYTES_MAXIMO]));
    expect(naPeca.status).toBe(413);
    expect(previaFotos).not.toHaveBeenCalled();
  });
});

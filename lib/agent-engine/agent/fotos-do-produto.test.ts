import { beforeEach, describe, expect, it, vi } from "vitest";

import { corpoDoEnvio } from "../edge/crm/send-message";
import {
  enviarComFotos,
  esquecerFaltaDaViewDasFotos,
  FOTOS_DA_PECA_POR_ENVIO,
  intervaloEntreFotos,
  LIMITE_DA_LEGENDA,
  prepararFotosDoProduto,
  type FotoParaEnvio,
} from "./fotos-do-produto";

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const OUTRA_ORG = "aaaaaaaa-0000-4000-8000-000000000002";
const PRODUTO = "bbbbbbbb-0000-4000-8000-000000000001";
const CONVERSA = "cccccccc-0000-4000-8000-000000000001";
const CAPA = `${ORG}/${PRODUTO}/11111111-2222-4333-8444-555555555555.jpg`;
const SEGUNDA = `${ORG}/${PRODUTO}/66666666-7777-4888-8999-000000000000.png`;

function banco(linha: { id: string; fotos: string[] | null } | null) {
  // Sem a view (o CRM do Lucas): a consulta dela dá 42P01 e o envio usa as fotos do produto.
  const query = vi.fn(async (sql: string, _valores: unknown[]) => {
    if (sql.includes("gestao.fotos_da_peca")) throw Object.assign(new Error("sem view"), { code: "42P01" });
    return { rows: linha ? [linha] : [] };
  });
  return { db: { query } as never, query };
}

describe("prepararFotosDoProduto — a foto do catálogo vai para a pasta da conversa", () => {
  it("copia cada foto para whatsapp-media/<org>/<conversa>/, na ordem da tela", async () => {
    const { db, query } = banco({ id: PRODUTO, fotos: [CAPA, SEGUNDA] });
    const copiar = vi.fn(async () => true);

    const r = await prepararFotosDoProduto(db, copiar, {
      tenantId: ORG,
      conversationId: CONVERSA,
      codigo: " IP15 ",
    });

    // O produto é procurado NA organização do job, ativo, pelo código sem espaço.
    expect(query.mock.calls[0]?.[1]).toEqual([ORG, "IP15"]);
    expect(copiar.mock.calls).toEqual([
      [CAPA, `${ORG}/${CONVERSA}/catalogo-11111111-2222-4333-8444-555555555555.jpg`],
      [SEGUNDA, `${ORG}/${CONVERSA}/catalogo-66666666-7777-4888-8999-000000000000.png`],
    ]);
    expect(r).toEqual({
      ok: true,
      tinha: 2,
      fotos: [
        { kind: "image", storagePath: `${ORG}/${CONVERSA}/catalogo-11111111-2222-4333-8444-555555555555.jpg`, mime: "image/jpeg" },
        { kind: "image", storagePath: `${ORG}/${CONVERSA}/catalogo-66666666-7777-4888-8999-000000000000.png`, mime: "image/png" },
      ],
    });
  });

  it("caminho de OUTRA organização na linha nunca é copiado (a cópia é por service role)", async () => {
    const alheio = `${OUTRA_ORG}/${PRODUTO}/11111111-2222-4333-8444-555555555555.jpg`;
    const { db } = banco({ id: PRODUTO, fotos: [alheio] });
    const copiar = vi.fn(async () => true);

    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "IP15" });

    expect(copiar).not.toHaveBeenCalled();
    expect(r).toEqual({ ok: true, fotos: [], tinha: 0 });
  });

  it("código que não existe volta ao modelo como erro de ensino, sem copiar nada", async () => {
    const { db } = banco(null);
    const copiar = vi.fn(async () => true);

    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "XX" });

    expect(r.ok).toBe(false);
    expect(copiar).not.toHaveBeenCalled();
  });

  it("foto que não copiou fica de fora e o resto segue — degradar, não derrubar", async () => {
    const { db } = banco({ id: PRODUTO, fotos: [CAPA, SEGUNDA] });
    const copiar = vi.fn(async (origem: string) => origem !== CAPA);

    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "IP15" });

    expect(r.ok && r.fotos.map((f) => f.mime)).toEqual(["image/png"]);
    expect(r.ok && r.tinha).toBe(2);
  });
});

describe("prepararFotosDoProduto — peça sem foto própria manda as fotos da cor (lote5)", () => {
  const GUARDIA = "bbbbbbbb-0000-4000-8000-000000000009";
  const DA_COR_1 = `${ORG}/${GUARDIA}/11111111-2222-4333-8444-555555555555.jpg`;
  const DA_COR_2 = `${ORG}/${GUARDIA}/66666666-7777-4888-8999-000000000000.png`;

  /** Banco com a view `gestao.fotos_da_peca` (a loja) ou sem ela (`view` = erro que o Postgres daria). */
  function bancoComView(
    produto: { id: string; fotos: string[] | null } | null,
    view: { de_peca_id: string; fotos: string[] } | null | { code: string },
  ) {
    const query = vi.fn(async (sql: string, _valores: unknown[]) => {
      if (sql.includes("gestao.fotos_da_peca")) {
        if (view && "code" in view) throw Object.assign(new Error("view"), view);
        return { rows: view ? [view] : [] };
      }
      return { rows: produto ? [produto] : [] };
    });
    return { db: { query } as never, query };
  }
  const daView = (query: ReturnType<typeof vi.fn>) => query.mock.calls.filter(([sql]) => String(sql).includes("gestao.fotos_da_peca"));

  beforeEach(() => esquecerFaltaDaViewDasFotos());

  it("sem foto própria: copia as da guardiã da cor, na ordem, e pergunta à view pela peça na organização", async () => {
    const { db, query } = bancoComView({ id: PRODUTO, fotos: [] }, { de_peca_id: GUARDIA, fotos: [DA_COR_1, DA_COR_2] });
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "M-0012-2" });
    expect(daView(query).map(([, v]) => v)).toEqual([[ORG, PRODUTO]]);
    expect(copiar.mock.calls.map(([origem]) => origem)).toEqual([DA_COR_1, DA_COR_2]);
    expect(r).toMatchObject({ ok: true, tinha: 2 });
    expect(r.ok && r.fotos.map((f) => f.storagePath)).toEqual([
      `${ORG}/${CONVERSA}/catalogo-11111111-2222-4333-8444-555555555555.jpg`,
      `${ORG}/${CONVERSA}/catalogo-66666666-7777-4888-8999-000000000000.png`,
    ]);
  });

  it("guardiã com a lista [cor | tamanho | próprias] (lote6): manda só o que a view der, não a lista inteira", async () => {
    const { db, query } = bancoComView({ id: PRODUTO, fotos: [DA_COR_1, DA_COR_2, CAPA] }, { de_peca_id: PRODUTO, fotos: [CAPA] });
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "M-0012-1" });
    expect(daView(query)).toHaveLength(1);
    expect(copiar.mock.calls.map(([origem]) => origem)).toEqual([CAPA]);
    expect(r).toMatchObject({ ok: true, tinha: 1 });
  });

  it("produto fora da view (sem linha, ex.: fora do acervo): as fotos dele, como sempre", async () => {
    const { db, query } = bancoComView({ id: PRODUTO, fotos: [CAPA] }, null);
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "IP15" });
    expect(daView(query)).toHaveLength(1);
    expect(copiar.mock.calls.map(([origem]) => origem)).toEqual([CAPA]);
    expect(r).toMatchObject({ ok: true, tinha: 1 });
  });

  it("foto da view: de qualquer peça DESTA organização passa (cor, tamanho...); de outra organização ou torta, nunca", async () => {
    const alheia = `${OUTRA_ORG}/${GUARDIA}/11111111-2222-4333-8444-555555555555.jpg`;
    const doTamanho = `${ORG}/${PRODUTO}/66666666-7777-4888-8999-000000000000.png`;
    const semPeca = `${ORG}/pasta/11111111-2222-4333-8444-555555555555.jpg`;
    const fugindo = `${ORG}/${GUARDIA}/../../${OUTRA_ORG}/x.jpg`;
    const { db } = bancoComView({ id: PRODUTO, fotos: [] }, { de_peca_id: GUARDIA, fotos: [alheia, doTamanho, semPeca, fugindo, DA_COR_1] });
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "M-0012-2" });
    expect(copiar.mock.calls.map(([origem]) => origem)).toEqual([doTamanho, DA_COR_1]);
    expect(r).toMatchObject({ ok: true, tinha: 2 });
  });

  it("a view só precisa de organization_id, peca_id e fotos (lote6): a consulta não pede outra coluna", async () => {
    const { db, query } = bancoComView({ id: PRODUTO, fotos: [] }, { de_peca_id: GUARDIA, fotos: [DA_COR_1] });
    await prepararFotosDoProduto(db, vi.fn(async (_o: string, _d: string) => true), { tenantId: ORG, conversationId: CONVERSA, codigo: "M-0012-2" });
    const [sql] = daView(query)[0]!;
    expect(String(sql)).toMatch(/^select fotos from gestao\.fotos_da_peca where organization_id = \$1 and peca_id = \$2$/);
  });

  it("mais de 5 fotos (lote6): copia todas, na ordem", async () => {
    const muitas = Array.from({ length: 8 }, (_, i) => `${ORG}/${GUARDIA}/1111111${i}-2222-4333-8444-555555555555.jpg`);
    const { db } = bancoComView({ id: PRODUTO, fotos: [] }, { de_peca_id: GUARDIA, fotos: muitas });
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "M-0012-2" });
    expect(copiar.mock.calls.map(([origem]) => origem)).toEqual(muitas);
    expect(r).toMatchObject({ ok: true, tinha: 8 });
  });

  it("a view diz que as fotos são da própria peça (sem guardiã): só texto, como hoje", async () => {
    const { db } = bancoComView({ id: PRODUTO, fotos: [] }, { de_peca_id: PRODUTO, fotos: [] });
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    expect(await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "X-1" })).toEqual({ ok: true, fotos: [], tinha: 0 });
    expect(copiar).not.toHaveBeenCalled();
  });

  it.each(["42P01", "3F000"])("banco SEM a view (CRM do Lucas, erro %s): jeito de hoje, sem erro, e não pergunta de novo a cada envio", async (code) => {
    const { db, query } = bancoComView({ id: PRODUTO, fotos: null }, { code });
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const entrada = { tenantId: ORG, conversationId: CONVERSA, codigo: "IP15" };
    expect(await prepararFotosDoProduto(db, copiar, entrada)).toEqual({ ok: true, fotos: [], tinha: 0 });
    expect(await prepararFotosDoProduto(db, copiar, entrada)).toEqual({ ok: true, fotos: [], tinha: 0 });
    expect(daView(query)).toHaveLength(1);
    expect(copiar).not.toHaveBeenCalled();
  });

  it("outro erro da view (passageiro): jeito de hoje, e tenta a view de novo no próximo envio", async () => {
    const { db, query } = bancoComView({ id: PRODUTO, fotos: [] }, { code: "57014" });
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const entrada = { tenantId: ORG, conversationId: CONVERSA, codigo: "IP15" };
    expect(await prepararFotosDoProduto(db, copiar, entrada)).toEqual({ ok: true, fotos: [], tinha: 0 });
    expect(await prepararFotosDoProduto(db, copiar, entrada)).toEqual({ ok: true, fotos: [], tinha: 0 });
    expect(daView(query)).toHaveLength(2);
  });
});

describe("enviarComFotos — o texto é a legenda da primeira foto", () => {
  const FOTO_1: FotoParaEnvio = { kind: "image", storagePath: `${ORG}/${CONVERSA}/catalogo-1.jpg`, mime: "image/jpeg" };
  const FOTO_2: FotoParaEnvio = { kind: "image", storagePath: `${ORG}/${CONVERSA}/catalogo-2.jpg`, mime: "image/jpeg" };

  function canal(desfechos: string[] = []) {
    const enviados: Array<{ tipo: "texto" | "foto"; corpo: string; foto?: string }> = [];
    let i = 0;
    const proximo = () => ({ kind: desfechos[i++] ?? "sent", messageId: `m${i}` });
    return {
      enviados,
      opts: {
        enviarTexto: async (corpo: string) => (enviados.push({ tipo: "texto", corpo }), proximo()),
        enviarFoto: async (foto: FotoParaEnvio, legenda: string) => (
          enviados.push({ tipo: "foto", corpo: legenda, foto: foto.storagePath }), proximo()
        ),
        sleep: vi.fn(async () => undefined),
        jitter: () => 1500,
      },
    };
  }

  it("sem foto, é o envio de texto de sempre", async () => {
    const c = canal();
    await enviarComFotos("Custa R$ 10", [], c.opts);
    expect(c.enviados).toEqual([{ tipo: "texto", corpo: "Custa R$ 10" }]);
  });

  it("com fotos: a capa leva o texto, as demais vão sem legenda, com a pausa anti-ban entre elas", async () => {
    const c = canal();
    await enviarComFotos("iPhone 15 por R$ 5.499", [FOTO_1, FOTO_2], c.opts);
    expect(c.enviados).toEqual([
      { tipo: "foto", corpo: "iPhone 15 por R$ 5.499", foto: FOTO_1.storagePath },
      { tipo: "foto", corpo: "", foto: FOTO_2.storagePath },
    ]);
    expect(c.opts.sleep).toHaveBeenCalledTimes(1);
  });

  it("texto maior que a legenda do WhatsApp sai como texto, e as fotos depois", async () => {
    const c = canal();
    const longo = "a".repeat(LIMITE_DA_LEGENDA + 1);
    await enviarComFotos(longo, [FOTO_1], c.opts);
    expect(c.enviados).toEqual([
      { tipo: "texto", corpo: longo },
      { tipo: "foto", corpo: "", foto: FOTO_1.storagePath },
    ]);
  });

  // O teto de mensagens do turno é medido ANTES DE CADA FOTO, contando o que
  // já saiu. Achado de revisão: com o teto calculado uma vez, antes do texto, a
  // descrição longa (texto à parte) não era descontada e o turno estourava.
  describe("teto de mensagens do turno (max_sends_per_turn)", () => {
    const FOTO_3: FotoParaEnvio = { kind: "image", storagePath: `${ORG}/${CONVERSA}/catalogo-3.jpg`, mime: "image/jpeg" };
    const comTeto = (c: ReturnType<typeof canal>, teto: number) => ({
      ...c.opts,
      restantes: () => teto - c.enviados.length,
    });

    it("descrição longa + 3 fotos com teto 3: o texto gasta uma, e só 2 fotos saem", async () => {
      const c = canal();
      const longo = "a".repeat(LIMITE_DA_LEGENDA + 1);
      await enviarComFotos(longo, [FOTO_1, FOTO_2, FOTO_3], comTeto(c, 3));
      expect(c.enviados).toHaveLength(3);
      expect(c.enviados.map((e) => e.tipo)).toEqual(["texto", "foto", "foto"]);
    });

    it("legenda que cabe + 3 fotos com teto 3: as 3 saem, a capa com o texto", async () => {
      const c = canal();
      await enviarComFotos("Caneca por R$ 49", [FOTO_1, FOTO_2, FOTO_3], comTeto(c, 3));
      expect(c.enviados.map((e) => e.tipo)).toEqual(["foto", "foto", "foto"]);
    });

    it("teto já gasto: só o texto sai, sem foto", async () => {
      const c = canal();
      await enviarComFotos("Caneca por R$ 49", [FOTO_1], { ...c.opts, restantes: () => 0 });
      expect(c.enviados).toEqual([{ tipo: "texto", corpo: "Caneca por R$ 49" }]);
    });
  });

  it("para no primeiro desfecho que não é sucesso — contato bloqueado não recebe a segunda foto", async () => {
    const c = canal(["blocked"]);
    const r = await enviarComFotos("oi", [FOTO_1, FOTO_2], c.opts);
    expect(r.kind).toBe("blocked");
    expect(c.enviados).toHaveLength(1);
  });
});

describe("corpoDoEnvio — a foto chega ao handler como imagem da conversa", () => {
  const base = {
    tenantId: ORG,
    leadId: "lead",
    jobId: "job",
    seq: 1,
    conversationId: CONVERSA,
  };

  it("com media: type image, caminho e mime, e a legenda no body", () => {
    expect(
      corpoDoEnvio({ ...base, body: "legenda", media: { kind: "image", storagePath: "p.jpg", mime: "image/jpeg" } }, "k"),
    ).toEqual({
      conversation_id: CONVERSA,
      type: "image",
      media_storage_path: "p.jpg",
      media_mime: "image/jpeg",
      body: "legenda",
      metadata: { idempotency_key: "k" },
    });
  });

  it("foto sem legenda vai SEM body — o schema do envio recusa corpo vazio", () => {
    const corpo = corpoDoEnvio({ ...base, body: "", media: { kind: "image", storagePath: "p.jpg", mime: "image/jpeg" } }, "k");
    expect("body" in corpo).toBe(false);
  });

  it("áudio continua áudio na borda do handler", () => {
    expect(
      corpoDoEnvio(
        {
          ...base,
          body: "",
          media: { kind: "audio", storagePath: "apresentacao.ogg", mime: "audio/ogg" },
        },
        "k",
      ),
    ).toMatchObject({
      type: "audio",
      media_storage_path: "apresentacao.ogg",
      media_mime: "audio/ogg",
    });
  });

  it("texto comum segue texto", () => {
    expect(corpoDoEnvio({ ...base, body: "oi" }, "k")).toMatchObject({ type: "text", body: "oi" });
  });
});

describe("fotos da peça pedida, todas e com intervalo (lote6)", () => {
  const DONA = "bbbbbbbb-0000-4000-8000-000000000009";
  const doze = Array.from({ length: 12 }, (_, i) => `${ORG}/${DONA}/${String(i).padStart(8, "0")}-2222-4333-8444-555555555555.jpg`);
  const banco12 = (fotos: string[]) => {
    const query = vi.fn(async (sql: string, _valores: unknown[]) =>
      sql.includes("gestao.fotos_da_peca") ? { rows: [{ fotos }] } : { rows: [{ id: PRODUTO, fotos: [] }] },
    );
    return { db: { query } as never, query };
  };

  beforeEach(() => esquecerFaltaDaViewDasFotos());

  it("peça de 12 fotos: copia as 12 e manda as 12 (sem teto), a 1ª com o texto, e espera o intervalo entre elas", async () => {
    const { db } = banco12(doze);
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "M-0012-2" });
    expect(copiar).toHaveBeenCalledTimes(12);
    expect(r).toMatchObject({ ok: true, tinha: 12 });
    const fotos = r.ok ? r.fotos : [];
    const enviadas: Array<{ legenda: string; caminho: string }> = [];
    const esperas: number[] = [];
    const sorteios = [0, 0.5, 0.999];
    let k = 0;
    const ultimo = await enviarComFotos("Olha as fotos do vestido!", fotos, {
      enviarTexto: async () => ({ kind: "sent" as const }),
      enviarFoto: async (foto, legenda) => {
        enviadas.push({ legenda, caminho: foto.storagePath });
        return { kind: "sent" as const };
      },
      sleep: async (ms) => void esperas.push(ms),
      jitter: () => intervaloEntreFotos(1200, () => sorteios[k++ % 3]!),
    });
    expect(ultimo.kind).toBe("sent");
    expect(enviadas).toHaveLength(12);
    expect(enviadas[0]!.legenda).toBe("Olha as fotos do vestido!");
    expect(enviadas.slice(1).every((e) => e.legenda === "")).toBe(true);
    expect(enviadas.map((e) => e.caminho)).toEqual(fotos.map((f) => f.storagePath));
    expect(esperas).toHaveLength(11);
    expect(Math.min(...esperas)).toBeGreaterThanOrEqual(2000);
    expect(Math.max(...esperas)).toBeLessThan(3500);
  });

  it("o intervalo: 2 a 3,5 s; o throttle do número, se maior, vira o piso", () => {
    expect(intervaloEntreFotos(1200, () => 0)).toBe(2000);
    expect(intervaloEntreFotos(1200, () => 0.9999)).toBe(3499);
    expect(intervaloEntreFotos(2500, () => 0)).toBe(2500);
    expect(intervaloEntreFotos(undefined, () => 0.5)).toBe(2750);
  });

  it("mais que FOTOS_DA_PECA_POR_ENVIO: copia só as que vão sair, e `tinha` conta todas", async () => {
    const setenta = Array.from({ length: 70 }, (_, i) => `${ORG}/${DONA}/${String(i).padStart(8, "0")}-2222-4333-8444-555555555555.jpg`);
    const { db } = banco12(setenta);
    const copiar = vi.fn(async (_origem: string, _destino: string) => true);
    const r = await prepararFotosDoProduto(db, copiar, { tenantId: ORG, conversationId: CONVERSA, codigo: "M-0012-2" });
    expect(FOTOS_DA_PECA_POR_ENVIO).toBe(60);
    expect(copiar).toHaveBeenCalledTimes(60);
    expect(copiar.mock.calls.map(([o]) => o)).toEqual(setenta.slice(0, 60));
    expect(r).toMatchObject({ ok: true, tinha: 70 });
  });
});

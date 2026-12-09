/**
 * Fork elllo (saidalib1, 08/12/2026): a EXCEÇÃO da trava de saída. Com a organização em
 * SAIDA_BLOQUEADA_ORGS, só TEXTO e IMAGEM para um número de SAIDA_LIBERADA_PARA daquela
 * organização chegam à rede. Qualquer outro número, qualquer outra ação (visto, digitando,
 * áudio, vídeo, documento, reação, editar, apagar, cartão, status) e o número liberado de
 * OUTRA organização continuam `saida_bloqueada`. Números fictícios.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { wahaAdapter } from "@/lib/channels/adapters/waha";
import {
  SaidaBloqueadaError,
  barrarSaidaDaOrg,
  barrarSaidaDaSessao,
  numeroDoDestino,
  numerosLiberadosDaOrg,
  prefixoDaSessaoDaOrg,
  textoLiberadoPara,
} from "@/lib/channels/saida-bloqueada";
import { WahaClient } from "@/lib/waha/client";

const ORG = "a1b2c3d4-0000-4000-8000-000000000001";
const OUTRA = "ffffffff-0000-4000-8000-000000000002";
const SESSAO = `${prefixoDaSessaoDaOrg(ORG)}_55ae6e61221248108e41e65a95b3680d`;
const LIBERADO = "5567900001111"; // com o nono dígito
const LIBERADO_12 = "556700001111"; // a mesma pessoa sem o nono dígito (forma comum do WhatsApp)
const OUTRO = "5567900002222";
const env = (bloq: string, lib: string) =>
  ({ SAIDA_BLOQUEADA_ORGS: bloq, SAIDA_LIBERADA_PARA: lib }) as unknown as NodeJS.ProcessEnv;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("exceção da trava: a lista", () => {
  it("org:numero, as duas formas do número; item malformado, de outra org ou sem 55 é ignorado", () => {
    const e = env(ORG, ` ${ORG}:${LIBERADO} , ${OUTRA}:${OUTRO}, ${ORG}:123, lixo, :${OUTRO}, ${ORG}:+1 555 0100 `);
    expect([...numerosLiberadosDaOrg(ORG, e)].sort()).toEqual([LIBERADO_12, LIBERADO].sort());
    expect([...numerosLiberadosDaOrg(OUTRA, e)].sort()).toEqual(["556700002222", OUTRO].sort());
    expect(numerosLiberadosDaOrg(ORG, env(ORG, "")).size).toBe(0);
  });
  it("o destino casa por chatId de pessoa ou E.164; @lid, grupo e canal nunca", () => {
    expect(numeroDoDestino(`${LIBERADO}@c.us`)).toBe(LIBERADO);
    expect(numeroDoDestino(`${LIBERADO_12}@s.whatsapp.net`)).toBe(LIBERADO_12);
    expect(numeroDoDestino(`+${LIBERADO}`)).toBe(LIBERADO);
    expect(numeroDoDestino("123456789012345@lid")).toBeNull();
    expect(numeroDoDestino("120363000000000000@g.us")).toBeNull();
    expect(numeroDoDestino("120363000000000000@newsletter")).toBeNull();
    expect(numeroDoDestino("status@broadcast")).toBeNull();
    expect(textoLiberadoPara(ORG, `${LIBERADO_12}@c.us`, env(ORG, `${ORG}:${LIBERADO}`))).toBe(true);
    expect(textoLiberadoPara(ORG, `${OUTRO}@c.us`, env(ORG, `${ORG}:${LIBERADO}`))).toBe(false);
  });
  it("sem liberação (todo caminho que não é texto) a trava é a de sempre, mesmo para o número liberado", () => {
    const e = env(ORG, `${ORG}:${LIBERADO}`);
    expect(() => barrarSaidaDaOrg(ORG, "x", e)).toThrow(SaidaBloqueadaError);
    expect(() => barrarSaidaDaSessao(SESSAO, "x", e)).toThrow(SaidaBloqueadaError);
    expect(() => barrarSaidaDaOrg(ORG, "x", e, { para: `${LIBERADO}@c.us` })).not.toThrow();
    expect(() => barrarSaidaDaSessao(SESSAO, "x", e, { para: `${LIBERADO}@c.us` })).not.toThrow();
    expect(() => barrarSaidaDaSessao(SESSAO, "x", e, { para: `${OUTRO}@c.us` })).toThrow(SaidaBloqueadaError);
  });
  it("o número liberado de OUTRA organização não abre a trava desta", () => {
    const e = env(ORG, `${OUTRA}:${LIBERADO}`);
    expect(() => barrarSaidaDaSessao(SESSAO, "x", e, { para: `${LIBERADO}@c.us` })).toThrow(SaidaBloqueadaError);
    expect(() => barrarSaidaDaOrg(ORG, "x", e, { para: `${LIBERADO}@c.us` })).toThrow(SaidaBloqueadaError);
  });
  it("organização sem trava: a lista não muda nada", () => {
    expect(() => barrarSaidaDaOrg(OUTRA, "x", env(ORG, ""))).not.toThrow();
  });
});

describe("exceção da trava: o cliente do WAHA", () => {
  const ligar = () => {
    vi.stubEnv("SAIDA_BLOQUEADA_ORGS", ORG);
    vi.stubEnv("SAIDA_LIBERADA_PARA", `${ORG}:${LIBERADO}`);
    const rede = vi.fn(async () => new Response(JSON.stringify({ id: "true_x@c.us_ABC" }), { status: 200 }));
    vi.stubGlobal("fetch", rede);
    return { rede, c: new WahaClient("http://waha.invalido", "chave") };
  };

  it("texto para o número liberado (nas duas formas) chega à rede, uma vez cada", async () => {
    const { rede, c } = ligar();
    await c.sendMessage(SESSAO, `${LIBERADO}@c.us`, "oi");
    await c.sendMessage(SESSAO, `${LIBERADO_12}@c.us`, "oi");
    expect(rede).toHaveBeenCalledTimes(2);
    expect(String((rede.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/sendText$/);
  });

  it("texto para QUALQUER outro número continua saida_bloqueada e não chega à rede", async () => {
    const { rede, c } = ligar();
    for (const destino of [`${OUTRO}@c.us`, "123456789012345@lid", "120363000000000000@g.us", "status@broadcast"]) {
      await expect(c.sendMessage(SESSAO, destino, "oi")).rejects.toBeInstanceOf(SaidaBloqueadaError);
    }
    expect(rede).not.toHaveBeenCalled();
  });

  it("IMAGEM para o número liberado chega à rede; para qualquer outro, saida_bloqueada sem rede", async () => {
    const { rede, c } = ligar();
    await c.sendMedia(SESSAO, `${LIBERADO_12}@c.us`, { endpoint: "sendImage", payload: { file: {} } });
    expect(rede).toHaveBeenCalledTimes(1);
    expect(String((rede.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/sendImage$/);
    for (const destino of [`${OUTRO}@c.us`, "123456789012345@lid", "120363000000000000@g.us"]) {
      await expect(c.sendMedia(SESSAO, destino, { endpoint: "sendImage", payload: {} })).rejects.toBeInstanceOf(
        SaidaBloqueadaError,
      );
    }
    expect(rede).toHaveBeenCalledTimes(1);
  });

  it("para o número liberado, todo o resto continua barrado: visto, digitando, áudio, vídeo, documento, figurinha, reação, editar, apagar, cartão, status", async () => {
    const { rede, c } = ligar();
    const chat = `${LIBERADO}@c.us`;
    const outras = [
      () => c.sendSeen(SESSAO, chat),
      () => c.setPresence(SESSAO, chat, "typing"),
      () => c.sendMedia(SESSAO, chat, { endpoint: "sendVoice", payload: {} }),
      () => c.sendMedia(SESSAO, chat, { endpoint: "sendVideo", payload: {} }),
      () => c.sendMedia(SESSAO, chat, { endpoint: "sendFile", payload: {} }),
      () => c.sendMedia(SESSAO, chat, { endpoint: "sendImage/../sendFile", payload: {} }),
      () => c.sendReaction(SESSAO, "m1", "👍"),
      () => c.editMessage(SESSAO, chat, "m1", "x"),
      () => c.deleteMessage(SESSAO, chat, "m1"),
      () => c.sendContactVcard(SESSAO, chat, [] as never),
      () => c.rejectCall(SESSAO, chat, "call-1"),
      () => c.sendStatusImage(SESSAO, { mimetype: "image/jpeg", data: "x" }),
    ];
    for (const chamar of outras) {
      await expect(chamar()).rejects.toBeInstanceOf(SaidaBloqueadaError);
    }
    expect(rede).not.toHaveBeenCalled();
  });
});

describe("exceção da trava: o adaptador do WAHA", () => {
  const base = { organizationId: ORG, sessionRef: SESSAO } as const;
  const enviar = (extra: Record<string, unknown>) => wahaAdapter.send({ ...base, ...extra } as never);

  it("áudio, vídeo, documento e cartão para o número liberado continuam barrados, antes de qualquer rede", async () => {
    vi.stubEnv("SAIDA_BLOQUEADA_ORGS", ORG);
    vi.stubEnv("SAIDA_LIBERADA_PARA", `${ORG}:${LIBERADO}`);
    const rede = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", rede);
    for (const kind of ["audio", "video", "document", "sticker"]) {
      await expect(
        enviar({ to: `${LIBERADO}@c.us`, kind, media: { url: "https://x.invalid/a", mimeType: "application/octet-stream" } }),
      ).rejects.toBeInstanceOf(SaidaBloqueadaError);
    }
    await expect(
      enviar({ to: `${OUTRO}@c.us`, kind: "image", media: { url: "https://x.invalid/a.jpg", mimeType: "image/jpeg" } }),
    ).rejects.toBeInstanceOf(SaidaBloqueadaError);
    await expect(
      enviar({ to: `${LIBERADO}@c.us`, kind: "contact", contact: { fullName: "X", phoneNumber: OUTRO } }),
    ).rejects.toBeInstanceOf(SaidaBloqueadaError);
    expect(rede).not.toHaveBeenCalled();
  });

  it("texto para outro número barra no adaptador, antes de qualquer rede", async () => {
    vi.stubEnv("SAIDA_BLOQUEADA_ORGS", ORG);
    vi.stubEnv("SAIDA_LIBERADA_PARA", `${ORG}:${LIBERADO}`);
    const rede = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", rede);
    await expect(enviar({ to: `${OUTRO}@c.us`, kind: "text", body: "oi" })).rejects.toBeInstanceOf(SaidaBloqueadaError);
    expect(rede).not.toHaveBeenCalled();
  });
});

describe("saidalib2: o @lid EXATO listado também é liberado (só texto e imagem)", () => {
  const LID = "123456789012345";
  const OUTRO_LID = "987654321098765";
  const lista = `${ORG}:${LIBERADO},${ORG}:${LID}@lid,${OUTRA}:${OUTRO_LID}@lid,${ORG}:abc@lid,${ORG}:12@lid`;

  it("a lista guarda o @lid à parte do número; @lid malformado ou de outra org não entra", () => {
    expect([...numerosLiberadosDaOrg(ORG, env(ORG, lista))].sort()).toEqual([LIBERADO_12, LIBERADO, `lid:${LID}`].sort());
    expect(textoLiberadoPara(ORG, `${LID}@lid`, env(ORG, lista))).toBe(true);
    expect(textoLiberadoPara(ORG, `${OUTRO_LID}@lid`, env(ORG, lista))).toBe(false);
    expect(textoLiberadoPara(ORG, `${LID}@c.us`, env(ORG, lista))).toBe(false);
    expect(textoLiberadoPara(ORG, `${LID}@g.us`, env(ORG, lista))).toBe(false);
    expect(textoLiberadoPara(OUTRA, `${LID}@lid`, env(OUTRA, lista))).toBe(false);
  });

  it("cliente: texto e imagem ao @lid listado chegam à rede; o resto ao mesmo @lid e outro @lid continuam barrados", async () => {
    vi.stubEnv("SAIDA_BLOQUEADA_ORGS", ORG);
    vi.stubEnv("SAIDA_LIBERADA_PARA", lista);
    const rede = vi.fn(async () => new Response(JSON.stringify({ id: "true_x@lid_ABC" }), { status: 200 }));
    vi.stubGlobal("fetch", rede);
    const c = new WahaClient("http://waha.invalido", "chave");
    const chat = `${LID}@lid`;
    await c.sendMessage(SESSAO, chat, "oi");
    await c.sendMedia(SESSAO, chat, { endpoint: "sendImage", payload: { file: {} } });
    expect(rede).toHaveBeenCalledTimes(2);
    const barradas = [
      () => c.sendMessage(SESSAO, `${OUTRO_LID}@lid`, "oi"),
      () => c.sendSeen(SESSAO, chat),
      () => c.setPresence(SESSAO, chat, "typing"),
      () => c.sendMedia(SESSAO, chat, { endpoint: "sendVoice", payload: {} }),
      () => c.sendMedia(SESSAO, chat, { endpoint: "sendFile", payload: {} }),
      () => c.sendContactVcard(SESSAO, chat, [] as never),
    ];
    for (const chamar of barradas) {
      await expect(chamar()).rejects.toBeInstanceOf(SaidaBloqueadaError);
    }
    expect(rede).toHaveBeenCalledTimes(2);
  });

  it("adaptador: áudio e cartão ao @lid listado e texto a outro @lid barram antes da rede", async () => {
    vi.stubEnv("SAIDA_BLOQUEADA_ORGS", ORG);
    vi.stubEnv("SAIDA_LIBERADA_PARA", lista);
    const rede = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", rede);
    const enviar = (extra: Record<string, unknown>) =>
      wahaAdapter.send({ organizationId: ORG, sessionRef: SESSAO, ...extra } as never);
    await expect(
      enviar({ to: `${LID}@lid`, kind: "audio", media: { url: "https://x.invalid/a", mimeType: "audio/ogg" } }),
    ).rejects.toBeInstanceOf(SaidaBloqueadaError);
    await expect(
      enviar({ to: `${LID}@lid`, kind: "contact", contact: { fullName: "X", phoneNumber: OUTRO } }),
    ).rejects.toBeInstanceOf(SaidaBloqueadaError);
    await expect(enviar({ to: `${OUTRO_LID}@lid`, kind: "text", body: "oi" })).rejects.toBeInstanceOf(SaidaBloqueadaError);
    expect(rede).not.toHaveBeenCalled();
  });
});

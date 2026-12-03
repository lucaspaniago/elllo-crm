/**
 * Fork elllo (robo1): a conversa com atendimento automático e o limite de respostas sem humano.
 * Casos tirados do ensaio de 03/12 (a academia com robô) e o caso que não pode quebrar: a
 * saudação automática do WhatsApp Business seguida de uma PESSOA de verdade.
 */
import { describe, expect, it } from "vitest";

import {
  AVISO_DE_ROBO,
  decidirGuarda,
  respostasDaIa,
  sinaisDeRobo,
  type MensagemDaConversa,
} from "@/lib/agent-engine/agent/conversa-com-robo";

const T0 = Date.parse("2026-12-03T20:03:00Z");
const em = (s: number) => new Date(T0 + s * 1000);
const nossa = (s: number, body = "Oi, boa tarde! Tudo certo?"): MensagemDaConversa => ({ direction: "outbound", body, created_at: em(s), sent_via: "ai", sent_by_user_id: null });
const dela = (s: number, body: string): MensagemDaConversa => ({ direction: "inbound", body, created_at: em(s), sent_via: null, sent_by_user_id: null });
/** Pessoa empolgada: a abertura e depois n trocas, uma a cada 50 s; termina com a pessoa falando. */
function conversaAnimada(n: number): MensagemDaConversa[] {
  const msgs: MensagemDaConversa[] = [nossa(0), nossa(7)];
  for (let k = 1; k <= n; k++) msgs.push({ ...dela(k * 50 - 30, `pergunta ${k}`), id: `in-${k}` }, nossa(k * 50));
  msgs.push({ ...dela(n * 50 + 20, "e mais uma coisa"), id: "in-ultima" });
  return msgs;
}
const atendente = (s: number): MensagemDaConversa => ({ direction: "outbound", body: "Oi, aqui é o Lucas", created_at: em(s), sent_via: "manual", sent_by_user_id: "u1" });
const BOAS_VINDAS =
  "💚 Seja bem-vindo à TOP FIT! 💚\nAqui o seu resultado é prioridade!\n🕒 Horário de Funcionamento:\n📅 Segunda a Sexta: 05h30 às 13h00 | 14h00 às 21h30\n💪 Nossos Planos:\n✅ Plano Básico • R$ 114,99";

describe("sinais de robô", () => {
  it("texto longo que chega em 6 s, menu numerado, pede dígito, se diz automático, repetida", () => {
    expect(sinaisDeRobo(dela(27, BOAS_VINDAS), em(21), [])).toContain("texto_longo_instantaneo");
    expect(sinaisDeRobo(dela(30, "Escolha:\n1 - Planos\n2 - Horários\n3 - Falar com atendente"), null, [])).toContain("menu_numerado");
    expect(sinaisDeRobo(dela(30, "Digite 1 para matrícula"), null, [])).toContain("pede_digito");
    expect(sinaisDeRobo(dela(30, "Olá! Sou a assistente virtual da academia."), null, [])).toContain("se_diz_automatico");
    const r = dela(10, "Nosso horário é das 6h às 22h, de segunda a sábado.");
    expect(sinaisDeRobo(dela(90, r.body!), null, [r])).toContain("mensagem_repetida");
  });
  it("uma pessoa escrevendo normal não tem sinal (a Rafaela da Integrare: 398 caracteres em 69 s)", () => {
    const rafaela = "Oi, Helô! Aqui é a Rafaela, da Integrare. ".padEnd(398, "x");
    expect(sinaisDeRobo(dela(69, rafaela), em(0), [])).toEqual([]);
    expect(sinaisDeRobo(dela(20, "Boa tarde! Quem fala?"), em(0), [])).toEqual([]);
  });
});

describe("a guarda", () => {
  it("1º sinal de robô: o turno segue com o aviso (uma frase curta) e marca a conversa", () => {
    const d = decidirGuarda([nossa(21), dela(27, BOAS_VINDAS)], em(40), null);
    expect(d).toMatchObject({ pular: false, instrucao: AVISO_DE_ROBO, marcar: true });
  });
  it("o robô insiste depois da marca: o turno é pulado", () => {
    const msgs = [nossa(21), dela(27, BOAS_VINDAS), nossa(60, "Pode me passar para alguém da gestão?"), dela(66, "Olá! Sou a assistente virtual. Digite 1 para planos.")];
    expect(decidirGuarda(msgs, em(70), em(40))).toMatchObject({ pular: true, motivo: "robo" });
  });
  it("saudação automática e depois uma PESSOA: com a marca, a pessoa ainda é respondida", () => {
    const msgs = [nossa(21), dela(27, BOAS_VINDAS), nossa(60, "Pode me passar para alguém da gestão?"), dela(400, "Oi, aqui é a Carla, sou a dona. Do que se trata?")];
    expect(decidirGuarda(msgs, em(405), em(40))).toMatchObject({ pular: false, instrucao: null });
  });
  it("limite duro: 10 respostas (turnos, não bolhas) em 10 min sem humano no meio; a abertura não conta", () => {
    const msgs = conversaAnimada(10);
    expect(respostasDaIa(msgs, em(-600))).toBe(10);
    const d = decidirGuarda(msgs, em(10 * 50 + 30), null);
    expect(d).toMatchObject({ pular: true, motivo: "limite", respostas: 10 });
    expect(decidirGuarda(conversaAnimada(9), em(9 * 50 + 30), null), "9 respostas: ainda responde").toMatchObject({ pular: false });
  });
  it("um atendente humano no meio zera a conta", () => {
    const msgs = conversaAnimada(10);
    msgs.splice(msgs.length - 1, 0, atendente(10 * 50 + 10));
    expect(decidirGuarda(msgs, em(10 * 50 + 30), null)).toMatchObject({ pular: false });
  });
  it("fora da janela de 10 min não conta", () => {
    const msgs = [nossa(0), dela(30, "Oi"), nossa(80), dela(100, "E aí?"), nossa(150), dela(170, "Hum"), nossa(220), dela(1000, "Voltei")];
    expect(decidirGuarda(msgs, em(1005), null)).toMatchObject({ pular: false });
  });
});

describe("retomada depois do freio (Lucas: \"se ela não volta automaticamente ... fica ruim\")", () => {
  it("pessoa empolgada: a resposta fica pendente e volta quando a mais antiga sai da janela", () => {
    const msgs = conversaAnimada(10);
    const d = decidirGuarda(msgs, em(10 * 50 + 30), null);
    // a 1ª resposta que conta saiu em 50 s; ela sai da janela em 50 + 600 s (+5 s de folga)
    expect(d).toMatchObject({ pular: true, motivo: "limite" });
    expect((d as { retomarEm: Date }).retomarEm.toISOString()).toBe(em(50 + 600 + 5).toISOString());
  });
  it("na hora da retomada, com a pendência ainda sendo a última palavra, ela responde", () => {
    const msgs = conversaAnimada(10);
    expect(decidirGuarda(msgs, em(50 + 600 + 5), null, undefined, undefined, "in-ultima")).toMatchObject({ pular: false });
  });
  it("robô: sem retomada (sinal agora ou marca da conversa)", () => {
    const comSinal = conversaAnimada(10);
    comSinal[comSinal.length - 1] = { ...dela(10 * 50 + 20, "Olá! Sou a assistente virtual. Digite 1 para planos."), id: "in-ultima" };
    expect(decidirGuarda(comSinal, em(10 * 50 + 30), null)).toMatchObject({ pular: true, motivo: "limite", retomarEm: null });
    expect(decidirGuarda(conversaAnimada(10), em(10 * 50 + 30), em(100))).toMatchObject({ pular: true, retomarEm: null });
    expect(decidirGuarda(conversaAnimada(10), em(50 + 605), em(100), undefined, undefined, "in-ultima")).toMatchObject({ pular: true, motivo: "retomada_descartada" });
  });
  it("atendente entrou depois da pendência: a retomada é descartada", () => {
    const msgs = [...conversaAnimada(10), atendente(10 * 50 + 60)];
    expect(decidirGuarda(msgs, em(50 + 605), null, undefined, undefined, "in-ultima")).toMatchObject({ pular: true, motivo: "retomada_descartada" });
  });
  it("mensagem nova antes do fim da janela: a retomada antiga é descartada (sem duplicar)", () => {
    const msgs = [...conversaAnimada(10), { ...dela(10 * 50 + 90, "oi?"), id: "in-nova" }];
    expect(decidirGuarda(msgs, em(50 + 605), null, undefined, undefined, "in-ultima")).toMatchObject({ pular: true, motivo: "retomada_descartada" });
    const respondida = [...conversaAnimada(10), nossa(10 * 50 + 300)];
    expect(decidirGuarda(respondida, em(50 + 605), null, undefined, undefined, "in-ultima")).toMatchObject({ pular: true, motivo: "retomada_descartada" });
  });
  it("retomada não gera outra retomada", () => {
    const msgs = conversaAnimada(12);
    const d = decidirGuarda(msgs, em(12 * 50 + 30), null, undefined, undefined, "in-ultima");
    expect(d).toMatchObject({ pular: true, motivo: "limite", retomarEm: null });
  });
});

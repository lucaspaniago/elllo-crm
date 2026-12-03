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
  it("limite duro: 5 respostas (turnos, não bolhas) em 10 min sem humano no meio; a abertura não conta", () => {
    const msgs = [
      nossa(0), nossa(7), // abertura em 2 bolhas, antes de qualquer resposta
      dela(30, "Oi"), nossa(80), nossa(87), // resposta 1 (2 bolhas)
      dela(100, "E aí?"), nossa(150), // resposta 2
      dela(170, "Hum"), nossa(220), // resposta 3
      dela(240, "Ok"),
    ];
    expect(respostasDaIa(msgs, em(-600))).toBe(3);
    expect(decidirGuarda(msgs, em(245), null), "3 respostas: ainda responde").toMatchObject({ pular: false });
    const mais = [...msgs, nossa(290), dela(310, "Certo"), nossa(360), dela(380, "Beleza")];
    expect(respostasDaIa(mais, em(-600))).toBe(5);
    expect(decidirGuarda(mais, em(385), null)).toMatchObject({ pular: true, motivo: "limite", respostas: 5 });
  });
  it("um atendente humano no meio zera a conta", () => {
    const msgs = [nossa(0), dela(30, "Oi"), nossa(80), dela(100, "E aí?"), nossa(150), dela(160, "Ah"), nossa(200), dela(210, "Sim"), nossa(250), atendente(260), dela(270, "Hum"), nossa(320), dela(340, "Ok")];
    expect(respostasDaIa(msgs, em(-600))).toBe(5);
    expect(decidirGuarda(msgs, em(345), null)).toMatchObject({ pular: false });
  });
  it("fora da janela de 10 min não conta", () => {
    const msgs = [nossa(0), dela(30, "Oi"), nossa(80), dela(100, "E aí?"), nossa(150), dela(170, "Hum"), nossa(220), dela(1000, "Voltei")];
    expect(decidirGuarda(msgs, em(1005), null)).toMatchObject({ pular: false });
  });
});

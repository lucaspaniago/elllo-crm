/**
 * Fork elllo (robo1): a conversa com atendimento automático e o limite de respostas sem humano.
 * Casos tirados do ensaio de 03/12 (a academia com robô) e o caso que não pode quebrar: a
 * saudação automática do WhatsApp Business seguida de uma PESSOA de verdade.
 */
import { describe, expect, it } from "vitest";

import {
  AVISO_DE_ROBO,
  decidirGuarda,
  guardaContraRobo,
  pareceRobo,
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

describe("robo4: gente não é tomada por robô (Lucas, 11/12)", () => {
  const FALSOS = [
    "você é assistente virtual?",
    "vc é um robô?",
    "voce e um robo",
    "isso é atendimento automático?",
    "isso é atendimento automático",
    "tô falando com um chatbot?",
    "to falando com um robô",
    "será que é mensagem automática",
    "sou uma assistente administrativa, preciso de algo discreto",
    "meu nome é Bia, sou uma assistente social",
    "Oi! Aqui é a Paula, sou assistente da academia",
    "38 busto\n40 quadril",
    "90 busto\n70 cintura\n98 quadril",
    "2 vestidos longos\n1 curto",
    "escolha um dos 2 pra mim",
    "pode ser o 12 ou o 13, escolha 1 pra mim",
  ];
  it.each(FALSOS)("responde normal, na 1ª vez e com a marca: %s", (fala) => {
    const msgs = [dela(0, "oi"), nossa(40, "Oi! Como posso ajudar?"), dela(100, fala)];
    expect(decidirGuarda(msgs, em(110), null)).toMatchObject({ pular: false, instrucao: null, marcar: false });
    expect(decidirGuarda(msgs, em(110), em(60))).toMatchObject({ pular: false, instrucao: null });
  });
  it("repetir a mesma frase, sozinho, não é robô", () => {
    const f = "queria alugar um vestido pra um casamento";
    const msgs = [dela(0, f), nossa(40, "Para qual dia?"), dela(400, f)];
    expect(sinaisDeRobo(msgs[2]!, em(40), [msgs[0]!])).toEqual(["mensagem_repetida"]);
    expect(decidirGuarda(msgs, em(410), em(60))).toMatchObject({ pular: false, instrucao: null });
  });
  it("texto longo que chega logo depois da nossa bolha, no meio da conversa, sozinho, não é robô (já vinha digitando)", () => {
    const msgs = [dela(0, "oi"), nossa(40, "Me conta como é a grade de vocês."), dela(44, "Aqui a gente monta no papel. ".repeat(8))];
    expect(sinaisDeRobo(msgs[2]!, em(40), [msgs[0]!])).toEqual(["texto_longo_instantaneo"]);
    expect(decidirGuarda(msgs, em(60), em(20))).toMatchObject({ pular: false, instrucao: null });
  });
  it("dois sinais fracos juntos continuam valendo", () => {
    expect(pareceRobo(["mensagem_repetida"])).toBe(false);
    expect(pareceRobo(["mensagem_repetida", "pede_digito"])).toBe(true);
  });
});

describe("robo4: robô de verdade continua reconhecido", () => {
  const ROBOS = [
    "Olá! Sou a assistente virtual da academia.",
    "Olá! Sou a assistente virtual da loja, como posso ajudar?",
    "Este é um atendimento automático. Aguarde.",
    "Você está falando com o nosso atendimento virtual.",
    "Essa é uma mensagem automática, em breve retornaremos.",
    "Sou um robô de atendimento.",
    "Escolha:\n1 - Planos\n2 - Horários\n3 - Falar com atendente",
    "1️⃣ Planos\n2️⃣ Horários",
  ];
  it.each(ROBOS)("1ª vez avisa, 2ª vez cala: %s", (fala) => {
    const msgs = [dela(0, "oi"), nossa(40), dela(100, fala)];
    expect(decidirGuarda(msgs, em(110), null)).toMatchObject({ pular: false, instrucao: AVISO_DE_ROBO, marcar: true });
    expect(decidirGuarda(msgs, em(110), em(60))).toMatchObject({ pular: true, motivo: "robo" });
  });
  // A conversa real de 03/12: horários e tamanhos reais, texto trocado (sem dado da academia).
  const REAL: Array<[string, "nossa" | "dela", number]> = [
    ["20:03:21", "nossa", 26], ["20:03:27", "dela", 649], ["20:03:28", "nossa", 138], ["20:03:36", "dela", 55],
    ["20:03:46", "dela", 95], ["20:04:41", "nossa", 44], ["20:04:48", "nossa", 253], ["20:04:55", "nossa", 282],
  ];
  const real = (ate: string) =>
    REAL.filter(([h]) => h <= ate).map(([h, quem, n], k) => {
      const s = (Date.parse(`2026-12-03T${h}Z`) - T0) / 1000;
      const texto = `fala ${k} `.padEnd(n, "palavra qualquer ");
      return quem === "nossa" ? nossa(s, texto) : dela(s, texto);
    });
  it("caso real (03/12): as boas-vindas de 649 letras em 6 s, 1ª mensagem da pessoa, são reconhecidas", () => {
    const d = decidirGuarda(real("20:03:27"), em(27.5), null);
    expect(d).toMatchObject({ pular: false, instrucao: AVISO_DE_ROBO, marcar: true });
    expect((d as { sinais: string[] }).sinais).toContain("boas_vindas_instantaneas");
  });
  it("limite conhecido, igual ao de antes: depois da nossa 2ª bolha as falas curtas dela não têm sinal", () => {
    expect(decidirGuarda(real("20:03:46"), em(60), null)).toMatchObject({ pular: false, instrucao: null });
  });
});

describe("robo4: cliente antigo que volta e cola um texto longo", () => {
  const colado = "Segue o que combinamos por telefone, com os dias e os horários de cada professor. ".repeat(4);
  /** Banco falso: a janela de 60 min, a marca e se há mensagem dela antes da janela. */
  const banco = (msgs: MensagemDaConversa[], haAntigas: boolean) => {
    const escritas: string[] = [];
    return {
      escritas,
      query: async (sql: string) => {
        if (/^\s*update/i.test(sql)) { escritas.push(sql); return { rows: [] }; }
        if (/select exists/i.test(sql)) return { rows: [{ ha: haAntigas }] };
        if (/robo_respondido_em/.test(sql)) return { rows: [{ marca: null }] };
        return { rows: msgs };
      },
    };
  };
  it("já escreveu há mais de 60 min: não dispara nem marca", async () => {
    const b = banco([nossa(0, "Oi! Conseguiu ver?"), dela(5, colado)], true);
    expect(await guardaContraRobo(b as never, "org", "conv", em(8))).toMatchObject({ pular: false, instrucao: null });
    expect(b.escritas).toEqual([]);
  });
  it("nunca escreveu: é a 1ª mensagem, e dispara", async () => {
    const b = banco([nossa(0, "Oi! Conseguiu ver?"), dela(5, colado)], false);
    expect(await guardaContraRobo(b as never, "org", "conv", em(8))).toMatchObject({ pular: false, instrucao: AVISO_DE_ROBO });
    expect(b.escritas).toHaveLength(1);
  });
});

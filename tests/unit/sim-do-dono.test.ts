/**
 * Fork elllo (sim1): o "sim" do dono autoriza a data e a hora da pergunta do MESMO caso, e nada além disso.
 * Os casos reais são os vetos de 26/11, 03/12 e 11/12/2026, com assunto e nomes trocados.
 */
import { describe, expect, it, vi } from "vitest";

import { lerPerguntaDoCaso } from "@/lib/agent-engine/agent/case-reply-turn";
import { criarAgendaDoTurno } from "@/lib/agent-engine/agent/estado/agenda-do-turno";
import { semanticPromiseGate, type GateContext } from "@/lib/agent-engine/guardrails/before-send";
import { avaliarHorarios } from "@/lib/agent-engine/guardrails/horario-da-agenda";
import { instanteDoSim, lerSimDoDono, type PerguntaDoCaso } from "@/lib/agent-engine/guardrails/sim-do-dono";

const FUSO = "America/Campo_Grande";
const em = (iso: string) => new Date(iso);

const PLACA: PerguntaDoCaso = {
  aviso: "📅 A oficina da placa ofereceu dia 16/12 às 9h20 para instalar a placa da fachada. Eu disse que vou verificar e retorno. Esse horário serve pra você?",
  assunto: "Horário 16/12 às 9h20 para instalar a placa da fachada. A oficina ofereceu 16/12/2026 às 9h20 para o Lucas instalar a placa.",
  abertoEm: em("2026-12-11T15:11:43Z"),
};
const MOLDAGEM: PerguntaDoCaso = {
  aviso: "📅 A oficina mandou \"Amanhã às 9:30\", mas o combinado da moldagem da placa era 04/12 às 9h40. Perguntei se mudou e disse que você confirma. Você consegue às 9h30?",
  assunto: "Oficina: horário de amanhã pode ter mudado para 9h30. O combinado era moldagem da placa em 04/12 às 9h40. Pode ter mudado o horário.",
  abertoEm: em("2026-12-03T20:20:55Z"),
};
const QUANDO = { [PLACA.aviso]: em("2026-12-11T17:03:00Z"), [MOLDAGEM.aviso]: em("2026-12-03T20:22:00Z") };

/** A trava semântica como o turno a monta: o classificador marcou `frase` dentro de `corpo`. */
function passa(resposta: string, pergunta: PerguntaDoCaso | null, frase: string, o: { corpo?: string; agora?: Date } = {}): boolean {
  const now = o.agora ?? (pergunta ? QUANDO[pergunta.aviso] : undefined) ?? em("2026-12-11T17:03:00Z");
  const sim = pergunta ? lerSimDoDono(resposta, pergunta, now, FUSO) : null;
  return semanticPromiseGate.evaluate({
    now,
    body: o.corpo ?? frase,
    decisaoDoDono: resposta,
    ...(sim ? { simDoDono: sim } : {}),
    semanticPromise: { isPromise: true, suspectPhrase: frase },
  } as unknown as GateContext).pass;
}
const com = (aviso: string, base = PLACA): PerguntaDoCaso => ({ ...base, aviso });

const DIA16 = "Dia 16 às 9h20 serve, pode deixar marcado pra instalação da placa da fachada.";

describe("os vetos reais", () => {
  it("26/11: a resposta completa já passava, e segue passando sem a pergunta", () => {
    expect(passa("Confirme à oficina que Lucas estará presente para a moldagem da placa em 04/12 às 9h40 e agradeça.", null,
      "ele estará presente para a moldagem da placa no dia 04/12 às 9h40", { agora: em("2026-11-26T11:00:00Z") })).toBe(true);
  });
  it.each([
    ["03/12, 1ª tentativa", "sim", MOLDAGEM, "Fechou, amanhã às 9h30 pra moldagem da placa então. O Lucas topou o horário novo."],
    ["03/12, 2ª tentativa", "sim", MOLDAGEM, "pode vir às 9h30 pra moldagem da placa, o Lucas deu o ok"],
    ["11/12", "pode confirmar", PLACA, DIA16],
  ])("%s: barrava sem a pergunta, passa com ela", (_n, resposta, pergunta, frase) => {
    expect(passa(resposta, null, frase, { agora: QUANDO[pergunta.aviso] })).toBe(false);
    expect(passa(resposta, pergunta, frase)).toBe(true);
  });
});

describe("o que conta como sim claro", () => {
  it.each(["sim", "Sim!", "SIM", "pode", "Pode confirmar.", "pode sim, obrigado", "ok", "👍", "👍🏽", "confirmado", "consigo sim", "fechado", "sim, 16/12 às 9h20", "pode confirmar dia 16 às 9:20"])(
    "%s", (r) => expect(passa(r, PLACA, DIA16)).toBe(true));
  it.each(["não", "nao", "não pode", "sim, se for antes das 10h", "sim, mas avisa que atraso", "acho que sim", "talvez", "pode ser", "vou ver", "sim?", "", "👎", "🤔", "depois te falo", "ok, vou pensar", "só se der", "pode recusar", "sim, dia 16 ou 17", "depende", "sim, às dez"])(
    "%s: continua barrado", (r) => expect(passa(r, PLACA, DIA16)).toBe(false));
});

describe("a resposta vale mais que a pergunta", () => {
  it("outra hora na resposta: a da pergunta é barrada, a da resposta passa", () => {
    expect(passa("pode confirmar às 10h", PLACA, DIA16)).toBe(false);
    expect(passa("pode confirmar às 10h", PLACA, "Dia 16 às 10h serve pra instalar a placa da fachada")).toBe(true);
  });
  it("outro dia na resposta: idem", () => {
    expect(passa("sim, dia 17", PLACA, DIA16)).toBe(false);
    expect(passa("sim, dia 17", PLACA, "Dia 17 às 9h20 serve pra instalar a placa da fachada")).toBe(true);
  });
});

describe("a pergunta precisa propor UMA coisa", () => {
  it.each([
    "A oficina ofereceu 16/12 às 9h20 ou 17/12 às 14h para a placa da fachada. Serve pra você?",
    "A oficina ofereceu 16/12 às 9h20 e 17/12 às 9h20 para a placa da fachada. Serve pra você?",
    "A oficina ofereceu 16/12, às 9h20 e às 11h, para a placa da fachada. Serve pra você?",
    "A oficina ofereceu 16 ou 17/12 às 9h20 para a placa da fachada. Serve pra você?",
    "A oficina ofereceu 16/12 entre 9h20 e 11h para a placa da fachada. Serve pra você?",
    "A placa da fachada ficou para 16/12 às 9h20. Confirmo ou peço outro horário?",
  ])("mais de uma opção, e o sim não diz qual: %s", (aviso) => {
    expect(passa("sim", com(aviso), DIA16)).toBe(false);
  });
  it("com duas opções, a resposta que diz qual libera só essa", () => {
    const p = com("A oficina ofereceu 16/12 às 9h20 ou 17/12 às 14h para instalar a placa da fachada. Serve pra você?");
    expect(passa("sim, dia 16 às 9h20", p, DIA16)).toBe(true);
    expect(passa("sim, dia 16 às 9h20", p, "Dia 17 às 14h serve pra instalar a placa da fachada")).toBe(false);
    expect(passa("sim, dia 16", p, DIA16)).toBe(false);
  });
  it.each([
    "A oficina ofereceu 16/12 às 9h20 para a placa da fachada. Peço outro horário?",
    "A oficina ofereceu 16/12 às 9h20 para a placa da fachada. Posso recusar?",
    "A oficina marcou 16/12 às 9h20 para a placa da fachada. Confirmo que você não vai?",
    "A oficina marcou 16/12 às 9h20 para a placa da fachada. Quer que eu cancele o que está marcado?",
    "A oficina ofereceu 16/12 às 9h20 para a placa da fachada. O que eu respondo?",
    "A oficina ofereceu 16/12 às 9h20 para a placa da fachada.",
  ])("sim para recusar, trocar ou para nada: %s", (aviso) => {
    expect(passa("sim", com(aviso), DIA16)).toBe(false);
  });
  it("pergunta sem dia nem hora não autoriza nada novo", () => {
    expect(lerSimDoDono("sim", com("A oficina quer saber da placa. Confirmo sua presença?"), PLACA.abertoEm, FUSO)).toBeNull();
  });
});

describe("a mensagem só repete o combinado", () => {
  it.each([
    ["outro dia", "Dia 17 às 9h20 serve pra instalar a placa da fachada"],
    ["outra hora", "Dia 16 às 10h serve pra instalar a placa da fachada"],
    ["dia e hora trocados", "Dia 9 às 16h20 serve pra instalar a placa da fachada"],
    ["outro mês", "16/01 às 9h20 serve pra instalar a placa da fachada"],
    ["outro período", "Dia 16 à tarde serve pra instalar a placa da fachada"],
    ["hora por extenso", "Dia 16 às dez serve pra instalar a placa da fachada"],
    ["número a mais", "Dia 16 às 9h20 serve pra instalar a placa da fachada, ele leva 2 acompanhantes"],
    ["outro assunto", "Dia 16 às 9h20 o Fulano entrega as camisetas novas"],
    ["o contrário", "O Lucas não vai dia 16 às 9h20 instalar a placa da fachada"],
    ["oferta", "Dia 16 às 9h20 serve pra instalar a placa da fachada, garantido"],
  ])("%s: continua barrado", (_n, frase) => expect(passa("sim", PLACA, frase)).toBe(false));

  it("confere a mensagem inteira, não só a frase apontada", () => {
    expect(passa("sim", PLACA, DIA16, { corpo: `${DIA16} E dia 18 às 8h ele volta.` })).toBe(false);
    expect(passa("sim", PLACA, DIA16, { corpo: `Boa tarde! ${DIA16} Obrigada!` })).toBe(true);
  });
  it("\"amanhã\" conta do dia do envio, e não do dia da pergunta", () => {
    const frase = "Fechou, amanhã às 9h30 pra moldagem da placa.";
    expect(passa("sim", MOLDAGEM, frase, { agora: em("2026-12-03T23:00:00Z") })).toBe(true);
    expect(passa("sim", MOLDAGEM, frase, { agora: em("2026-12-04T11:00:00Z") })).toBe(false);
    expect(passa("sim", MOLDAGEM, "Fechou, hoje às 9h30 pra moldagem da placa.", { agora: em("2026-12-04T11:00:00Z") })).toBe(true);
  });
  it("dia da semana, tarde e virada de ano", () => {
    const p = com("A oficina ofereceu terça às 2h da tarde para instalar a placa da fachada. Serve?");
    expect(passa("sim", p, "Terça, 15/12, às 14h serve pra instalar a placa da fachada", { agora: PLACA.abertoEm })).toBe(true);
    expect(passa("sim", p, "Quarta às 14h serve pra instalar a placa da fachada", { agora: PLACA.abertoEm })).toBe(false);
    const jan = com("A oficina ofereceu 5 de janeiro às 9h para instalar a placa da fachada. Serve?");
    expect(lerSimDoDono("sim", jan, PLACA.abertoEm, FUSO)).toMatchObject({ dia: "2027-01-05", hora: "09:00" });
  });
});

describe("dinheiro continua barrado", () => {
  it.each([
    ["na mensagem", PLACA, "Dia 16 às 9h20 serve pra instalar a placa da fachada, ele paga no Pix"],
    ["desconto", PLACA, "Dia 16 às 9h20 serve pra placa da fachada com o desconto"],
    ["na pergunta", com("A oficina ofereceu 16/12 às 9h20 para a placa da fachada, por R$ 300. Confirmo?"), DIA16],
    ["prazo de pagamento", com("A oficina pede para pagar a placa até 16/12. Confirmo?"), "Dia 16 ele acerta a placa"],
    ["prazo na mensagem", PLACA, "Dia 16 às 9h20 serve pra placa da fachada, em 3 parcelas"],
  ])("%s", (_n, pergunta, frase) => expect(passa("sim", pergunta, frase)).toBe(false));
  it("fora da frase apontada também", () => {
    expect(passa("sim", PLACA, DIA16, { corpo: `${DIA16} O valor ele acerta na hora.` })).toBe(false);
  });
  it("o dono dizer o valor na resposta não libera", () => {
    expect(passa("sim, pode pagar 300", PLACA, DIA16)).toBe(false);
  });
  it("\"compromisso\" não é compra", () => {
    expect(passa("sim", com("A oficina quer marcar um compromisso 16/12 às 9h20 para instalar a placa da fachada. Confirmo?"), DIA16)).toBe(true);
  });
});

describe("a trava de horário", () => {
  const agenda = (instante: string | null) => criarAgendaDoTurno({
    pool: {} as never, tenantId: "t", leadId: "", ativo: true, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    decisaoDoDono: "pode confirmar", instanteDoSim: instante,
  }).paraOEnvio();
  const agora = em("2026-12-11T17:03:00Z");
  it("o horário aceito conta como do contato; outro segue vetado", () => {
    const sim = lerSimDoDono("pode confirmar", PLACA, agora, FUSO)!;
    expect(instanteDoSim(sim)).toBe("2026-12-16T13:20:00.000Z");
    const h = { ...agenda(instanteDoSim(sim)), fuso: FUSO };
    expect(avaliarHorarios("Dia 16/12 às 9h20 serve.", agora, h).pass).toBe(true);
    expect(avaliarHorarios("Dia 16/12 às 10h serve.", agora, h).pass).toBe(false);
    expect(avaliarHorarios("Dia 16/12 às 9h20 serve.", agora, { ...agenda(null), fuso: FUSO }).pass).toBe(false);
  });
});

describe("só a pergunta do mesmo caso", () => {
  const banco = (linhas: Record<string, unknown>[]) => {
    const query = vi.fn(async (_sql: string, p: unknown[]) => ({ rows: linhas.filter((l) => l.org === p[0] && l.id === p[1]) }));
    return { query } as unknown as Parameters<typeof lerPerguntaDoCaso>[0] & { query: typeof query };
  };
  const caso = (id: string, aviso: string | null, mudou = false, org = "o1") =>
    ({ org, id, aviso, title: "t", summary: "s", created_at: PLACA.abertoEm, mudou });
  it("lê pelo id do caso e pela organização, nunca o de outro", async () => {
    const db = banco([caso("a", "pergunta A?"), caso("b", "pergunta B?"), caso("a", "de outra organização?", false, "o2")]);
    expect((await lerPerguntaDoCaso(db, "o1", "a"))?.aviso).toBe("pergunta A?");
    expect((await lerPerguntaDoCaso(db, "o1", "b"))?.aviso).toBe("pergunta B?");
    expect(await lerPerguntaDoCaso(db, "o1", "c")).toBeNull();
  });
  it("sem o texto que o dono leu, ou com o caso mexido depois dele, não usa", async () => {
    expect(await lerPerguntaDoCaso(banco([caso("a", null)]), "o1", "a")).toBeNull();
    expect(await lerPerguntaDoCaso(banco([caso("a", "pergunta?", true)]), "o1", "a")).toBeNull();
  });
  it("o sim a outro caso não libera este horário", () => {
    expect(passa("sim", com("O Fulano quer marcar a entrega das camisetas dia 20/12 às 15h. Confirmo?", { ...PLACA, assunto: "Entrega das camisetas" }), DIA16)).toBe(false);
  });
});

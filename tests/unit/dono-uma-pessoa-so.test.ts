/**
 * Fork elllo (C1, 11/12/2026): o que o CRM escreve ao dono, com o aviso natural ligado, é de uma pessoa só.
 * Lucas: "eu não quero que isso aconteça [...] ok, vou continuar o atendimento. Que ele haja como uma pessoa só".
 */
import { describe, expect, it } from "vitest";

import { frasesDaConfirmacao } from "@/lib/escalacao/resposta-whatsapp-ao-caso";
import { avisoNaturalLigado } from "@/lib/escalacao/texto-do-aviso";
import { montarNotaDeTomAspero, montarPartesDoAvisoDePassagem } from "@/lib/escalacao/texto-do-aviso-de-passagem";

const ORG = "4d9f40e1-0000-4000-8000-000000000000";
const PROIBIDO = /\bIA\b|\bcasos?\b|RESPONDER|PERGUNTAR|<id>|\bagente\b|\batendimento autom|[0-9a-f]{8}-[0-9a-f]{4}|%/i;
const LINK = "https://crm.exemplo.com.br/app/inbox?id=x";
const nota = { marca: "Marca", idioma: "pt-BR" as const, nomeDoCliente: "Maria Souza", mensagem: "isso é um absurdo", avaliacao: { hipotese: "irritacao_real" as never, confianca: 0.82 }, link: LINK };
const passagem = { marca: "Marca", idioma: "pt-BR" as const, motivoCodigo: "low_sentiment" as never, nomeDoCliente: "Maria Souza", mensagemQueDisparou: "quero falar com alguém", avaliacao: { hipotese: "irritacao_real" as never, confianca: 0.9, indicios: [], recomendacao: null, contexto: "Ela quer remarcar a visita." }, link: LINK };

describe("a confirmação ao dono", () => {
  it("natural: a frase que o Lucas pediu, e nenhuma fala de IA, caso, comando ou id", () => {
    const f = frasesDaConfirmacao(true);
    expect(f.accepted).toBe("Ok, vou continuar o atendimento.");
    for (const frase of Object.values(f)) expect(frase).not.toMatch(PROIBIDO);
  });
  it("as outras organizações ficam com o texto de sempre", () => {
    expect(frasesDaConfirmacao(false)).toEqual({
      accepted: "Recebido. A IA vai seguir com o cliente.",
      unavailable: "Não consegui: esse caso já foi respondido ou não existe.",
      malformed: "Formato: RESPONDER <id> <orientação> ou PERGUNTAR <id> <pergunta>.",
    });
  });
  it("só a organização da lista", () => {
    expect(avisoNaturalLigado(ORG, { AVISO_DE_CASO_NATURAL_ORGS: ORG.toUpperCase() })).toBe(true);
    expect(avisoNaturalLigado(ORG, { AVISO_DE_CASO_NATURAL_ORGS: "outra" })).toBe(false);
    expect(avisoNaturalLigado(ORG, {})).toBe(false);
  });
});

describe("os outros avisos ao dono", () => {
  it.each([null, "sem_resposta_da_ia" as const, "conversa_encerrada" as const])("tom áspero (%s): na 1ª pessoa, com a fala e o link", (semResposta) => {
    const t = montarNotaDeTomAspero({ ...nota, semResposta, natural: true });
    expect(t).not.toMatch(PROIBIDO);
    expect(t).toContain("Maria");
    expect(t).toContain("isso é um absurdo");
    expect(t).toContain(`Abrir: ${LINK}`);
  });
  it("tom áspero, sem a opção: igual a antes", () => {
    expect(montarNotaDeTomAspero(nota)).toContain("Avaliação da IA");
  });
  it("passagem: duas partes, com ou sem conteúdo (a contagem das entregas não muda)", () => {
    const p = montarPartesDoAvisoDePassagem({ ...passagem, natural: true });
    expect(p).toHaveLength(2);
    expect(p.join("\n")).not.toMatch(PROIBIDO);
    expect(montarPartesDoAvisoDePassagem({ ...passagem, nomeDoCliente: null, mensagemQueDisparou: null, avaliacao: null, natural: true })).toHaveLength(2);
    expect(montarPartesDoAvisoDePassagem(passagem)[0]).toContain("atendimento passou para você");
  });
});

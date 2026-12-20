/**
 * Fork elllo (C1, 11/12/2026): o que o CRM escreve ao dono, com o aviso natural ligado, é de uma pessoa só.
 * Lucas: "eu não quero que isso aconteça [...] ok, vou continuar o atendimento. Que ele haja como uma pessoa só".
 */
import { describe, expect, it } from "vitest";

import { fraseDaConfirmacao } from "@/lib/escalacao/confirmacao-do-comando";
import { corpoDaConfirmacao, FRASES_DA_CONFIRMACAO_NATURAL } from "@/lib/escalacao/resposta-whatsapp-ao-caso";
import { avisoNaturalLigado } from "@/lib/escalacao/texto-do-aviso";
import { montarNotaDeTomAspero, montarPartesDoAvisoDePassagem } from "@/lib/escalacao/texto-do-aviso-de-passagem";

const ORG = "4d9f40e1-0000-4000-8000-000000000000";
const PROIBIDO = /\bIA\b|\bcasos?\b|RESPONDER|PERGUNTAR|<id>|\bagente\b|\batendimento autom|[0-9a-f]{8}-[0-9a-f]{4}|%/i;
const LINK = "https://crm.exemplo.com.br/app/inbox?id=x";
const nota = { marca: "Marca", idioma: "pt-BR" as const, nomeDoCliente: "Maria Souza", mensagem: "isso é um absurdo", avaliacao: { hipotese: "irritacao_real" as never, confianca: 0.82 }, link: LINK };
const passagem = { marca: "Marca", idioma: "pt-BR" as const, motivoCodigo: "low_sentiment" as never, nomeDoCliente: "Maria Souza", mensagemQueDisparou: "quero falar com alguém", avaliacao: { hipotese: "irritacao_real" as never, confianca: 0.9, indicios: [], recomendacao: null, contexto: "Ela quer remarcar a visita." }, link: LINK };

describe("a confirmação ao dono", () => {
  const contexto = { cliente: "Maria Souza", assunto: "Vestido verde" };
  it("natural: a frase que o Lucas pediu, e nenhuma fala de IA, caso, comando ou id", () => {
    expect(corpoDaConfirmacao({ natural: true, tipo: "accepted", idioma: "pt-BR", contexto })).toBe(
      "Ok, vou continuar o atendimento.",
    );
    expect(corpoDaConfirmacao({ natural: true, tipo: "accepted", pergunta: true, idioma: "pt-BR", contexto })).toBe(
      "Ok, vou continuar o atendimento.",
    );
    for (const tipo of ["accepted", "unavailable", "malformed"] as const) {
      const frase = corpoDaConfirmacao({ natural: true, tipo, idioma: "pt-BR", contexto });
      expect(frase).toBe(FRASES_DA_CONFIRMACAO_NATURAL[tipo]);
      expect(frase).not.toMatch(PROIBIDO);
      expect(frase).not.toContain("Maria");
    }
  });
  it("as outras organizações ficam com a frase do autor (cliente e assunto, #5767)", () => {
    for (const tipo of ["accepted", "unavailable"] as const) {
      for (const pergunta of [false, true]) {
        expect(corpoDaConfirmacao({ natural: false, tipo, pergunta, idioma: "pt-BR", contexto })).toBe(
          fraseDaConfirmacao({ tipo, pergunta, idioma: "pt-BR", contexto }),
        );
      }
    }
    // O comando malformado ensina o formato com o código curto do aviso (#5377), como o autor.
    expect(corpoDaConfirmacao({ natural: false, tipo: "malformed", idioma: "pt-BR", contexto })).toBe(
      "Formato: RESPONDER #0B1F e a orientação, ou PERGUNTAR #0B1F e a pergunta ao cliente.",
    );
    const aceita = corpoDaConfirmacao({ natural: false, tipo: "accepted", idioma: "pt-BR", contexto });
    expect(aceita).toContain("Maria");
    expect(aceita).toContain("Vestido verde");
    expect(corpoDaConfirmacao({ natural: false, tipo: "accepted", idioma: "pt-BR", contexto: null })).toBe(
      "Recebido. A IA vai seguir com o cliente.",
    );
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

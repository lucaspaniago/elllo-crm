import { describe, expect, it } from "vitest";
import { abordagemEmBaloes, passagemViraCaso } from "@/lib/escalacao/passagem-vira-caso";
import { colocarSaida, tetoDeBaloes } from "@/lib/prospecting/baloes-da-abordagem";
import { splitForSend } from "@/lib/agent-engine/agent/split-message";
import { comSaida, problemaNoTextoDaSaidaNoIdioma, textoDaSaidaEfetivo, rodapeDeSaida } from "@/lib/prospecting/rodape-de-saida";
import { campaignConfigSchema } from "@/lib/prospecting/schema";

const LUCAS = "4d9f40e1-e122-45a8-8693-7c3527d0fe78";
const OUTRA = "11111111-1111-4111-8111-111111111111";
const saida = (t: string) => `${t}\n\nSe não for o momento, responda parar.`.trimStart();

describe("passagem vira caso, por organização", () => {
  it("liga só para quem está na lista", () => {
    const env = { PASSAGEM_VIRA_CASO_ORGS: ` ${LUCAS} ,` } as unknown as NodeJS.ProcessEnv;
    expect(passagemViraCaso(LUCAS, env)).toBe(true);
    expect(passagemViraCaso(OUTRA, env)).toBe(false);
  });
  it("vazia ou ausente = o comportamento de sempre", () => {
    expect(passagemViraCaso(LUCAS, {} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(passagemViraCaso(LUCAS, { PASSAGEM_VIRA_CASO_ORGS: "" } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("abordagem em balões, por organização", () => {
  const env = { ABORDAGEM_EM_BALOES_ORGS: LUCAS } as unknown as NodeJS.ProcessEnv;
  it("liga só para quem está na lista", () => {
    expect(abordagemEmBaloes(LUCAS, env)).toBe(true);
    expect(abordagemEmBaloes(OUTRA, env)).toBe(false);
  });
  it("teto: 4 ligada, 3 desligada", () => {
    expect(tetoDeBaloes(true)).toBe(4);
    expect(tetoDeBaloes(false)).toBe(3);
  });
  const texto = "Oi, bom dia! Tudo bem?\n\nSou a Helô, do Grade Pronta.\n\nO Grade Pronta é um aplicativo.\n\nQuem cuida disso por aí?";
  it("ligada: 4 balões e a saída no último", () => {
    const b = colocarSaida(splitForSend(texto, true, 400, tetoDeBaloes(true)), saida, true);
    expect(b).toHaveLength(4);
    expect(b[0]).toBe("Oi, bom dia! Tudo bem?");
    expect(b[3]).toMatch(/Quem cuida disso por aí\?\n\nSe não for o momento/);
  });
  it("desligada: 3 balões (o 4º junta no 3º) e a saída no primeiro, como sempre", () => {
    const b = colocarSaida(splitForSend(texto, true, 400, tetoDeBaloes(false)), saida, false);
    expect(b).toHaveLength(3);
    expect(b[0]).toMatch(/^Oi, bom dia! Tudo bem\?\n\nSe não for o momento/);
    expect(b[2]).toContain("Quem cuida disso por aí?");
  });
  it("sem balão nenhum: a saída sai sozinha", () => {
    expect(colocarSaida([], saida, true)).toEqual(["Se não for o momento, responda parar."]);
  });
});


describe("saída com palavras próprias (organização em ABORDAGEM_EM_BALOES_ORGS)", () => {
  const livre = "Se não for o momento ou não tiver interesse, é só me dizer que eu paro de mandar mensagens.";
  it("livre: aceita o texto sem a palavra e ele vai no envio", () => {
    expect(problemaNoTextoDaSaidaNoIdioma(livre, "pt-BR", true)).toBeNull();
    expect(textoDaSaidaEfetivo(livre, "pt-BR", true)).toBe(livre);
    expect(comSaida("Quem cuida disso por aí?", "pt-BR", livre, true)).toBe(`Quem cuida disso por aí?\n\n${livre}`);
  });
  it("sem a chave: continua exigindo a palavra e cai na frase padrão", () => {
    expect(problemaNoTextoDaSaidaNoIdioma(livre, "pt-BR")).toBe("sem_palavra");
    expect(textoDaSaidaEfetivo(livre, "pt-BR")).toBe(rodapeDeSaida("pt-BR"));
  });
  it("livre não libera link nem texto longo", () => {
    expect(problemaNoTextoDaSaidaNoIdioma("me diga em https://x.com", "pt-BR", true)).toBe("link");
    expect(problemaNoTextoDaSaidaNoIdioma("a".repeat(200), "pt-BR", true)).toBe("longo");
  });
  it("o campo livre aceita o texto sem a palavra; o campo de sempre continua exigindo", () => {
    expect(campaignConfigSchema.shape.texto_da_saida_livre.safeParse(livre).success).toBe(true);
    expect(campaignConfigSchema.shape.texto_da_saida_livre.safeParse("veja https://x.com").success).toBe(false);
    expect(campaignConfigSchema.shape.texto_da_saida.safeParse(livre).success).toBe(false);
  });
});

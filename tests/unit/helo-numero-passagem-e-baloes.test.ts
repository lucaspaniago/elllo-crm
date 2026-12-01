import { describe, expect, it } from "vitest";

import { abordagemEmBaloes, passagemViraCaso } from "@/lib/escalacao/passagem-vira-caso";
import { colocarSaida, tetoDeBaloes } from "@/lib/prospecting/baloes-da-abordagem";
import { splitForSend } from "@/lib/agent-engine/agent/split-message";

const LUCAS = "4d9f40e1-e122-45a8-8693-7c3527d0fe78";
const OUTRA = "11111111-1111-4111-8111-111111111111";
const saida = (t: string) => `${t}\n\nSe não for o momento, responda parar.`.trimStart();

describe("passagem vira caso, por organização", () => {
  it("liga só para quem está na lista", () => {
    const env = { PASSAGEM_VIRA_CASO_ORGS: ` ${LUCAS} ,` } as NodeJS.ProcessEnv;
    expect(passagemViraCaso(LUCAS, env)).toBe(true);
    expect(passagemViraCaso(OUTRA, env)).toBe(false);
  });
  it("vazia ou ausente = o comportamento de sempre", () => {
    expect(passagemViraCaso(LUCAS, {} as NodeJS.ProcessEnv)).toBe(false);
    expect(passagemViraCaso(LUCAS, { PASSAGEM_VIRA_CASO_ORGS: "" } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("abordagem em balões, por organização", () => {
  const env = { ABORDAGEM_EM_BALOES_ORGS: LUCAS } as NodeJS.ProcessEnv;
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

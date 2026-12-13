/**
 * Fork elllo (indicado1): o que a FILA da prospecção precisa saber de um candidato
 * indicado. Puro (sem banco nem `ai`), para o worker da prospecção importar sem peso.
 *
 * Só vale na organização de `CONTATO_INDICADO_ORGS`. Fora dela, nada muda no worker.
 */

function listaDeOrgs(valor: string | undefined): string[] {
  return (valor ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
}

export function contatoIndicadoLigado(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.CONTATO_INDICADO_ORGS).includes(orgId.toLowerCase());
}

/** Marca no `data` do candidato posta por `registrar_contato_indicado`. */
export const CHAVE_DA_INDICACAO = "indicacao";

export function ehIndicacao(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const v = (data as Record<string, unknown>)[CHAVE_DA_INDICACAO];
  return !!v && typeof v === "object";
}

/**
 * O candidato indicado sai SOZINHO, sem a aprovação humana da prévia: foi a pessoa da
 * conversa que pediu para falar com ele (decisão do dono, 03/12/2026: "a Elo já
 * pegaria esse outro contato e já mandaria"). Janela, limite, intervalo e vigia valem.
 */
export function dispensaAprovacaoDaPrevia(orgId: string, data: unknown, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return contatoIndicadoLigado(orgId, fonte) && ehIndicacao(data);
}

/**
 * Linha a MAIS na instrução (lado system, texto do operador) do candidato indicado: a
 * campanha fria costuma dizer "achei o número na internet", e aqui isso seria falso.
 */
export const LINHA_DA_INDICACAO =
  "ESTE CONTATO FOI INDICADO: o `Contexto da equipe` diz quem passou o número. Diga, logo no começo, quem passou o " +
  "contato (com as palavras do contexto) e NÃO diga que achou o número na internet nem que pesquisou a empresa.";

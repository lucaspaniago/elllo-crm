/**
 * ONDE A SAÍDA ENTRA NOS BALÕES DA ABORDAGEM FRIA (fork elllo, helo-numero).
 *
 * O de sempre: a saída entra no PRIMEIRO balão (ela não depende de um balão posterior sair).
 * Com `noUltimo` (organização em `ABORDAGEM_EM_BALOES_ORGS`): entra no ÚLTIMO, fechando a
 * mensagem. O preço, aceito pelo dono: se um balão do meio falhar ou a pessoa responder
 * antes do último, a saída não chega naquela mensagem; o bloqueio por "parar" vale do
 * mesmo jeito (ele mora na ingestão, não no rodapé).
 */
export function colocarSaida(
  baloes: string[],
  comSaida: (texto: string) => string,
  noUltimo: boolean,
): string[] {
  if (baloes.length === 0) return [comSaida("")];
  const i = noUltimo ? baloes.length - 1 : 0;
  const out = [...baloes];
  out[i] = comSaida(out[i]!);
  return out;
}

/** Quantos balões a abordagem pode ter: 3 (o de sempre) ou 4 (organização em `ABORDAGEM_EM_BALOES_ORGS`). */
export function tetoDeBaloes(emBaloes: boolean): number {
  return emBaloes ? 4 : 3;
}

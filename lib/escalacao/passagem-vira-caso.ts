/**
 * A PASSAGEM QUE VIRA CASO (fork elllo, helo-numero, 01/12/2026).
 *
 * Pedido do dono, para o CRM dele: "aquele número é da Elo, sempre vai ser da Elo";
 * "a Elo continua, não trava a conversa"; "eu entro em contato pelo meu celular". Quando
 * o cliente pede uma pessoa, a assistente NÃO sai da conversa.
 *
 * O que muda: o casamento determinístico de pedido de humano (`detectHumanHandoffRequest`
 * e as palavras configuradas no agente, `handoff_keywords`) deixa de passar a conversa
 * ANTES do modelo. O turno segue para o modelo, que, pelo texto do agente, abre o caso
 * para o dono (open_human_case, com o aviso ao dono) e continua respondendo. A passagem
 * pedida pelo próprio modelo (ferramenta de passagem) continua existindo.
 *
 * Liga por organização: `PASSAGEM_VIRA_CASO_ORGS` (uuids separados por vírgula). Vazia =
 * o comportamento de sempre. Outras instalações (e a Martinica) não mudam: lá a variável
 * fica vazia.
 */
export function passagemViraCaso(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.PASSAGEM_VIRA_CASO_ORGS).includes(orgId);
}

/**
 * A ABORDAGEM EM ATÉ 4 BALÕES, COM A SAÍDA NO ÚLTIMO (fork elllo, helo-numero).
 *
 * Pedido do dono: a primeira mensagem da prospecção sai como gente escreve, em balões
 * (saudação / quem é / o que é o app / a pergunta), e a frase de saída fecha a mensagem,
 * no último balão, e não grudada na saudação. Liga por organização:
 * `ABORDAGEM_EM_BALOES_ORGS`. Vazia = 3 balões e saída no primeiro, como sempre.
 */
export function abordagemEmBaloes(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.ABORDAGEM_EM_BALOES_ORGS).includes(orgId);
}

/**
 * A PAUSA COM CASO (fork elllo, pausa-com-caso, 01/12/2026).
 *
 * Pedido do dono: em ameaça ou ofensa, reclamação séria e assunto jurídico, a assistente
 * não sai da conversa — ela para de conversar e espera a intervenção, a resposta ou a
 * orientação dele. A passagem pedida pelo modelo vira caso + pausa só naquela conversa, e a
 * resposta do dono ao caso solta a pausa (`lib/agent-engine/agent/pausa-com-caso.ts`). E o
 * pedido de saída (PARAR) passa a avisar o dono pelo número de avisos
 * (`aviso-de-saida-ao-dono.ts`). Liga por organização: `PAUSA_COM_CASO_ORGS`. Vazia = o
 * comportamento de sempre.
 */
export function pausaComCaso(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.PAUSA_COM_CASO_ORGS).includes(orgId);
}

function listaDeOrgs(valor: string | undefined): string[] {
  return (valor ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

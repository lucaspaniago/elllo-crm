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
 * A PRIMEIRA MENSAGEM SABE A HORA (fork elllo, 03/12/2026).
 *
 * Pedido do dono: "A Elo sempre deve ver o horário e falar bom dia, boa tarde, boa noite,
 * conforme a ocasião." O turno da conversa já recebe o bloco `## Agora`; a 1ª mensagem
 * (prospecção, formulário, automação) não recebia, e a saudação saía da instrução ou de
 * chute. Liga por organização: `SAUDACAO_PELA_HORA_ORGS`. Vazia = o system de sempre,
 * byte a byte.
 */
export function primeiraMensagemSabeAHora(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.SAUDACAO_PELA_HORA_ORGS).includes(orgId);
}

function listaDeOrgs(valor: string | undefined): string[] {
  return (valor ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

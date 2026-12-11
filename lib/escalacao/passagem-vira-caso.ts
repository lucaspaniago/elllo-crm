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

/**
 * A SAÍDA GARANTIDA (fork elllo, robo1, 03/12/2026). Pedido do dono depois do ensaio: quando a
 * pessoa (ou o robô dela) responde antes do último balão da abertura, a frase de saída, que
 * mora no último balão, não sai. Ligada, a saída fica pendente e vai na próxima mensagem
 * automática da Helô naquela conversa, uma vez só. `SAIDA_GARANTIDA_ORGS`; vazia = como sempre.
 */
export function saidaGarantida(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.SAIDA_GARANTIDA_ORGS).includes(orgId);
}

/**
 * A PROTEÇÃO CONTRA ROBÔ (fork elllo, robo1). Ver `lib/agent-engine/agent/conversa-com-robo.ts`.
 * `PROTECAO_CONTRA_ROBO_ORGS`; vazia = o turno de sempre.
 */
export function protecaoContraRobo(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.PROTECAO_CONTRA_ROBO_ORGS).includes(orgId);
}

/**
 * A CITAÇÃO FICA COM O HERMES (fork elllo, C2, 11/12/2026). Pedido do dono: "que ele haja como uma
 * pessoa só". Na lista, a resposta que só CITA o aviso de caso não é lida aqui: a Helô do Hermes a
 * recebe no mesmo número, decide o caso pelo mesmo RPC, põe na agenda e conta o resultado. O
 * `RESPONDER <id>` digitado continua daqui, e a mensagem interna continua sem virar conversa.
 * ⚠️ A ponte do Hermes tem de virar junto, senão ninguém responde à citação.
 * `CITACAO_COM_O_HERMES_ORGS`; vazia = como sempre.
 */
export function citacaoComOHermes(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.CITACAO_COM_O_HERMES_ORGS).includes(orgId);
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

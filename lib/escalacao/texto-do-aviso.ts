/**
 * O TEXTO DO AVISO DE CASO — puro, sem `env`, sem client, sem DOM.
 *
 * ## O que ele é
 *
 * A mensagem que chega no WhatsApp da equipe quando a IA abre um caso:
 *
 *     🔔 Acme CRM: novo caso esperando você
 *
 *     Tipo: Pagamento
 *     Assunto: Desconto acima da política
 *     Cliente: Maria
 *     O que o cliente precisa: 15% de desconto no plano anual
 *     Por que a IA travou: a política permite até 10%
 *
 *     Caso: #0B1F
 *     Abrir: https://crm.exemplo.com.br/app/ai/cases?caso=<uuid>
 *
 *     Responder aqui não chega ao cliente — abra o link para responder.
 *
 * Com a opção «Responder casos por este WhatsApp» ligada, a última linha dá
 * lugar às instruções de resposta — CITAR a mensagem, ou `RESPONDER #0B1F` e
 * `PERGUNTAR #0B1F` com o código do caso (ver `montarAvisoDeCaso`).
 *
 * ## As decisões, cada uma com o motivo
 *
 * **A marca vem de FORA.** Quem resolve é `marcaDaSaida(orgId)`
 * (`lib/branding/saida.ts`), que é `async` e lê o banco — este módulo recebe o
 * nome já resolvido. Saída sem DOM é classe A da doutrina de marca própria: um
 * texto que carimbasse o nome do produto aqui apareceria no WhatsApp de todo
 * cliente de todo revendedor. `tests/unit/branding.test.ts` varre este arquivo.
 *
 * **O idioma é o da ORGANIZAÇÃO, não o de quem está logado.** Ninguém está
 * logado quando o aviso sai: o disparo é do dreno do `event_log`. Toda frase
 * fixa passa por `traduzir(texto, idioma)`, e a chave É o texto em português —
 * o mesmo contrato do dicionário da tela.
 *
 * **PRIMEIRO nome, só.** Decisão do dono (opção A): detalhes sem dado sensível.
 * O sobrenome identifica; o primeiro nome faz a equipe reconhecer de quem se
 * trata sem que a mensagem, se encaminhada, entregue uma pessoa.
 *
 * **Título, resumo e bloqueio passam por `sanitizarTextoDoLead`.** Eles são
 * escritos pelo MODELO a partir do que o lead disse: sem a limpeza, um link de
 * phishing, um CPF ou um telefone escritos pelo cliente sairiam daqui dentro de
 * uma mensagem assinada com a marca da empresa.
 *
 * **Linha sem conteúdo não aparece.** Um `Assunto: ` vazio AFIRMA que há assunto
 * e que ele é nada. A ausência da linha é a verdade disponível.
 *
 * **A última linha não é enfeite.** Com a opção desligada (o padrão), o número
 * do suporte só RECEBE — o corte da ingestão
 * (`lib/escalacao/numero-interno-de-aviso.ts`) descarta tudo o que chega dele,
 * de propósito. Sem essa linha, a primeira resposta da equipe vai para o vazio
 * e ninguém descobre por quê.
 *
 * **O corpo não leva UUID (#5377).** Ninguém digita 36 caracteres à mão no
 * celular sem errar — era essa a origem do comando errado. O texto identifica o
 * caso pelo CÓDIGO CURTO (`codigoCurtoDoCaso`) e a resposta se resolve pela
 * entrega do aviso que chegou naquele número (`comandoPeloCodigoDoAviso`): o
 * comando escrito à mão leva o MESMO código que o texto mostra (`RESPONDER
 * #0B1F …`), e é ele que diz de qual caso é a orientação. Sem o código, dois
 * avisos abertos no mesmo número faziam a orientação de um encerrar o outro.
 */
import { tipoDeCasoLabel } from "@/lib/ai/case-copy";
import { codigoCurtoDoCaso } from "./codigo-curto-do-caso";
import { traduzir } from "@/lib/i18n/dicionario";
import type { Idioma } from "@/lib/i18n/idiomas";

import { TETOS_DO_TEXTO_DO_LEAD, sanitizarTextoDoLead } from "./sanitizar-texto-do-lead";
import { ROTULO_DE_ANONIMIZADO } from "./rotulo-de-anonimizado";

/**
 * O rótulo que a cascata de LGPD grava no nome do contato anonimizado.
 *
 * Reexportado daqui porque era aqui que ele morava e os chamadores antigos
 * importam deste caminho; a FONTE agora é `./rotulo-de-anonimizado`, que também
 * alimenta o cartão da passagem sem arrastar o texto do aviso de caso (#6093).
 */
export { ROTULO_DE_ANONIMIZADO };

export interface AvisoDeCaso {
  /** O nome da marca já resolvido por `marcaDaSaida(orgId)`. */
  marca: string;
  /** O idioma da ORGANIZAÇÃO (`organizations.locale`), já normalizado. */
  idioma: Idioma;
  /** `agent_cases.kind` — vocabulário ABERTO, com fallback para "Outro". */
  kind: string | null;
  /** `agent_cases.source`: 'agent' | 'guardrail_autofallback' (aberto em runtime). */
  source: string | null;
  title: string | null;
  summary: string | null;
  blocker: string | null;
  /** Id completo do caso — o comando do WhatsApp precisa apontar sem ambiguidade. */
  caseId: string;
  /** `contacts.name` inteiro — o corte para o primeiro nome é feito aqui. */
  nomeDoCliente: string | null;
  /** O link já montado pelo servidor. É o ÚNICO link do texto. */
  link: string;
  /** Só ensina comandos quando a organização habilitou o opt-in. */
  respostaWhatsappHabilitada?: boolean;
  /** Só ensina a citar quando a ingestão da conexão lê a citação (#5257). */
  citacaoHabilitada?: boolean;
  atualizacao?: { eventId: string; info: string; ask: string };
  /**
   * Fork elllo: o aviso em LINGUAGEM NATURAL (opção da organização, `AVISO_DE_CASO_NATURAL_ORGS`).
   * Ligado, as partes viram duas: a frase ao dono e o link. Ver `textoNaturalDoAviso`.
   */
  natural?: boolean;
  /** Fork elllo: `context_snapshot.aviso_ao_dono`, a frase que o modelo escreveu ao abrir o caso. */
  avisoAoDono?: string | null;
}

/**
 * Fork elllo: a lista de organizações do aviso natural, lida de uma variável
 * (`AVISO_DE_CASO_NATURAL_ORGS`, uuids separados por vírgula ou espaço). Pura: quem lê o
 * `env` é o handler. Caixa baixa nos dois lados, para um uuid colado em maiúsculas valer.
 */
export function orgsDoAvisoNatural(lista: string | null | undefined): Set<string> {
  if (typeof lista !== "string") return new Set();
  return new Set(
    lista
      .split(/[\s,;]+/)
      .map((x) => x.trim().toLowerCase())
      .filter((x) => x !== ""),
  );
}

/** O aviso natural está ligado nesta organização? Lê o ambiente do processo (app e worker). */
export function avisoNaturalLigado(
  orgId: string,
  fonte: Record<string, string | undefined> = process.env,
): boolean {
  return orgsDoAvisoNatural(fonte.AVISO_DE_CASO_NATURAL_ORGS).has(orgId.toLowerCase());
}

/**
 * O primeiro token do nome — exceto no rótulo de anonimizado, que sai inteiro.
 *
 * `Cliente Anonimizado #0b1f7a2e` cortado no primeiro token viraria "Cliente",
 * e aí a equipe leria um aviso sobre alguém chamado Cliente em vez de ver que a
 * pessoa pediu para ser esquecida. A exceção é estreita e olha o PREFIXO do
 * rótulo que a cascata grava — não tenta adivinhar nada além disso.
 */
export function primeiroNome(nome: string | null | undefined): string | null {
  if (typeof nome !== "string") return null;
  const limpo = nome.trim().replace(/\s+/g, " ");
  if (limpo === "") return null;
  if (limpo.startsWith(ROTULO_DE_ANONIMIZADO)) return limpo;
  return limpo.split(" ")[0] ?? null;
}

/**
 * O CORPO do aviso: cabeçalho com a marca e as linhas Tipo/Assunto/Cliente/
 * O que precisa/Por que travou. Um dono só para as duas formas de entrega
 * (inteira em `montarAvisoDeCaso`, fatiada em `montarPartesDoAvisoDeCaso`):
 * se cada uma montasse o seu, a primeira linha nova entraria numa e não na outra.
 */
function linhasDoCorpo(aviso: AvisoDeCaso, t: (texto: string) => string): string[] {
  const failSafe = aviso.source === "guardrail_autofallback";

  const linhas: string[] = [`🔔 ${aviso.marca}: ${t(aviso.atualizacao ? "atualização do caso esperando você" : "novo caso esperando você")}`, ""];

  // O código curto é a única forma de o texto nomear o caso: o UUID fica de
  // fora do corpo e continua sendo o que a entrega do aviso guarda.
  const codigo = codigoCurtoDoCaso(aviso.caseId);
  if (codigo) linhas.push(`${t("Caso")}: ${codigo}`);

  linhas.push(`${t("Tipo")}: ${t(tipoDeCasoLabel(aviso.kind ?? "outro"))}`);

  // No caso de fail-safe o `title` é fixo e genérico (o motor o escreve quando a
  // IA prometeu algo e não pôde cumprir) — a frase própria diz mais do que ele.
  const assunto = failSafe
    ? t("A IA prometeu algo e travou")
    : sanitizarTextoDoLead(aviso.title, TETOS_DO_TEXTO_DO_LEAD.title);
  if (assunto) linhas.push(`${t("Assunto")}: ${assunto}`);

  const cliente = primeiroNome(aviso.nomeDoCliente);
  if (cliente) linhas.push(`${t("Cliente")}: ${cliente}`);

  const precisa = sanitizarTextoDoLead(aviso.summary, TETOS_DO_TEXTO_DO_LEAD.summary);
  if (precisa) {
    // A ETIQUETA é a defesa barata contra phishing no caso de fail-safe: ali o
    // `summary` é montado sem revisão — trecho copiado da conversa (#3725) ou a
    // frase barrada da IA — e sem a etiqueta chega à equipe com cara de
    // afirmação do sistema. Declarado como citação, volta a ser o que é.
    if (failSafe) linhas.push(t("(montado automaticamente; confira na conversa)"));
    linhas.push(`${t("O que o cliente precisa")}: ${precisa}`);
  }

  const travou = sanitizarTextoDoLead(aviso.blocker, TETOS_DO_TEXTO_DO_LEAD.blocker);
  if (travou) linhas.push(`${t("Por que a IA travou")}: ${travou}`);

  if (aviso.atualizacao) {
    const pergunta = sanitizarTextoDoLead(aviso.atualizacao.ask, TETOS_DO_TEXTO_DO_LEAD.blocker);
    const resposta = sanitizarTextoDoLead(aviso.atualizacao.info, TETOS_DO_TEXTO_DO_LEAD.summary);
    if (pergunta) linhas.push(`${t("Pergunta da equipe")}: ${pergunta}`);
    if (resposta) linhas.push(`${t("Nova informação do cliente")}: ${resposta}`);
  }
  return linhas;
}

/** Monta a mensagem. Função total: nunca lança, nunca devolve vazio. */
export function montarAvisoDeCaso(aviso: AvisoDeCaso): string {
  const t = (texto: string): string => traduzir(texto, aviso.idioma);
  const linhas = linhasDoCorpo(aviso, t);
  // Fork elllo: o corpo mora em `linhasDoCorpo` (que já põe a linha `Caso:`); o comando
  // escrito à mão leva o MESMO código, derivado do mesmo id (#5377).
  const codigo = codigoCurtoDoCaso(aviso.caseId);

  linhas.push("", `${t("Abrir")}: ${aviso.link}`, "");
  if (aviso.respostaWhatsappHabilitada) {
    // Citar é o gesto que NÃO tem como errar: o caso vem da mensagem citada.
    // O comando escrito à mão continua existindo para quem não consegue citar,
    // e leva o CÓDIGO da linha `Caso:` — é ele que diz de qual caso é a
    // orientação quando o número tem dois avisos abertos (#5377).
    if (aviso.citacaoHabilitada) {
      linhas.push(t("Responda citando esta mensagem, só com a orientação."));
      linhas.push(t("Para perguntar ao cliente, comece a resposta com ?."));
    }
    const instrucao = t(
      "Sem citação, envie RESPONDER {codigo} e a orientação, ou PERGUNTAR {codigo} e a pergunta ao cliente.",
    );
    linhas.push(
      codigo
        ? instrucao.split("{codigo}").join(codigo)
        : t("Sem citação, envie RESPONDER e a orientação, ou PERGUNTAR e a pergunta ao cliente."),
    );
    linhas.push(t("A IA usa sua orientação e o histórico para continuar o atendimento."));
  } else {
    linhas.push(t("Responder aqui não chega ao cliente — abra o link para responder."));
  }

  return linhas.join("\n");
}

/**
 * O AVISO EM PARTES — uma mensagem do WhatsApp por bloco (fork elllo).
 *
 * Com «Responder casos por este WhatsApp» DESLIGADO a resposta é
 * `[montarAvisoDeCaso(aviso)]`: o mesmo texto de sempre, byte a byte, numa
 * mensagem só. Ligado, o aviso sai em SETE mensagens, na ordem:
 *
 *   1. o corpo (cabeçalho + Caso/Tipo/Assunto/Cliente/O que precisa/Por que travou);
 *   2. `Abrir: <link>`;
 *   3. a instrução de orientar a IA;
 *   4. `RESPONDER <id> <resposta ou decisão>`;
 *   5. a instrução de pedir esclarecimento;
 *   6. `PERGUNTAR <id> <pergunta ao cliente>`;
 *   7. a frase de que a IA continua o atendimento.
 *
 * **Por que fatiar.** No celular, o comando só é útil se puder ser COPIADO
 * inteiro com um toque: um balão que contém apenas `RESPONDER <id> …` é
 * copiado e editado; um bloco de dez linhas obriga a selecionar à mão um UUID
 * de 36 caracteres. O link sozinho também abre a prévia certa.
 *
 * Nas partes o comando segue com o id completo (o leitor do autor continua aceitando
 * `RESPONDER <uuid>`, e a citação/o código curto do #5377 valem igual); a linha `Caso:`
 * do autor está no corpo, como no aviso inteiro.
 *
 * Nenhuma frase nova: todas já moram no dicionário e passam por `traduzir`.
 * Quem entrega as partes, uma por rodada do dreno e respeitando o espaçamento
 * do número, é `./envio-em-partes.ts` + `aplicaAvisoDeCaso`.
 */
export function montarPartesDoAvisoDeCaso(aviso: AvisoDeCaso): string[] {
  if (aviso.natural) {
    const tn = (texto: string): string => traduzir(texto, aviso.idioma);
    return [textoNaturalDoAviso(aviso), `${tn("Abrir")}: ${aviso.link}`];
  }
  if (!aviso.respostaWhatsappHabilitada) return [montarAvisoDeCaso(aviso)];
  const t = (texto: string): string => traduzir(texto, aviso.idioma);
  // O mesmo ciclo do autor (`ATUALIZACAO <evento>`) que `montarAvisoDeCaso` põe no comando.
  const ciclo = aviso.atualizacao ? `ATUALIZACAO ${aviso.atualizacao.eventId} ` : "";
  return [
    linhasDoCorpo(aviso, t).join("\n"),
    `${t("Abrir")}: ${aviso.link}`,
    t("Para orientar a IA sem falar diretamente com o cliente, envie:"),
    `RESPONDER ${aviso.caseId} ${ciclo}<resposta ou decisão>`,
    t("Para pedir que a IA esclareça algo com o cliente, envie:"),
    `PERGUNTAR ${aviso.caseId} ${ciclo}<pergunta ao cliente>`,
    t("A IA usa sua orientação e o histórico para continuar o atendimento."),
  ];
}

/**
 * O molde do aviso natural quando o modelo não escreveu a frase (`aviso_ao_dono` ausente,
 * fail-safe do guardrail, modelo antigo): o emoji de destaque e a pergunta de decisão por tipo.
 * As perguntas são chaves do dicionário (o texto em português É a chave).
 */
const MOLDE_OUTRO = { emoji: "📌", pergunta: "Como eu sigo?" };
const MOLDE_DO_AVISO_NATURAL: Record<string, { emoji: string; pergunta: string }> = {
  agendamento: { emoji: "📅", pergunta: "Ponho na sua agenda?" },
  duvida: { emoji: "❓", pergunta: "O que eu respondo?" },
  problema: { emoji: "⚠️", pergunta: "Como eu sigo?" },
  financeiro: { emoji: "💰", pergunta: "O que eu passo?" },
  acesso: { emoji: "🔑", pergunta: "Eu libero?" },
  outro: MOLDE_OUTRO,
};

/** Fecha a frase com ponto quando ela não termina em pontuação — o molde junta duas. */
function comPonto(frase: string): string {
  return /[.!?…:]$/.test(frase) ? frase : `${frase}.`;
}

/**
 * O AVISO NATURAL (fork elllo) — UM balão, escrito para o dono ler e responder com
 * "pode", "ok" ou um 👍. Sem uuid nem linhas de comando: quem liga a resposta ao caso é a
 * Helô do Hermes (que lê o caso no banco); o `RESPONDER <id> …` digitado continua aceito
 * por `resposta-whatsapp-ao-caso.ts`, que não muda.
 *
 * 1. **Atualização** (`ATUALIZACAO`): "🔁 Maria respondeu sobre «Assunto»: <info>".
 * 2. **A frase do modelo** (`aviso_ao_dono`), limpa como os outros campos. No fail-safe
 *    ela não existe (o motor abre o caso sem o modelo).
 * 3. **O molde por tipo**: "📅 Maria: <o que precisa>. Ponho na sua agenda?". No fail-safe
 *    leva a etiqueta "(montado automaticamente; confira na conversa)", como o aviso de sempre.
 *
 * Função total: nunca lança, nunca devolve vazio.
 */
export function textoNaturalDoAviso(aviso: AvisoDeCaso): string {
  const t = (texto: string): string => traduzir(texto, aviso.idioma);
  const cliente = primeiroNome(aviso.nomeDoCliente);
  const failSafe = aviso.source === "guardrail_autofallback";
  const assunto = failSafe ? null : sanitizarTextoDoLead(aviso.title, TETOS_DO_TEXTO_DO_LEAD.title);

  if (aviso.atualizacao) {
    const quem = cliente ?? t("O cliente");
    const info = sanitizarTextoDoLead(aviso.atualizacao.info, TETOS_DO_TEXTO_DO_LEAD.summary);
    const pergunta = sanitizarTextoDoLead(aviso.atualizacao.ask, TETOS_DO_TEXTO_DO_LEAD.blocker);
    const cabeca = assunto ? `🔁 ${quem} ${t("respondeu sobre")} «${assunto}»` : `🔁 ${quem} ${t("respondeu")}`;
    const linhas = [info ? `${cabeca}: ${info}` : comPonto(cabeca)];
    if (pergunta) linhas.push(`(${t("Você tinha perguntado")}: ${pergunta})`);
    return linhas.join("\n");
  }

  const frase = failSafe ? null : sanitizarTextoDoLead(aviso.avisoAoDono, TETOS_DO_TEXTO_DO_LEAD.aviso_ao_dono);
  if (frase) return frase;

  const molde = MOLDE_DO_AVISO_NATURAL[aviso.kind ?? "outro"] ?? MOLDE_OUTRO;
  const precisa = sanitizarTextoDoLead(aviso.summary, TETOS_DO_TEXTO_DO_LEAD.summary);
  // Fork elllo (sondar1): na voz da Helô, em 1ª pessoa — "uma Helô só" (pedido do Lucas, 26/11).
  const oQue = failSafe ? t("Prometi algo e travei") : (precisa ?? assunto ?? t(tipoDeCasoLabel(aviso.kind ?? "outro")));
  const corpo = cliente ? `${cliente}: ${oQue}` : oQue;
  const linhas = [`${molde.emoji} ${comPonto(corpo)} ${t(molde.pergunta)}`];
  if (failSafe && precisa) linhas.push(`${t("(montado automaticamente; confira na conversa)")} ${precisa}`);
  return linhas.join("\n");
}

/**
 * A MENSAGEM DO BOTÃO "ENVIAR AVISO DE TESTE".
 *
 * Mora aqui, e não na rota, pelo mesmo motivo do texto de cima: **um dono para
 * o que sai sem DOM**. A marca chega resolvida por `marcaDaSaida(orgId)` e o
 * idioma é o da organização — uma mensagem de teste carimbada com o nome do
 * produto apareceria no WhatsApp da equipe de todo cliente de todo revendedor,
 * e `tests/unit/branding.test.ts` varre este arquivo.
 *
 * Ela **NÃO** imita um caso. Repetir "novo caso esperando você" num teste
 * ensinaria a equipe a ler aquele cabeçalho como ruído — e o primeiro caso de
 * verdade seria ignorado. Ela diz o que é, diz o que vai chegar quando for
 * real, e repete a única linha que o teste precisa ensinar: responder ali não
 * chega a ninguém.
 *
 * O link é o da lista de casos e é a razão de o teste exigir endereço público:
 * é ele que prova, no celular de quem recebeu, que o link do aviso abre.
 */
export function montarAvisoDeTeste(entrada: {
  marca: string;
  idioma: Idioma;
  /** O link já montado pelo servidor — a lista de casos desta instalação. */
  link: string;
  /** Com a opção ligada, o teste ensina que a resposta ao AVISO DO CASO funciona. */
  respostaWhatsappHabilitada?: boolean;
}): string {
  const t = (texto: string): string => traduzir(texto, entrada.idioma);
  return [
    `🔔 ${entrada.marca}: ${t("teste de aviso")}`,
    "",
    t("Se esta mensagem chegou, os avisos de caso estão configurados e funcionando."),
    "",
    t(
      "Quando o atendimento automático travar, chega aqui o tipo do assunto, o primeiro nome do cliente, o que ele precisa e um link para abrir o atendimento.",
    ),
    "",
    `${t("Abrir")}: ${entrada.link}`,
    "",
    entrada.respostaWhatsappHabilitada
      ? t(
          "Para orientar a IA, responda ao aviso de um caso com RESPONDER ou PERGUNTAR, o código do caso e a sua mensagem. Responder a esta mensagem de teste não chega a ninguém.",
        )
      : t("Responder aqui não chega ao cliente — abra o link para responder."),
  ].join("\n");
}

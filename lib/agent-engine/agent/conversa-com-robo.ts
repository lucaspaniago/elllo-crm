/**
 * CONVERSA COM ATENDIMENTO AUTOMÁTICO (fork elllo, robo1, 03/12/2026).
 *
 * Medido no ensaio da prospecção: a academia respondeu com o robô dela (boas-vindas com
 * horários e planos em 6 s, depois respostas instantâneas), e a Helô conversou com ele por
 * 4 minutos. Pedido do dono: "se a conversa for com atendimento automático, a Helô manda no
 * máximo 1 mensagem curta pedindo para falar com uma pessoa ou deixando o recado, e depois PARA
 * de responder ao robô"; e um limite duro: "no máximo 3 respostas da Helô a um mesmo contato
 * em 10 min sem um humano no meio".
 *
 * Decisão por turno, olhando só o que chegou desde a última mensagem nossa:
 *  - parece robô e a Helô ainda não respondeu a um robô nesta conversa → o turno segue com um
 *    aviso no system (uma frase curta, pedir uma pessoa ou deixar o recado) e a conversa
 *    ganha a marca `metadata.robo_respondido_em`;
 *  - parece robô e a marca já existe → o turno é pulado (silêncio, sem pausar a conversa: se
 *    uma PESSOA responder depois, sem sinal de robô, a Helô volta a falar);
 *  - em qualquer caso, 10 respostas da Helô (turnos, não bolhas) em 10 min sem um atendente
 *    humano no meio → o turno é pulado e fica PENDENTE: ao fim da janela a Helô responde uma vez,
 *    a partir da última mensagem da pessoa, sem esperar mensagem nova (Lucas: "se ela não volta
 *    automaticamente ... fica ruim"). A pendência é descartada se chegou mensagem nova (ela é
 *    respondida no turno dela), se a conversa tem a marca de robô, se alguém da equipe respondeu
 *    no meio, ou se a pessoa pediu para parar (aí a conversa já está calada antes desta guarda).
 * O que parece robô (robo4, 11/12/2026): um sinal FORTE (menu com números em sequência; texto que AFIRMA ser
 * automático; boas-vindas longas e instantâneas como 1ª mensagem da pessoa) vale sozinho; um FRACO (frase
 * repetida, pede dígito, texto longo instantâneo no meio da conversa) só vale junto de outro sinal. Perguntar
 * "você é robô?" nunca conta: antes, a pessoa ficava sem resposta na 2ª vez.
 * Liga por organização (`PROTECAO_CONTRA_ROBO_ORGS`). Prévia nunca passa por aqui.
 */
import type pg from "pg";

export interface MensagemDaConversa {
  id?: string;
  direction: string;
  body: string | null;
  created_at: Date;
  sent_via: string | null;
  sent_by_user_id: string | null;
}

// Lucas, 03/12: "Sobe para 5" e depois "eu acho melhor aumentar para um limite de 10".
export const LIMITE_DE_RESPOSTAS_SEM_HUMANO = 10;
/** Folga depois do fim da janela, para a retomada não cair um instante antes de a conta baixar. */
const FOLGA_DA_RETOMADA_MS = 5_000;
export const JANELA_DO_LIMITE_MINUTOS = 10;
/** Bolhas a menos de 20 s uma da outra são a MESMA resposta (um turno). */
const BOLHAS_DO_MESMO_TURNO_MS = 20_000;
/** A marca de "já respondi ao robô" vale por 24 h. */
const MARCA_VALE_MS = 24 * 60 * 60 * 1000;

export const AVISO_DE_ROBO =
  "## Atendimento automático do outro lado\n" +
  "As últimas mensagens desta conversa parecem de um atendimento automático (robô, menu ou mensagem pronta). " +
  "Responda UMA frase curta, educada, pedindo para falar com uma pessoa da gestão (o dono ou o coordenador) " +
  "ou deixando o recado para eles, sem pergunta nova e sem repetir a apresentação. Não escolha opção de menu.";

const LINHA_DE_MENU = /^\s*(\d{1,2}|[1-9]️?⃣)\s*[-–.)]?\s+\S/gmu;
const PEDE_DIGITO = /\b(digite|tecle|responda com|escolha|selecione)\b[^\n]{0,40}?\b\d\b/i;
/** A frase AFIRMA ser automática. "Sou uma assistente" sozinho não basta: gente também é assistente. */
const SE_DIZ_ROBO =
  /assistente (?:virtual|autom[aá]tic[ao])|atendimento (?:autom[aá]tico|virtual)|mensagem autom[aá]tica|resposta autom[aá]tica|sou (?:um|uma) (?:rob[oô]|bot)(?![a-zà-ú])|\bchat ?bot\b/i;
/** Afirmação na 1ª pessoa: conta mesmo com "?" no fim ("Sou a assistente virtual, como posso ajudar?"). */
const AFIRMA_NA_PRIMEIRA_PESSOA =
  /\b(?:sou|aqui (?:é|fala|quem fala é)|est[ea] é)\b[^.!?\n]{0,40}?(?:assistente (?:virtual|autom[aá]tic[ao])|atendimento (?:autom[aá]tico|virtual)|(?:mensagem|resposta) autom[aá]tica|\brob[oô](?![a-zà-ú])|\bbot\b|chat ?bot)/i;
/** A frase PERGUNTA (ou estranha) se NÓS somos automáticos: nunca é sinal de robô. */
const PERGUNTA_SE_E_ROBO =
  /\?|\b(?:voc[eê]|vc|tu|senhora)\s+(?:n[aã]o\s+)?(?:é|e|seria)(?![a-zà-ú])|\b(?:t[oô]|estou)\s+(?:falando|conversando)\s+com\b|\bisso\s+(?:é|e|aqui)(?![a-zà-ú])|\bparece(?:ndo)?\b|\bser[aá] que\b/i;

/**
 * robo4 (Lucas, 11/12: "pode corrigir"): sinal FORTE vale sozinho; sinal FRACO (pessoas também fazem:
 * repetir a frase, "escolha um dos 2", colar um texto) só vale junto de outro sinal.
 */
const SINAIS_FORTES: ReadonlySet<string> = new Set(["menu_numerado", "se_diz_automatico", "boas_vindas_instantaneas"]);
export function pareceRobo(sinais: readonly string[]): boolean {
  return sinais.some((s) => SINAIS_FORTES.has(s)) || new Set(sinais).size >= 2;
}

/** Menu de verdade: duas ou mais linhas com números em SEQUÊNCIA (1, 2, 3…), não medidas ("38 busto / 40 quadril"). */
function temMenuNumerado(corpo: string): boolean {
  const numeros = [...corpo.matchAll(LINHA_DE_MENU)].map((m) => Number.parseInt(m[1]!, 10));
  return numeros.some((n, i) => i > 0 && n === numeros[i - 1]! + 1);
}

/** Alguma frase do texto AFIRMA ser atendimento automático (a pergunta "você é robô?" não conta). */
function afirmaSerAutomatico(corpo: string): boolean {
  return (corpo.match(/[^.!?\n]+[.!?]*/g) ?? []).some(
    (f) => SE_DIZ_ROBO.test(f) && (AFIRMA_NA_PRIMEIRA_PESSOA.test(f) || !PERGUNTA_SE_E_ROBO.test(f)),
  );
}

function norm(s: string | null): string {
  return (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** Os sinais de robô de UMA mensagem recebida, dado quando saiu a nossa anterior. */
export function sinaisDeRobo(
  m: MensagemDaConversa,
  nossaAnteriorEm: Date | null,
  recebidasAntes: readonly MensagemDaConversa[],
  /** É a 1ª mensagem que a pessoa manda na conversa TODA (não só na janela lida)? */
  ehAPrimeira: boolean = recebidasAntes.length === 0,
): string[] {
  const corpo = m.body ?? "";
  const s: string[] = [];
  if (temMenuNumerado(corpo)) s.push("menu_numerado");
  if (PEDE_DIGITO.test(corpo)) s.push("pede_digito");
  if (afirmaSerAutomatico(corpo)) s.push("se_diz_automatico");
  if (nossaAnteriorEm) {
    const segundos = (m.created_at.getTime() - nossaAnteriorEm.getTime()) / 1000;
    // Texto longo que chega antes de alguém conseguir ler e digitar: 120+ caracteres a mais de 25 por segundo.
    if (corpo.length >= 120 && segundos > 0 && corpo.length / segundos > 25) {
      s.push("texto_longo_instantaneo");
      // É a 1ª coisa que a pessoa manda, logo depois da nossa abertura: ninguém estava digitando antes (Top Fit, 03/12).
      if (ehAPrimeira) s.push("boas_vindas_instantaneas");
    }
  }
  const n = norm(corpo);
  if (n.length >= 20 && recebidasAntes.some((r) => norm(r.body) === n)) s.push("mensagem_repetida");
  return s;
}

/** O início de cada TURNO de resposta da IA (bolhas próximas = 1) desde `desde`, sem a abertura. */
export function iniciosDasRespostasDaIa(msgs: readonly MensagemDaConversa[], desde: Date): Date[] {
  const primeiraRecebida = msgs.find((m) => m.direction === "inbound")?.created_at ?? null;
  if (!primeiraRecebida) return [];
  const inicios: Date[] = [];
  let ultima: Date | null = null;
  for (const m of msgs) {
    if (m.direction !== "outbound" || m.sent_via !== "ai") continue;
    const novoTurno = ultima === null || m.created_at.getTime() - ultima.getTime() > BOLHAS_DO_MESMO_TURNO_MS;
    ultima = m.created_at;
    // A abertura (o turno que começou antes de a pessoa escrever) não é resposta.
    if (novoTurno && m.created_at >= primeiraRecebida && m.created_at >= desde) inicios.push(m.created_at);
  }
  return inicios;
}

/** Quantos TURNOS de resposta da IA desde `desde`, sem contar a abertura. */
export function respostasDaIa(msgs: readonly MensagemDaConversa[], desde: Date): number {
  return iniciosDasRespostasDaIa(msgs, desde).length;
}

export type DecisaoDaGuarda =
  | { pular: false; instrucao: string | null; sinais: string[]; marcar: boolean }
  | {
      pular: true;
      motivo: "robo" | "limite" | "retomada_descartada";
      sinais: string[];
      respostas: number;
      /** Só no `limite`: quando a janela libera e a Helô responde a pendência. Nulo = sem retomada. */
      retomarEm?: Date | null;
    };

export function decidirGuarda(
  msgs: readonly MensagemDaConversa[],
  agora: Date,
  marcaDoRobo: Date | null,
  limite = LIMITE_DE_RESPOSTAS_SEM_HUMANO,
  janelaMin = JANELA_DO_LIMITE_MINUTOS,
  /** Turno de RETOMADA: o id da mensagem da pessoa que ficou pendente. */
  retomadaDe: string | null = null,
  /** A pessoa já tinha escrito nesta conversa ANTES do trecho lido (cliente antigo que volta)? */
  jaEscreveuAntes = false,
): DecisaoDaGuarda {
  const marcaValidaJa = marcaDoRobo !== null && agora.getTime() - marcaDoRobo.getTime() < MARCA_VALE_MS;
  if (retomadaDe !== null) {
    // A retomada só responde se a pendência ainda é a última palavra da conversa: nada nosso,
    // nada da equipe e nenhuma mensagem nova da pessoa depois dela (a nova tem o turno dela).
    const ultima = msgs[msgs.length - 1];
    if (!ultima || ultima.direction !== "inbound" || ultima.id !== retomadaDe || marcaValidaJa)
      return { pular: true, motivo: "retomada_descartada", sinais: [], respostas: 0, retomarEm: null };
  }
  const ultimoHumano = [...msgs].reverse().find((m) => m.direction === "outbound" && m.sent_by_user_id)?.created_at;
  const inicioDaJanela = new Date(agora.getTime() - janelaMin * 60_000);
  const desde = ultimoHumano && ultimoHumano > inicioDaJanela ? ultimoHumano : inicioDaJanela;
  const inicios = iniciosDasRespostasDaIa(msgs, desde);
  const respostas = inicios.length;
  let ultimaNossa = -1;
  msgs.forEach((m, i) => { if (m.direction === "outbound") ultimaNossa = i; });
  const nossaEm = ultimaNossa >= 0 ? msgs[ultimaNossa]!.created_at : null;
  const novas = msgs.slice(ultimaNossa + 1).filter((m) => m.direction === "inbound");
  const anteriores = msgs.slice(0, ultimaNossa + 1).filter((m) => m.direction === "inbound");
  const primeira = jaEscreveuAntes ? undefined : msgs.find((m) => m.direction === "inbound");
  const achados = [...new Set(novas.flatMap((m) => sinaisDeRobo(m, nossaEm, anteriores, m === primeira)))];
  // Sinal fraco sozinho não é robô: daqui para baixo é como se não houvesse sinal.
  const sinais = pareceRobo(achados) ? achados : [];
  if (respostas >= limite) {
    // A pendência volta quando a resposta mais antiga que ainda conta sai da janela. Retomada não
    // gera outra retomada, e conversa com robô (sinal agora ou marca) não tem retomada.
    const sai = inicios[respostas - limite];
    const retomarEm =
      retomadaDe === null && sinais.length === 0 && !marcaValidaJa && sai
        ? new Date(sai.getTime() + janelaMin * 60_000 + FOLGA_DA_RETOMADA_MS)
        : null;
    return { pular: true, motivo: "limite", sinais, respostas, retomarEm };
  }
  if (sinais.length === 0) return { pular: false, instrucao: null, sinais, marcar: false };
  if (marcaValidaJa) return { pular: true, motivo: "robo", sinais, respostas };
  return { pular: false, instrucao: AVISO_DE_ROBO, sinais, marcar: true };
}

/** Lê a conversa (60 min), decide e, quando a Helô vai responder ao robô, grava a marca. */
export async function guardaContraRobo(
  pool: Pick<pg.Pool, "query">,
  org: string,
  conversationId: string,
  agora: Date = new Date(),
  retomadaDe: string | null = null,
): Promise<DecisaoDaGuarda> {
  const { rows } = await pool.query<MensagemDaConversa>(
    `select id, direction, body, created_at, sent_via, sent_by_user_id
       from public.messages
      where organization_id = $1 and conversation_id = $2
        and created_at > $3::timestamptz - interval '60 minutes'
        and coalesce(type, 'text') <> 'system'
      order by created_at asc
      limit 200`,
    [org, conversationId, agora.toISOString()],
  );
  const { rows: conv } = await pool.query<{ marca: string | null }>(
    `select metadata->>'robo_respondido_em' as marca from public.conversations where organization_id = $1 and id = $2`,
    [org, conversationId],
  );
  // A guarda lê 60 min, mas "a 1ª mensagem da pessoa" é da conversa toda: cliente antigo que volta não é robô.
  const { rows: antigas } = await pool.query<{ ha: boolean }>(
    `select exists (
       select 1 from public.messages
        where organization_id = $1 and conversation_id = $2 and direction = 'inbound'
          and created_at <= $3::timestamptz - interval '60 minutes'
          and coalesce(type, 'text') <> 'system') as ha`,
    [org, conversationId, agora.toISOString()],
  );
  const marca = conv[0]?.marca ? new Date(conv[0].marca) : null;
  const msgs = rows.map((r) => ({ ...r, created_at: new Date(r.created_at) }));
  const d = decidirGuarda(msgs, agora, marca && !Number.isNaN(marca.getTime()) ? marca : null, LIMITE_DE_RESPOSTAS_SEM_HUMANO, JANELA_DO_LIMITE_MINUTOS, retomadaDe, antigas[0]?.ha === true);
  if (!d.pular && d.marcar) {
    await pool.query(
      `update public.conversations
          set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('robo_respondido_em', $3::text)
        where organization_id = $1 and id = $2`,
      [org, conversationId, agora.toISOString()],
    );
  }
  return d;
}

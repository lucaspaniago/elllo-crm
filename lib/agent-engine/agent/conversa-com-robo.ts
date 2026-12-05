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

const MENU_NUMERADO = /^\s*(?:\d{1,2}|[1-9]️?⃣)\s*[-–.)]?\s+\S/gmu;
const PEDE_DIGITO = /\b(digite|tecle|responda com|escolha|selecione)\b[^\n]{0,40}?\b\d\b/i;
const SE_DIZ_ROBO =
  /assistente virtual|atendimento (?:autom[aá]tico|virtual)|mensagem autom[aá]tica|resposta autom[aá]tica|sou (?:um|uma) (?:rob[oô]|bot|assistente)|\bchat ?bot\b/i;

function norm(s: string | null): string {
  return (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** Os sinais de robô de UMA mensagem recebida, dado quando saiu a nossa anterior. */
export function sinaisDeRobo(
  m: MensagemDaConversa,
  nossaAnteriorEm: Date | null,
  recebidasAntes: readonly MensagemDaConversa[],
): string[] {
  const corpo = m.body ?? "";
  const s: string[] = [];
  if ((corpo.match(MENU_NUMERADO) ?? []).length >= 2) s.push("menu_numerado");
  if (PEDE_DIGITO.test(corpo)) s.push("pede_digito");
  if (SE_DIZ_ROBO.test(corpo)) s.push("se_diz_automatico");
  if (nossaAnteriorEm) {
    const segundos = (m.created_at.getTime() - nossaAnteriorEm.getTime()) / 1000;
    // Texto longo que chega antes de alguém conseguir ler e digitar: 120+ caracteres a mais de 25 por segundo.
    if (corpo.length >= 120 && segundos > 0 && corpo.length / segundos > 25) s.push("texto_longo_instantaneo");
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
  const sinais = [...new Set(novas.flatMap((m) => sinaisDeRobo(m, nossaEm, anteriores)))];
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
  const marca = conv[0]?.marca ? new Date(conv[0].marca) : null;
  const msgs = rows.map((r) => ({ ...r, created_at: new Date(r.created_at) }));
  const d = decidirGuarda(msgs, agora, marca && !Number.isNaN(marca.getTime()) ? marca : null, LIMITE_DE_RESPOSTAS_SEM_HUMANO, JANELA_DO_LIMITE_MINUTOS, retomadaDe);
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

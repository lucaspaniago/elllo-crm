/**
 * A PAUSA COM CASO (fork elllo, 01/12/2026).
 *
 * Pedido do dono, para o CRM dele: nos casos de ameaça ou ofensa, reclamação séria e
 * assunto jurídico, "não acho que seja o caso dela sair da conversa, e sim o caso dela
 * parar de conversar e esperar a minha intervenção, ou a minha resposta, ou a minha
 * orientação". A assistente é a dona do número; ninguém mais fala por ele.
 *
 * O que muda, só na organização em `PAUSA_COM_CASO_ORGS` (`passagem-vira-caso.ts`):
 * a ferramenta de passagem que o modelo pede (`request_human_handoff`) deixa de fazer a
 * passagem formal. Em vez dela:
 *
 *   1. abre um CASO para o dono (`openCase`) — o aviso ao dono no WhatsApp e o resumo
 *      saem pelo caminho de sempre do caso (evento de caso aberto → aviso de caso), e o
 *      dono responde com RESPONDER/PERGUNTAR ou pela tela;
 *   2. PAUSA a assistente SÓ nesta conversa: `bot_silenced_until = 'infinity'` com o
 *      motivo `pausa_com_caso` e a marca `metadata.pausa_com_caso = { case_id }`. Sem
 *      `force_human`, sem `status = 'pending'`, sem linha em `passagens_de_atendimento`
 *      e sem item de passagem na Central — o desenho da pausa do teto de respostas
 *      (`teto-de-respostas.ts`), que também só cala a conversa;
 *   3. quando o dono RESPONDE ao caso, o `case_reply_turn` solta a pausa
 *      (`soltarPausaDoCaso`) ANTES de o turno rodar — o turno começa por
 *      `isLeadInHandoff`, que lê o silêncio da conversa, e sem soltar ele seria pulado.
 *
 * Por que soltar no `case_reply_turn`, e não no RPC do RESPONDER: os dois caminhos de
 * resposta (WhatsApp e tela) enfileiram o MESMO job, e o RPC é SQL de migration. Um ponto
 * só, em TypeScript, cobre os dois sem migration.
 *
 * A soltura só age sobre a PRÓPRIA pausa: exige a marca com o MESMO caso e o motivo
 * `pausa_com_caso` ainda gravado. Se depois da pausa alguém fez outra coisa — passagem
 * formal (`performHumanHandoff` regrava o motivo), "Pausar IA" na tela (motivo da pausa
 * humana), "Devolver ao automático" (motivo apagado) —, a soltura não mexe em nada.
 *
 * Quando a pausa NÃO acontece e a passagem de sempre roda (devolve `fallback`): o aviso de
 * caso da organização desligado (ninguém seria avisado e a conversa ficaria muda para
 * sempre) ou um caso JÁ aberto nesta conversa (`openCase` recusa o segundo, e o dono não
 * seria avisado do fato novo). Nos dois, a passagem formal é a que garante que alguém
 * fica sabendo.
 */
import type pg from 'pg';

import { guardServiceEffect } from '@/lib/atendimento/fronteira-server';
import { camposDoAvisoAoDono } from '@/lib/escalacao/aviso-ao-dono';

import type { Queryable } from '../queue/queue';
import { openCase } from './human-cases';
import { findForbiddenKey, zodIssuesSummary } from './lead-state';
import { requestHumanHandoffInputSchema } from './human-handoff';

/** O motivo gravado em `conversations.last_handoff_reason` enquanto a pausa vale. */
export const MOTIVO_DA_PAUSA_COM_CASO = 'pausa_com_caso';

/** A chave em `conversations.metadata` que amarra a pausa ao caso. */
export const CHAVE_DA_PAUSA_COM_CASO = 'pausa_com_caso';

/**
 * A descrição de `request_human_handoff` na organização da chave. O modelo continua
 * vendo a MESMA ferramenta, com os MESMOS campos (o espelho de
 * `passagem-tool-schema-espelhado.test.ts` não muda); só o que ela faz é outro.
 */
export function descricaoDaFerramentaDePausa(): string {
  return (
    'PAUSA você nesta conversa e chama o dono: abre um caso para ele, com o aviso no WhatsApp. Use em ' +
    'ameaça ou ofensa, reclamação séria, assunto jurídico ou financeiro sensível, ou quando você chegar ao ' +
    'limite do que pode resolver e precisar da intervenção, da resposta ou da orientação do dono antes de ' +
    'continuar. Você NÃO sai da conversa e ninguém mais fala por este número: você só para de responder e ' +
    'espera. Quando o dono responder ao caso, você volta e responde à pessoa com a orientação dele, com as ' +
    'suas palavras. Se fizer sentido, diga antes à pessoa, com as suas palavras, que vai ver isso e volta ' +
    '(sem prometer prazo e sem dizer que passou a conversa para outra pessoa); em ameaça ou ofensa você pode ' +
    'não dizer nada. Depois desta ferramenta você não consegue mais mandar mensagem: encerre o turno. Pedido ' +
    'para falar com uma pessoa, ou algo que você só precisa confirmar com o dono enquanto segue conversando, ' +
    'é open_human_case, não esta ferramenta. Preencha por_que (o que aconteceu, em uma frase), cliente_quer ' +
    'e o_que_tentei: é o que o dono lê no aviso.'
  );
}

/**
 * Troca a descrição da ferramenta, se ela estiver no turno. Ferramenta ausente (a tela
 * desligou a passagem) = nada a trocar: a ausência é da chave irmã, não desta.
 */
export function aplicaADescricaoDaPausa(rawTools: Record<string, unknown>): void {
  const ferramenta = rawTools.request_human_handoff;
  if (typeof ferramenta === 'object' && ferramenta !== null) {
    rawTools.request_human_handoff = { ...ferramenta, description: descricaoDaFerramentaDePausa() };
  }
}

/** A mensagem que o modelo lê quando a pausa aconteceu. */
export const MENSAGEM_DA_PAUSA_AO_MODELO =
  'Caso aberto para o dono, com o aviso no WhatsApp, e a conversa está PAUSADA: você não fala mais com ' +
  'esta pessoa até o dono responder ao caso. Quando ele responder, você volta com a orientação dele. ' +
  'Encerre o turno AGORA.';

/** O ensino do payload inválido, como o da passagem (`PAYLOAD_TEACHING`). */
const ENSINO =
  'Campos aceitos: motivo_codigo, por_que (o que aconteceu, em uma frase), o_que_tentei (lista do que você ' +
  'tentou, com o desfecho), cliente_quer (o que a pessoa quer, nas palavras dela). Nada além disso.';

const TETO_DO_TITULO = 200;
const TETO_DO_RESUMO = 4_000;
const TETO_DO_BLOQUEIO = 1_000;

function corta(texto: string, teto: number): string {
  const limpo = texto.replace(/\s+/g, ' ').trim();
  return limpo.length <= teto ? limpo : `${limpo.slice(0, teto - 1)}…`;
}

/** O que o modelo declarou na ferramenta, já validado pela whitelist da passagem. */
export type DeclaradoNaPausa = ReturnType<typeof requestHumanHandoffInputSchema.parse>;

/**
 * Os campos do caso a partir do que o modelo declarou na ferramenta de passagem. Pura.
 *
 * O resumo leva o que a pessoa quer e o que a assistente já tentou, porque é o que o dono
 * precisa para orientar; o bloqueio é o porquê. `aviso_ao_dono` é a frase do aviso
 * natural (`aviso-ao-dono.ts`), na voz da assistente.
 */
export function casoDaPausa(declarado: DeclaradoNaPausa): {
  title: string;
  summary: string;
  blocker: string;
  kind: 'outro';
  avisoAoDono: ReturnType<typeof camposDoAvisoAoDono>;
} {
  const porQue = (declarado.por_que ?? declarado.reason ?? '').trim();
  const clienteQuer = (declarado.cliente_quer ?? '').trim();
  const tentativas = (declarado.o_que_tentei ?? [])
    .map((t) => (t.desfecho ? `${t.o_que} (${t.desfecho})` : t.o_que).trim())
    .filter((t) => t !== '');

  const resumo = [
    clienteQuer !== '' ? `O que a pessoa quer: ${clienteQuer}` : null,
    porQue !== '' ? `O que aconteceu: ${porQue}` : null,
    tentativas.length > 0 ? `O que já tentei: ${tentativas.join('; ')}` : null,
  ].filter((l): l is string => l !== null);

  const titulo = porQue !== '' ? `Conversa pausada: ${porQue}` : 'Conversa pausada à espera da sua orientação';
  return {
    title: corta(titulo, TETO_DO_TITULO),
    summary: corta(resumo.length > 0 ? resumo.join('\n') : 'A assistente pausou a conversa.', TETO_DO_RESUMO),
    blocker: corta(
      porQue !== '' ? porQue : 'Situação que pede a sua intervenção antes de a conversa continuar.',
      TETO_DO_BLOQUEIO,
    ),
    kind: 'outro',
    avisoAoDono: camposDoAvisoAoDono({
      texto:
        porQue !== ''
          ? `Pausei a conversa e espero a sua orientação: ${porQue}`
          : 'Pausei a conversa e espero a sua orientação para continuar.',
      acao_proposta: 'decidir',
    }),
  };
}

/**
 * O aviso de caso da organização está ligado? Sem ele, ninguém seria avisado do caso, e a
 * pausa calaria a conversa para sempre sem ninguém saber — aí vale a passagem de sempre.
 */
export async function avisoDeCasoLigado(db: Queryable, organizationId: string): Promise<boolean> {
  const { rows } = await db.query<{ ligado: boolean }>(
    `select ligado from config_aviso_de_caso where organization_id = $1`,
    [organizationId],
  );
  return rows[0]?.ligado === true;
}

/**
 * Cala a assistente NESTA conversa até o dono responder ao caso.
 *
 * Não pisa num silêncio sem prazo que já esteja em vigor (passagem formal, pausa humana):
 * esse é de outra pessoa, e marcá-lo como nosso faria a resposta ao caso soltá-lo. Um
 * silêncio com prazo (o do teto, o da resposta pelo celular) é estendido para sem prazo e
 * passa a ser da pausa. `false` = nada gravado.
 */
export async function pausarConversaPeloCaso(
  db: Queryable,
  entrada: { organizationId: string; conversationId: string; caseId: string },
): Promise<boolean> {
  await guardServiceEffect();
  const { rows } = await db.query<{ id: string }>(
    `update conversations
        set bot_silenced_until = 'infinity',
            last_handoff_reason = $3,
            metadata = coalesce(metadata, '{}'::jsonb)
                       || jsonb_build_object($4::text, jsonb_build_object('case_id', $5::text, 'desde', now()))
      where organization_id = $1 and id = $2
        and (bot_silenced_until is null or bot_silenced_until < 'infinity'::timestamptz)
      returning id`,
    [entrada.organizationId, entrada.conversationId, MOTIVO_DA_PAUSA_COM_CASO, CHAVE_DA_PAUSA_COM_CASO, entrada.caseId],
  );
  return rows.length > 0;
}

/**
 * Solta a pausa quando o dono responde ao caso. Só age sobre a PRÓPRIA pausa (ver o
 * cabeçalho): mesma conversa, marca com o MESMO caso e o motivo ainda `pausa_com_caso`.
 * `false` = não havia pausa deste caso a soltar (o comportamento de sempre).
 */
export async function soltarPausaDoCaso(
  db: Queryable,
  entrada: { organizationId: string; conversationId: string; caseId: string },
): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(
    `update conversations
        set bot_silenced_until = null,
            last_handoff_reason = null,
            metadata = coalesce(metadata, '{}'::jsonb) - $3::text
      where organization_id = $1 and id = $2
        and last_handoff_reason = $4
        and metadata -> $3::text ->> 'case_id' = $5::text
      returning id`,
    [entrada.organizationId, entrada.conversationId, CHAVE_DA_PAUSA_COM_CASO, MOTIVO_DA_PAUSA_COM_CASO, entrada.caseId],
  );
  return rows.length > 0;
}

export type DesfechoDaPausaComCaso =
  /** Caso aberto; `pausada` diz se o silêncio foi gravado (falso = já havia um sem prazo). */
  | { ok: true; caseId: string; pausada: boolean }
  /** Erro de ENSINO ao modelo (payload fora da whitelist), como na passagem. */
  | { ok: false; error: { code: 'invalid_payload'; message: string } }
  /** A pausa não se aplica aqui: o chamador segue com a passagem de sempre. */
  | { ok: false; fallback: 'aviso_de_caso_desligado' | 'caso_ja_aberto' };

/**
 * O lugar da passagem formal, na organização da chave: valida o que o modelo declarou,
 * abre o caso e pausa a conversa. Erro de banco SOBE (o wrapper da ferramenta o trata como
 * os irmãos).
 */
export async function abrirCasoEPausar(
  db: pg.Pool,
  ids: { tenantId: string; conversationId: string; agentId: string | null },
  rawInput: unknown,
  contextSnapshot: Record<string, unknown>,
): Promise<DesfechoDaPausaComCaso> {
  const proibida = findForbiddenKey(rawInput);
  if (proibida !== null) {
    return { ok: false, error: { code: 'invalid_payload', message: `campos não reconhecidos: ${proibida}. Nenhum caso foi aberto. ${ENSINO}` } };
  }
  const parsed = requestHumanHandoffInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      error: { code: 'invalid_payload', message: `payload inválido (${zodIssuesSummary(parsed.error)}). Nenhum caso foi aberto: corrija e chame de novo. ${ENSINO}` },
    };
  }

  if (!(await avisoDeCasoLigado(db, ids.tenantId))) return { ok: false, fallback: 'aviso_de_caso_desligado' };

  const caso = casoDaPausa(parsed.data);
  const aberto = await openCase(
    db,
    { tenantId: ids.tenantId, conversationId: ids.conversationId, agentId: ids.agentId },
    {
      title: caso.title,
      summary: caso.summary,
      blocker: caso.blocker,
      kind: caso.kind,
      contextSnapshot: { ...contextSnapshot, ...(caso.avisoAoDono ?? {}), pausa_com_caso: true },
    },
  );
  if (!aberto.ok) return { ok: false, fallback: 'caso_ja_aberto' };

  const pausada = await pausarConversaPeloCaso(db, {
    organizationId: ids.tenantId,
    conversationId: ids.conversationId,
    caseId: aberto.caseId,
  });
  return { ok: true, caseId: aberto.caseId, pausada };
}

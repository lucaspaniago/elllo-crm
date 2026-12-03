/**
 * Fork elllo (entrada1): o E-MAIL QUE CHEGOU de um contato do CRM vira mensagem na
 * conversa certa e acorda a assistente.
 *
 * ─── Quem lê a caixa NÃO é o CRM ─────────────────────────────────────────────
 *
 * A senha da caixa abre o e-mail inteiro do dono. Quem a usa é um leitor FORA do CRM
 * (na VPS), que filtra o que foi endereçado ao domínio da empresa e só entrega aqui o
 * e-mail de quem JÁ é contato ou recebeu e-mail da assistente. O resto nunca entra no
 * CRM (vira o relatório diário do dono). A entrega é uma linha em `event_log`
 * (`email_da_helo.chegou`, já `done`): fila durável, sem rota HTTP nova e sem segredo.
 *
 * ─── O que este módulo faz com cada e-mail ───────────────────────────────────
 *
 * 1. Uma vez só: o `Message-ID` vira `messages.external_id` (`email:<id>`), e o índice
 *    único da organização segura a repetição.
 * 2. Acha a conversa: a do último e-mail que a assistente mandou para esse endereço
 *    (livro-caixa); senão a conversa do contato com esse e-mail; senão a do negócio em
 *    que esse contato é pessoa relacionada.
 * 3. Grava a mensagem de ENTRADA nessa conversa (o contato da linha é o da conversa:
 *    é a regra do banco), com o e-mail no corpo e a origem no `metadata`. O gatilho do
 *    banco abre o atendimento como em qualquer mensagem recebida.
 * 4. Roda os efeitos de entrada do canal (`aplicarEfeitosPosEntrada`): pedido de saída,
 *    "sem interesse" da prospecção, negócio e o despacho da assistente — o MESMO caminho
 *    de uma mensagem do WhatsApp.
 * 5. Atividade `email_received` no negócio.
 *
 * No turno que nasce dessa mensagem, a assistente responde por e-mail: o `send_message`
 * recusa e aponta o `send_email` (ver `turnoDeEmail`).
 */
import type pg from "pg";

import { aplicarEfeitosPosEntrada } from "@/lib/channels/pos-entrada";
import { emitAgentActivityForContact } from "@/lib/leads/agent-activity";
import type { createAdminClient } from "@/lib/supabase/admin";

import { emailDaHeloLigado } from "./config";
import { EVENTO_ENVIADO } from "./registro";
import { cortarComAviso, normalizarEmail } from "./regras";
import { rodadaDosAdiadosReal } from "./adiados";
import type { LlmEdgeConfig } from "@/lib/agent-engine/edge/llm/run-model-call";

type Q = Pick<pg.Pool, "query">;
type Admin = ReturnType<typeof createAdminClient>;

export const EVENTO_CHEGOU = "email_da_helo.chegou";

export interface EmailQueChegou {
  message_id: string;
  de: string;
  de_nome?: string | null;
  assunto: string;
  texto: string;
  recebido_em: string;
  em_resposta_a?: string | null;
}

/** Corpo da linha na conversa: o que a equipe vê e o que a assistente lê. */
export function corpoDaEntrada(e: EmailQueChegou): string {
  const quem = e.de_nome?.trim() ? `${e.de_nome.trim()} <${e.de}>` : e.de;
  return `[E-mail recebido de ${quem}]\nAssunto: ${e.assunto}\n\n${cortarComAviso(e.texto.trim(), 14000)}`;
}

/** Conversa de destino. `null` = ninguém do CRM (não devia chegar aqui). */
export async function conversaDoEmail(
  db: Q,
  orgId: string,
  de: string,
): Promise<{ conversationId: string; contactId: string; channelSessionId: string } | null> {
  const email = normalizarEmail(de);
  const sel = `select cv.id, cv.contact_id, cv.channel_session_id from conversations cv`;
  // 1. a conversa do último e-mail enviado a esse endereço
  const r1 = await db.query<{ id: string; contact_id: string; channel_session_id: string }>(
    `${sel} where cv.organization_id = $1 and cv.id = (
       select (payload->>'conversation_id')::uuid from event_log
        where organization_id = $1 and event_type = $2 and payload->>'para' = $3
          and coalesce(payload->>'ensaio','false') <> 'true'
        order by created_at desc limit 1)`,
    [orgId, EVENTO_ENVIADO, email],
  );
  // 2. a conversa (1:1, mais recente) do contato com esse e-mail
  const r2 = r1.rows[0]
    ? r1
    : await db.query<{ id: string; contact_id: string; channel_session_id: string }>(
        `${sel} join contacts ct on ct.id = cv.contact_id and ct.organization_id = cv.organization_id
          where cv.organization_id = $1 and ct.email_normalized = $2 and ct.is_merged_into is null
            and coalesce(cv.is_group, false) = false
          order by cv.last_message_at desc nulls last limit 1`,
        [orgId, email],
      );
  // 3. a conversa do contato principal de um negócio em que esse e-mail é pessoa relacionada
  const r3 = r2.rows[0]
    ? r2
    : await db.query<{ id: string; contact_id: string; channel_session_id: string }>(
        `${sel} join crm_leads l on l.contact_id = cv.contact_id and l.organization_id = cv.organization_id
           join crm_lead_links k on k.lead_id = l.id and k.organization_id = l.organization_id
                               and k.target_kind = 'contact' and k.link_kind = 'related'
           join contacts ct on ct.id = k.target_id and ct.organization_id = l.organization_id
          where cv.organization_id = $1 and ct.email_normalized = $2 and coalesce(cv.is_group, false) = false
          order by cv.last_message_at desc nulls last limit 1`,
        [orgId, email],
      );
  const c = r3.rows[0];
  return c ? { conversationId: c.id, contactId: c.contact_id, channelSessionId: c.channel_session_id } : null;
}

export type DesfechoDaEntrada = "gravado" | "repetido" | "sem_conversa" | "desligado";

export async function entregarEmail(
  db: Q,
  admin: Admin,
  orgId: string,
  e: EmailQueChegou,
  fonte: NodeJS.ProcessEnv = process.env,
): Promise<DesfechoDaEntrada> {
  if (!emailDaHeloLigado(orgId, fonte)) return "desligado";
  const destino = await conversaDoEmail(db, orgId, e.de);
  if (!destino) return "sem_conversa";

  const meta = {
    email_da_helo: {
      recebido: {
        de: normalizarEmail(e.de),
        de_nome: e.de_nome ?? null,
        assunto: e.assunto,
        message_id: e.message_id,
        em_resposta_a: e.em_resposta_a ?? null,
        recebido_em: e.recebido_em,
      },
    },
  };
  let messageId: string;
  try {
    const ins = await db.query<{ id: string }>(
      `insert into messages
         (organization_id, conversation_id, channel_session_id, contact_id, external_id, type, direction,
          status, body, sent_via, sent_at, metadata)
       values ($1, $2, $3, $4, $5, 'text', 'inbound', 'received', $6, 'external_device', $7, $8)
       returning id`,
      [
        orgId,
        destino.conversationId,
        destino.channelSessionId,
        destino.contactId,
        `email:${e.message_id}`.slice(0, 500),
        corpoDaEntrada(e),
        e.recebido_em,
        JSON.stringify(meta),
      ],
    );
    messageId = ins.rows[0]!.id;
  } catch (err) {
    if ((err as { code?: string }).code === "23505") return "repetido";
    throw err;
  }

  await emitAgentActivityForContact({
    pool: db,
    organizationId: orgId,
    contactId: destino.contactId,
    type: "email_received",
    reason: `E-mail de ${e.de}: ${e.assunto}`.slice(0, 500),
    sourceModule: "email_da_helo",
    sourceId: messageId,
    payload: { ...meta.email_da_helo.recebido, texto: cortarComAviso(e.texto, 14000) },
  });

  // O MESMO pós-entrada do canal. Nada aqui derruba a gravação (ele falha para dentro).
  await aplicarEfeitosPosEntrada(admin, {
    organizationId: orgId,
    contactId: destino.contactId,
    conversationId: destino.conversationId,
    messageId,
    channelSessionId: destino.channelSessionId,
    texto: e.texto,
    nomeDoContato: e.de_nome ?? null,
    origem: "email_da_helo",
  });
  return "gravado";
}

/**
 * Uma rodada: pega os e-mails que o leitor deixou e ainda não viraram mensagem.
 * "Ainda não" = sem mensagem com `external_id = 'email:<message_id>'` na organização.
 */
export async function rodadaDaEntrada(
  db: Q,
  admin: Admin,
  opts: { limite?: number; fonte?: NodeJS.ProcessEnv; log?: (msg: string, extra: Record<string, unknown>) => void } = {},
): Promise<{ gravados: number; outros: number }> {
  const fonte = opts.fonte ?? process.env;
  const orgs = (fonte.EMAIL_DA_HELO_ORGS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (orgs.length === 0) return { gravados: 0, outros: 0 };
  const { rows } = await db.query<{ id: string; organization_id: string; payload: EmailQueChegou }>(
    `select e.id, e.organization_id, e.payload from event_log e
      where e.event_type = $1 and e.organization_id = any($2::uuid[])
        and e.created_at > now() - interval '14 days'
        and not exists (select 1 from messages m where m.organization_id = e.organization_id
                         and m.external_id = 'email:' || (e.payload->>'message_id'))
        and coalesce(e.metadata->>'desfecho', '') = ''
      order by e.created_at asc limit $3`,
    [EVENTO_CHEGOU, orgs, opts.limite ?? 10],
  );
  let gravados = 0;
  let outros = 0;
  for (const r of rows) {
    let desfecho: DesfechoDaEntrada | "erro";
    try {
      desfecho = await entregarEmail(db, admin, r.organization_id, r.payload, fonte);
    } catch (err) {
      desfecho = "erro";
      opts.log?.("e-mail recebido não entrou na conversa", {
        event_id: r.id,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
      });
    }
    if (desfecho === "gravado") gravados += 1;
    else outros += 1;
    // Todo desfecho fica marcado (adiado1): o leitor da caixa conta no relatório do dono o que
    // NÃO entrou (sem conversa, erro) e o que ficou parado sem desfecho — nada some calado.
    await db.query(
      `update event_log set metadata = metadata || jsonb_build_object('desfecho', $2::text) where id = $1`,
      [r.id, desfecho],
    );
  }
  return { gravados, outros };
}

/** Laço do worker (padrão do dossiê ao fechar). Sem intervalo, fica desligado. */
export async function runEntradaDeEmailLoop(
  db: pg.Pool,
  admin: Admin,
  opts: {
    intervalMs: number;
    llmCfg: LlmEdgeConfig;
    log: { info: (m: string, e?: Record<string, unknown>) => void; warn: (m: string, e?: Record<string, unknown>) => void };
  },
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, opts.intervalMs);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    if (signal.aborted) return;
    try {
      const r = await rodadaDaEntrada(db, admin, { log: (m, e) => opts.log.warn(m, e) });
      if (r.gravados + r.outros > 0) opts.log.info("e-mail da assistente: rodada da entrada", { ...r });
    } catch (err) {
      opts.log.warn("e-mail da assistente: rodada da entrada falhou", {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
    // Fork elllo (adiado1): o e-mail que não saiu tenta de novo em horário útil.
    try {
      const a = await rodadaDosAdiadosReal(db, opts.llmCfg);
      if (a.enviados + a.descartados + a.falhos > 0) opts.log.info("e-mail da assistente: rodada dos adiados", { ...a });
    } catch (err) {
      opts.log.warn("e-mail da assistente: rodada dos adiados falhou", {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
  }
}

/** A mensagem que disparou o turno é um e-mail recebido? (O turno responde por e-mail.) */
export async function turnoDeEmail(
  db: Q,
  input: { tenantId: string; inboundMessageId: string | null | undefined },
): Promise<{ de: string; messageId: string | null } | null> {
  if (!input.inboundMessageId) return null;
  const { rows } = await db.query<{ de: string | null; mid: string | null }>(
    `select metadata->'email_da_helo'->'recebido'->>'de' as de,
            metadata->'email_da_helo'->'recebido'->>'message_id' as mid
       from messages where organization_id = $1 and id = $2 and direction = 'inbound'`,
    [input.tenantId, input.inboundMessageId],
  );
  const r = rows[0];
  return r?.de ? { de: r.de, messageId: r.mid } : null;
}

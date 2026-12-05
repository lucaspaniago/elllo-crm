/**
 * Fork elllo (email1): onde o e-mail da assistente deixa rastro no CRM.
 *
 * 1. LIVRO-CAIXA (`event_log`, tipo `email_da_helo.enviado`, já `done`): é dele que
 *    saem os limites (por destino, por dia). Fica fora de `crm_lead_activities` de
 *    propósito: a atividade só nasce quando o contato tem negócio aberto, e um
 *    limite que some quando o negócio não existe não é limite.
 * 2. CARTÃO DO NEGÓCIO (`crm_lead_activities`, tipo `email_sent`), pelo MESMO
 *    roteador do motor (`emitAgentActivityForContact`): sem negócio claro, não
 *    adivinha.
 * 3. CONVERSA: uma linha `type='system'` de saída, já `sent`, com o e-mail inteiro.
 *    Leva `metadata.historico_importado = 'true'` — a marca que o banco já usa para
 *    "linha que não é fala de agora": o gatilho não emite `message.sent` (webhook,
 *    métrica, pausa por atendimento manual), não notifica e não mexe na revisão.
 *    E nunca vai ao WhatsApp: o envio só pega `queued`.
 * 4. O DESTINATÁRIO vira contato (acha pelo e-mail normalizado ou cria), ligado ao
 *    negócio como pessoa relacionada.
 */
import type pg from "pg";

import { emitAgentActivityForContact } from "@/lib/leads/agent-activity";

type Q = Pick<pg.Pool, "query">;

export type MotivoDoEmail = "abordagem" | "resposta";

export const EVENTO_ENVIADO = "email_da_helo.enviado";

export interface Contagem {
  abordagensAoDestino: number;
  abordagensHoje: number;
  emailsHoje: number;
}

/** Conta no livro-caixa. "Hoje" começa às 00:00 do fuso dado. Ensaio não conta. */
export async function contarEnvios(
  db: Q,
  input: { organizationId: string; para: string; fuso: string },
): Promise<Contagem> {
  const { rows } = await db.query<{ destino: string; hoje_abord: string; hoje: string }>(
    `select
       count(*) filter (where payload->>'para' = $2 and payload->>'motivo' = 'abordagem') as destino,
       count(*) filter (where created_at >= hoje.inicio and payload->>'motivo' = 'abordagem') as hoje_abord,
       count(*) filter (where created_at >= hoje.inicio) as hoje
     from event_log,
          lateral (select (date_trunc('day', now() at time zone $3) at time zone $3) as inicio) hoje
     where organization_id = $1 and event_type = $4
       and coalesce(payload->>'ensaio', 'false') <> 'true'`,
    [input.organizationId, input.para, input.fuso, EVENTO_ENVIADO],
  );
  const r = rows[0];
  return {
    abordagensAoDestino: Number(r?.destino ?? 0),
    abordagensHoje: Number(r?.hoje_abord ?? 0),
    emailsHoje: Number(r?.hoje ?? 0),
  };
}

export interface DadosDoEnvio {
  organizationId: string;
  conversationId: string;
  /** Contato da conversa (quem fala no WhatsApp). */
  contactId: string;
  agentId: string | null;
  para: string;
  assunto: string;
  corpo: string;
  motivo: MotivoDoEmail;
  /** id do provedor; `null` no ensaio. */
  idDoProvedor: string | null;
  ensaio: boolean;
  /** Message-ID do e-mail respondido, quando é resposta. */
  emRespostaA?: string | null;
}

/** Acha o contato pelo e-mail (sem os mesclados/anonimizados) ou cria. Devolve o id. */
export async function acharOuCriarContatoPorEmail(
  db: Q,
  input: { organizationId: string; email: string; nome?: string | null; origemContatoId: string },
): Promise<string> {
  const achar = async () => {
    const { rows } = await db.query<{ id: string }>(
      `select id from contacts
        where organization_id = $1 and email_normalized = lower(trim($2))
          and is_merged_into is null and is_anonymized = false
        order by created_at asc limit 1`,
      [input.organizationId, input.email],
    );
    return rows[0]?.id ?? null;
  };
  const ja = await achar();
  if (ja) return ja;
  try {
    const { rows } = await db.query<{ id: string }>(
      `insert into contacts (organization_id, name, email, source, source_metadata)
       values ($1, $2, $3, 'api', $4)
       returning id`,
      [
        input.organizationId,
        input.nome?.trim() || null,
        input.email,
        JSON.stringify({ email_da_helo: { indicado_na_conversa_de: input.origemContatoId } }),
      ],
    );
    if (rows[0]?.id) return rows[0].id;
  } catch (err) {
    // Corrida com outra escrita do mesmo endereço: o índice único responde 23505.
    if ((err as { code?: string }).code !== "23505") throw err;
  }
  const depois = await achar();
  if (!depois) throw new Error("contato do e-mail não encontrado após criar");
  return depois;
}

/** Liga o contato ao negócio como pessoa relacionada (idempotente). */
export async function ligarAoNegocio(
  db: Q,
  input: { organizationId: string; leadId: string; contactId: string },
): Promise<void> {
  await db.query(
    `insert into crm_lead_links (organization_id, lead_id, target_kind, target_id, link_kind, metadata)
     select $1, $2, 'contact', $3, 'related', '{"origem":"email_da_helo"}'::jsonb
      where exists (select 1 from crm_leads where id = $2 and organization_id = $1)
     on conflict (lead_id, target_kind, target_id, link_kind) do nothing`,
    [input.organizationId, input.leadId, input.contactId],
  );
}

/** Texto da linha da conversa (o que a equipe e a própria assistente leem depois). */
export function textoDaLinhaNaConversa(d: Pick<DadosDoEnvio, "para" | "assunto" | "corpo" | "ensaio">): string {
  const cab = d.ensaio ? "[ENSAIO, não enviado] E-mail" : "E-mail enviado";
  return `${cab} para ${d.para}\nAssunto: ${d.assunto}\n\n${d.corpo}`;
}

/** Registra tudo (livro-caixa, conversa, contato, negócio). Devolve o negócio, se roteou. */
export async function registrarEnvio(db: Q, d: DadosDoEnvio): Promise<{ leadId: string | null; destinoContatoId: string }> {
  const meta = {
    para: d.para,
    assunto: d.assunto,
    motivo: d.motivo,
    id_do_provedor: d.idDoProvedor,
    ensaio: d.ensaio,
    em_resposta_a: d.emRespostaA ?? null,
  };

  await db.query(
    `insert into event_log (organization_id, event_type, entity_kind, entity_id, payload, metadata, status)
     values ($1, $2, 'contact', $3, $4, '{"fonte":"email_da_helo"}'::jsonb, 'done')`,
    [d.organizationId, EVENTO_ENVIADO, d.contactId, JSON.stringify({ ...meta, conversation_id: d.conversationId })],
  );

  await db.query(
    `insert into messages
       (organization_id, conversation_id, channel_session_id, contact_id, type, direction, status,
        body, sent_via, metadata)
     select c.organization_id, c.id, c.channel_session_id, c.contact_id, 'system', 'outbound', 'sent',
            $3, 'ai', $4
       from conversations c
      where c.organization_id = $1 and c.id = $2`,
    [
      d.organizationId,
      d.conversationId,
      textoDaLinhaNaConversa(d),
      JSON.stringify({ historico_importado: "true", email_da_helo: meta }),
    ],
  );

  const destinoContatoId =
    (await contatoComEsteEmail(db, d.organizationId, d.contactId, d.para)) ??
    (await acharOuCriarContatoPorEmail(db, {
      organizationId: d.organizationId,
      email: d.para,
      origemContatoId: d.contactId,
    }));

  const atividade = await emitAgentActivityForContact({
    pool: db,
    organizationId: d.organizationId,
    contactId: d.contactId,
    type: "email_sent",
    reason: d.ensaio ? `Ensaio de e-mail para ${d.para}` : `E-mail para ${d.para}: ${d.assunto}`,
    sourceModule: "email_da_helo",
    sourceId: null,
    agentId: d.agentId,
    payload: { ...meta, corpo: d.corpo, destino_contato_id: destinoContatoId },
  });

  const leadId = atividade.routed ? atividade.leadId : null;
  if (leadId !== null && destinoContatoId !== d.contactId) {
    await ligarAoNegocio(db, { organizationId: d.organizationId, leadId, contactId: destinoContatoId });
  }
  return { leadId, destinoContatoId };
}

/** O próprio contato da conversa já tem este e-mail? Então não cria outro. */
async function contatoComEsteEmail(db: Q, orgId: string, contactId: string, email: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `select id from contacts where organization_id = $1 and id = $2 and email_normalized = lower(trim($3))`,
    [orgId, contactId, email],
  );
  return rows[0]?.id ?? null;
}

/**
 * Endereços que a assistente PODE usar nesta conversa: os que o contato escreveu
 * (texto das mensagens recebidas, últimos 90 dias), o e-mail do cadastro dele e os das
 * pessoas já ligadas ao negócio dele.
 */
export async function enderecosConhecidos(
  db: Q,
  input: { organizationId: string; conversationId: string; contactId: string },
): Promise<{ textosRecebidos: string[]; cadastrados: string[] }> {
  // Só o TEXTO escrito: a transcrição de áudio (a descrição derivada da mídia) fica de fora de
  // propósito — endereço ditado e transcrito é o mais fácil de sair errado, e a coluna
  // tem leitores contados (`LEITORES_DA_DESCRICAO`, em leitura-adiada.ts).
  const recebidas = await db.query<{ body: string | null }>(
    `select body from messages
      where organization_id = $1 and conversation_id = $2 and direction = 'inbound'
        and sent_at >= now() - interval '90 days'
      order by sent_at desc limit 300`,
    [input.organizationId, input.conversationId],
  );
  const cad = await db.query<{ email_normalized: string | null }>(
    `select ct.email_normalized from contacts ct
      where ct.organization_id = $1 and ct.id = $2
     union
     select ct.email_normalized
       from crm_leads l
       join crm_lead_links k on k.lead_id = l.id and k.organization_id = l.organization_id
                           and k.target_kind = 'contact' and k.link_kind = 'related'
       join contacts ct on ct.id = k.target_id and ct.organization_id = l.organization_id
      where l.organization_id = $1 and l.contact_id = $2`,
    [input.organizationId, input.contactId],
  );
  return {
    textosRecebidos: recebidas.rows.map((r) => r.body ?? ""),
    cadastrados: cad.rows.map((r) => r.email_normalized).filter((e): e is string => !!e),
  };
}

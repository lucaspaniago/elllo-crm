/**
 * Fork elllo (indicado1): O CONTATO QUE O LEAD INDICOU.
 *
 * Quando a pessoa da conversa passa o telefone ou o e-mail de OUTRA pessoa ("fala com
 * o dono, o número é…"), a assistente registra com `registrar_contato_indicado`. Liga
 * por organização: `CONTATO_INDICADO_ORGS` (uuids, vírgula). Vazia = a ferramenta não
 * existe.
 *
 * ─── O que acontece ──────────────────────────────────────────────────────────
 *
 * - O dado tem de ter sido ESCRITO pelo contato nesta conversa (nada deduzido).
 * - TELEFONE: procura antes de criar, só leitura, na ordem da identidade do canal
 *   (`fn_upsert_wa_contact`, 9043): `contacts.phone_number` e `contact_phones`, nas
 *   grafias com e sem o nono dígito (`phoneLookupVariants`, a régua única), sem
 *   mesclados. Também confere a fila da prospecção (telefone único por organização).
 *   - Já existe: NÃO aborda (quem decide é gente) e registra o achado.
 *   - Não existe: entra como candidato da campanha de prospecção do MESMO canal, com o
 *     "contexto da equipe" dizendo quem indicou. A abordagem sai pelo worker da
 *     prospecção — janela, limite diário, intervalo, aquecimento e vigia valem. O
 *     contato, o negócio e a conversa nascem lá, na vez dele (`funnel_entry`).
 * - E-MAIL (sem telefone): acha ou cria o contato pelo e-mail, liga ao negócio, e a
 *   assistente manda a apresentação com `send_email` (que confere o endereço de novo).
 *
 * O LID não entra na busca de propósito: o número indicado nunca falou com o canal,
 * então não há LID a conhecer (e "sem LID" é "não sei", não "não existe").
 */
import { tool } from "ai";
import type pg from "pg";
import { z } from "zod";

import { phoneLookupVariants, canonicalPhoneBR } from "@/lib/channels/phone-variants";
import { emitAgentActivityForContact } from "@/lib/leads/agent-activity";

import { CHAVE_DA_INDICACAO } from "./indicacao-na-fila";
import { acharOuCriarContatoPorEmail, enderecosConhecidos, ligarAoNegocio } from "./registro";
import { emailsNoTexto, normalizarEmail } from "./regras";

type Q = Pick<pg.Pool, "query">;

export { contatoIndicadoLigado } from "./indicacao-na-fila";

/**
 * Telefone BR em E.164 a partir do que a pessoa escreveu. Sem código de país, 10 ou
 * 11 dígitos ganham o 55 (a mesma régua de `normalizeProspectPhone`). Celular sai na
 * forma canônica (com o nono dígito).
 */
export function telefoneDoTexto(raw: string): string | null {
  let d = raw.replace(/\D/g, "");
  if (!raw.trim().startsWith("+") && (d.length === 10 || d.length === 11)) d = `55${d}`;
  if (!/^55\d{10,11}$/.test(d)) return null;
  return canonicalPhoneBR(`+${d}`);
}

/** Telefones (E.164 canônico) que aparecem num texto livre. */
export function telefonesNoTexto(texto: string): string[] {
  const achados = texto.match(/(?:\+?55[\s.-]*)?\(?\d{2}\)?[\s.-]*9?[\s.-]*\d{4}[\s.-]*\d{4}/g) ?? [];
  const out = new Set<string>();
  for (const a of achados) {
    const t = telefoneDoTexto(a);
    if (t) out.add(t);
  }
  return [...out];
}

export interface PedidoDeIndicacao {
  organizationId: string;
  conversationId: string;
  /** Contato da conversa (quem indicou). */
  contactId: string;
  agentId: string | null;
  telefone?: string | null;
  email?: string | null;
  nome?: string | null;
  cargo?: string | null;
  empresa?: string | null;
  quemPassou: string;
  contexto?: string | null;
  agora?: Date;
}

export type DesfechoDaIndicacao =
  | { ok: true; caminho: "na_fila"; telefone: string; candidatoId: string; campanha: string }
  | { ok: true; caminho: "ja_existe"; telefone: string; contatoId: string | null; onde: "contato" | "prospeccao" }
  | { ok: true; caminho: "por_email"; email: string; contatoId: string }
  | { ok: false; codigo: string; mensagem: string };

/** Contato já existente com alguma grafia do número (só leitura, sem mesclados). */
export async function contatoPorTelefone(db: Q, orgId: string, telefone: string): Promise<string | null> {
  const variantes = phoneLookupVariants(telefone);
  if (variantes.length === 0) return null;
  const { rows } = await db.query<{ id: string }>(
    `select c.id from contacts c
      where c.organization_id = $1 and c.is_merged_into is null and c.phone_number = any($2::text[])
     union all
     select c.id from contact_phones p
       join contacts c on c.id = p.contact_id and c.organization_id = p.organization_id
      where p.organization_id = $1 and c.is_merged_into is null and p.phone_number = any($2::text[])
     limit 1`,
    [orgId, variantes],
  );
  return rows[0]?.id ?? null;
}

export async function registrarIndicacao(db: Q, p: PedidoDeIndicacao): Promise<DesfechoDaIndicacao> {
  const quem = p.quemPassou.trim().slice(0, 200);
  if (!quem) return { ok: false, codigo: "sem_quem_passou", mensagem: "diga quem passou o contato." };

  const conhecidos = await enderecosConhecidos(db, {
    organizationId: p.organizationId,
    conversationId: p.conversationId,
    contactId: p.contactId,
  });

  // ── TELEFONE ────────────────────────────────────────────────────────────────
  if (p.telefone) {
    const telefone = telefoneDoTexto(p.telefone);
    if (!telefone) {
      return { ok: false, codigo: "telefone_invalido", mensagem: "telefone inválido; confira com o contato (com DDD)." };
    }
    const escritos = new Set(conhecidos.textosRecebidos.flatMap(telefonesNoTexto).flatMap(phoneLookupVariants));
    if (!phoneLookupVariants(telefone).some((v) => escritos.has(v))) {
      return {
        ok: false,
        codigo: "telefone_desconhecido",
        mensagem: "esse número não foi escrito pelo contato nesta conversa. Use exatamente o número que ele passou.",
      };
    }

    const existente = await contatoPorTelefone(db, p.organizationId, telefone);
    if (existente) {
      await anotar(db, p, `Contato indicado por ${quem} já existe no CRM (${telefone}); não abordado automaticamente.`, {
        telefone,
        contato_existente: existente,
      });
      return { ok: true, caminho: "ja_existe", telefone, contatoId: existente, onde: "contato" };
    }
    const naFila = await db.query<{ id: string }>(
      `select id from prospecting_candidates where organization_id = $1 and phone = any($2::text[]) limit 1`,
      [p.organizationId, phoneLookupVariants(telefone)],
    );
    if (naFila.rows[0]) {
      return { ok: true, caminho: "ja_existe", telefone, contatoId: null, onde: "prospeccao" };
    }

    // A campanha de prospecção do MESMO canal desta conversa (a mais recente que não
    // foi arquivada). Sem campanha, ninguém cuida da janela e do limite: recusa.
    const camp = await db.query<{ id: string; status: string }>(
      `select pc.id, pc.status from prospecting_campaigns pc
         join conversations cv on cv.organization_id = pc.organization_id and cv.channel_session_id = pc.channel_session_id
        where pc.organization_id = $1 and cv.id = $2 and pc.status in ('running', 'paused', 'completed')
        order by pc.created_at desc limit 1`,
      [p.organizationId, p.conversationId],
    );
    const campanha = camp.rows[0];
    if (!campanha) {
      return {
        ok: false,
        codigo: "sem_campanha",
        mensagem: "não há campanha de prospecção neste número; agradeça e diga que a equipe vai entrar em contato.",
      };
    }

    const agora = (p.agora ?? new Date()).toISOString();
    const dia = agora.slice(8, 10) + "/" + agora.slice(5, 7);
    const nome = (p.nome?.trim() || p.empresa?.trim() || `Indicado por ${quem}`).slice(0, 200);
    const contexto = [
      `Indicação: ${quem} passou este contato pelo WhatsApp em ${dia}`,
      p.cargo?.trim() ? `como ${p.cargo.trim()}` : null,
      p.empresa?.trim() ? `da empresa ${p.empresa.trim()}` : null,
    ]
      .filter(Boolean)
      .join(", ")
      .concat(p.contexto?.trim() ? `. ${p.contexto.trim().slice(0, 600)}` : ".");
    const data = {
      key: `indicacao:${telefone}`,
      name: nome,
      phone: telefone,
      website: null,
      category: null,
      address: null,
      maps_url: null,
      rating: null,
      reviews: null,
      emails: p.email ? [normalizarEmail(p.email)] : [],
      socials: [],
      contexto_da_equipe: { em: agora, por: `agente:${p.agentId ?? "?"}`, contexto },
      [CHAVE_DA_INDICACAO]: {
        quem_passou: quem,
        cargo: p.cargo ?? null,
        empresa: p.empresa ?? null,
        conversa_de_origem: p.conversationId,
        contato_de_origem: p.contactId,
        em: agora,
      },
    };
    let candidatoId: string;
    try {
      const ins = await db.query<{ id: string }>(
        `insert into prospecting_candidates (organization_id, campaign_id, place_id, phone, data, status, selected)
         values ($1, $2, $3, $4, $5, 'queued', true)
         returning id`,
        [p.organizationId, campanha.id, `indicacao:${telefone}`, telefone, JSON.stringify(data)],
      );
      candidatoId = ins.rows[0]!.id;
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return { ok: true, caminho: "ja_existe", telefone, contatoId: null, onde: "prospeccao" };
      }
      throw err;
    }
    // Campanha que terminou a fila volta a andar com o indicado. Pausada (por gente
    // ou pelo vigia) continua pausada: a regra de quem pausou vale para o indicado.
    if (campanha.status === "completed") {
      await db.query(
        `update prospecting_campaigns set status = 'running', next_send_at = now(), updated_at = now()
          where organization_id = $1 and id = $2 and status = 'completed'`,
        [p.organizationId, campanha.id],
      );
    }
    await anotar(db, p, `Contato indicado por ${quem}: ${nome} (${telefone}), na fila da prospecção.`, {
      telefone,
      candidato: candidatoId,
      campanha: campanha.id,
    });
    return { ok: true, caminho: "na_fila", telefone, candidatoId, campanha: campanha.id };
  }

  // ── E-MAIL ──────────────────────────────────────────────────────────────────
  if (p.email) {
    const email = normalizarEmail(p.email);
    const vistos = new Set([...conhecidos.cadastrados, ...conhecidos.textosRecebidos.flatMap(emailsNoTexto)]);
    if (!vistos.has(email)) {
      return {
        ok: false,
        codigo: "endereco_desconhecido",
        mensagem: "esse e-mail não foi escrito pelo contato nesta conversa. Use exatamente o que ele passou.",
      };
    }
    const contatoId = await acharOuCriarContatoPorEmail(db, {
      organizationId: p.organizationId,
      email,
      nome: p.nome ?? null,
      origemContatoId: p.contactId,
    });
    const leadId = await anotar(db, p, `Contato indicado por ${quem}: ${p.nome ?? email} (${email}).`, {
      email,
      contato: contatoId,
    });
    if (leadId && contatoId !== p.contactId) {
      await ligarAoNegocio(db, { organizationId: p.organizationId, leadId, contactId: contatoId });
    }
    return { ok: true, caminho: "por_email", email, contatoId };
  }

  return { ok: false, codigo: "sem_dado", mensagem: "informe o telefone ou o e-mail que o contato passou." };
}

/** Atividade no negócio de quem indicou (pelo roteador do motor). Devolve o negócio. */
async function anotar(db: Q, p: PedidoDeIndicacao, razao: string, payload: Record<string, unknown>): Promise<string | null> {
  const r = await emitAgentActivityForContact({
    pool: db,
    organizationId: p.organizationId,
    contactId: p.contactId,
    type: "note",
    reason: razao.slice(0, 500),
    sourceModule: "contato_indicado",
    sourceId: null,
    agentId: p.agentId,
    payload: { contato_indicado: payload },
  });
  return r.routed ? r.leadId : null;
}

// ── A ferramenta ──────────────────────────────────────────────────────────────

export const DESCRICAO_DO_INDICADO =
  "Registra uma pessoa que o contato INDICOU (o dono, a direção, o coordenador), com o telefone e/ou o e-mail que ele escreveu " +
  "nesta conversa. Com telefone, a pessoa entra na fila da prospecção e recebe a primeira mensagem dizendo quem passou o contato, " +
  "no horário e no ritmo da campanha — você NÃO escreve para o número novo. Com só o e-mail, use em seguida o send_email para esse " +
  "endereço. Agradeça a quem indicou e diga que vai procurar essa pessoa. Nunca invente número ou e-mail.";

export const inputDoIndicado = z.object({
  telefone: z.string().max(40).optional().describe("o número exatamente como o contato escreveu, com DDD"),
  email: z.string().max(200).optional().describe("o e-mail exatamente como o contato escreveu"),
  nome: z.string().max(120).optional().describe("nome da pessoa indicada, se ele disse"),
  cargo: z.string().max(80).optional().describe("cargo ou papel (dono, direção, coordenadora)"),
  empresa: z.string().max(120).optional().describe("nome da empresa"),
  quem_passou: z
    .string()
    .min(2)
    .max(200)
    .describe("quem passou o contato, como será dito na abordagem (ex.: 'a Rafaela, da recepção da Integrare')"),
  contexto: z.string().max(600).optional().describe("curto: o que combinaram ou por que indicaram"),
});

export function montarFerramentaDeIndicado(ctx: {
  pool: pg.Pool;
  tenantId: string;
  agentId: string;
  conversationId: string;
  contactId: string;
  previa: boolean;
  avisar?: (msg: string, extra: Record<string, unknown>) => void;
}) {
  return tool({
    description: DESCRICAO_DO_INDICADO,
    inputSchema: inputDoIndicado,
    execute: async (raw) => {
      const parsed = inputDoIndicado.safeParse(raw);
      if (!parsed.success || (!parsed.data.telefone && !parsed.data.email)) {
        return { ok: false, error: { code: "invalid_payload", message: "informe telefone ou e-mail, e quem_passou." } };
      }
      if (ctx.previa) {
        return { ok: true, message: "prévia: o contato indicado seria registrado (nada foi gravado)." };
      }
      try {
        const d = await registrarIndicacao(ctx.pool, {
          organizationId: ctx.tenantId,
          conversationId: ctx.conversationId,
          contactId: ctx.contactId,
          agentId: ctx.agentId,
          telefone: parsed.data.telefone ?? null,
          email: parsed.data.email ?? null,
          nome: parsed.data.nome ?? null,
          cargo: parsed.data.cargo ?? null,
          empresa: parsed.data.empresa ?? null,
          quemPassou: parsed.data.quem_passou,
          contexto: parsed.data.contexto ?? null,
        });
        if (!d.ok) return { ok: false, error: { code: d.codigo, message: d.mensagem } };
        const message =
          d.caminho === "na_fila"
            ? "registrado: a pessoa indicada recebe a primeira mensagem pela campanha, no horário dela. Agradeça e siga."
            : d.caminho === "ja_existe"
              ? "essa pessoa já está no CRM ou na fila; não aborde de novo. Agradeça e diga que a equipe vai procurá-la."
              : `registrado. Agora mande a apresentação com send_email para ${d.email}.`;
        return { ok: true, caminho: d.caminho, message };
      } catch (err) {
        ctx.avisar?.("registrar_contato_indicado falhou", {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
        });
        return { ok: false, error: { code: "internal_error", message: "não consegui registrar agora; agradeça e siga a conversa." } };
      }
    },
  });
}

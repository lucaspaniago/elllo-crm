/**
 * Fork elllo (adiado1): o e-mail que NÃO saiu não pode sumir em silêncio.
 *
 * Antes desta peça, quando o limite do dia (ou uma falha do provedor, da redação, das
 * regras ou da configuração) recusava o envio, a assistente dizia "mando no próximo dia
 * útil" e nada guardava o pedido. Agora:
 *
 * - a recusa por um desses motivos grava um ADIADO (`event_log`, `email_da_helo.adiado`,
 *   `metadata.estado = 'aberto'`), um por conversa + destino + motivo;
 * - uma rodada no worker (o mesmo laço da entrada) tenta de novo, só em horário útil
 *   (seg-sex, 9h-17h no fuso da configuração) e com o mesmo pedido; a redação é refeita;
 * - saiu: `estado = 'enviado'`. Recusa que não adianta repetir (já abordado, endereço
 *   desconhecido): `estado = 'descartado'` com o motivo. 5 tentativas: `estado = 'falhou'`.
 * - o relatório das 05:00 do dono lista abertos, descartados e falhos (o leitor da caixa
 *   lê estes estados).
 *
 * Em modo ensaio (EMAIL_DA_HELO_ENSAIO=1) a rodada não roda: um envio de ensaio "fecharia"
 * o adiado sem ter mandado nada.
 */
import type pg from "pg";

import type { LlmEdgeConfig } from "@/lib/agent-engine/edge/llm/run-model-call";

import { carregarConfigDoEmail, emailDaHeloLigado, emModoEnsaio } from "./config";
import type { CodigoDeRecusa, PedidoDeEmail } from "./executar";
import { horaEDataNoFuso } from "./regras";

type Q = Pick<pg.Pool, "query">;

export const EVENTO_ADIADO = "email_da_helo.adiado";
export const TENTATIVAS_DO_ADIADO = 5;

/** Recusas em que o e-mail DEVE sair depois (o problema é de hora, de cota ou passageiro). */
export const CODIGOS_QUE_ADIAM: ReadonlySet<CodigoDeRecusa> = new Set<CodigoDeRecusa>([
  "limite_do_dia",
  "entrega_falhou",
  "redacao_falhou",
  "texto_recusado",
  "email_indisponivel",
]);

export interface DadosDoAdiado {
  tenantId: string;
  agentId: string;
  conversationId: string;
  contactId: string;
  para: string;
  motivo: PedidoDeEmail["motivo"];
  instrucao: string | null;
  emRespostaA: string | null;
}

/** Guarda o pedido que não saiu. Idempotente por conversa + destino + motivo enquanto aberto. */
export async function registrarAdiado(db: Q, d: DadosDoAdiado, codigo: CodigoDeRecusa): Promise<"novo" | "ja_aberto"> {
  const ja = await db.query<{ id: string }>(
    `select id from event_log
      where organization_id = $1 and event_type = $2 and metadata->>'estado' = 'aberto'
        and payload->>'conversation_id' = $3 and payload->>'para' = $4 and payload->>'motivo' = $5
      limit 1`,
    [d.tenantId, EVENTO_ADIADO, d.conversationId, d.para, d.motivo],
  );
  if (ja.rows[0]) return "ja_aberto";
  await db.query(
    `insert into event_log (organization_id, event_type, entity_kind, entity_id, payload, metadata, status)
     values ($1, $2, 'contact', $3, $4, $5, 'done')`,
    [
      d.tenantId,
      EVENTO_ADIADO,
      d.contactId,
      JSON.stringify({
        conversation_id: d.conversationId,
        contact_id: d.contactId,
        agent_id: d.agentId,
        para: d.para,
        motivo: d.motivo,
        instrucao: d.instrucao,
        em_resposta_a: d.emRespostaA,
      }),
      JSON.stringify({ estado: "aberto", tentativas: 0, primeiro_codigo: codigo, ultimo_codigo: codigo }),
    ],
  );
  return "novo";
}

/** Seg-sex, 9h-17h no fuso dado. */
export function emHorarioUtil(agora: Date, fuso: string): boolean {
  const { hora } = horaEDataNoFuso(agora, fuso);
  let dia: string;
  try {
    dia = new Intl.DateTimeFormat("en-US", { timeZone: fuso, weekday: "short" }).format(agora);
  } catch {
    dia = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", weekday: "short" }).format(agora);
  }
  return !["Sat", "Sun"].includes(dia) && hora >= 9 && hora < 17;
}

type Executar = (p: PedidoDeEmail) => Promise<{ ok: true } | { ok: false; codigo: CodigoDeRecusa; mensagem: string }>;

/**
 * Uma rodada dos adiados. `executar` é o `executarEmail` já com as dependências (o teste
 * troca por um dublê). Devolve quantos saíram e quantos mudaram de estado.
 */
export async function rodadaDosAdiados(
  db: Q,
  executar: Executar,
  opts: { fonte?: NodeJS.ProcessEnv; agora?: Date; limite?: number } = {},
): Promise<{ enviados: number; descartados: number; falhos: number; esperando: number }> {
  const fonte = opts.fonte ?? process.env;
  const r = { enviados: 0, descartados: 0, falhos: 0, esperando: 0 };
  if (emModoEnsaio(fonte)) return r;
  const orgs = (fonte.EMAIL_DA_HELO_ORGS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (orgs.length === 0) return r;
  const carga = await carregarConfigDoEmail(fonte);
  const fuso = carga.ok ? carga.config.fuso : "America/Sao_Paulo";
  if (!emHorarioUtil(opts.agora ?? new Date(), fuso)) return r;

  const { rows } = await db.query<{
    id: string;
    organization_id: string;
    payload: Record<string, string | null>;
    metadata: { tentativas?: number };
  }>(
    `select id, organization_id, payload, metadata from event_log
      where event_type = $1 and organization_id = any($2::uuid[]) and metadata->>'estado' = 'aberto'
        -- uma tentativa a cada 30 min no máximo (a rodada roda a cada minuto)
        and coalesce((metadata->>'tentado_em')::timestamptz, created_at) < now() - interval '30 minutes'
      order by created_at asc limit $3`,
    [EVENTO_ADIADO, orgs, opts.limite ?? 5],
  );
  for (const a of rows) {
    if (!emailDaHeloLigado(a.organization_id, fonte)) continue;
    const p = a.payload;
    const desfecho = await executar({
      tenantId: a.organization_id,
      agentId: String(p.agent_id ?? ""),
      conversationId: String(p.conversation_id ?? ""),
      contactId: String(p.contact_id ?? ""),
      leadId: null,
      para: String(p.para ?? ""),
      motivo: p.motivo === "resposta" ? "resposta" : "abordagem",
      instrucao: p.instrucao ?? null,
      emRespostaA: p.em_resposta_a ?? null,
      deAdiado: true,
    });
    const tentativas = Number(a.metadata?.tentativas ?? 0) + 1;
    let estado: "enviado" | "aberto" | "descartado" | "falhou";
    if (desfecho.ok) {
      estado = "enviado";
      r.enviados += 1;
    } else if (!CODIGOS_QUE_ADIAM.has(desfecho.codigo)) {
      estado = "descartado";
      r.descartados += 1;
    } else if (tentativas >= TENTATIVAS_DO_ADIADO) {
      estado = "falhou";
      r.falhos += 1;
    } else {
      estado = "aberto";
      r.esperando += 1;
    }
    await db.query(
      `update event_log set metadata = metadata || $2::jsonb, updated_at = now() where id = $1`,
      [
        a.id,
        JSON.stringify({
          estado,
          tentativas,
          tentado_em: (opts.agora ?? new Date()).toISOString(),
          ...(desfecho.ok ? { resolvido_em: new Date().toISOString() } : { ultimo_codigo: desfecho.codigo }),
        }),
      ],
    );
    // Limite do dia: as outras também bateriam nele. Ficam para a próxima rodada útil.
    if (!desfecho.ok && desfecho.codigo === "limite_do_dia") break;
  }
  return r;
}

/** Atalho para o laço do worker: a rodada com o `executarEmail` real. */
export async function rodadaDosAdiadosReal(
  pool: pg.Pool,
  llmCfg: LlmEdgeConfig,
  fonte: NodeJS.ProcessEnv = process.env,
): Promise<Awaited<ReturnType<typeof rodadaDosAdiados>>> {
  const { executarEmail } = await import("./executar");
  return rodadaDosAdiados(pool, (p) => executarEmail({ pool, llmCfg, fonte }, p), { fonte });
}

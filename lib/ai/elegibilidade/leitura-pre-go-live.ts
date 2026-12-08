/**
 * LEITURA NO PRÉ-GO-LIVE (fork elllo, saidalib1, 08/12/2026 — pedido do dono para a loja
 * que liga o WhatsApp PESSOAL da dona ao CRM).
 *
 * Com o canal em pré-go-live (`ai_gate = 'allowlist'` + `ai_gate_mode = 'pre_go_live'`),
 * só o contato da lista de testadores do canal pode ser LIDO pela IA. O turno do agente já
 * obedecia (`decidirElegibilidade`); a derivação de mídia (transcrição de áudio, descrição de
 * foto, quadros de vídeo, inclusive a reabertura do cron de leitura adiada) e o Jev de
 * propaganda na entrada não olhavam a lista e mandariam a vida privada de qualquer número a
 * um provedor. Esta é a régua única que os dois passam a consultar.
 *
 * - Canal fora do pré-go-live (aberto ou allowlist por origem): `permite: true`, nada muda.
 * - Pré-go-live: permite só o contato da lista (telefone, com o nono dígito, ou identidade
 *   social), pela MESMA regra do turno (`contatoPodeTestar`).
 * - Falha de leitura: `erro` preenchido e `permite: false` — quem chama FECHA o gasto.
 * - Conversa não encontrada nesta organização: `permite: true`, como a régua do contato
 *   pessoal (`lerPessoalDaConversa`); não há canal a obedecer.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { AI_GATE_PRE_GO_LIVE, contatoPodeTestar } from "./pre-go-live";
import { lerModoDoGate } from "./gate";

export interface LeituraDoPreGoLive {
  permite: boolean;
  erro: string | null;
}

interface Linha {
  contacts: { phone_number: string | null; social_identity: string | null } | null;
  channel_sessions: { metadata: Record<string, unknown> | null } | null;
}

/** A decisão pura, sobre o que veio do banco. */
export function decidirLeituraDoPreGoLive(linha: Linha | null): boolean {
  const metadata = linha?.channel_sessions?.metadata ?? null;
  const preGoLive =
    lerModoDoGate(metadata?.["ai_gate"]) === "allowlist" && metadata?.["ai_gate_mode"] === AI_GATE_PRE_GO_LIVE;
  if (!preGoLive) return true;
  return contatoPodeTestar(
    { telefone: linha?.contacts?.phone_number ?? null, identidadeSocial: linha?.contacts?.social_identity ?? null },
    metadata,
  );
}

export async function lerLeituraDoPreGoLive(
  admin: Pick<SupabaseClient, "from">,
  onde: { organizationId: string; conversationId: string | null | undefined },
): Promise<LeituraDoPreGoLive> {
  if (!onde.conversationId) return { permite: true, erro: null };
  try {
    const { data, error } = await admin
      .from("conversations")
      .select("contacts:contact_id(phone_number, social_identity), channel_sessions:channel_session_id(metadata)")
      .eq("organization_id", onde.organizationId)
      .eq("id", onde.conversationId)
      .maybeSingle();
    if (error) return { permite: false, erro: error.message };
    if (data == null) return { permite: true, erro: null };
    return { permite: decidirLeituraDoPreGoLive(data as unknown as Linha), erro: null };
  } catch (err) {
    return { permite: false, erro: err instanceof Error ? err.message : String(err) };
  }
}

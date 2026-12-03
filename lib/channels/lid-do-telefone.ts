/**
 * O LID por trás de um telefone, pelo canal da organização (fork elllo, foto2).
 *
 * Mora aqui porque o nome do provider só existe dentro de `lib/channels/` (doutrina
 * restricao-de-canal). Quem procura contato (`lib/contacts/encontrar-contato.ts`) recebe só a
 * função. Sem canal ligado, sem store ou com falha, a resposta é `null` = "não sei".
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { getWahaClient } from "@/lib/waha/client";

export function lidDoTelefoneNoCanal(admin: SupabaseClient, org: string) {
  return async (telefone: string): Promise<string | null> => {
    const cliente = getWahaClient();
    if (!cliente) return null;
    const { data } = await admin
      .from("channel_sessions")
      .select("waha_session_name")
      .eq("organization_id", org)
      .eq("provider", "waha")
      .is("archived_at", null)
      .eq("status", "WORKING")
      .limit(1);
    const sessao = (data as Array<{ waha_session_name: string | null }> | null)?.[0]?.waha_session_name;
    return sessao ? cliente.resolveLidForPhone(sessao, telefone) : null;
  };
}

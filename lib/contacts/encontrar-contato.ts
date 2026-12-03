/**
 * ENCONTRAR O CONTATO QUE JÁ EXISTE, SEM MEXER NELE (fork elllo, foto2, 03/12/2026).
 *
 * Pedido do dono: "pense para que a gente não fique poluindo, não fique duplicando". O
 * `POST /api/v1/contacts` por token é "encontra ou cria": antes de criar, procura na
 * organização do token, na MESMA ordem da regra de identidade do banco
 * (`fn_upsert_wa_contact`, migration 9043), mas só lendo — aquela função promove telefone e
 * grava `display_name` no que acha, e aqui ninguém pediu isso:
 *
 *   1. o LID do telefone (quando o canal souber) em `contacts.wa_lid`, depois em `contact_phones.wa_lid`;
 *   2. o telefone, com e sem o nono dígito (`phoneLookupVariants`), em `contacts.phone_number`;
 *   3. as mesmas variantes nos telefones extras (`contact_phones.phone_number`);
 *   4. o e-mail, em `contacts.email_normalized` (lower(trim(email)), coluna gerada).
 *
 * Só ficha viva (`is_merged_into is null`). A corrida entre esta busca e o insert cai nas
 * travas únicas do banco (telefone, wa_identity, e-mail) e a rota trata o 409 como "já existia".
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { phoneLookupVariants } from "@/lib/channels/phone-variants";

export type AchadoPor = "lid" | "telefone" | "telefone_extra" | "email";

export interface Achado {
  id: string;
  achado_por: AchadoPor;
}

/** O LID por trás de um telefone (só os dígitos), quando o canal souber; `null` = não sei. */
export type LidDoTelefone = (telefoneE164: string) => Promise<string | null>;

async function vivo(admin: SupabaseClient, org: string, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const { data } = await admin
    .from("contacts")
    .select("id")
    .eq("organization_id", org)
    .eq("id", id)
    .is("is_merged_into", null)
    .maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
}

export async function encontrarContatoExistente(
  admin: SupabaseClient,
  org: string,
  entrada: { phone_number?: string | null; email?: string | null },
  lidDoTelefone?: LidDoTelefone,
): Promise<Achado | null> {
  const variantes = entrada.phone_number ? phoneLookupVariants(entrada.phone_number) : [];

  if (variantes.length > 0 && lidDoTelefone) {
    const lid = await lidDoTelefone(variantes[variantes.length > 1 ? 1 : 0]!).catch(() => null);
    if (lid) {
      const { data: c } = await admin
        .from("contacts")
        .select("id")
        .eq("organization_id", org)
        .eq("wa_lid", lid)
        .is("is_merged_into", null)
        .limit(1);
      const direto = (c as Array<{ id: string }> | null)?.[0]?.id;
      if (direto) return { id: direto, achado_por: "lid" };
      const { data: t } = await admin
        .from("contact_phones")
        .select("contact_id")
        .eq("organization_id", org)
        .eq("wa_lid", lid)
        .limit(1);
      const doExtra = await vivo(admin, org, (t as Array<{ contact_id: string }> | null)?.[0]?.contact_id);
      if (doExtra) return { id: doExtra, achado_por: "lid" };
    }
  }

  if (variantes.length > 0) {
    const { data: c } = await admin
      .from("contacts")
      .select("id, phone_number")
      .eq("organization_id", org)
      .in("phone_number", variantes)
      .is("is_merged_into", null)
      .limit(2);
    const linhas = (c as Array<{ id: string; phone_number: string }> | null) ?? [];
    // A grafia exata primeiro, como na função do banco.
    const exato = linhas.find((l) => l.phone_number === variantes[0]) ?? linhas[0];
    if (exato) return { id: exato.id, achado_por: "telefone" };
    const { data: t } = await admin
      .from("contact_phones")
      .select("contact_id")
      .eq("organization_id", org)
      .in("phone_number", variantes)
      .limit(5);
    for (const l of (t as Array<{ contact_id: string }> | null) ?? []) {
      const id = await vivo(admin, org, l.contact_id);
      if (id) return { id, achado_por: "telefone_extra" };
    }
  }

  const email = entrada.email?.trim().toLowerCase();
  if (email) {
    const { data } = await admin
      .from("contacts")
      .select("id")
      .eq("organization_id", org)
      .eq("email_normalized", email)
      .is("is_merged_into", null)
      .limit(1);
    const id = (data as Array<{ id: string }> | null)?.[0]?.id;
    if (id) return { id, achado_por: "email" };
  }
  return null;
}

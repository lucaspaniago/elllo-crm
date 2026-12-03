import { requireSupportWrite } from "@/lib/impersonate/support";
/**
 * GET  /api/v1/contacts — list (handler em ./_handler.ts)
 * POST /api/v1/contacts — create (handler em ./_handler.ts)
 *
 * Thin wrapper: auth + Zod + ok/fail. Lógica em listContactsHandler/createContactHandler.
 */
import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { ApiError } from "@/lib/api/types";
import { ok, fail } from "@/lib/api/wrappers";
import type { Actor } from "@/lib/api/handlers/types";
import { MENSAGEM_DA_RECUSA_DO_MODULO, MODULO_NAO_ENTRA_AQUI } from "@/lib/auth/modulo-autorizado";
import { requireRole } from "@/lib/auth/require-role";
import { extractBearer, validateBearerToken, ensureRole, ensureScope, McpAuthError } from "@/lib/mcp/auth";
import { traduzir } from "@/lib/i18n/dicionario";
import type { Idioma } from "@/lib/i18n/idiomas";
import {
  contactCreateSchemaDoPais,
  contactListQuerySchema,
  validateRequest,
  type ContactCreate,
} from "@/lib/schemas";
import { perfilDaOrganizacao } from "@/lib/legal/perfil-do-pais";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

import { listContactsHandler, createContactHandler } from "./_handler";
import { z } from "zod";
import { resolveAuthDual, tetoDeEscritaDoToken } from "@/lib/api/auth-dual";
import { encontrarContatoExistente, type Achado } from "@/lib/contacts/encontrar-contato";
import { getWahaClient } from "@/lib/waha/client";

export const dynamic = "force-dynamic";

/**
 * Resolução de identidade para GET /api/v1/contacts — dois modos, uma fonte
 * de verdade cada:
 *
 *  a) Sessão de navegador (cookie) → `requireRole("viewer", …)`, o MESMO gate
 *     usado no resto de `/api/v1/*` (rank efetivo do banco + MFA de sessão).
 *  b) `Authorization: Bearer dsk_…` → `validateBearerToken()` (`lib/mcp/auth.ts`),
 *     o autenticador de `api_tokens` que o MCP server já usa. `organization_id`
 *     vem da LINHA DO TOKEN no banco — nunca de query/body do cliente — então
 *     não existe caminho para um Bearer de uma org ler contatos de outra.
 *
 * Erro de token (ausente/inválido/revogado/expirado) fecha em 401; token válido
 * sem o scope `mcp:read` (ou role abaixo de `viewer`) fecha em 403. Nenhum dos
 * dois ramos loga o header ou o plaintext do token.
 *
 * ⚠️ NÃO BASTA implementar isto aqui: o `proxy.ts` global roda ANTES de
 * qualquer route handler e só reconhece cookie de sessão — sem uma entrada em
 * `lib/auth/public-paths.ts` para `/api/v1/contacts`, todo Bearer recebe 401
 * do proxy antes de chegar neste arquivo. Ver o comentário lá.
 */
type ContactsAuth =
  | { ok: true; organizationId: string; actor: Actor; supabase: SupabaseClient; idioma?: Idioma }
  | { ok: false; response: Response };

async function resolveContactsAuth(req: NextRequest, requestId: string): Promise<ContactsAuth> {
  const authHeader = req.headers.get("authorization");

  if (extractBearer(authHeader)) {
    let auth;
    try {
      auth = await validateBearerToken(authHeader);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return {
          ok: false,
          response: fail(
            err.codigo ?? (err.httpStatus === 401 ? "unauthenticated" : "forbidden"),
            err.message,
            err.httpStatus,
            { requestId },
          ),
        };
      }
      throw err;
    }

    // Token de MÓDULO não entra por aqui (spec 33, F3): esta rota lê pelos escopos do token e não
    // passa pela área consentida. O módulo alcança contatos por `resolveAuthDual`, que confere a área.
    if (auth.actor.type === "module") {
      return {
        ok: false,
        response: fail(MODULO_NAO_ENTRA_AQUI, MENSAGEM_DA_RECUSA_DO_MODULO[MODULO_NAO_ENTRA_AQUI], 403, {
          requestId,
        }),
      };
    }

    try {
      ensureScope(auth.scopes, "mcp:read");
      ensureRole(auth.role, "viewer");
    } catch (err) {
      if (err instanceof McpAuthError) {
        return {
          ok: false,
          response: fail("forbidden_role", err.message, err.httpStatus, { requestId }),
        };
      }
      throw err;
    }

    // organization_id vem do TOKEN (fonte confiável), nunca do cliente.
    return {
      ok: true,
      organizationId: auth.organizationId,
      actor: auth.actor,
      supabase: createAdminClient(),
    };
  }

  const authz = await requireRole("viewer", { requestId, resource: "contacts" });
  if (!authz.ok) return { ok: false, response: authz.response };
  return {
    ok: true,
    organizationId: authz.org.orgId,
    actor: { type: "user", id: authz.user.id },
    supabase: await createClient(),
    idioma: authz.user.idioma,
  };
}

export async function GET(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();

  const auth = await resolveContactsAuth(req, requestId);
  if (!auth.ok) return auth.response;
  const { organizationId, actor, supabase, idioma } = auth;
  const t = (texto: string) => traduzir(texto, idioma ?? "pt-BR");

  const url = new URL(req.url);
  const qsParsed = contactListQuerySchema.safeParse({
    search: url.searchParams.get("search") ?? undefined,
    // `getAll` (#1274): a repetição na URL soe viva pelo `getAll`. Um `get` leria
    // so a primeira e a tela mostraria uma escolha que a lista ignora.
    tag: url.searchParams.getAll("tag"),
    modo: url.searchParams.get("modo") ?? undefined,
    source: url.searchParams.get("source") ?? undefined,
    pessoais: url.searchParams.get("pessoais") ?? undefined,
    blocked: url.searchParams.get("blocked") ?? undefined,
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    order_by: url.searchParams.get("order_by") ?? undefined,
    order_dir: url.searchParams.get("order_dir") ?? undefined,
  });
  if (!qsParsed.success) {
    return fail("validation_failed", t("Query inválida."), 422, {
      details: qsParsed.error.flatten().fieldErrors as Record<string, unknown>,
      requestId,
    });
  }

  try {
    const { contacts, cursor, has_more } = await listContactsHandler(
      supabase,
      {
        organization_id: organizationId,
        actor,
        requestId,
        idioma,
      },
      qsParsed.data,
    );
    return ok(contacts, { requestId, meta: { cursor, has_more } });
  } catch (err) {
    if (err instanceof ApiError) {
      return fail(err.code, err.message, err.status, { requestId });
    }
    throw err;
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;

  const requestId = randomUUID();
  if (extractBearer(req.headers.get("authorization"))) return criarPorToken(req, requestId);
  const supabase = await createClient();
  // spec 13 §4: escrita é agent+ (viewer é read-only).
  const authz = await requireRole("agent", { requestId, resource: "contacts" });
  if (!authz.ok) return authz.response;
  const user = authz.user;
  const activeOrg = authz.org;

  // O documento do titular é validado pela régua do PAÍS da organização (issue
  // #1033): quem decide é a coluna `organizations.country`, nunca o corpo da
  // requisição — mesma doutrina da moeda em `lib/catalogo/moeda-da-org.ts`.
  const perfil = await perfilDaOrganizacao(supabase, activeOrg.orgId);

  let input;
  try {
    input = await validateRequest(contactCreateSchemaDoPais(perfil), req);
  } catch (err) {
    if (err instanceof ApiError) {
      return fail(err.code, err.message, err.status, {
        details: err.details as Record<string, unknown> | undefined,
        requestId,
      });
    }
    throw err;
  }

  try {
    const result = await createContactHandler(
      supabase,
      {
        organization_id: activeOrg.orgId,
        // O PAPEL vai junto porque a criação no "Só os seus" decide por ele:
        // só Atendente ganha a conversa do contato novo (#3479). É a mesma
        // forma que as rotas de conversa já usam no `actor`.
        actor: { type: "user", id: user.id, role: activeOrg.role },
        requestId,
        idioma: user.idioma,
      },
      input as ContactCreate,
    );
    return ok(result, { status: 201, requestId });
  } catch (err) {
    if (err instanceof ApiError) {
      return fail(err.code, err.message, err.status, {
        details: err.details as Record<string, unknown> | undefined,
        requestId,
      });
    }
    throw err;
  }
}

/**
 * POST por TOKEN (fork elllo, foto2): "encontra ou cria". Token `dsk_` com `mcp:write` e papel
 * `manager`; a organização sai da linha do token. Antes de criar, procura o contato que já
 * existe (`lib/contacts/encontrar-contato.ts`: LID, telefone com e sem o 9, telefones extras,
 * e-mail) e devolve o existente com 200 e `ja_existia: true`, sem mexer nele. Senão cria (201).
 * `is_personal: true` faz o contato nascer pessoal, fora da operação e sem conversa aberta.
 * A sessão de navegador segue o caminho de sempre, com o 409 `contact_exists`.
 */
async function criarPorToken(req: NextRequest, requestId: string): Promise<Response> {
  const authz = await resolveAuthDual(req, { requestId, resource: "contacts", role: "manager", scope: "mcp:write" });
  if (!authz.ok) return authz.response;
  const teto = await tetoDeEscritaDoToken(authz, "contacts", requestId);
  if (teto) return teto;
  if (authz.via !== "token") return fail("forbidden", "Só por token.", 403, { requestId });
  if (authz.actor.type === "module") {
    return fail(MODULO_NAO_ENTRA_AQUI, MENSAGEM_DA_RECUSA_DO_MODULO[MODULO_NAO_ENTRA_AQUI], 403, { requestId });
  }
  const org = authz.organizationId;
  const admin = createAdminClient();
  const perfil = await perfilDaOrganizacao(admin, org);

  let input;
  try {
    input = await validateRequest(contactCreateSchemaDoPais(perfil).extend({ is_personal: z.boolean().optional() }), req);
  } catch (err) {
    if (err instanceof ApiError) {
      return fail(err.code, err.message, err.status, { details: err.details as Record<string, unknown> | undefined, requestId });
    }
    throw err;
  }
  const { is_personal: pessoal, ...dados } = input as ContactCreate & { is_personal?: boolean };

  const existente = (achado: Achado) => fichaExistente(admin, org, achado, requestId);
  const achado = await encontrarContatoExistente(admin, org, dados, lidPeloCanal(admin, org));
  if (achado) return existente(achado);

  let criado: Awaited<ReturnType<typeof createContactHandler>>;
  try {
    criado = await createContactHandler(
      admin,
      { organization_id: org, actor: authz.actor, requestId },
      dados as ContactCreate,
      undefined,
      { porta: pessoal ? "pessoal" : "manual" },
    );
  } catch (err) {
    // Corrida: outro pedido criou entre a busca e o insert. A trava única do banco decide.
    const id = err instanceof ApiError && err.status === 409 ? (err.details as { contact_id?: string } | undefined)?.contact_id : undefined;
    if (id) return existente({ id, achado_por: "telefone" });
    if (err instanceof ApiError) {
      return fail(err.code, err.message, err.status, { details: err.details as Record<string, unknown> | undefined, requestId });
    }
    throw err;
  }
  const contato = criado as { id: string } & Record<string, unknown>;
  if (pessoal) {
    const { error } = await admin
      .from("contacts")
      .update({ is_personal: true, personal_owner_user_id: null })
      .eq("organization_id", org)
      .eq("id", contato.id);
    if (error) return fail("internal_error", "Contato criado, mas não foi possível marcá-lo como pessoal.", 500, { requestId, details: { contact_id: contato.id } });
  }
  return ok({ ...contato, ...(pessoal ? { is_personal: true } : {}), ja_existia: false }, { status: 201, requestId });
}

async function fichaExistente(admin: SupabaseClient, org: string, achado: Achado, requestId: string): Promise<Response> {
  const { data } = await admin
    .from("contacts")
    .select("id, name, display_name, phone_number, email, is_personal, tags, source, created_at")
    .eq("organization_id", org)
    .eq("id", achado.id)
    .maybeSingle();
  if (!data) return fail("internal_error", "Contato encontrado, mas não foi possível lê-lo.", 500, { requestId });
  return ok({ ...(data as Record<string, unknown>), ja_existia: true, achado_por: achado.achado_por }, { status: 200, requestId });
}

/** O LID do telefone pelo canal WAHA da organização, se houver um ligado. Falha = "não sei". */
function lidPeloCanal(admin: SupabaseClient, org: string) {
  return async (telefone: string): Promise<string | null> => {
    const waha = getWahaClient();
    if (!waha) return null;
    const { data } = await admin
      .from("channel_sessions")
      .select("waha_session_name")
      .eq("organization_id", org)
      .eq("provider", "waha")
      .is("archived_at", null)
      .eq("status", "WORKING")
      .limit(1);
    const sessao = (data as Array<{ waha_session_name: string | null }> | null)?.[0]?.waha_session_name;
    return sessao ? waha.resolveLidForPhone(sessao, telefone) : null;
  };
}

/**
 * GET /api/v1/acervo/foto?codigo=A-0007&n=0[&so_publicada=1] — a foto de uma peça do acervo
 * (fork elllo, foto1, 03/12/2026).
 *
 * Quem chama é o site da loja, pela rede interna, com TOKEN (`dsk_…` com `mcp:read` ou
 * `mcp:write`). Sem token = 401; sessão de navegador = 403. A organização sai da linha do
 * token. Só responde na organização de `ACERVO_ORGS` (fora dela, 404 `acervo_desligado`).
 *
 * Resposta: 302 para um link assinado do bucket `catalog-photos`, válido por 10 minutos, com
 * `Cache-Control: private, max-age=300`. Sem foto: 404 `foto_inexistente`. Nada é gravado;
 * o log de erro não leva caminho de arquivo. Por que existe: o site não leva a chave mestra.
 */
import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

import { acervoLigado } from "@/lib/acervo/acervo";
import {
  CACHE_DO_REDIRECIONAMENTO_SEGUNDOS,
  caminhoDaFoto,
  lerPedidoDeFoto,
  VALIDADE_DO_LINK_SEGUNDOS,
} from "@/lib/acervo/foto-da-peca";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { resolveAuthDual, tetoDeEscritaDoToken } from "@/lib/api/auth-dual";
import { BUCKET_DAS_FOTOS } from "@/lib/catalogo/fotos";
import { logger } from "@/lib/logger";
import { extractBearer } from "@/lib/mcp/auth";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const erro = (codigo: string, status: number, requestId: string) =>
  NextResponse.json({ ok: false, erro: codigo }, { status, headers: { "X-Request-Id": requestId } });

export async function GET(req: NextRequest) {
  const requestId = randomUUID();
  if (!extractBearer(req.headers.get("authorization"))) return erro("sem_token", 401, requestId);
  const opcoes = { requestId, resource: "acervo", role: "viewer" as const };
  // Leitura aceita `mcp:read`; token só de escrita (`mcp:write`) também lê.
  let authz = await resolveAuthDual(req, { ...opcoes, scope: "mcp:read" });
  if (!authz.ok && authz.response.status === 403) authz = await resolveAuthDual(req, { ...opcoes, scope: "mcp:write" });
  if (!authz.ok) return authz.response;
  if (authz.via !== "token") return erro("so_token", 403, requestId);
  const teto = await tetoDeEscritaDoToken(authz, "acervo", requestId);
  if (teto) return teto;
  const { organizationId } = authz;
  if (!acervoLigado(organizationId)) return erro("acervo_desligado", 404, requestId);

  const pedido = lerPedidoDeFoto(req.nextUrl.searchParams);
  if (!pedido) return erro("parametro_invalido", 400, requestId);

  try {
    const r = await caminhoDaFoto(getRequestPool(), organizationId, pedido);
    if (!r.ok) return erro(r.erro, r.status, requestId);
    const { data, error } = await createAdminClient()
      .storage.from(BUCKET_DAS_FOTOS)
      .createSignedUrl(r.caminho, VALIDADE_DO_LINK_SEGUNDOS);
    if (error || !data?.signedUrl) {
      logger.warn("[acervo.foto] assinatura do link falhou", { codigo: pedido.codigo, n: pedido.n, requestId });
      return erro("foto_inexistente", 404, requestId);
    }
    // Montado à mão: `Response.redirect` devolve cabeçalhos imutáveis (sem Cache-Control).
    return new Response(null, {
      status: 302,
      headers: {
        Location: data.signedUrl,
        "Cache-Control": `private, max-age=${CACHE_DO_REDIRECIONAMENTO_SEGUNDOS}`,
        "X-Request-Id": requestId,
      },
    });
  } catch (e) {
    logger.error("[acervo.foto] falha", { codigo: pedido.codigo, n: pedido.n, detalhe: e instanceof Error ? e.name : "erro", requestId });
    return erro("erro_interno", 500, requestId);
  }
}

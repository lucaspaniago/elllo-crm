/**
 * A FOTO DE UMA PEÇA DO ACERVO, PARA QUEM MOSTRA (fork elllo, foto1, 03/12/2026).
 *
 * O site da loja não leva a chave mestra do Supabase; ele pede a foto ao CRM por token, e o
 * CRM devolve um link assinado curto (`app/api/v1/acervo/foto/route.ts`). Aqui só a leitura:
 * qual arquivo é a foto `n` da peça `codigo`, na organização do token. Nada é gravado.
 *
 * Toda falta responde a MESMA coisa (`foto_inexistente`): peça que não existe, peça fora do
 * catálogo das clientes (com `so_publicada`), posição sem foto, ou caminho que não pertence à
 * peça. Quem pergunta pelo catálogo não aprende se a peça existe.
 */
import type pg from "pg";

import { fotoPertenceAoProduto } from "@/lib/catalogo/fotos";

import { normalizarCodigo, type Falha } from "./acervo";

type Consulta = Pick<pg.Pool, "query">;

/**
 * Posições aceitas em `catalog_products.fotos` (0 é a capa). Sem teto de fotos por peça (lote6): o número só
 * protege a leitura do parâmetro (até 4 dígitos); a posição que não existe na lista dá `foto_inexistente`.
 */
export const POSICAO_MAXIMA_DA_FOTO = 9999;
/** Validade do link assinado, em segundos (o pedido fala em até 10 minutos). */
export const VALIDADE_DO_LINK_SEGUNDOS = 600;
/** Quanto o navegador guarda o redirecionamento, em segundos. */
export const CACHE_DO_REDIRECIONAMENTO_SEGUNDOS = 300;

const INEXISTENTE: Falha = { ok: false, erro: "foto_inexistente", status: 404 };

export type PedidoDeFoto = { codigo: string; n: number; soPublicada: boolean };

/** Lê `codigo`, `n` e `so_publicada` da URL. `null` = parâmetro inválido. */
export function lerPedidoDeFoto(params: URLSearchParams): PedidoDeFoto | null {
  const codigo = normalizarCodigo(params.get("codigo") ?? "");
  const nBruto = params.get("n") ?? "0";
  if (!codigo || !/^\d{1,4}$/.test(nBruto)) return null;
  const n = Number(nBruto);
  if (n > POSICAO_MAXIMA_DA_FOTO) return null;
  const so = params.get("so_publicada");
  if (so !== null && so !== "0" && so !== "1") return null;
  return { codigo, n, soPublicada: so === "1" };
}

/** O caminho da foto no bucket, só se for mesmo daquela peça, daquela organização. */
export async function caminhoDaFoto(
  db: Consulta,
  org: string,
  pedido: PedidoDeFoto,
): Promise<{ ok: true; caminho: string } | Falha> {
  const { rows } = await db.query(
    `select cp.id, cp.fotos, ap.publicada, ap.status
       from public.acervo_pecas ap
       join public.catalog_products cp on cp.organization_id = ap.organization_id and cp.id = ap.id
      where ap.organization_id = $1 and ap.codigo = $2`,
    [org, pedido.codigo],
  );
  const linha = rows[0] as { id: string; fotos: string[] | null; publicada: boolean; status: string } | undefined;
  if (!linha) return INEXISTENTE;
  if (pedido.soPublicada && (linha.publicada !== true || linha.status === "vendida")) return INEXISTENTE;
  const caminho = linha.fotos?.[pedido.n];
  if (!caminho || !fotoPertenceAoProduto(caminho, org, linha.id)) return INEXISTENTE;
  return { ok: true, caminho };
}

/**
 * POST /api/v1/acervo — o ACERVO de peças da loja pelo mensageiro do Hermes (fork elllo, acervo1).
 *
 * Quem chama é o mensageiro, por TOKEN (`dsk_…` com `mcp:write`); sessão de navegador é
 * recusada (403). A organização sai da linha do token, nunca do corpo. Só responde na
 * organização listada em `ACERVO_ORGS` (vazia = 404, desligada). Nada aqui manda mensagem.
 *
 * Corpo JSON `{"acao": …}`, ou multipart com o campo `dados` (o mesmo JSON) e os arquivos
 * `fotos` (só em `previa_cadastro`; até 5, JPG ou PNG, até 1600 px no lado maior e 800 KB —
 * quem manda reduz antes, o CRM só confere).
 *
 * Escrita em dois passos (`lib/acervo/acervo.ts`):
 *   - `previa_cadastro` {modelo, cor, tamanho, uso, preco_venda_centavos?, preco_locacao_centavos?,
 *                        descricao?, observacoes?, codigo?}
 *   - `previa_publicar` {codigo, publicar?: true|false}
 *   - `previa_status`   {codigo, status, motivo?}
 *   - `previa_reserva`  {codigo, data_evento: "AAAA-MM-DD", cliente?, observacoes?}
 *   - `previa_cancelar_reserva` {reserva_id}
 *   - `previa_reserva` aceita também {retirada?, devolucao?} combinadas (9007; juntas, retirada <= evento < devolução)
 *   - `previa_datas_reserva` {reserva_id, retirada, devolucao} (9007)
 *   - `previa_venda_com_entrega` {codigo, marcar?: true|false, motivo?} (9007: vendida, sai depois das locações já marcadas)
 *   - `previa_excluir` {codigo} (lote4, 9009): tira a peça que nunca teve reserva, venda nem locação
 *   - `previa_fotos` {codigo, modo: acrescentar|trocar} + `fotos` (1 a 5) no multipart (lote4, 9009); `trocar` sem
 *     foto nenhuma (JSON, sem multipart) tira todas: o gravar deixa a peça com `fotos: 0` (lote5)
 *   - `previa_cadastro_lote` {pecas: [{codigo?, modelo, cor, tamanho, uso, preços?, descricao?, observacoes?}] (1 a 120),
 *                             publicar?: true|false} (lote1, 9008). No multipart, as fotos da peça i vão em `fotos_<i>`
 *     (até 5 por peça, as mesmas regras). Erro numa peça: `{"ok":false,…,"peca":i}` e nada guardado. O `gravar`
 *     cria todas numa transação só (todas ou nenhuma) e devolve `pecas: [{id, codigo}]` na ordem do lote.
 *     São 2 chamadas (2 escritas no teto do token) para o lote todo.
 *   - `previa_excluir_lote` {codigos: ["M-0001-1", …] (1 a 120)} (lote7): tira várias peças, tudo ou nada; alguma que
 *     não existe ou já teve reserva, venda ou locação devolve o erro com `codigos` (quais) e nada fica guardado.
 *   - `previa_editar` {codigo, modelo?, cor?, tamanho?, uso?, preco_venda_centavos?, preco_locacao_centavos?,
 *                      descricao?, observacoes?} (lote7, 9011): ausente = não muda; `null` apaga descrição e
 *     observações. As regras de preço do cadastro valem para o resultado. `vai_gravar` = {codigo, muda: {campo: {de, para}}}.
 *   - `previa_editar_lote` {pecas: [{codigo, …os mesmos campos}] (1 a 120)} (lote7): cada peça com os seus campos;
 *     peça sem mudança fica de fora (`sem_mudanca`). Tudo ou nada. O gravar de todas estas é 1 ida ao banco.
 *     → `{"ok":true,"id_previa","expira_em","vai_gravar":{…},…}` (nada gravado no acervo)
 *   - `gravar` {id_previa} → `{"ok":true,"acao","repetido",…}` (exatamente o que a prévia mostrou)
 * Leitura (sem prévia):
 *   - `disponibilidade` {data_evento, codigo?, modelo?, cor?, tamanho?, limite?}
 *   - `consultar` {codigo?} ou filtros {modelo?, cor?, tamanho?, uso?, status?, publicada?, limite?}
 * Erro: `{"ok":false,"erro":"<código>","detalhe":"<texto>"}` com HTTP 4xx/5xx.
 */
import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import {
  acervoLigado,
  consultar,
  disponibilidade,
  gravarPrevia,
  LOTE_MAXIMO,
  previaCadastro,
  previaCadastroLote,
  previaEditar,
  previaEditarLote,
  previaExcluir,
  previaExcluirLote,
  previaFotos,
  previaCancelarReserva,
  previaDatasReserva,
  previaPublicar,
  previaReserva,
  previaStatus,
  previaVendaComEntrega,
  STATUS,
  USOS,
  type Armazem,
  type Falha,
} from "@/lib/acervo/acervo";
import { FOTO_BYTES_MAXIMO, TETO_DO_CORPO_DO_ACERVO } from "@/lib/acervo/fotos-do-acervo";
import { resolveAuthDual, tetoDeEscritaDoToken } from "@/lib/api/auth-dual";
import { lerCorpoComTeto } from "@/lib/api/corpo-com-teto";
import { audit } from "@/lib/audit";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { BUCKET_DAS_FOTOS } from "@/lib/catalogo/fotos";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const centavos = z.number().int().min(0).max(100_000_000).nullable().optional();
const texto = (max: number) => z.string().max(max).nullable().optional();
const codigo = z.string().min(1).max(40);
const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const filtros = {
  modelo: texto(120),
  cor: texto(60),
  tamanho: texto(30),
  limite: z.number().int().min(1).max(200).optional(),
};
const camposDaPeca = {
  codigo: codigo.nullable().optional(),
  modelo: z.string().min(1).max(120),
  cor: z.string().min(1).max(60),
  tamanho: z.string().min(1).max(30),
  uso: z.enum(USOS),
  preco_venda_centavos: centavos,
  preco_locacao_centavos: centavos,
  descricao: texto(1000),
  observacoes: texto(2000),
};
/** O que o editar muda (lote7): tudo opcional; ausente = não muda. */
const camposDaEdicao = {
  modelo: z.string().min(1).max(120).optional(),
  cor: z.string().min(1).max(60).optional(),
  tamanho: z.string().min(1).max(30).optional(),
  uso: z.enum(USOS).optional(),
  preco_venda_centavos: centavos,
  preco_locacao_centavos: centavos,
  descricao: texto(1000),
  observacoes: texto(2000),
};
const corpoSchema = z.discriminatedUnion("acao", [
  z.object({ acao: z.literal("previa_cadastro"), ...camposDaPeca }),
  z.object({
    acao: z.literal("previa_cadastro_lote"),
    pecas: z.array(z.object(camposDaPeca)).min(1).max(LOTE_MAXIMO),
    publicar: z.boolean().optional(),
  }),
  z.object({ acao: z.literal("previa_publicar"), codigo, publicar: z.boolean().optional() }),
  z.object({ acao: z.literal("previa_excluir"), codigo }),
  z.object({ acao: z.literal("previa_excluir_lote"), codigos: z.array(codigo).min(1).max(LOTE_MAXIMO) }),
  z.object({ acao: z.literal("previa_editar"), codigo, ...camposDaEdicao }),
  z.object({ acao: z.literal("previa_editar_lote"), pecas: z.array(z.object({ codigo, ...camposDaEdicao })).min(1).max(LOTE_MAXIMO) }),
  z.object({ acao: z.literal("previa_fotos"), codigo, modo: z.enum(["acrescentar", "trocar"]) }),
  z.object({ acao: z.literal("previa_status"), codigo, status: z.enum(STATUS), motivo: texto(500) }),
  z.object({
    acao: z.literal("previa_reserva"),
    codigo,
    data_evento: data,
    retirada: data.nullable().optional(),
    devolucao: data.nullable().optional(),
    cliente: texto(200),
    observacoes: texto(1000),
  }),
  z.object({ acao: z.literal("previa_datas_reserva"), reserva_id: z.uuid(), retirada: data, devolucao: data }),
  z.object({ acao: z.literal("previa_venda_com_entrega"), codigo, marcar: z.boolean().optional(), motivo: texto(500) }),
  z.object({ acao: z.literal("previa_cancelar_reserva"), reserva_id: z.uuid() }),
  z.object({ acao: z.literal("gravar"), id_previa: z.uuid() }),
  z.object({ acao: z.literal("disponibilidade"), data_evento: data, codigo: codigo.nullable().optional(), ...filtros }),
  z.object({
    acao: z.literal("consultar"),
    codigo: codigo.nullable().optional(),
    uso: z.enum(USOS).nullable().optional(),
    status: z.enum(STATUS).nullable().optional(),
    publicada: z.boolean().nullable().optional(),
    ...filtros,
  }),
]);
type Corpo = z.infer<typeof corpoSchema>;

/** O corpo do editar sem o campo `acao` (os outros vão como vieram: ausente continua ausente). */
function semAcao<T extends { acao: string }>(corpo: T): Omit<T, "acao"> {
  const { acao: _acao, ...resto } = corpo;
  return resto;
}

function responder(corpo: Record<string, unknown>, status: number, requestId: string) {
  return NextResponse.json(corpo, { status, headers: { "X-Request-Id": requestId } });
}
const erro = (codigoDoErro: string, status: number, requestId: string, detalhe?: string) =>
  responder({ ok: false, erro: codigoDoErro, ...(detalhe ? { detalhe } : {}) }, status, requestId);
const deFalha = (f: Falha, requestId: string) =>
  responder({ ok: false, erro: f.erro, ...(f.detalhe ? { detalhe: f.detalhe } : {}), ...(f.extra ?? {}) }, f.status, requestId);

function armazemDoStorage(requestId: string): Armazem {
  return {
    async subir(caminho, bytes, tipo) {
      const { error } = await createAdminClient().storage.from(BUCKET_DAS_FOTOS).upload(caminho, bytes, { contentType: tipo, upsert: false });
      if (error) logger.error("[acervo] upload da foto falhou", { detalhe: error.message, requestId });
      return !error;
    },
    async apagar(caminhos) {
      if (caminhos.length === 0) return;
      const { error } = await createAdminClient().storage.from(BUCKET_DAS_FOTOS).remove(caminhos);
      if (error) logger.warn("[acervo] remoção de foto falhou", { detalhe: error.message, requestId });
    },
  };
}

/**
 * O teto do corpo (lote6): um só para toda ação, 48 MiB (`TETO_DO_CORPO_DO_ACERVO`). Sem teto de fotos por
 * peça, o que segura o servidor é o tamanho de cada envio: abaixo do proxy do Next (`proxyClientMaxBodySize`,
 * 51 MiB) e da memória do app, que lê o corpo inteiro. Mais fotos que isso vão em partes (`previa_fotos`
 * com `acrescentar`). A loja chama o app pela rede interna, sem Traefik.
 */
const TETO_DO_CORPO = TETO_DO_CORPO_DO_ACERVO;
const CAMPO_DE_FOTO_DO_LOTE = /^fotos_(\d{1,3})$/;

type CorpoLido = { ok: true; corpo: Corpo; fotos: Uint8Array[]; fotosDoLote: Map<number, Uint8Array[]> } | { ok: false; resposta: Response };

async function lerCorpo(req: NextRequest, requestId: string): Promise<CorpoLido> {
  const ruim = (detalhe?: string) => ({ ok: false as const, resposta: erro("corpo_invalido", 400, requestId, detalhe) });
  const grande = () => ({ ok: false as const, resposta: erro("corpo_grande", 413, requestId, "O envio passa do tamanho máximo aceito.") });
  const lido = await lerCorpoComTeto(req, TETO_DO_CORPO, { requestId });
  if (!lido.ok) return grande();
  const tipo = (req.headers.get("content-type") ?? "").toLowerCase();
  let bruto: unknown;
  let bytesDoCorpo = 0;
  const fotos: Uint8Array[] = [];
  const fotosDoLote = new Map<number, Uint8Array[]>();
  if (tipo.startsWith("multipart/form-data")) {
    const form = await lido.corpo.formData().catch(() => null);
    if (!form) return ruim();
    const dados = form.get("dados");
    if (typeof dados !== "string") return ruim("No multipart, o JSON vai no campo 'dados'.");
    try {
      bruto = JSON.parse(dados);
    } catch {
      return ruim("O campo 'dados' não é JSON.");
    }
    bytesDoCorpo += dados.length;
    for (const [campo, f] of form.entries()) {
      if (campo === "dados") continue;
      const doLote = CAMPO_DE_FOTO_DO_LOTE.exec(campo);
      if (campo !== "fotos" && !doLote) return ruim("As fotos vão em 'fotos' ou 'fotos_<i>'; campo desconhecido: " + campo);
      if (!(f instanceof File)) return ruim("Cada foto é um arquivo; não é no campo " + campo);
      if (f.size > FOTO_BYTES_MAXIMO) return { ok: false, resposta: erro("foto_grande", 413, requestId, `Cada foto tem até ${FOTO_BYTES_MAXIMO / 1024} KB.`) };
      const bytes = new Uint8Array(await f.arrayBuffer());
      bytesDoCorpo += bytes.length;
      if (doLote) {
        const i = Number(doLote[1]);
        fotosDoLote.set(i, [...(fotosDoLote.get(i) ?? []), bytes]);
      } else {
        fotos.push(bytes);
      }
    }
  } else {
    const textoDoCorpo = await lido.corpo.text().catch(() => "");
    bytesDoCorpo = textoDoCorpo.length;
    try {
      bruto = JSON.parse(textoDoCorpo);
    } catch {
      bruto = undefined;
    }
  }
  if (bytesDoCorpo > TETO_DO_CORPO) return grande();
  const p = corpoSchema.safeParse(bruto);
  if (!p.success) return ruim(p.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "acao"}: ${i.message}`).join("; "));
  if (fotos.length > 0 && p.data.acao !== "previa_cadastro" && p.data.acao !== "previa_fotos") {
    return ruim("O campo 'fotos' só vai na previa_cadastro e na previa_fotos.");
  }
  if (fotosDoLote.size > 0 && p.data.acao !== "previa_cadastro_lote") return ruim("Os campos 'fotos_<i>' só vão na previa_cadastro_lote.");
  return { ok: true, corpo: p.data, fotos, fotosDoLote };
}

export async function POST(req: NextRequest) {
  // Mesma guarda de toda escrita do app: acompanhamento administrativo restrito só lê.
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await resolveAuthDual(req, {
    requestId,
    resource: "acervo",
    role: "agent",
    scope: "mcp:write",
  });
  if (!authz.ok) return authz.response;
  if (authz.via !== "token") return erro("so_token", 403, requestId);
  const teto = await tetoDeEscritaDoToken(authz, "acervo", requestId);
  if (teto) return teto;
  const { organizationId } = authz;
  const tokenId = authz.apiTokenId ?? null;
  if (!acervoLigado(organizationId)) return erro("acervo_desligado", 404, requestId);

  const lido = await lerCorpo(req, requestId);
  if (!lido.ok) return lido.resposta;
  const { corpo, fotos, fotosDoLote } = lido;
  const pool = getRequestPool();
  const auditar = (action: "acervo.previewed" | "acervo.recorded", metadata: Record<string, unknown>) =>
    void audit({ action, actorApiTokenId: tokenId, organizationId, resourceType: "organization", resourceId: organizationId, requestId, metadata });

  // Início, fim, status e duração de cada ação (lote2): só a ação, o tamanho do lote e o tempo, nada da cliente.
  const inicio = performance.now();
  const pecasDoLote =
    corpo.acao === "previa_cadastro_lote" || corpo.acao === "previa_editar_lote" ? { pecas: corpo.pecas.length }
    : corpo.acao === "previa_excluir_lote" ? { pecas: corpo.codigos.length }
    : {};
  logger.info("[acervo] início", { requestId, organizationId, acao: corpo.acao, ...pecasDoLote });
  const executar = async (): Promise<Response> => {
    try {
      switch (corpo.acao) {
        case "gravar": {
          const r = await gravarPrevia(pool, organizationId, corpo.id_previa);
          if (!r.ok) return deFalha(r, requestId);
          if (!r.repetido) auditar("acervo.recorded", { acao: r.acao, id_previa: corpo.id_previa });
          return responder(r, 200, requestId);
        }
        case "disponibilidade": {
          const r = await disponibilidade(pool, organizationId, corpo.data_evento, corpo);
          return r.ok ? responder(r, 200, requestId) : deFalha(r, requestId);
        }
        case "consultar":
          return responder(await consultar(pool, organizationId, corpo), 200, requestId);
        default: {
          const r =
            corpo.acao === "previa_cadastro" ? await previaCadastro(pool, armazemDoStorage(requestId), organizationId, corpo, fotos, tokenId)
            : corpo.acao === "previa_cadastro_lote" ? await previaCadastroLote(pool, armazemDoStorage(requestId), organizationId, corpo, fotosDoLote, tokenId)
            : corpo.acao === "previa_excluir" ? await previaExcluir(pool, organizationId, corpo.codigo, tokenId)
            : corpo.acao === "previa_excluir_lote" ? await previaExcluirLote(pool, organizationId, corpo.codigos, tokenId)
            : corpo.acao === "previa_editar" ? await previaEditar(pool, organizationId, semAcao(corpo), tokenId)
            : corpo.acao === "previa_editar_lote" ? await previaEditarLote(pool, organizationId, corpo, tokenId)
            : corpo.acao === "previa_fotos" ? await previaFotos(pool, armazemDoStorage(requestId), organizationId, corpo, fotos, tokenId)
            : corpo.acao === "previa_publicar" ? await previaPublicar(pool, organizationId, corpo.codigo, corpo.publicar ?? true, tokenId)
            : corpo.acao === "previa_status" ? await previaStatus(pool, organizationId, corpo.codigo, corpo.status, corpo.motivo ?? null, tokenId)
            : corpo.acao === "previa_reserva" ? await previaReserva(pool, organizationId, corpo, tokenId)
            : corpo.acao === "previa_datas_reserva" ? await previaDatasReserva(pool, organizationId, corpo, tokenId)
            : corpo.acao === "previa_venda_com_entrega" ? await previaVendaComEntrega(pool, organizationId, corpo.codigo, corpo.marcar ?? true, corpo.motivo ?? null, tokenId)
            : await previaCancelarReserva(pool, organizationId, corpo.reserva_id, tokenId);
          if (!r.ok) return deFalha(r, requestId);
          auditar("acervo.previewed", { acao: corpo.acao, id_previa: r.id_previa });
          return responder(r, 200, requestId);
        }
      }
    } catch (e) {
      logger.error("[acervo] falhou", { requestId, organizationId, acao: corpo.acao, erro: e instanceof Error ? e.message : String(e) });
      return erro("falhou", 500, requestId);
    }
  };
  const resposta = await executar();
  logger.info("[acervo] fim", { requestId, organizationId, acao: corpo.acao, ...pecasDoLote, status: resposta.status, ms: Math.round(performance.now() - inicio) });
  return resposta;
}

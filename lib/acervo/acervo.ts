/**
 * O ACERVO — peças físicas de uma loja de aluguel e venda (fork elllo, acervo1, migration 9006).
 *
 * Pedido do dono para a instalação de uma loja (Martinica): o mensageiro do Hermes cadastra,
 * publica, muda o status e reserva peças pelo CRM, SEMPRE em dois passos:
 *
 *  1. **prévia** — confere tudo e devolve o que vai ser gravado, com um `id_previa` que vale
 *     30 minutos. Não toca no acervo (só guarda a própria prévia e, no cadastro, as fotos
 *     num caminho que só vira do produto se a prévia for gravada).
 *  2. **gravar** — recebe SÓ o `id_previa` e grava exatamente o que a prévia mostrou, uma vez
 *     só (a segunda chamada devolve o mesmo resultado com `repetido: true`). Se algo mudou
 *     desde a prévia (o código foi tomado, o status já é outro, a data foi reservada), recusa
 *     com `mudou_desde_a_previa` e nada é gravado. O "sim" da pessoa acontece do lado do Hermes.
 *
 * ## A peça
 *
 * Um código por peça física (sugerido: `A-0001`, `A-0002`…), modelo, cor e tamanho (o grupo),
 * uso (venda, locação ou ambos), preço de venda e de locação em centavos, descrição curta,
 * observações e até 5 fotos. Nasce `disponivel` e NÃO publicada (o site lê só as publicadas).
 * Mesmo modelo, cor e tamanho de outra peça = aviso na prévia, nunca recusa (são peças iguais).
 *
 * A peça é espelhada em `catalog_products` (mesmo id, `origem = 'acervo'`, que o painel abre
 * só para leitura): `ativo` = publicada, `quantidade` = 1 só quando disponível, e as fotos
 * moram lá (bucket `catalog-photos`, caminho `<org>/<id da peça>/<uuid>.jpg`).
 *
 * ## Status e reservas
 *
 * disponivel, reservada, alugada, na_costureira, na_lavanderia, vendida. Cada troca grava o
 * histórico; entrar em `alugada` soma 1 em `vezes_alugada`; `vendida` despublica.
 * A reserva é por data de evento: retirada 1 dia antes, devolução no primeiro dia útil depois
 * (sem sábado, domingo e feriado nacional, no fuso da organização). Duas reservas da mesma
 * peça não podem se encostar (o intervalo [retirada, devolução] é fechado dos dois lados).
 * A consulta de disponibilidade só lê.
 *
 * ## A chave
 *
 * `ACERVO_ORGS` — uuids das organizações em que a rota `/api/v1/acervo` responde. Vazia (o
 * padrão) = rota desligada (404) e nada muda. Nada aqui manda mensagem a ninguém.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";

import { ehFeriadoNacionalNoFuso } from "@/lib/agent-engine/agent/feriado-nacional";
import { fusoDaOrganizacao } from "@/lib/agent-engine/agent/fuso-da-org";
import { extensaoDe } from "@/lib/branding/logo-arquivo";

import { conferirFoto } from "./fotos-do-acervo";

type Db = Pick<pg.Pool, "query" | "connect">;
type Consulta = Pick<pg.Pool, "query">;

export const USOS = ["venda", "locacao", "ambos"] as const;
export const STATUS = ["disponivel", "reservada", "alugada", "na_costureira", "na_lavanderia", "vendida"] as const;
export type Uso = (typeof USOS)[number];
export type Status = (typeof STATUS)[number];
export const VALIDADE_DA_PREVIA_MINUTOS = 30;
const FUSO_PADRAO = "America/Sao_Paulo";

export function acervoLigado(orgId: string | null | undefined, fonte: NodeJS.ProcessEnv = process.env): boolean {
  if (!orgId) return false;
  return (fonte.ACERVO_ORGS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "")
    .includes(orgId.trim().toLowerCase());
}

/** Onde as fotos moram. A rota usa o Storage; o teste, um armazém de mentira. */
export interface Armazem {
  subir(caminho: string, bytes: Uint8Array, tipo: string): Promise<boolean>;
  apagar(caminhos: string[]): Promise<void>;
}

export type Falha = { ok: false; erro: string; status: number; detalhe?: string; extra?: Record<string, unknown> };
const falha = (erro: string, status: number, detalhe?: string, extra?: Record<string, unknown>): Falha => ({ ok: false, erro, status, detalhe, extra });

// ── textos e datas ───────────────────────────────────────────────────────────

export function limparTexto(s: string | null | undefined): string | null {
  if (s == null) return null;
  const t = s.replace(/\s+/g, " ").trim();
  return t === "" ? null : t;
}

const FORMA_DO_CODIGO = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
export function normalizarCodigo(s: string): string | null {
  const c = s.trim().toUpperCase();
  return FORMA_DO_CODIGO.test(c) ? c : null;
}

export function formatarCodigo(n: number): string {
  return `A-${String(n).padStart(4, "0")}`;
}

export function dataValida(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

export function somarDias(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** O dia é útil? Sem sábado, domingo e feriado nacional (no fuso da organização). */
export function diaUtil(iso: string, fuso: string): boolean {
  const semana = new Date(`${iso}T00:00:00Z`).getUTCDay();
  if (semana === 0 || semana === 6) return false;
  // 15h UTC cai no mesmo dia civil em todo fuso do Brasil.
  return !ehFeriadoNacionalNoFuso(new Date(`${iso}T15:00:00Z`), fuso);
}

/** Retirada 1 dia antes do evento; devolução no primeiro dia útil depois dele. */
export function janelaDaReserva(dataEvento: string, fuso: string): { retirada: string; devolucao: string } {
  let devolucao = somarDias(dataEvento, 1);
  for (let i = 0; i < 15 && !diaUtil(devolucao, fuso); i++) devolucao = somarDias(devolucao, 1);
  return { retirada: somarDias(dataEvento, -1), devolucao };
}

export function hojeNoFuso(agora: Date, fuso: string): string {
  const fmt = (tz: string) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(agora);
  try {
    return fmt(fuso);
  } catch {
    return fmt(FUSO_PADRAO);
  }
}

function reais(centavos: number): string {
  const inteiro = Math.floor(centavos / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${inteiro},${String(centavos % 100).padStart(2, "0")}`;
}

// ── a peça ───────────────────────────────────────────────────────────────────

export interface Peca {
  codigo: string;
  modelo: string;
  cor: string;
  tamanho: string;
  uso: Uso;
  preco_venda_centavos: number | null;
  preco_locacao_centavos: number | null;
  descricao: string | null;
  observacoes: string | null;
  status: Status;
  publicada: boolean;
  vezes_alugada: number;
  fotos: number;
  /** 9007: vendida, sai para a compradora depois das locações já marcadas (nenhuma reserva nova). */
  vendida_com_entrega: boolean;
}

type LinhaDaPeca = Record<string, unknown> & { id: string };

const SELECT_PECA = `select ap.id, ap.codigo, ap.modelo, ap.cor, ap.tamanho, ap.uso,
       ap.preco_venda_cents::text as preco_venda_cents, ap.preco_locacao_cents::text as preco_locacao_cents,
       ap.descricao, ap.observacoes, ap.status, ap.publicada, ap.vezes_alugada, ap.vendida_com_entrega_em,
       coalesce(cardinality(cp.fotos), 0) as n_fotos
  from public.acervo_pecas ap
  join public.catalog_products cp on cp.organization_id = ap.organization_id and cp.id = ap.id`;

const numeroOuNulo = (v: unknown): number | null => (v == null ? null : Number(v));

function pecaDaLinha(l: LinhaDaPeca): Peca {
  return {
    codigo: String(l.codigo),
    modelo: String(l.modelo),
    cor: String(l.cor),
    tamanho: String(l.tamanho),
    uso: l.uso as Uso,
    preco_venda_centavos: numeroOuNulo(l.preco_venda_cents),
    preco_locacao_centavos: numeroOuNulo(l.preco_locacao_cents),
    descricao: (l.descricao as string | null) ?? null,
    observacoes: (l.observacoes as string | null) ?? null,
    status: l.status as Status,
    publicada: l.publicada === true,
    vezes_alugada: Number(l.vezes_alugada ?? 0),
    fotos: Number(l.n_fotos ?? 0),
    vendida_com_entrega: l.vendida_com_entrega_em != null,
  };
}

async function pecaPorCodigo(db: Consulta, org: string, codigo: string, trava = false): Promise<LinhaDaPeca | null> {
  const { rows } = await db.query(
    `${SELECT_PECA} where ap.organization_id = $1 and ap.codigo = $2${trava ? " for update of ap" : ""}`,
    [org, codigo],
  );
  return (rows[0] as LinhaDaPeca | undefined) ?? null;
}

async function pecaPorId(db: Consulta, org: string, id: string, trava = false): Promise<LinhaDaPeca | null> {
  const { rows } = await db.query(
    `${SELECT_PECA} where ap.organization_id = $1 and ap.id = $2${trava ? " for update of ap" : ""}`,
    [org, id],
  );
  return (rows[0] as LinhaDaPeca | undefined) ?? null;
}

/** O nome, a descrição e o preço que o espelho em `catalog_products` mostra. */
export function espelhoNoCatalogo(p: Pick<Peca, "modelo" | "cor" | "tamanho" | "uso" | "preco_venda_centavos" | "preco_locacao_centavos" | "descricao">) {
  const precos = [
    p.preco_venda_centavos != null ? `Venda: ${reais(p.preco_venda_centavos)}` : null,
    p.preco_locacao_centavos != null ? `Locação: ${reais(p.preco_locacao_centavos)}` : null,
  ].filter(Boolean).join(" · ");
  return {
    nome: `${p.modelo} · ${p.cor} · tam. ${p.tamanho}`.slice(0, 200),
    descricao: [p.descricao, precos].filter(Boolean).join("\n"),
    // Locação é o principal da loja: em "ambos" o preço do catálogo é o da locação.
    preco_cents: p.uso === "venda" ? (p.preco_venda_centavos ?? 0) : (p.preco_locacao_centavos ?? 0),
  };
}

// ── as prévias ───────────────────────────────────────────────────────────────

type AcaoDaPrevia =
  | "cadastro"
  | "cadastro_lote"
  | "publicar"
  | "status"
  | "reserva"
  | "cancelar_reserva"
  | "datas_reserva"
  | "venda_com_entrega"
  | "excluir"
  | "fotos"
  | "excluir_lote"
  | "editar"
  | "editar_lote";
export type Previa = { ok: true; id_previa: string; expira_em: string; vai_gravar: Record<string, unknown>; [k: string]: unknown };

async function guardarPrevia(db: Consulta, org: string, acao: AcaoDaPrevia, dados: Record<string, unknown>, fotos: string[], tokenId: string | null) {
  const { rows } = await db.query(
    `insert into public.acervo_previas (organization_id, acao, dados, fotos, api_token_id, expira_em)
     values ($1, $2, $3::jsonb, $4::text[], $5, now() + make_interval(mins => $6))
     returning id, expira_em`,
    [org, acao, JSON.stringify(dados), fotos, tokenId, VALIDADE_DA_PREVIA_MINUTOS],
  );
  const r = rows[0] as { id: string; expira_em: Date | string };
  lembrarAcao(r.id, acao);
  return { id_previa: r.id, expira_em: new Date(r.expira_em).toISOString() };
}

/**
 * A ação de cada prévia guardada por este processo (lote4). O gravar sabe, sem ir ao banco, se usa o comando único
 * (lote e fotos) ou o caminho de sempre. Prévia que este processo não guardou (depois de reiniciar): pergunta ao banco.
 */
const ACAO_DA_PREVIA = new Map<string, AcaoDaPrevia>();
function lembrarAcao(id: string, acao: AcaoDaPrevia) {
  ACAO_DA_PREVIA.set(id, acao);
  if (ACAO_DA_PREVIA.size > 2000) {
    const velha = ACAO_DA_PREVIA.keys().next().value;
    if (velha !== undefined) ACAO_DA_PREVIA.delete(velha);
  }
}
const ACOES_NUMA_IDA = new Set<AcaoDaPrevia>(["cadastro_lote", "fotos"]);
/** O gravar destas vai numa ida só, com as travas antes da conferência (lote7): ver `gravarComTrava`. */
const ACOES_COM_TRAVA = new Set<AcaoDaPrevia>(["excluir", "excluir_lote", "editar", "editar_lote"]);

/** Apaga as prévias vencidas que nunca foram gravadas, e as fotos que elas subiram. */
export async function limparPreviasVencidas(db: Consulta, armazem: Armazem, org: string): Promise<number> {
  const { rows } = await db.query(
    `delete from public.acervo_previas
      where id in (select id from public.acervo_previas
                    where organization_id = $1 and gravada_em is null and expira_em < now() - interval '5 minutes'
                    order by expira_em limit 20)
      returning fotos`,
    [org],
  );
  const fotos = (rows as Array<{ fotos: string[] | null }>).flatMap((r) => r.fotos ?? []).filter((c) => c.startsWith(`${org}/`));
  if (fotos.length > 0) await armazem.apagar(fotos);
  return rows.length;
}

// cadastro

export interface DadosDoCadastro {
  codigo?: string | null;
  modelo: string;
  cor: string;
  tamanho: string;
  uso: Uso;
  preco_venda_centavos?: number | null;
  preco_locacao_centavos?: number | null;
  descricao?: string | null;
  observacoes?: string | null;
}

async function sugerirCodigo(db: Consulta, org: string): Promise<string> {
  const { rows } = await db.query(
    `select coalesce(max(substring(codigo from '^A-([0-9]{1,9})$')::bigint), 0)::text as n
       from public.catalog_products where organization_id = $1 and codigo ~ '^A-[0-9]{1,9}$'`,
    [org],
  );
  return formatarCodigo(Number((rows[0] as { n: string }).n) + 1);
}

async function codigoTomado(db: Consulta, org: string, codigo: string): Promise<boolean> {
  const { rows } = await db.query(
    `select 1 from public.catalog_products where organization_id = $1 and codigo = $2 limit 1`,
    [org, codigo],
  );
  return rows.length > 0;
}

type FotoConferida = { bytes: Uint8Array; tipo: Parameters<typeof extensaoDe>[0] };
type CamposConferidos = {
  modelo: string;
  cor: string;
  tamanho: string;
  uso: Uso;
  preco_venda_centavos: number | null;
  preco_locacao_centavos: number | null;
  descricao: string | null;
  observacoes: string | null;
};

/** A conferência de uma peça (sem o código), a mesma no cadastro de uma e no lote. */
function conferirCadastro(entrada: DadosDoCadastro, fotos: Uint8Array[]): { ok: true; campos: CamposConferidos; conferidas: FotoConferida[] } | Falha {
  const modelo = limparTexto(entrada.modelo);
  const cor = limparTexto(entrada.cor);
  const tamanho = limparTexto(entrada.tamanho);
  if (!modelo || !cor || !tamanho) return falha("faltam_dados", 422, "Modelo, cor e tamanho são obrigatórios.");
  if (!USOS.includes(entrada.uso)) return falha("uso_invalido", 422, "Uso é venda, locacao ou ambos.");
  const venda = entrada.uso === "locacao" ? null : (entrada.preco_venda_centavos ?? null);
  const locacao = entrada.uso === "venda" ? null : (entrada.preco_locacao_centavos ?? null);
  if (entrada.uso !== "locacao" && venda == null) return falha("falta_preco", 422, "Falta o preço de venda (em centavos).");
  if (entrada.uso !== "venda" && locacao == null) return falha("falta_preco", 422, "Falta o preço de locação (em centavos).");
  const conferidas: FotoConferida[] = [];
  for (const [i, bytes] of fotos.entries()) {
    const c = conferirFoto(bytes);
    if (!c.ok) return falha(c.erro, c.erro === "foto_grande" ? 413 : 415, `Foto ${i + 1}: ${c.detalhe}`);
    conferidas.push({ bytes, tipo: c.tipo });
  }
  return {
    ok: true,
    campos: {
      modelo,
      cor,
      tamanho,
      uso: entrada.uso,
      preco_venda_centavos: venda,
      preco_locacao_centavos: locacao,
      descricao: limparTexto(entrada.descricao)?.slice(0, 1000) ?? null,
      observacoes: limparTexto(entrada.observacoes)?.slice(0, 2000) ?? null,
    },
    conferidas,
  };
}

export async function previaCadastro(
  db: Db,
  armazem: Armazem,
  org: string,
  entrada: DadosDoCadastro,
  fotos: Uint8Array[],
  tokenId: string | null,
): Promise<Previa | Falha> {
  await limparPreviasVencidas(db, armazem, org).catch(() => 0);
  const conferido = conferirCadastro(entrada, fotos);
  if (!conferido.ok) return conferido;
  const { modelo, cor, tamanho } = conferido.campos;
  const conferidas = conferido.conferidas;

  let codigo: string;
  let sugerido = false;
  if (entrada.codigo) {
    const c = normalizarCodigo(entrada.codigo);
    if (!c) return falha("codigo_invalido", 422, "O código usa letras, números, ponto, hífen ou sublinhado (até 40).");
    if (await codigoTomado(db, org, c)) return falha("codigo_ocupado", 409, `Código ${c} já é de outra peça ou produto.`);
    codigo = c;
  } else {
    codigo = await sugerirCodigo(db, org);
    sugerido = true;
  }

  const { rows: parecidas } = await db.query(
    `select codigo, status, publicada from public.acervo_pecas
      where organization_id = $1 and lower(modelo) = lower($2) and lower(cor) = lower($3) and lower(tamanho) = lower($4)
      order by codigo limit 20`,
    [org, modelo, cor, tamanho],
  );

  const pecaId = randomUUID();
  const caminhos: string[] = [];
  for (const f of conferidas) {
    const caminho = `${org}/${pecaId}/${randomUUID()}.${extensaoDe(f.tipo)}`;
    if (!(await armazem.subir(caminho, f.bytes, f.tipo))) {
      if (caminhos.length > 0) await armazem.apagar(caminhos).catch(() => undefined);
      return falha("falhou_foto", 502, "Não deu para guardar a foto. Tente de novo.");
    }
    caminhos.push(caminho);
  }

  const campos = { codigo, ...conferido.campos };
  const p = await guardarPrevia(db, org, "cadastro", { peca_id: pecaId, ...campos }, caminhos, tokenId);
  const iguais = (parecidas as Array<{ codigo: string }>).map((r) => r.codigo);
  return {
    ok: true,
    ...p,
    vai_gravar: { ...campos, codigo_sugerido: sugerido, fotos: caminhos.length, status: "disponivel", publicada: false },
    parecidas,
    aviso_de_duplicada: iguais.length > 0 ? `Já existe peça com o mesmo modelo, cor e tamanho: ${iguais.join(", ")}.` : null,
  };
}

// cadastro em lote (lote1, 04/12/2026: 22 peças de um modelo em 2 chamadas, não 88)

/** Até quantas peças num lote. */
export const LOTE_MAXIMO = 120;

/** As leituras da prévia do lote numa ida só ao banco (lote3), com a limpeza das prévias vencidas junto. */
async function lerParaOLote(db: Consulta, org: string, codigos: string[], modelos: string[]) {
  const { rows } = await db.query(
    `with limpas as (
       delete from public.acervo_previas
        where id in (select id from public.acervo_previas
                      where organization_id = $1 and gravada_em is null and expira_em < now() - interval '5 minutes'
                      order by expira_em limit 20)
        returning fotos
     )
     select
       (select coalesce(array_agg(f), '{}'::text[]) from limpas, unnest(coalesce(limpas.fotos, '{}'::text[])) as f) as fotos_limpas,
       (select coalesce(array_agg(codigo), '{}'::text[]) from public.catalog_products
         where organization_id = $1 and codigo = any($2::text[])) as tomados,
       (select coalesce(max(substring(codigo from '^A-([0-9]{1,9})$')::bigint), 0)::text from public.catalog_products
         where organization_id = $1 and codigo ~ '^A-[0-9]{1,9}$') as maior_a,
       (select coalesce(jsonb_agg(jsonb_build_object('codigo', codigo, 'modelo', lower(modelo), 'cor', lower(cor), 'tamanho', lower(tamanho))
                                  order by codigo), '[]'::jsonb)
          from public.acervo_pecas where organization_id = $1 and lower(modelo) = any($3::text[])) as existentes`,
    [org, codigos, modelos],
  );
  const r = rows[0] as { fotos_limpas: string[]; tomados: string[]; maior_a: string; existentes: Array<{ codigo: string; modelo: string; cor: string; tamanho: string }> };
  return { ...r, fotos_limpas: r.fotos_limpas.filter((c) => c.startsWith(`${org}/`)) };
}
/** Fotos do lote que sobem ao mesmo tempo (uma a uma, 40 fotos passavam dos 20 s de espera do site). */
const FOTOS_EM_PARALELO = 6;

/**
 * A prévia do LOTE: confere peça por peça como a `previa_cadastro` (e o código repetido dentro
 * do próprio lote), sobe as fotos de cada peça e guarda UMA prévia. Erro numa peça devolve o
 * índice dela em `peca` (a partir de 0) e nada fica guardado (fotos já subidas são apagadas).
 * `fotos` traz as fotos por índice da peça (`fotos_<i>` no multipart).
 */
export async function previaCadastroLote(
  db: Db,
  armazem: Armazem,
  org: string,
  entrada: { pecas: DadosDoCadastro[]; publicar?: boolean },
  fotos: ReadonlyMap<number, Uint8Array[]>,
  tokenId: string | null,
): Promise<Previa | Falha> {
  const pecas = entrada.pecas ?? [];
  if (pecas.length < 1 || pecas.length > LOTE_MAXIMO) return falha("lote_invalido", 422, `O lote tem de 1 a ${LOTE_MAXIMO} peças.`);
  for (const i of fotos.keys()) {
    if (!Number.isInteger(i) || i < 0 || i >= pecas.length) return falha("foto_sem_peca", 422, `Há fotos para a peça ${i}, que não existe no lote.`, { peca: i });
  }
  const naPeca = (i: number, f: Falha): Falha => ({ ...f, detalhe: `[peça ${i}] ${f.detalhe ?? f.erro}`, extra: { ...(f.extra ?? {}), peca: i } });

  // 1. Cada peça, e os códigos dados (normalizados, sem repetir dentro do lote).
  const conferidas: Array<{ campos: CamposConferidos; fotos: FotoConferida[]; codigo: string | null }> = [];
  const dados = new Map<string, number>();
  for (const [i, e] of pecas.entries()) {
    const c = conferirCadastro(e, fotos.get(i) ?? []);
    if (!c.ok) return naPeca(i, c);
    let codigo: string | null = null;
    if (e.codigo) {
      codigo = normalizarCodigo(e.codigo);
      if (!codigo) return naPeca(i, falha("codigo_invalido", 422, "O código usa letras, números, ponto, hífen ou sublinhado (até 40)."));
      const antes = dados.get(codigo);
      if (antes !== undefined) return naPeca(i, falha("codigo_repetido_no_lote", 422, `Código repetido no lote: ${codigo} (já na peça ${antes}).`));
      dados.set(codigo, i);
    }
    conferidas.push({ campos: c.campos, fotos: c.conferidas, codigo });
  }

  // 2-4. Numa ida só ao banco (lote3): limpa as prévias vencidas, e lê os códigos dados que já são de outra
  //      peça ou produto, o maior A-NNNN e as peças iguais já no acervo (aviso, nunca recusa).
  const lido = await lerParaOLote(db, org, [...dados.keys()], [...new Set(conferidas.map((x) => x.campos.modelo.toLowerCase()))]);
  if (lido.fotos_limpas.length > 0) void armazem.apagar(lido.fotos_limpas).catch(() => undefined);
  const tomados = new Set(lido.tomados);
  const primeira = conferidas.findIndex((x) => x.codigo != null && tomados.has(x.codigo));
  if (primeira >= 0) return naPeca(primeira, falha("codigo_ocupado", 409, `Código ${conferidas[primeira]!.codigo} já é de outra peça ou produto.`));

  // 3. Código sugerido para quem veio sem: A-NNNN em sequência, pulando os dados no lote.
  let proximo = Number(lido.maior_a) + 1;
  const codigos = conferidas.map((x) => {
    if (x.codigo) return { codigo: x.codigo, sugerido: false };
    while (dados.has(formatarCodigo(proximo))) proximo++;
    return { codigo: formatarCodigo(proximo++), sugerido: true };
  });

  // 4. Peças iguais já no acervo.
  const chave = (m: string, c: string, t: string) => `${m}\u0000${c}\u0000${t}`;
  const iguaisPorChave = new Map<string, string[]>();
  for (const r of lido.existentes) {
    const k = chave(r.modelo, r.cor, r.tamanho);
    iguaisPorChave.set(k, [...(iguaisPorChave.get(k) ?? []), r.codigo]);
  }

  // 5. As fotos, só depois de tudo conferido, FOTOS_EM_PARALELO de cada vez. Falhou alguma: apaga as que
  //    subiram, para e aponta a primeira peça que falhou.
  const planos = conferidas.map((x) => {
    const pecaId = randomUUID();
    return { pecaId, fotos: x.fotos.map((f) => ({ f, caminho: `${org}/${pecaId}/${randomUUID()}.${extensaoDe(f.tipo)}` })) };
  });
  const fila = planos.flatMap((pl, i) => pl.fotos.map((x) => ({ i, ...x })));
  const subiram: string[] = [];
  let primeiraFalha: number | null = null;
  for (let k = 0; k < fila.length && primeiraFalha === null; k += FOTOS_EM_PARALELO) {
    const parte = fila.slice(k, k + FOTOS_EM_PARALELO);
    const ok = await Promise.all(parte.map((x) => armazem.subir(x.caminho, x.f.bytes, x.f.tipo).catch(() => false)));
    for (const [j, x] of parte.entries()) {
      if (ok[j]) subiram.push(x.caminho);
      else if (primeiraFalha === null || x.i < primeiraFalha) primeiraFalha = x.i;
    }
  }
  if (primeiraFalha !== null) {
    if (subiram.length > 0) await armazem.apagar(subiram).catch(() => undefined);
    return naPeca(primeiraFalha, falha("falhou_foto", 502, "Não deu para guardar a foto. Tente de novo."));
  }
  const caminhos = fila.map((x) => x.caminho);
  const doLote = conferidas.map((x, i) => ({
    peca_id: planos[i]!.pecaId,
    codigo: codigos[i]!.codigo,
    ...x.campos,
    n_fotos: planos[i]!.fotos.length,
    sugerido: codigos[i]!.sugerido,
  }));

  const publicar = entrada.publicar === true;
  const p = await guardarPrevia(
    db,
    org,
    "cadastro_lote",
    {
      publicar,
      // O espelho no catálogo e as fotos de cada peça já ficam prontos aqui: o gravar faz tudo numa ida só ao banco.
      pecas: doLote.map(({ sugerido: _s, n_fotos: _n, ...d }, i) => {
        const e = espelhoNoCatalogo(d);
        const daPeca = planos[i]!.fotos.map((x) => x.caminho);
        return { ...d, nome_no_catalogo: e.nome, descricao_no_catalogo: e.descricao || null, preco_cents: e.preco_cents, fotos: daPeca };
      }),
    },
    caminhos,
    tokenId,
  );
  const avisos = doLote
    .map((d, i) => ({ peca: i, iguais: iguaisPorChave.get(chave(d.modelo.toLowerCase(), d.cor.toLowerCase(), d.tamanho.toLowerCase())) ?? [] }))
    .filter((a) => a.iguais.length > 0);
  return {
    ok: true,
    ...p,
    vai_gravar: {
      quantidade: doLote.length,
      publicar,
      pecas: doLote.map(({ peca_id: _id, sugerido, n_fotos, ...d }) => ({ ...d, codigo_sugerido: sugerido, fotos: n_fotos, status: "disponivel", publicada: publicar })),
    },
    avisos_de_duplicada: avisos,
  };
}

// publicar

export async function previaPublicar(db: Db, org: string, codigoBruto: string, publicar: boolean, tokenId: string | null): Promise<Previa | Falha> {
  const codigo = normalizarCodigo(codigoBruto);
  const l = codigo ? await pecaPorCodigo(db, org, codigo) : null;
  if (!l) return falha("peca_inexistente", 404, "Não achei peça com esse código.");
  const peca = pecaDaLinha(l);
  if (peca.publicada === publicar) return falha("nada_muda", 422, publicar ? "A peça já está publicada." : "A peça já não está publicada.");
  if (publicar && (peca.status === "vendida" || peca.vendida_com_entrega)) return falha("peca_vendida", 409, "Peça vendida não é publicada.");
  const p = await guardarPrevia(db, org, "publicar", { peca_id: l.id, codigo: peca.codigo, de: peca.publicada, para: publicar }, [], tokenId);
  return { ok: true, ...p, vai_gravar: { codigo: peca.codigo, publicada_antes: peca.publicada, publicada_depois: publicar }, peca };
}

// excluir e fotos (lote4)

/**
 * Tirar a peça do acervo: só peça que nunca teve reserva (nem cancelada), não vendida (nem com entrega depois) e
 * nunca alugada. A prévia não muda nada; o gravar confere de novo e apaga. 2 idas ao banco.
 */
export async function previaExcluir(db: Db, org: string, codigoBruto: string, tokenId: string | null): Promise<Previa | Falha> {
  const codigo = normalizarCodigo(codigoBruto);
  const { rows } = codigo
    ? await db.query(
        `select ap.id, ap.codigo, ap.status, ap.vezes_alugada, ap.vendida_com_entrega_em,
                exists (select 1 from public.acervo_reservas r where r.organization_id = ap.organization_id and r.peca_id = ap.id) as tem_reserva
           from public.acervo_pecas ap where ap.organization_id = $1 and ap.codigo = $2`,
        [org, codigo],
      )
    : { rows: [] };
  const l = rows[0] as { id: string; codigo: string; status: string; vezes_alugada: number; vendida_com_entrega_em: unknown; tem_reserva: boolean } | undefined;
  if (!l) return falha("peca_inexistente", 404, "Não achei peça com esse código.");
  if (l.tem_reserva || l.status === "vendida" || Number(l.vezes_alugada) > 0 || l.vendida_com_entrega_em != null) {
    return falha("peca_com_historico", 409, "A peça já teve reserva ou venda.");
  }
  const p = await guardarPrevia(db, org, "excluir", { peca_id: l.id, codigo: l.codigo }, [], tokenId);
  return { ok: true, ...p, vai_gravar: { codigo: l.codigo, excluida: true } };
}

// excluir e editar em lote (lote7, 07/12/2026: 22 peças de um modelo saíam em 23 pares prévia + gravar, ~37 s)

/** Normaliza a lista de códigos, sem repetir, na ordem dada. `null` = algum código fora da forma. */
function codigosDoLote(brutos: string[]): { codigos: string[] } | { invalido: string } {
  const codigos: string[] = [];
  for (const b of brutos) {
    const c = normalizarCodigo(b);
    if (!c) return { invalido: b };
    if (!codigos.includes(c)) codigos.push(c);
  }
  return { codigos };
}

const naOrdem = (codigos: string[], achados: Set<string>) => codigos.filter((c) => !achados.has(c));

/**
 * Tirar VÁRIAS peças de uma vez: a mesma regra da `previa_excluir`, para a lista toda. Tudo ou nada: se alguma não
 * existe ou já teve reserva, venda ou locação, nada fica guardado e a resposta diz quais (`codigos`). 2 idas ao banco
 * para o lote todo; o gravar é 1 (`gravarComTrava`).
 */
export async function previaExcluirLote(db: Db, org: string, codigosBrutos: string[], tokenId: string | null): Promise<Previa | Falha> {
  if (codigosBrutos.length < 1 || codigosBrutos.length > LOTE_MAXIMO) return falha("lote_invalido", 422, `O lote tem de 1 a ${LOTE_MAXIMO} peças.`);
  const lista = codigosDoLote(codigosBrutos);
  if ("invalido" in lista) return falha("codigo_invalido", 422, `Código fora da forma: ${lista.invalido.slice(0, 40)}.`);
  const { codigos } = lista;
  const { rows } = await db.query(
    `select ap.id, ap.codigo,
            (ap.status = 'vendida' or ap.vezes_alugada > 0 or ap.vendida_com_entrega_em is not null
             or exists (select 1 from public.acervo_reservas r where r.organization_id = ap.organization_id and r.peca_id = ap.id)) as com_historico
       from public.acervo_pecas ap where ap.organization_id = $1 and ap.codigo = any($2::text[])`,
    [org, codigos],
  );
  const achadas = new Map((rows as Array<{ id: string; codigo: string; com_historico: boolean }>).map((r) => [r.codigo, r]));
  const faltam = naOrdem(codigos, new Set(achadas.keys()));
  if (faltam.length > 0) return falha("peca_inexistente", 404, `Não achei: ${faltam.join(", ")}.`, { codigos: faltam });
  const presas = codigos.filter((c) => achadas.get(c)!.com_historico);
  if (presas.length > 0) {
    return falha("peca_com_historico", 409, `Já tiveram reserva ou venda: ${presas.join(", ")}. Nenhuma peça saiu.`, { codigos: presas });
  }
  const pecas = codigos.map((c) => ({ peca_id: achadas.get(c)!.id, codigo: c }));
  const p = await guardarPrevia(db, org, "excluir_lote", { pecas }, [], tokenId);
  return { ok: true, ...p, vai_gravar: { quantidade: codigos.length, codigos, excluidas: true } };
}

/** Os campos que o `previa_editar` muda (os nomes da rota). Ausente = não muda; `null` apaga onde a coluna aceita. */
export const CAMPOS_EDITAVEIS = [
  "modelo",
  "cor",
  "tamanho",
  "uso",
  "preco_venda_centavos",
  "preco_locacao_centavos",
  "descricao",
  "observacoes",
] as const;
type CampoEditavel = (typeof CAMPOS_EDITAVEIS)[number];
export type DadosDaEdicao = { codigo: string } & Partial<{
  modelo: string;
  cor: string;
  tamanho: string;
  uso: Uso;
  preco_venda_centavos: number | null;
  preco_locacao_centavos: number | null;
  descricao: string | null;
  observacoes: string | null;
}>;
type ValoresDaPeca = Pick<Peca, CampoEditavel>;

const valoresDe = (p: Peca): ValoresDaPeca => ({
  modelo: p.modelo,
  cor: p.cor,
  tamanho: p.tamanho,
  uso: p.uso,
  preco_venda_centavos: p.preco_venda_centavos,
  preco_locacao_centavos: p.preco_locacao_centavos,
  descricao: p.descricao,
  observacoes: p.observacoes,
});

/** Os valores depois da edição, com as regras do cadastro (o uso decide quais preços existem e quais faltam). */
function aplicarEdicao(antes: ValoresDaPeca, e: DadosDaEdicao): { ok: true; depois: ValoresDaPeca } | Falha {
  const veio = (k: CampoEditavel) => Object.prototype.hasOwnProperty.call(e, k) && e[k] !== undefined;
  const d: ValoresDaPeca = { ...antes };
  for (const [k, max] of [["modelo", 120], ["cor", 60], ["tamanho", 30]] as const) {
    if (!veio(k)) continue;
    const t = limparTexto(e[k] ?? null);
    if (!t) return falha("faltam_dados", 422, "Modelo, cor e tamanho não ficam vazios.");
    d[k] = t.slice(0, max);
  }
  if (veio("uso")) {
    if (!USOS.includes(e.uso as Uso)) return falha("uso_invalido", 422, "Uso é venda, locacao ou ambos.");
    d.uso = e.uso as Uso;
  }
  for (const k of ["preco_venda_centavos", "preco_locacao_centavos"] as const) {
    if (!veio(k)) continue;
    const v = e[k] ?? null;
    if (v !== null && (!Number.isInteger(v) || v < 0 || v > 100_000_000)) return falha("preco_invalido", 422, "Preço em centavos, inteiro e sem sinal.");
    d[k] = v;
  }
  if (veio("descricao")) d.descricao = limparTexto(e.descricao ?? null)?.slice(0, 1000) ?? null;
  if (veio("observacoes")) d.observacoes = limparTexto(e.observacoes ?? null)?.slice(0, 2000) ?? null;
  if (d.uso === "locacao") d.preco_venda_centavos = null;
  if (d.uso === "venda") d.preco_locacao_centavos = null;
  if (d.uso !== "locacao" && d.preco_venda_centavos == null) return falha("falta_preco", 422, "Falta o preço de venda (em centavos).");
  if (d.uso !== "venda" && d.preco_locacao_centavos == null) return falha("falta_preco", 422, "Falta o preço de locação (em centavos).");
  return { ok: true, depois: d };
}

/**
 * Editar VÁRIAS peças de uma vez (preço, modelo, cor, tamanho, uso, descrição, observações), cada uma com os seus
 * campos. Tudo ou nada na prévia e no gravar. Peça em que nada muda fica fora (`sem_mudanca`); se nenhuma muda,
 * `nada_muda`. Peça vendida não é editada. 2 idas ao banco para o lote todo; o gravar é 1 (`gravarComTrava`), e
 * confere que nenhuma peça mudou desde a prévia (os 8 campos), senão `mudou_desde_a_previa` e nada grava.
 */
export async function previaEditarLote(db: Db, org: string, entrada: { pecas: DadosDaEdicao[] }, tokenId: string | null): Promise<Previa | Falha> {
  return editarPecas(db, org, entrada.pecas ?? [], tokenId, false);
}

/** Editar UMA peça: o mesmo do lote, com a resposta de uma peça (o contrato que o site pediu em 30/11). */
export async function previaEditar(db: Db, org: string, entrada: DadosDaEdicao, tokenId: string | null): Promise<Previa | Falha> {
  return editarPecas(db, org, [entrada], tokenId, true);
}

async function editarPecas(db: Db, org: string, entradas: DadosDaEdicao[], tokenId: string | null, uma: boolean): Promise<Previa | Falha> {
  if (entradas.length < 1 || entradas.length > LOTE_MAXIMO) return falha("lote_invalido", 422, `O lote tem de 1 a ${LOTE_MAXIMO} peças.`);
  const naPeca = (i: number, f: Falha): Falha => (uma ? f : { ...f, detalhe: `[peça ${i}] ${f.detalhe ?? f.erro}`, extra: { ...(f.extra ?? {}), peca: i } });
  const codigos: string[] = [];
  for (const [i, e] of entradas.entries()) {
    const c = normalizarCodigo(e.codigo ?? "");
    if (!c) return naPeca(i, falha("codigo_invalido", 422, "O código usa letras, números, ponto, hífen ou sublinhado (até 40)."));
    const antes = codigos.indexOf(c);
    if (antes >= 0) return naPeca(i, falha("codigo_repetido_no_lote", 422, `Código repetido no lote: ${c} (já na peça ${antes}).`));
    codigos.push(c);
  }
  const { rows } = await db.query(`${SELECT_PECA} where ap.organization_id = $1 and ap.codigo = any($2::text[])`, [org, codigos]);
  const porCodigo = new Map((rows as LinhaDaPeca[]).map((l) => [String(l.codigo), l]));
  const faltam = naOrdem(codigos, new Set(porCodigo.keys()));
  if (faltam.length > 0) {
    return uma ? falha("peca_inexistente", 404, "Não achei peça com esse código.") : falha("peca_inexistente", 404, `Não achei: ${faltam.join(", ")}.`, { codigos: faltam });
  }
  const vendidas = codigos.filter((c) => porCodigo.get(c)!.status === "vendida");
  if (vendidas.length > 0) {
    return uma ? falha("peca_vendida", 409, "Peça vendida não é editada.") : falha("peca_vendida", 409, `Peça vendida não é editada: ${vendidas.join(", ")}.`, { codigos: vendidas });
  }
  const pecas: Array<Record<string, unknown>> = [];
  const mostrar: Array<{ codigo: string; muda: Record<string, { de: unknown; para: unknown }> }> = [];
  const semMudanca: string[] = [];
  for (const [i, e] of entradas.entries()) {
    const l = porCodigo.get(codigos[i]!)!;
    const antes = valoresDe(pecaDaLinha(l));
    const r = aplicarEdicao(antes, e);
    if (!r.ok) return naPeca(i, r);
    const muda = CAMPOS_EDITAVEIS.filter((k) => antes[k] !== r.depois[k]);
    if (muda.length === 0) {
      semMudanca.push(codigos[i]!);
      continue;
    }
    const espelho = espelhoNoCatalogo(r.depois);
    pecas.push({
      peca_id: l.id,
      codigo: codigos[i],
      antes,
      depois: r.depois,
      muda,
      nome_no_catalogo: espelho.nome,
      descricao_no_catalogo: espelho.descricao || null,
      preco_cents: espelho.preco_cents,
    });
    mostrar.push({ codigo: codigos[i]!, muda: Object.fromEntries(muda.map((k) => [k, { de: antes[k], para: r.depois[k] }])) });
  }
  if (pecas.length === 0) return falha("nada_muda", 422, uma ? "Nada diferente do que a peça já tem." : "Nada diferente do que as peças já têm.");
  const p = await guardarPrevia(db, org, uma ? "editar" : "editar_lote", { pecas }, [], tokenId);
  if (uma) return { ok: true, ...p, vai_gravar: mostrar[0]!, peca: pecaDaLinha(porCodigo.get(codigos[0]!)!) };
  return { ok: true, ...p, vai_gravar: { quantidade: pecas.length, pecas: mostrar, sem_mudanca: semMudanca } };
}

export type ModoDasFotos = "acrescentar" | "trocar";

/**
 * Fotos depois do cadastro: `acrescentar` soma às da peça (sem teto desde o lote6); `trocar` põe estas no
 * lugar. Confere cada foto como o cadastro, sobe todas ao mesmo tempo e guarda a prévia. O gravar troca a lista em
 * `catalog_products.fotos` num comando só. 2 idas ao banco.
 *
 * `trocar` sem foto nenhuma (lote5) tira todas: o gravar deixa `catalog_products.fotos = '{}'`. O site tira uma ou
 * várias mandando de volta, com `trocar`, as que ficam. `acrescentar` continua pedindo pelo menos uma.
 */
export async function previaFotos(
  db: Db,
  armazem: Armazem,
  org: string,
  entrada: { codigo: string; modo: ModoDasFotos },
  fotos: Uint8Array[],
  tokenId: string | null,
): Promise<Previa | Falha> {
  void limparPreviasVencidas(db, armazem, org).catch(() => 0);
  if (fotos.length < 1 && entrada.modo !== "trocar") return falha("sem_fotos", 422, "Mande pelo menos uma foto.");
  const conferidas: FotoConferida[] = [];
  for (const [i, bytes] of fotos.entries()) {
    const c = conferirFoto(bytes);
    if (!c.ok) return falha(c.erro, c.erro === "foto_grande" ? 413 : 415, `Foto ${i + 1}: ${c.detalhe}`);
    conferidas.push({ bytes, tipo: c.tipo });
  }
  const codigo = normalizarCodigo(entrada.codigo);
  const l = codigo ? await pecaPorCodigo(db, org, codigo) : null;
  if (!l) return falha("peca_inexistente", 404, "Não achei peça com esse código.");
  const antes = entrada.modo === "trocar" ? 0 : Number(l.n_fotos ?? 0); // só para dizer o total na prévia (sem teto)
  const planos = conferidas.map((x) => ({ x, caminho: `${org}/${l.id}/${randomUUID()}.${extensaoDe(x.tipo)}` }));
  const subiu = await Promise.all(planos.map((p) => armazem.subir(p.caminho, p.x.bytes, p.x.tipo).catch(() => false))); // [] quando tira todas
  if (subiu.some((ok) => !ok)) {
    const subiram = planos.filter((_, i) => subiu[i]).map((p) => p.caminho);
    if (subiram.length > 0) await armazem.apagar(subiram).catch(() => undefined);
    return falha("falhou_foto", 502, "Não deu para guardar a foto. Tente de novo.");
  }
  const caminhos = planos.map((p) => p.caminho);
  const p = await guardarPrevia(db, org, "fotos", { peca_id: l.id, codigo: String(l.codigo), modo: entrada.modo }, caminhos, tokenId);
  return { ok: true, ...p, vai_gravar: { codigo: String(l.codigo), modo: entrada.modo, fotos: antes + conferidas.length } };
}

// status

export async function previaStatus(db: Db, org: string, codigoBruto: string, para: Status, motivo: string | null, tokenId: string | null): Promise<Previa | Falha> {
  if (!STATUS.includes(para)) return falha("status_invalido", 422, `Status é um de: ${STATUS.join(", ")}.`);
  const codigo = normalizarCodigo(codigoBruto);
  const l = codigo ? await pecaPorCodigo(db, org, codigo) : null;
  if (!l) return falha("peca_inexistente", 404, "Não achei peça com esse código.");
  const peca = pecaDaLinha(l);
  if (peca.status === para) return falha("nada_muda", 422, `A peça já está ${para}.`);
  if (para === "alugada" && peca.uso === "venda") return falha("peca_so_de_venda", 422, "Esta peça é só de venda.");
  const contaAluguel = para === "alugada";
  const despublica = para === "vendida" && peca.publicada;
  const m = limparTexto(motivo)?.slice(0, 500) ?? null;
  const p = await guardarPrevia(db, org, "status", { peca_id: l.id, codigo: peca.codigo, de: peca.status, para, motivo: m, conta_aluguel: contaAluguel, despublica }, [], tokenId);
  return {
    ok: true,
    ...p,
    vai_gravar: {
      codigo: peca.codigo,
      de: peca.status,
      para,
      motivo: m,
      conta_aluguel: contaAluguel,
      vezes_alugada_depois: peca.vezes_alugada + (contaAluguel ? 1 : 0),
      despublica,
    },
    peca,
  };
}

// reserva

/** 9007: as datas combinadas valem se cercam a festa (retirada <= evento < devolução), como a CHECK da 9006. */
export function datasCombinadasValidas(dataEvento: string, retirada: string, devolucao: string): boolean {
  return dataValida(dataEvento) && dataValida(retirada) && dataValida(devolucao) && retirada <= dataEvento && dataEvento < devolucao;
}
const VENDIDA_COM_ENTREGA = "Esta peça foi vendida e só sai para a compradora depois das locações já marcadas: não aceita reserva nova.";

interface Conflito { reserva_id: string; data_evento: string; retirada: string; devolucao: string; cliente: string | null }

async function conflitos(db: Consulta, org: string, pecaId: string, retirada: string, devolucao: string, ignorar: string | null = null): Promise<Conflito[]> {
  const { rows } = await db.query(
    `select id as reserva_id, data_evento::text, retirada::text, devolucao::text, cliente
       from public.acervo_reservas
      where organization_id = $1 and peca_id = $2 and status = 'ativa'
        and retirada <= $4::date and devolucao >= $3::date
        and ($5::uuid is null or id <> $5::uuid)
      order by retirada`,
    [org, pecaId, retirada, devolucao, ignorar],
  );
  return rows as Conflito[];
}

export async function previaReserva(
  db: Db,
  org: string,
  entrada: { codigo: string; data_evento: string; retirada?: string | null; devolucao?: string | null; cliente?: string | null; observacoes?: string | null },
  tokenId: string | null,
  agora: Date = new Date(),
): Promise<Previa | Falha> {
  const combinadas = entrada.retirada != null || entrada.devolucao != null;
  if (combinadas && (entrada.retirada == null || entrada.devolucao == null || !datasCombinadasValidas(entrada.data_evento, entrada.retirada, entrada.devolucao)))
    return falha("datas_invalidas", 422, "Retirada e devolução vão juntas (AAAA-MM-DD), com a retirada até o dia da festa e a devolução depois dele.");
  if (!dataValida(entrada.data_evento)) return falha("data_invalida", 422, "A data do evento vai no formato AAAA-MM-DD.");
  const codigo = normalizarCodigo(entrada.codigo);
  const l = codigo ? await pecaPorCodigo(db, org, codigo) : null;
  if (!l) return falha("peca_inexistente", 404, "Não achei peça com esse código.");
  const peca = pecaDaLinha(l);
  if (peca.uso === "venda") return falha("peca_so_de_venda", 422, "Esta peça é só de venda.");
  if (peca.status === "vendida") return falha("peca_vendida", 409, "Esta peça já foi vendida.");
  if (peca.vendida_com_entrega) return falha("peca_vendida", 409, VENDIDA_COM_ENTREGA);
  const fuso = await fusoDaOrganizacao(db, org).catch(() => FUSO_PADRAO);
  if (entrada.data_evento < hojeNoFuso(agora, fuso)) return falha("data_no_passado", 422, "A data do evento já passou.");
  const janela = combinadas ? { retirada: entrada.retirada!, devolucao: entrada.devolucao! } : janelaDaReserva(entrada.data_evento, fuso);
  const ocupada = await conflitos(db, org, l.id, janela.retirada, janela.devolucao);
  if (ocupada.length > 0) {
    return falha("peca_ocupada", 409, "A peça já está reservada nesse período.", { ...janela, conflitos: ocupada });
  }
  const campos = {
    codigo: peca.codigo,
    data_evento: entrada.data_evento,
    ...janela,
    datas_combinadas: combinadas,
    cliente: limparTexto(entrada.cliente)?.slice(0, 200) ?? null,
    observacoes: limparTexto(entrada.observacoes)?.slice(0, 1000) ?? null,
  };
  const p = await guardarPrevia(db, org, "reserva", { peca_id: l.id, ...campos }, [], tokenId);
  return { ok: true, ...p, vai_gravar: campos, peca };
}

export async function previaCancelarReserva(db: Db, org: string, reservaId: string, tokenId: string | null): Promise<Previa | Falha> {
  const { rows } = await db.query(
    `select r.id, r.status, r.data_evento::text, r.retirada::text, r.devolucao::text, r.cliente, ap.codigo
       from public.acervo_reservas r
       join public.acervo_pecas ap on ap.organization_id = r.organization_id and ap.id = r.peca_id
      where r.organization_id = $1 and r.id = $2`,
    [org, reservaId],
  );
  const r = rows[0] as { id: string; status: string; data_evento: string; retirada: string; devolucao: string; cliente: string | null; codigo: string } | undefined;
  if (!r) return falha("reserva_inexistente", 404, "Não achei essa reserva.");
  if (r.status !== "ativa") return falha("nada_muda", 422, "A reserva já está cancelada.");
  const campos = { reserva_id: r.id, codigo: r.codigo, data_evento: r.data_evento, retirada: r.retirada, devolucao: r.devolucao, cliente: r.cliente };
  const p = await guardarPrevia(db, org, "cancelar_reserva", campos, [], tokenId);
  return { ok: true, ...p, vai_gravar: { ...campos, status_depois: "cancelada" } };
}

// 9007: mudar as datas de uma reserva ativa

export async function previaDatasReserva(
  db: Db,
  org: string,
  entrada: { reserva_id: string; retirada: string; devolucao: string },
  tokenId: string | null,
): Promise<Previa | Falha> {
  const { rows } = await db.query(
    `select r.id, r.peca_id, r.status, r.data_evento::text, r.retirada::text, r.devolucao::text, r.cliente, ap.codigo
       from public.acervo_reservas r
       join public.acervo_pecas ap on ap.organization_id = r.organization_id and ap.id = r.peca_id
      where r.organization_id = $1 and r.id = $2`,
    [org, entrada.reserva_id],
  );
  const r = rows[0] as { id: string; peca_id: string; status: string; data_evento: string; retirada: string; devolucao: string; cliente: string | null; codigo: string } | undefined;
  if (!r || r.status !== "ativa") return falha("reserva_inexistente", 404, "Não achei reserva ativa com esse id.");
  if (!datasCombinadasValidas(r.data_evento, entrada.retirada, entrada.devolucao))
    return falha("datas_invalidas", 422, `A retirada vai até ${r.data_evento} (o dia da festa) e a devolução depois dele (AAAA-MM-DD).`);
  if (r.retirada === entrada.retirada && r.devolucao === entrada.devolucao) return falha("nada_muda", 422, "A reserva já tem essas datas.");
  const ocupada = await conflitos(db, org, r.peca_id, entrada.retirada, entrada.devolucao, r.id);
  if (ocupada.length > 0) return falha("peca_ocupada", 409, "A peça tem outra reserva nesse período.", { conflitos: ocupada });
  const campos = {
    reserva_id: r.id,
    codigo: r.codigo,
    data_evento: r.data_evento,
    cliente: r.cliente,
    antes: { retirada: r.retirada, devolucao: r.devolucao },
    depois: { retirada: entrada.retirada, devolucao: entrada.devolucao },
  };
  const p = await guardarPrevia(db, org, "datas_reserva", { peca_id: r.peca_id, ...campos }, [], tokenId);
  return { ok: true, ...p, vai_gravar: campos };
}

// 9007: a peça vendida com entrega depois das locações já marcadas

export async function previaVendaComEntrega(
  db: Db,
  org: string,
  codigoBruto: string,
  marcar: boolean,
  motivo: string | null,
  tokenId: string | null,
): Promise<Previa | Falha> {
  const codigo = normalizarCodigo(codigoBruto);
  const l = codigo ? await pecaPorCodigo(db, org, codigo) : null;
  if (!l) return falha("peca_inexistente", 404, "Não achei peça com esse código.");
  const peca = pecaDaLinha(l);
  if (marcar && peca.uso === "locacao") return falha("peca_so_de_locacao", 422, "Esta peça é só de locação.");
  if (marcar && peca.status === "vendida") return falha("peca_vendida", 409, "Esta peça já está como vendida.");
  if (peca.vendida_com_entrega === marcar)
    return falha("nada_muda", 422, marcar ? "A peça já está marcada como vendida com entrega." : "A peça não tem a marca de vendida com entrega.");
  const { rows } = await db.query(
    `select id as reserva_id, data_evento::text, retirada::text, devolucao::text, cliente
       from public.acervo_reservas
      where organization_id = $1 and peca_id = $2 and status = 'ativa'
      order by retirada`,
    [org, l.id],
  );
  const despublica = marcar && peca.publicada;
  const m = limparTexto(motivo)?.slice(0, 500) ?? null;
  const campos = { codigo: peca.codigo, marcar, motivo: m, despublica, reservas_que_seguem: rows as Conflito[] };
  const p = await guardarPrevia(db, org, "venda_com_entrega", { peca_id: l.id, de: peca.vendida_com_entrega, ...campos }, [], tokenId);
  return { ok: true, ...p, vai_gravar: campos, peca };
}

// ── gravar ───────────────────────────────────────────────────────────────────

export type Gravado = { ok: true; acao: AcaoDaPrevia; repetido: boolean; [k: string]: unknown };
type Aplicado = Record<string, unknown> | Falha;
const ehFalha = (x: Aplicado): x is Falha => (x as Falha).ok === false;
const mudou = (detalhe: string, extra?: Record<string, unknown>) => falha("mudou_desde_a_previa", 409, detalhe, extra);

async function aplicarCadastro(c: pg.PoolClient, org: string, d: Record<string, unknown>, fotos: string[]): Promise<Aplicado> {
  const codigo = String(d.codigo);
  if (await codigoTomado(c, org, codigo)) return mudou(`Código ${codigo} tomado depois da prévia. Faça a prévia de novo.`);
  const pecaId = String(d.peca_id);
  const campos = {
    modelo: String(d.modelo),
    cor: String(d.cor),
    tamanho: String(d.tamanho),
    uso: d.uso as Uso,
    preco_venda_centavos: numeroOuNulo(d.preco_venda_centavos),
    preco_locacao_centavos: numeroOuNulo(d.preco_locacao_centavos),
    descricao: (d.descricao as string | null) ?? null,
  };
  const e = espelhoNoCatalogo(campos);
  const fotosDaPeca = fotos.filter((f) => f.startsWith(`${org}/${pecaId}/`));
  await c.query(
    `insert into public.catalog_products
       (id, organization_id, codigo, nome, descricao, categoria, preco_cents, moeda, controla_estoque, quantidade, ativo, origem, fotos)
     values ($1, $2, $3, $4, $5, 'acervo', $6, 'BRL', true, 1, false, 'acervo', $7::text[])`,
    [pecaId, org, codigo, e.nome, e.descricao || null, e.preco_cents, fotosDaPeca],
  );
  await c.query(
    `insert into public.acervo_pecas
       (id, organization_id, codigo, modelo, cor, tamanho, uso, preco_venda_cents, preco_locacao_cents, descricao, observacoes)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [pecaId, org, codigo, campos.modelo, campos.cor, campos.tamanho, campos.uso, campos.preco_venda_centavos, campos.preco_locacao_centavos, campos.descricao, (d.observacoes as string | null) ?? null],
  );
  await c.query(
    `insert into public.acervo_status_historico (organization_id, peca_id, de, para, motivo) values ($1, $2, null, 'disponivel', 'cadastro')`,
    [org, pecaId],
  );
  const l = await pecaPorId(c, org, pecaId);
  return { peca: pecaDaLinha(l!) };
}

/** O lote inteiro na MESMA transação do `gravarPrevia`: uma peça falhou, nenhuma fica. */
async function aplicarCadastroLote(c: pg.PoolClient, org: string, d: Record<string, unknown>, fotos: string[]): Promise<Aplicado> {
  const pecas = (Array.isArray(d.pecas) ? d.pecas : []) as Array<Record<string, unknown>>;
  const { rows } = await c.query(
    `select codigo from public.catalog_products where organization_id = $1 and codigo = any($2::text[])`,
    [org, pecas.map((p) => String(p.codigo))],
  );
  const tomados = new Set((rows as Array<{ codigo: string }>).map((r) => r.codigo));
  const primeira = pecas.findIndex((p) => tomados.has(String(p.codigo)));
  if (primeira >= 0) {
    return mudou(`[peça ${primeira}] código ${String(pecas[primeira]!.codigo)} tomado depois da prévia. Faça a prévia de novo.`, { peca: primeira });
  }
  // O lote inteiro em 3 comandos, não 5 por peça: o banco fica fora da VPS (~120 ms por ida e volta) e 35 peças,
  // uma a uma, levavam ~22 s, mais que a espera do site (lote2, 04/12/2026). Mesmas linhas de aplicarCadastro.
  const publicar = d.publicar === true;
  const linhas = pecas.map((p) => {
    const pecaId = String(p.peca_id);
    const campos = {
      modelo: String(p.modelo),
      cor: String(p.cor),
      tamanho: String(p.tamanho),
      uso: p.uso as Uso,
      preco_venda_centavos: numeroOuNulo(p.preco_venda_centavos),
      preco_locacao_centavos: numeroOuNulo(p.preco_locacao_centavos),
      descricao: (p.descricao as string | null) ?? null,
    };
    const e = espelhoNoCatalogo(campos);
    return {
      id: pecaId,
      codigo: String(p.codigo),
      ...campos,
      observacoes: (p.observacoes as string | null) ?? null,
      nome_no_catalogo: e.nome,
      descricao_no_catalogo: e.descricao || null,
      preco_cents: e.preco_cents,
      fotos: fotos.filter((f) => f.startsWith(`${org}/${pecaId}/`)),
    };
  });
  const lote = JSON.stringify(linhas);
  await c.query(
    `insert into public.catalog_products
       (id, organization_id, codigo, nome, descricao, categoria, preco_cents, moeda, controla_estoque, quantidade, ativo, origem, fotos)
     select x.id, $1::uuid, x.codigo, x.nome_no_catalogo, x.descricao_no_catalogo, 'acervo', x.preco_cents, 'BRL', true, 1, $3::boolean, 'acervo', x.fotos
       from jsonb_to_recordset($2::jsonb)
         as x(id uuid, codigo text, nome_no_catalogo text, descricao_no_catalogo text, preco_cents bigint, fotos text[])`,
    [org, lote, publicar],
  );
  await c.query(
    `insert into public.acervo_pecas
       (id, organization_id, codigo, modelo, cor, tamanho, uso, preco_venda_cents, preco_locacao_cents, descricao, observacoes, publicada, publicada_em)
     select x.id, $1::uuid, x.codigo, x.modelo, x.cor, x.tamanho, x.uso, x.preco_venda_centavos, x.preco_locacao_centavos, x.descricao,
            x.observacoes, $3::boolean, case when $3::boolean then now() end
       from jsonb_to_recordset($2::jsonb)
         as x(id uuid, codigo text, modelo text, cor text, tamanho text, uso text, preco_venda_centavos bigint, preco_locacao_centavos bigint,
              descricao text, observacoes text)`,
    [org, lote, publicar],
  );
  await c.query(
    `insert into public.acervo_status_historico (organization_id, peca_id, de, para, motivo)
     select $1::uuid, x.id, null, 'disponivel', 'cadastro' from jsonb_to_recordset($2::jsonb) as x(id uuid)`,
    [org, lote],
  );
  return { publicadas: publicar, pecas: linhas.map((l) => ({ id: l.id, codigo: l.codigo })) };
}

/** Fotos (lote4), caminho de sempre: o comando único faz o mesmo; este fica para a prévia que ele não reconhecer. */
async function aplicarFotos(c: pg.PoolClient, org: string, d: Record<string, unknown>, fotos: string[]): Promise<Aplicado> {
  const { rows } = await c.query(
    `update public.catalog_products cp
        set fotos = case when $3::text = 'trocar' then $4::text[] else coalesce(cp.fotos, '{}'::text[]) || $4::text[] end
      where cp.organization_id = $1 and cp.id = $2
      returning cp.id, cp.codigo, cardinality(cp.fotos) as n`,
    [org, String(d.peca_id), String(d.modo), fotos],
  );
  const r = rows[0] as { id: string; codigo: string; n: number } | undefined;
  if (r) return { peca: { id: r.id, codigo: r.codigo, fotos: Number(r.n) } };
  if (!(await pecaPorId(c, org, String(d.peca_id)))) return falha("peca_inexistente", 404, "A peça não existe mais.");
  return mudou("A peça mudou depois da prévia. Faça a prévia de novo.");
}

async function aplicarPublicar(c: pg.PoolClient, org: string, d: Record<string, unknown>): Promise<Aplicado> {
  const l = await pecaPorId(c, org, String(d.peca_id), true);
  if (!l) return falha("peca_inexistente", 404, "A peça não existe mais.");
  if ((l.publicada === true) !== (d.de === true)) return mudou("A publicação da peça mudou depois da prévia.");
  if (d.para === true && l.status === "vendida") return mudou("A peça foi vendida depois da prévia.");
  await c.query(
    `update public.acervo_pecas set publicada = $3, publicada_em = case when $3 then now() else null end
      where organization_id = $1 and id = $2`,
    [org, l.id, d.para === true],
  );
  await c.query(`update public.catalog_products set ativo = $3 where organization_id = $1 and id = $2`, [org, l.id, d.para === true]);
  return { peca: pecaDaLinha((await pecaPorId(c, org, l.id))!) };
}

async function aplicarStatus(c: pg.PoolClient, org: string, d: Record<string, unknown>): Promise<Aplicado> {
  const l = await pecaPorId(c, org, String(d.peca_id), true);
  if (!l) return falha("peca_inexistente", 404, "A peça não existe mais.");
  if (l.status !== d.de) return mudou(`O status da peça mudou depois da prévia (agora: ${String(l.status)}).`);
  const para = d.para as Status;
  const publicada = d.despublica === true ? false : l.publicada === true;
  await c.query(
    `update public.acervo_pecas
        set status = $3, vezes_alugada = vezes_alugada + $4, publicada = $5,
            publicada_em = case when $5 then publicada_em else null end
      where organization_id = $1 and id = $2`,
    [org, l.id, para, d.conta_aluguel === true ? 1 : 0, publicada],
  );
  await c.query(
    `insert into public.acervo_status_historico (organization_id, peca_id, de, para, motivo) values ($1, $2, $3, $4, $5)`,
    [org, l.id, d.de, para, (d.motivo as string | null) ?? null],
  );
  await c.query(
    `update public.catalog_products set quantidade = $3, ativo = $4 where organization_id = $1 and id = $2`,
    [org, l.id, para === "disponivel" ? 1 : 0, publicada],
  );
  return { peca: pecaDaLinha((await pecaPorId(c, org, l.id))!) };
}

async function aplicarReserva(c: pg.PoolClient, org: string, d: Record<string, unknown>): Promise<Aplicado> {
  const l = await pecaPorId(c, org, String(d.peca_id), true);
  if (!l) return falha("peca_inexistente", 404, "A peça não existe mais.");
  if (l.status === "vendida" || l.vendida_com_entrega_em != null) return mudou("A peça foi vendida depois da prévia.");
  const retirada = String(d.retirada);
  const devolucao = String(d.devolucao);
  const ocupada = await conflitos(c, org, l.id, retirada, devolucao);
  if (ocupada.length > 0) return mudou("A peça foi reservada nesse período depois da prévia.", { conflitos: ocupada });
  const { rows } = await c.query(
    `insert into public.acervo_reservas (organization_id, peca_id, data_evento, retirada, devolucao, cliente, observacoes)
     values ($1, $2, $3::date, $4::date, $5::date, $6, $7)
     returning id`,
    [org, l.id, d.data_evento, retirada, devolucao, (d.cliente as string | null) ?? null, (d.observacoes as string | null) ?? null],
  );
  return {
    reserva: {
      reserva_id: (rows[0] as { id: string }).id,
      codigo: l.codigo,
      data_evento: d.data_evento,
      retirada,
      devolucao,
      cliente: (d.cliente as string | null) ?? null,
      status: "ativa",
    },
  };
}

async function aplicarCancelarReserva(c: pg.PoolClient, org: string, d: Record<string, unknown>): Promise<Aplicado> {
  const { rows } = await c.query(
    `update public.acervo_reservas set status = 'cancelada', cancelada_em = now()
      where organization_id = $1 and id = $2 and status = 'ativa'
      returning id`,
    [org, d.reserva_id],
  );
  if (rows.length === 0) return mudou("A reserva já não está ativa.");
  return { reserva: { reserva_id: d.reserva_id, codigo: d.codigo, data_evento: d.data_evento, status: "cancelada" } };
}

async function aplicarDatasReserva(c: pg.PoolClient, org: string, d: Record<string, unknown>): Promise<Aplicado> {
  const antes = d.antes as { retirada: string; devolucao: string };
  const depois = d.depois as { retirada: string; devolucao: string };
  const { rows } = await c.query(
    `select id, peca_id, status, retirada::text, devolucao::text from public.acervo_reservas
      where organization_id = $1 and id = $2 for update`,
    [org, d.reserva_id],
  );
  const r = rows[0] as { id: string; peca_id: string; status: string; retirada: string; devolucao: string } | undefined;
  if (!r || r.status !== "ativa") return mudou("A reserva já não está ativa.");
  if (r.retirada !== antes.retirada || r.devolucao !== antes.devolucao) return mudou("As datas da reserva mudaram depois da prévia.");
  await pecaPorId(c, org, r.peca_id, true); // a mesma trava da reserva nova: duas escritas na peça não se cruzam
  const ocupada = await conflitos(c, org, r.peca_id, depois.retirada, depois.devolucao, r.id);
  if (ocupada.length > 0) return mudou("A peça foi reservada nesse período depois da prévia.", { conflitos: ocupada });
  await c.query(
    `update public.acervo_reservas set retirada = $3::date, devolucao = $4::date where organization_id = $1 and id = $2`,
    [org, r.id, depois.retirada, depois.devolucao],
  );
  return { reserva: { reserva_id: r.id, codigo: d.codigo, data_evento: d.data_evento, ...depois, status: "ativa" } };
}

async function aplicarVendaComEntrega(c: pg.PoolClient, org: string, d: Record<string, unknown>): Promise<Aplicado> {
  const l = await pecaPorId(c, org, String(d.peca_id), true);
  if (!l) return falha("peca_inexistente", 404, "A peça não existe mais.");
  if ((l.vendida_com_entrega_em != null) !== d.de) return mudou("A marca de venda da peça mudou depois da prévia.");
  const marcar = d.marcar === true;
  const publicada = d.despublica === true ? false : l.publicada === true;
  await c.query(
    `update public.acervo_pecas
        set vendida_com_entrega_em = case when $3 then now() else null end, publicada = $4,
            publicada_em = case when $4 then publicada_em else null end
      where organization_id = $1 and id = $2`,
    [org, l.id, marcar, publicada],
  );
  if (d.despublica === true) {
    await c.query(`update public.catalog_products set ativo = false where organization_id = $1 and id = $2`, [org, l.id]);
  }
  return { peca: pecaDaLinha((await pecaPorId(c, org, l.id))!) };
}

/**
 * O gravar do lote em UM comando (lote3): trava a prévia; se já foi gravada, devolve o que gravou; se é um lote
 * pendente no formato novo, confere os códigos, grava catálogo, peças e histórico (em cadeia, por causa das chaves
 * estrangeiras) e marca a prévia. Um comando é uma transação: tudo ou nada. O banco fica a ~120 ms da VPS.
 */
const SQL_GRAVAR_NUMA_IDA = `with p as (
    select id, acao, dados, coalesce(fotos, '{}'::text[]) as fotos, gravada_em, resultado, (expira_em <= now()) as vencida
      from public.acervo_previas where organization_id = $1::uuid and id = $2::uuid
       for update
  ),
  pronta as (
    select p.id, p.dados, coalesce((p.dados->>'publicar')::boolean, false) as publicar from p
     where p.acao = 'cadastro_lote' and p.gravada_em is null and not p.vencida
       and jsonb_typeof(p.dados->'pecas') = 'array'
       and not exists (select 1 from jsonb_array_elements(p.dados->'pecas') e where not (e ? 'nome_no_catalogo'))
  ),
  lote as (
    select e.n, e.v from pronta, jsonb_array_elements(pronta.dados->'pecas') with ordinality as e(v, n)
  ),
  tomado as (
    select l.n, l.v->>'codigo' as codigo from lote l
      join public.catalog_products cp on cp.organization_id = $1::uuid and cp.codigo = l.v->>'codigo'
     order by l.n limit 1
  ),
  ins_catalogo as (
    insert into public.catalog_products
      (id, organization_id, codigo, nome, descricao, categoria, preco_cents, moeda, controla_estoque, quantidade, ativo, origem, fotos)
    select (l.v->>'peca_id')::uuid, $1::uuid, l.v->>'codigo', l.v->>'nome_no_catalogo', l.v->>'descricao_no_catalogo', 'acervo',
           (l.v->>'preco_cents')::bigint, 'BRL', true, 1, pronta.publicar, 'acervo',
           array(select jsonb_array_elements_text(coalesce(l.v->'fotos', '[]'::jsonb)))
      from lote l, pronta
     where not exists (select 1 from tomado)
    returning id
  ),
  ins_pecas as (
    insert into public.acervo_pecas
      (id, organization_id, codigo, modelo, cor, tamanho, uso, preco_venda_cents, preco_locacao_cents, descricao, observacoes,
       publicada, publicada_em)
    select c.id, $1::uuid, l.v->>'codigo', l.v->>'modelo', l.v->>'cor', l.v->>'tamanho', l.v->>'uso',
           (l.v->>'preco_venda_centavos')::bigint, (l.v->>'preco_locacao_centavos')::bigint, l.v->>'descricao', l.v->>'observacoes',
           pronta.publicar, case when pronta.publicar then now() end
      from ins_catalogo c join lote l on (l.v->>'peca_id')::uuid = c.id, pronta
    returning id
  ),
  ins_historico as (
    insert into public.acervo_status_historico (organization_id, peca_id, de, para, motivo)
    select $1::uuid, id, null, 'disponivel', 'cadastro' from ins_pecas
    returning 1
  ),
  novo_lote as (
    select jsonb_build_object(
             'publicadas', pronta.publicar,
             'pecas', jsonb_agg(jsonb_build_object('id', l.v->>'peca_id', 'codigo', l.v->>'codigo') order by l.n)) as r
      from pronta, lote l
     where exists (select 1 from ins_pecas)
     group by pronta.publicar
  ),
  fotos_pronta as (
    select (p.dados->>'peca_id')::uuid as peca_id, p.dados->>'modo' as modo, p.fotos as novas from p
     where p.acao = 'fotos' and p.gravada_em is null and not p.vencida
  ),
  fotos_upd as (
    update public.catalog_products cp
       set fotos = case when f.modo = 'trocar' then f.novas else coalesce(cp.fotos, '{}'::text[]) || f.novas end
      from fotos_pronta f
     where cp.organization_id = $1::uuid and cp.id = f.peca_id
    returning cp.id, cp.codigo, cardinality(cp.fotos) as n
  ),
  novo_fotos as (
    select jsonb_build_object('peca', jsonb_build_object('id', id, 'codigo', codigo, 'fotos', n)) as r from fotos_upd
  ),
  novo as (
    select r from novo_lote union all select r from novo_fotos
  ),
  marca as (
    update public.acervo_previas a set gravada_em = now(), resultado = novo.r
      from novo where a.organization_id = $1::uuid and a.id = $2::uuid
    returning 1
  )
select p.acao, p.gravada_em, p.resultado, p.vencida, exists (select 1 from pronta) or exists (select 1 from fotos_pronta) as pronta,
       (select n from tomado) as tomado, (select codigo from tomado) as tomado_codigo,
       (select count(*) from ins_historico) as gravadas, (select r from novo) as novo, (select count(*) from marca) as marcadas,
       exists (select 1 from public.catalog_products cp join fotos_pronta f on cp.organization_id = $1::uuid and cp.id = f.peca_id)
         as fotos_peca_existe
  from p`;

type LidoNumaIda = {
  acao: AcaoDaPrevia;
  gravada_em: Date | null;
  resultado: Record<string, unknown> | null;
  vencida: boolean;
  pronta: boolean;
  tomado: string | number | null;
  tomado_codigo: string | null;
  gravadas: string | number;
  novo: Record<string, unknown> | null;
  marcadas: string | number;
  fotos_peca_existe: boolean;
};

/** Só a ação (texto) = prévia pendente de outra ação, ou lote do formato antigo: segue pelo caminho da ação. */
async function gravarNumaIda(db: Consulta, org: string, idPrevia: string): Promise<Gravado | Falha | AcaoDaPrevia> {
  let r: LidoNumaIda | undefined;
  try {
    r = (await db.query(SQL_GRAVAR_NUMA_IDA, [org, idPrevia])).rows[0] as LidoNumaIda | undefined;
  } catch (e) {
    if ((e as { code?: string }).code === "23505") return mudou("O código foi tomado depois da prévia. Faça a prévia de novo.");
    throw e;
  }
  if (!r) return falha("previa_inexistente", 404, "Não achei essa prévia.");
  if (r.gravada_em) return { ok: true, acao: r.acao, repetido: true, ...(r.resultado ?? {}) };
  if (r.vencida) return falha("previa_vencida", 410, `A prévia vale ${VALIDADE_DA_PREVIA_MINUTOS} minutos. Faça de novo.`);
  if (!r.pronta) return r.acao;
  if (r.acao === "fotos") {
    if (Number(r.marcadas) === 1 && r.novo) return { ok: true, acao: r.acao, repetido: false, ...r.novo };
    if (!r.fotos_peca_existe) return falha("peca_inexistente", 404, "A peça não existe mais.");
    return mudou("A peça mudou depois da prévia. Faça a prévia de novo.");
  }
  if (r.tomado != null) {
    const i = Number(r.tomado) - 1;
    return mudou(`[peça ${i}] código ${String(r.tomado_codigo)} tomado depois da prévia. Faça a prévia de novo.`, { peca: i });
  }
  if (Number(r.gravadas) < 1 || Number(r.marcadas) !== 1 || !r.novo) throw new Error("lote sem peças gravadas no comando único");
  return { ok: true, acao: r.acao, repetido: false, ...r.novo };
}

/**
 * O gravar do excluir e do editar (lote7), de uma peça ou de um lote, numa ida só ao banco.
 *
 * Por que não um comando só, como o do cadastro em lote: a conferência de reserva tem de ver o banco DEPOIS da trava
 * na peça. Num comando só, o Postgres lê tudo com a foto do começo do comando; uma reserva gravada enquanto o comando
 * esperava a trava não apareceria, e o `on delete cascade` a levaria junto. Por isso vão TRÊS comandos num envio só
 * (consulta simples, sem parâmetros; o Postgres roda os três numa transação implícita e cada um com foto nova):
 *   1. trava a prévia;  2. trava as peças dela (por id, sempre na mesma ordem);  3. confere tudo e grava.
 * Erro em qualquer um desfaz os três. A reserva nova trava a peça antes de gravar (`aplicarReserva`), então depois do
 * passo 2 nenhuma entra. Sem parâmetros, a organização e o id da prévia entram no texto: os dois só passam se forem
 * uuid (`UUID`), e o resto sai da própria prévia, dentro do banco.
 *
 * O caminho de antes do excluir era begin, prévia, trava da peça, delete, marca e commit: 6 idas de ~120 ms (o banco
 * fica fora da VPS), os ~735 ms medidos no log da loja em 07/12.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOTE_DA_PREVIA = `case when p.acao in ('excluir') then jsonb_build_array(p.dados) else coalesce(p.dados->'pecas', '[]'::jsonb) end`;

function travas(org: string, id: string): string {
  return `-- acervo lote7: gravar com trava
select 1 from public.acervo_previas where organization_id = '${org}'::uuid and id = '${id}'::uuid for update;
select ap.id from public.acervo_pecas ap
 where ap.organization_id = '${org}'::uuid
   and ap.id in (select (e.v->>'peca_id')::uuid
                   from public.acervo_previas p, jsonb_array_elements(${LOTE_DA_PREVIA}) as e(v)
                  where p.organization_id = '${org}'::uuid and p.id = '${id}'::uuid and p.gravada_em is null
                    and p.acao in ('excluir', 'excluir_lote', 'editar', 'editar_lote'))
 order by ap.id
   for update of ap;`;
}

/** As partes comuns do passo 3: a prévia, o lote dela e a marca de gravada (só quando o `novo` existe). */
function passo3(org: string, id: string, acoes: string, meio: string, fim: string): string {
  return `
with p as (
    select id, acao, dados, gravada_em, resultado, (expira_em <= now()) as vencida
      from public.acervo_previas where organization_id = '${org}'::uuid and id = '${id}'::uuid
  ),
  pronta as (select p.* from p where p.acao in (${acoes}) and p.gravada_em is null and not p.vencida),
  lote as (
    select e.n, e.v, (e.v->>'peca_id')::uuid as id, e.v->>'codigo' as codigo
      from pronta p, jsonb_array_elements(${LOTE_DA_PREVIA}) with ordinality as e(v, n)
  ),${meio},
  marca as (
    update public.acervo_previas a set gravada_em = now(), resultado = novo.r
      from novo where a.organization_id = '${org}'::uuid and a.id = '${id}'::uuid
    returning 1
  )
select p.acao, p.gravada_em, p.resultado, p.vencida, exists (select 1 from pronta) as pronta,
       (select coalesce(jsonb_agg(codigo order by n), '[]'::jsonb) from estado where not existe) as sumidas,
       (select coalesce(jsonb_agg(codigo order by n), '[]'::jsonb) from estado where existe and barrada) as barradas,
       (select r from novo) as novo, (select count(*) from marca) as marcadas,
       ${fim}
  from p;`;
}

/** Excluir: some quem não existe; barra quem teve reserva (até cancelada), venda, locação ou entrega depois. */
function sqlDoExcluir(org: string, id: string): string {
  return passo3(
    org,
    id,
    "'excluir', 'excluir_lote'",
    `
  estado as (
    select l.n, l.id, l.codigo, ap.id is not null as existe,
           coalesce(ap.status = 'vendida' or ap.vezes_alugada > 0 or ap.vendida_com_entrega_em is not null
                    or exists (select 1 from public.acervo_reservas r where r.organization_id = '${org}'::uuid and r.peca_id = l.id), false) as barrada
      from lote l left join public.acervo_pecas ap on ap.organization_id = '${org}'::uuid and ap.id = l.id
  ),
  pode as (select exists (select 1 from lote) and not exists (select 1 from estado where not existe or barrada) as ok),
  -- O catálogo leva junto, pelo on delete cascade, a peça, o histórico de status e as apresentações. As fotos
  -- guardadas ficam (como no excluir de uma peça do lote4).
  apagadas as (
    delete from public.catalog_products cp using lote l, pode
     where pode.ok and cp.organization_id = '${org}'::uuid and cp.id = l.id
    returning cp.id
  ),
  novo as (
    select case when pr.acao = 'excluir'
                then jsonb_build_object('peca', (select jsonb_build_object('id', l.id, 'codigo', l.codigo, 'excluida', true) from lote l order by l.n limit 1))
                else jsonb_build_object('excluidas', (select count(*) from lote),
                                        'pecas', (select jsonb_agg(jsonb_build_object('id', l.id, 'codigo', l.codigo) order by l.n) from lote l))
           end as r
      from pronta pr, pode where pode.ok
  )`,
    // Defesa: com as travas, o delete leva todas; se não levou, o erro desfaz o envio inteiro.
    `case when (select ok from pode) and (select count(*) from apagadas) <> (select count(*) from lote)
            then ('acervo: o excluir apagou ' || (select count(*) from apagadas) || ' de ' || (select count(*) from lote))::int end as conferencia`,
  );
}

/** Editar: some quem não existe; barra a vendida e a que mudou desde a prévia (qualquer um dos 8 campos). */
function sqlDoEditar(org: string, id: string): string {
  const igual = (coluna: string, campo: string, tipo = "") =>
    `ap.${coluna} is not distinct from (l.v->'antes'->>'${campo}')${tipo}`;
  return passo3(
    org,
    id,
    "'editar', 'editar_lote'",
    `
  estado as (
    select l.n, l.id, l.codigo, ap.id is not null as existe, coalesce(ap.status = 'vendida', false) as vendida,
           coalesce(not (${igual("modelo", "modelo")} and ${igual("cor", "cor")} and ${igual("tamanho", "tamanho")}
                         and ${igual("uso", "uso")} and ${igual("preco_venda_cents", "preco_venda_centavos", "::bigint")}
                         and ${igual("preco_locacao_cents", "preco_locacao_centavos", "::bigint")}
                         and ${igual("descricao", "descricao")} and ${igual("observacoes", "observacoes")}), false)
             or coalesce(ap.status = 'vendida', false) as barrada
      from lote l left join public.acervo_pecas ap on ap.organization_id = '${org}'::uuid and ap.id = l.id
  ),
  pode as (select exists (select 1 from lote) and not exists (select 1 from estado where not existe or barrada) as ok),
  pecas_upd as (
    update public.acervo_pecas ap
       set modelo = l.v->'depois'->>'modelo', cor = l.v->'depois'->>'cor', tamanho = l.v->'depois'->>'tamanho',
           uso = l.v->'depois'->>'uso',
           preco_venda_cents = (l.v->'depois'->>'preco_venda_centavos')::bigint,
           preco_locacao_cents = (l.v->'depois'->>'preco_locacao_centavos')::bigint,
           descricao = l.v->'depois'->>'descricao', observacoes = l.v->'depois'->>'observacoes', updated_at = now()
      from lote l, pode
     where pode.ok and ap.organization_id = '${org}'::uuid and ap.id = l.id
    returning ap.id
  ),
  -- O espelho no catálogo (nome, descrição e preço), já calculado na prévia por espelhoNoCatalogo.
  catalogo_upd as (
    update public.catalog_products cp
       set nome = l.v->>'nome_no_catalogo', descricao = l.v->>'descricao_no_catalogo', preco_cents = (l.v->>'preco_cents')::bigint
      from lote l, pode
     where pode.ok and cp.organization_id = '${org}'::uuid and cp.id = l.id
    returning cp.id
  ),
  novo as (
    select case when pr.acao = 'editar'
                then jsonb_build_object('peca', (select jsonb_build_object('id', l.id, 'codigo', l.codigo, 'muda', l.v->'muda') from lote l order by l.n limit 1))
                else jsonb_build_object('editadas', (select count(*) from lote),
                                        'pecas', (select jsonb_agg(jsonb_build_object('id', l.id, 'codigo', l.codigo, 'muda', l.v->'muda') order by l.n) from lote l))
           end as r
      from pronta pr, pode where pode.ok
  )`,
    `(select coalesce(jsonb_agg(codigo order by n), '[]'::jsonb) from estado where existe and vendida) as vendidas,
       case when (select ok from pode) and ((select count(*) from pecas_upd) <> (select count(*) from lote)
                                             or (select count(*) from catalogo_upd) <> (select count(*) from lote))
            then ('acervo: o editar mudou ' || (select count(*) from pecas_upd) || ' de ' || (select count(*) from lote))::int end as conferencia`,
  );
}

type LidoComTrava = {
  acao: AcaoDaPrevia;
  gravada_em: Date | null;
  resultado: Record<string, unknown> | null;
  vencida: boolean;
  pronta: boolean;
  sumidas: string[];
  barradas: string[];
  vendidas?: string[];
  novo: Record<string, unknown> | null;
  marcadas: string | number;
};

async function gravarComTrava(db: Consulta, org: string, idPrevia: string, acao: AcaoDaPrevia): Promise<Gravado | Falha> {
  if (!UUID.test(org) || !UUID.test(idPrevia)) return falha("previa_inexistente", 404, "Não achei essa prévia.");
  const excluir = acao === "excluir" || acao === "excluir_lote";
  const texto = travas(org, idPrevia) + (excluir ? sqlDoExcluir(org, idPrevia) : sqlDoEditar(org, idPrevia));
  const resultado = (await db.query(texto)) as unknown as { rows: unknown[] } | Array<{ rows: unknown[] }>;
  const ultimo = Array.isArray(resultado) ? resultado[resultado.length - 1] : resultado;
  const r = ultimo?.rows[0] as LidoComTrava | undefined;
  if (!r) return falha("previa_inexistente", 404, "Não achei essa prévia.");
  if (r.gravada_em) return { ok: true, acao: r.acao, repetido: true, ...(r.resultado ?? {}) };
  if (r.vencida) return falha("previa_vencida", 410, `A prévia vale ${VALIDADE_DA_PREVIA_MINUTOS} minutos. Faça de novo.`);
  if (!r.pronta) throw new Error(`acervo: prévia ${r.acao} no gravar de ${acao}`);
  if (Number(r.marcadas) === 1 && r.novo) return { ok: true, acao: r.acao, repetido: false, ...r.novo };
  const uma = r.acao === "excluir" || r.acao === "editar";
  if (r.sumidas.length > 0) {
    return uma ? falha("peca_inexistente", 404, "A peça não existe mais.") : falha("peca_inexistente", 404, `Não existem mais: ${r.sumidas.join(", ")}.`, { codigos: r.sumidas });
  }
  if (excluir) {
    return mudou(uma ? "A peça ganhou reserva ou venda depois da prévia." : `Ganharam reserva ou venda depois da prévia: ${r.barradas.join(", ")}. Nenhuma peça saiu.`, uma ? undefined : { codigos: r.barradas });
  }
  const vendidas = r.vendidas ?? [];
  if (vendidas.length > 0 && uma) return mudou("A peça foi vendida depois da prévia.");
  return mudou(
    uma ? "A peça mudou depois da prévia. Faça a prévia de novo." : `Mudaram depois da prévia: ${r.barradas.join(", ")}. Nada foi gravado; faça a prévia de novo.`,
    uma ? undefined : { codigos: r.barradas },
  );
}

export async function gravarPrevia(db: Db, org: string, idPrevia: string): Promise<Gravado | Falha> {
  const lembrada = ACAO_DA_PREVIA.get(idPrevia);
  if (lembrada !== undefined && ACOES_COM_TRAVA.has(lembrada)) return gravarComTrava(db, org, idPrevia, lembrada);
  if (lembrada === undefined || ACOES_NUMA_IDA.has(lembrada)) {
    const numaIda = await gravarNumaIda(db, org, idPrevia);
    if (typeof numaIda !== "string") return numaIda;
    // Prévia deste tipo que outro processo guardou (ou de antes de reiniciar): mais uma ida, a do tipo dela.
    if (ACOES_COM_TRAVA.has(numaIda)) return gravarComTrava(db, org, idPrevia, numaIda);
  }
  const c = await db.connect();
  try {
    await c.query("begin");
    const { rows } = await c.query(
      `select id, acao, dados, fotos, gravada_em, resultado, (expira_em <= now()) as vencida
         from public.acervo_previas where organization_id = $1 and id = $2 for update`,
      [org, idPrevia],
    );
    const p = rows[0] as { acao: AcaoDaPrevia; dados: Record<string, unknown>; fotos: string[] | null; gravada_em: Date | null; resultado: Record<string, unknown> | null; vencida: boolean } | undefined;
    if (!p) {
      await c.query("rollback");
      return falha("previa_inexistente", 404, "Não achei essa prévia.");
    }
    if (p.gravada_em) {
      await c.query("commit");
      return { ok: true, acao: p.acao, repetido: true, ...(p.resultado ?? {}) };
    }
    if (p.vencida) {
      await c.query("rollback");
      return falha("previa_vencida", 410, `A prévia vale ${VALIDADE_DA_PREVIA_MINUTOS} minutos. Faça de novo.`);
    }
    const r =
      p.acao === "cadastro" ? await aplicarCadastro(c, org, p.dados, p.fotos ?? [])
      : p.acao === "cadastro_lote" ? await aplicarCadastroLote(c, org, p.dados, p.fotos ?? [])
      : p.acao === "publicar" ? await aplicarPublicar(c, org, p.dados)
      : p.acao === "status" ? await aplicarStatus(c, org, p.dados)
      : p.acao === "reserva" ? await aplicarReserva(c, org, p.dados)
      : p.acao === "datas_reserva" ? await aplicarDatasReserva(c, org, p.dados)
      : p.acao === "venda_com_entrega" ? await aplicarVendaComEntrega(c, org, p.dados)
      : p.acao === "fotos" ? await aplicarFotos(c, org, p.dados, p.fotos ?? [])
      : p.acao === "cancelar_reserva" ? await aplicarCancelarReserva(c, org, p.dados)
      : falha("acao_desconhecida", 500, `Prévia de ação que este caminho não grava: ${p.acao}.`);
    if (ehFalha(r)) {
      await c.query("rollback");
      return r;
    }
    await c.query(`update public.acervo_previas set gravada_em = now(), resultado = $2::jsonb where id = $1`, [idPrevia, JSON.stringify(r)]);
    await c.query("commit");
    return { ok: true, acao: p.acao, repetido: false, ...r };
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    if ((e as { code?: string }).code === "23505") return mudou("O código foi tomado depois da prévia. Faça a prévia de novo.");
    throw e;
  } finally {
    c.release();
  }
}

// ── leituras (sem prévia, sem "sim") ─────────────────────────────────────────

export interface FiltroDePecas {
  codigo?: string | null;
  modelo?: string | null;
  cor?: string | null;
  tamanho?: string | null;
  uso?: Uso | null;
  status?: Status | null;
  publicada?: boolean | null;
  limite?: number | null;
}

function filtroSql(f: FiltroDePecas, args: unknown[]): string {
  const partes: string[] = [];
  const add = (sql: string, v: unknown) => {
    args.push(v);
    partes.push(sql.replace("?", `$${args.length}`));
  };
  const codigo = f.codigo ? normalizarCodigo(f.codigo) : null;
  if (f.codigo) add("ap.codigo = ?", codigo ?? "");
  const like = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  if (limparTexto(f.modelo)) add("ap.modelo ilike ?", like(limparTexto(f.modelo)!));
  if (limparTexto(f.cor)) add("ap.cor ilike ?", like(limparTexto(f.cor)!));
  if (limparTexto(f.tamanho)) add("lower(ap.tamanho) = lower(?)", limparTexto(f.tamanho));
  if (f.uso) add("ap.uso = ?", f.uso);
  if (f.status) add("ap.status = ?", f.status);
  if (typeof f.publicada === "boolean") add("ap.publicada = ?", f.publicada);
  return partes.map((p) => ` and ${p}`).join("");
}

export async function consultar(db: Consulta, org: string, f: FiltroDePecas, agora: Date = new Date()) {
  const args: unknown[] = [org];
  const onde = filtroSql(f, args);
  const limite = Math.min(Math.max(f.limite ?? 50, 1), 200);
  const { rows } = await db.query(`${SELECT_PECA} where ap.organization_id = $1${onde} order by ap.codigo limit ${limite}`, args);
  const pecas = (rows as LinhaDaPeca[]).map(pecaDaLinha);
  if (!f.codigo) return { ok: true as const, pecas, total: pecas.length };
  const l = rows[0] as LinhaDaPeca | undefined;
  if (!l) return { ok: true as const, pecas: [], total: 0 };
  const fuso = await fusoDaOrganizacao(db, org).catch(() => FUSO_PADRAO);
  const [{ rows: historico }, { rows: reservas }] = await Promise.all([
    db.query(
      `select de, para, motivo, created_at from public.acervo_status_historico
        where organization_id = $1 and peca_id = $2 order by created_at desc limit 20`,
      [org, l.id],
    ),
    db.query(
      `select id as reserva_id, data_evento::text, retirada::text, devolucao::text, cliente
         from public.acervo_reservas
        where organization_id = $1 and peca_id = $2 and status = 'ativa' and devolucao >= $3::date
        order by retirada`,
      [org, l.id, hojeNoFuso(agora, fuso)],
    ),
  ]);
  return { ok: true as const, pecas, total: pecas.length, historico, reservas };
}

export async function disponibilidade(db: Consulta, org: string, dataEvento: string, f: FiltroDePecas) {
  if (!dataValida(dataEvento)) return falha("data_invalida", 422, "A data do evento vai no formato AAAA-MM-DD.");
  const fuso = await fusoDaOrganizacao(db, org).catch(() => FUSO_PADRAO);
  const janela = janelaDaReserva(dataEvento, fuso);
  const args: unknown[] = [org];
  const onde = filtroSql({ ...f, uso: null, status: null }, args);
  const limite = Math.min(Math.max(f.limite ?? 100, 1), 200);
  args.push(janela.retirada, janela.devolucao);
  const r = args.length;
  const { rows } = await db.query(
    `select q.*, (
        select coalesce(json_agg(json_build_object('data_evento', x.data_evento::text, 'retirada', x.retirada::text, 'devolucao', x.devolucao::text) order by x.retirada), '[]'::json)
          from public.acervo_reservas x
         where x.organization_id = q.org and x.peca_id = q.id and x.status = 'ativa'
           and x.retirada <= $${r}::date and x.devolucao >= $${r - 1}::date
      ) as ocupada_por
       from (${SELECT_PECA.replace("select ap.id,", "select ap.organization_id as org, ap.id,")}
              where ap.organization_id = $1 and ap.uso in ('locacao', 'ambos') and ap.status <> 'vendida' and ap.vendida_com_entrega_em is null${onde}
              order by ap.codigo limit ${limite}) q`,
    args,
  );
  const pecas = (rows as Array<LinhaDaPeca & { ocupada_por: unknown[] }>).map((l) => ({
    ...pecaDaLinha(l),
    livre: (l.ocupada_por ?? []).length === 0,
    ocupada_por: l.ocupada_por ?? [],
  }));
  return { ok: true as const, data_evento: dataEvento, ...janela, pecas, livres: pecas.filter((p) => p.livre).length };
}

/**
 * Fork elllo (email1): O E-MAIL DA ASSISTENTE — chave por organização e configuração.
 *
 * ─── Liga por organização ────────────────────────────────────────────────────
 *
 * `EMAIL_DA_HELO_ORGS` (uuids separados por vírgula). Vazia = a ferramenta não
 * existe em turno nenhum, e o resto do CRM segue byte a byte igual.
 *
 * ─── Por que a chave do provedor vem de ARQUIVO, e não do banco nem do .env ──
 *
 * O CRM já tem a "conta Resend da organização" (`lib/email/resend-da-organizacao.ts`),
 * mas ao conectar ela LISTA os domínios da conta para conferir o remetente — e uma
 * chave restrita a envio ("Sending access", presa a um domínio) não lista nada: a
 * tela recusaria a chave certa. A chave mínima é a mais segura, então quem cede é
 * o caminho: o arquivo é montado só leitura no contêiner do worker e lido a cada
 * envio. Nada da chave passa por `.env`, banco, log ou retorno de ferramenta.
 *
 * ─── Por que o TEXTO mora num arquivo de configuração ────────────────────────
 *
 * Remetente, assinatura, modelo, links permitidos e frases proibidas são da
 * ORGANIZAÇÃO, não do produto: no código eles virariam marca de cliente dentro
 * da imagem (o `tests/unit/branding.test.ts` existe para isso não acontecer) e
 * cada vírgula do modelo custaria uma imagem nova. O código só aplica as regras.
 *
 * Nada aqui lança: configuração ausente ou malformada vira `null` com motivo, e
 * a ferramenta responde ao modelo que o e-mail está indisponível.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

/** Pasta padrão no contêiner (montagem só leitura). */
export const PASTA_PADRAO = "/run/email-da-helo";

function listaDeOrgs(valor: string | undefined): string[] {
  return (valor ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
}

/** A organização tem o e-mail da assistente ligado? */
export function emailDaHeloLigado(orgId: string, fonte: NodeJS.ProcessEnv = process.env): boolean {
  return listaDeOrgs(fonte.EMAIL_DA_HELO_ORGS).includes(orgId.toLowerCase());
}

/** Modo ensaio: gera, confere e registra como ensaio, mas NUNCA chama o provedor. */
export function emModoEnsaio(fonte: NodeJS.ProcessEnv = process.env): boolean {
  return (fonte.EMAIL_DA_HELO_ENSAIO ?? "").trim() === "1";
}

export function pastaDaConfig(fonte: NodeJS.ProcessEnv = process.env): string {
  const p = (fonte.EMAIL_DA_HELO_DIR ?? "").trim();
  return p === "" ? PASTA_PADRAO : p;
}

const enderecoSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[^@\s<>"',;]+@[^@\s<>"',;]+\.[a-z]{2,}$/, "endereço inválido");

const dataIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use AAAA-MM-DD");

export const configDoEmailSchema = z
  .object({
    remetente: z.object({
      nome: z.string().trim().min(1).max(80).refine((s) => !/[\r\n<>"]/.test(s), "nome com caractere de cabeçalho"),
      endereco: enderecoSchema,
    }),
    responder_para: enderecoSchema,
    copia_oculta: z.array(enderecoSchema).max(3).default([]),
    /** IANA. Saudação e "hoje" (limite diário) saem deste fuso. */
    fuso: z.string().trim().min(3).default("America/Sao_Paulo"),
    modelo: z.object({
      assunto: z.string().trim().min(1).max(200),
      corpo: z.string().trim().min(1).max(6000),
    }),
    /** Regras de escrita que vão à redação (não são conferidas pelo código). */
    orientacoes: z.array(z.string().trim().min(1).max(400)).max(30).default([]),
    /** Fecho fixo, posto pelo código no fim de TODO e-mail. */
    assinatura: z.string().trim().min(1).max(400),
    /** Domínios que podem aparecer no corpo. Qualquer outro link recusa o texto. */
    links_permitidos: z.array(z.string().trim().toLowerCase().min(3)).max(20).default([]),
    /** Trechos que só podem aparecer até a data (inclusive); depois viram proibidos. */
    trechos_com_validade: z
      .array(z.object({ texto: z.string().trim().min(3).max(200), ate: dataIso }))
      .max(20)
      .default([]),
    /** Expressões regulares (sem barras, sem flags; casam sem caixa) que recusam o texto. */
    proibido: z
      .array(z.object({ padrao: z.string().min(2).max(400), motivo: z.string().trim().min(3).max(200) }))
      .max(30)
      .default([]),
    limites: z
      .object({
        abordagens_por_destino: z.number().int().min(0).max(5).default(1),
        abordagens_por_dia: z.number().int().min(0).max(50).default(3),
        emails_por_dia: z.number().int().min(0).max(200).default(10),
      })
      .default({ abordagens_por_destino: 1, abordagens_por_dia: 3, emails_por_dia: 10 }),
  })
  .strict();

export type ConfigDoEmail = z.infer<typeof configDoEmailSchema>;

export type CargaDaConfig =
  | { ok: true; config: ConfigDoEmail }
  | { ok: false; motivo: "config_ausente" | "config_invalida"; detalhe?: string };

/** Lê `config.json` da pasta. Nunca lança. */
export async function carregarConfigDoEmail(fonte: NodeJS.ProcessEnv = process.env): Promise<CargaDaConfig> {
  let cru: string;
  try {
    cru = await readFile(path.join(pastaDaConfig(fonte), "config.json"), "utf8");
  } catch {
    return { ok: false, motivo: "config_ausente" };
  }
  let json: unknown;
  try {
    json = JSON.parse(cru);
  } catch {
    return { ok: false, motivo: "config_invalida", detalhe: "json" };
  }
  const parsed = configDoEmailSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      motivo: "config_invalida",
      detalhe: parsed.error.issues.map((i) => i.path.join(".")).join(", ").slice(0, 200),
    };
  }
  for (const p of parsed.data.proibido) {
    try {
      new RegExp(p.padrao, "iu");
    } catch {
      return { ok: false, motivo: "config_invalida", detalhe: `proibido: ${p.motivo}` };
    }
  }
  return { ok: true, config: parsed.data };
}

/**
 * A chave do provedor, lida do arquivo a cada envio (trocar a chave não pede
 * reinício). `null` = ausente ou curta demais. O valor NUNCA sai desta função
 * a não ser para o cliente do provedor.
 */
export async function lerChaveDoProvedor(fonte: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  try {
    const cru = (await readFile(path.join(pastaDaConfig(fonte), "resend-key"), "utf8")).trim();
    // Aceita o arquivo puro ou no formato CHAVE=valor (uma linha).
    const valor = cru.includes("=") ? cru.slice(cru.indexOf("=") + 1).trim() : cru;
    return valor.length >= 10 && !/\s/.test(valor) ? valor : null;
  } catch {
    return null;
  }
}

/**
 * Fork elllo (email1): as regras do TEXTO do e-mail que o código garante.
 *
 * O modelo escreve; daqui sai o que não pode depender de ele lembrar:
 *   - a saudação pela hora do fuso configurado (troca a 1ª linha, se for saudação);
 *   - trecho com validade vencida, frase proibida e link fora da lista RECUSAM o texto
 *     (o chamador pede uma segunda redação com o motivo, e desiste se repetir);
 *   - a assinatura fixa no fim;
 *   - o endereço só vale se apareceu na conversa ou no cadastro (nada inventado).
 *
 * Puro: sem I/O, sem relógio próprio (o "agora" vem de quem chama).
 */
import type { ConfigDoEmail } from "./config";

export function normalizarEmail(e: string): string {
  return e.trim().toLowerCase();
}

const EMAIL_NO_TEXTO = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/** Corta com aviso: quem lê sabe que faltou texto (nunca corta calado). */
export function cortarComAviso(t: string, teto: number): string {
  if (t.length <= teto) return t;
  return `${t.slice(0, teto).trimEnd()}\n\n[texto cortado: ${t.length - teto} caracteres a mais; original na caixa de e-mail]`;
}

/** Endereços que aparecem num texto livre (minúsculos, sem repetição). */
export function emailsNoTexto(texto: string): string[] {
  const achados = texto.match(EMAIL_NO_TEXTO) ?? [];
  return [...new Set(achados.map((e) => normalizarEmail(e).replace(/\.+$/, "")))];
}

/** Hora de parede (0-23) e data AAAA-MM-DD no fuso. Fuso inválido cai em São Paulo. */
export function horaEDataNoFuso(agora: Date, fuso: string): { hora: number; data: string } {
  const fmt = (tz: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(agora);
  let partes: Intl.DateTimeFormatPart[];
  try {
    partes = fmt(fuso);
  } catch {
    partes = fmt("America/Sao_Paulo");
  }
  const v = (t: string) => partes.find((p) => p.type === t)?.value ?? "00";
  return { hora: Number(v("hour")), data: `${v("year")}-${v("month")}-${v("day")}` };
}

export function saudacaoPelaHora(hora: number): "Bom dia!" | "Boa tarde!" | "Boa noite!" {
  if (hora >= 5 && hora < 12) return "Bom dia!";
  if (hora >= 12 && hora < 18) return "Boa tarde!";
  return "Boa noite!";
}

const SAUDACAO_NA_LINHA = /^\s*(ol[áa][,!]?\s*)?(bom dia|boa tarde|boa noite)\b[^\n]*$/i;

/** Troca a 1ª linha pela saudação certa quando ela é uma saudação de hora. */
export function corrigirSaudacao(corpo: string, saudacao: string): string {
  const linhas = corpo.split("\n");
  const i = linhas.findIndex((l) => l.trim() !== "");
  if (i === -1) return corpo;
  const linha = linhas[i] ?? "";
  if (SAUDACAO_NA_LINHA.test(linha) && linha.trim().length <= 40) {
    linhas[i] = saudacao;
    return linhas.join("\n");
  }
  return corpo;
}

/** Trechos cuja validade já passou na data (AAAA-MM-DD) dada. */
export function trechosVencidos(cfg: Pick<ConfigDoEmail, "trechos_com_validade">, hoje: string): string[] {
  return cfg.trechos_com_validade.filter((t) => hoje > t.ate).map((t) => t.texto);
}

const LINK = /\b((?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s)]*)?)/gi;

function dominioDoLink(link: string): string | null {
  const semEsquema = link.replace(/^https?:\/\//i, "");
  const host = semEsquema.split(/[/?#]/)[0]?.toLowerCase() ?? "";
  if (!host.includes(".")) return null;
  return host;
}

export type Recusa = { motivo: string; trecho?: string };

/**
 * Confere assunto + corpo. Devolve a PRIMEIRA recusa, ou `null` se passou.
 * Endereços de e-mail no texto não contam como link (a conversa cita o endereço).
 */
export function conferirTexto(
  cfg: Pick<ConfigDoEmail, "trechos_com_validade" | "proibido" | "links_permitidos">,
  texto: { assunto: string; corpo: string },
  hoje: string,
): Recusa | null {
  const tudo = `${texto.assunto}\n${texto.corpo}`;
  const minusculo = tudo.toLowerCase();
  for (const t of trechosVencidos(cfg, hoje)) {
    if (minusculo.includes(t.toLowerCase())) return { motivo: `o trecho "${t}" não vale mais`, trecho: t };
  }
  for (const p of cfg.proibido) {
    const m = new RegExp(p.padrao, "iu").exec(tudo);
    if (m) return { motivo: p.motivo, trecho: m[0].slice(0, 80) };
  }
  if (cfg.links_permitidos.length > 0) {
    const semEmails = tudo.replace(EMAIL_NO_TEXTO, " ");
    for (const m of semEmails.matchAll(LINK)) {
      const host = dominioDoLink(m[1] ?? "");
      if (host === null) continue;
      // Palavra com ponto que não é domínio (ex.: "R$ 1.500") não casa o regex; o
      // que casa e não termina num domínio permitido é recusado.
      const ok = cfg.links_permitidos.some((d) => host === d || host.endsWith(`.${d}`));
      if (!ok) return { motivo: "link fora da lista permitida", trecho: host };
    }
  }
  return null;
}

/** Tira assinatura que o modelo tenha escrito por conta própria e põe a fixa. */
export function comAssinatura(corpo: string, assinatura: string): string {
  let limpo = corpo.trimEnd();
  const primeiraDaAssinatura = assinatura.split("\n")[0]?.trim() ?? "";
  if (primeiraDaAssinatura !== "") {
    const i = limpo.lastIndexOf(primeiraDaAssinatura);
    // Só corta se a assinatura do modelo está no FIM (últimos 300 caracteres).
    if (i !== -1 && limpo.length - i <= 300) limpo = limpo.slice(0, i).trimEnd();
  }
  return `${limpo}\n\n${assinatura.trim()}`;
}

function escaparHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** HTML simples a partir do texto: parágrafos, quebras e links dos domínios permitidos. */
export function htmlDoTexto(texto: string, linksPermitidos: readonly string[]): string {
  const paragrafos = texto
    .trim()
    .split(/\n{2,}/)
    .map((p) => {
      let h = escaparHtml(p).replace(/\n/g, "<br>");
      h = h.replace(LINK, (bruto: string) => {
        const host = dominioDoLink(bruto);
        if (host === null || bruto.includes("@")) return bruto;
        const ok = linksPermitidos.some((d) => host === d || host.endsWith(`.${d}`));
        if (!ok) return bruto;
        const href = /^https?:\/\//i.test(bruto) ? bruto : `https://${bruto}`;
        return `<a href="${href}">${bruto}</a>`;
      });
      return `<p style="margin:0 0 14px 0">${h}</p>`;
    })
    .join("\n");
  return (
    '<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;' +
    `line-height:1.5;color:#1f2937">\n${paragrafos}\n</body></html>`
  );
}

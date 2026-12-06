/**
 * Fork elllo (email1): a entrega pela Resend com a chave do arquivo da organização.
 *
 * Um envio = uma chamada. Sem retentativa automática: envio em dobro é pior que
 * não-envio (a mesma régua de `lib/email/roteador.ts`). Erro volta com o código do
 * vocabulário que o CRM já usa (`classificarErroResend`).
 */
import { Resend } from "resend";

import { classificarErroResend } from "@/lib/email/resend";
import { remetenteComNome } from "@/lib/email/remetente";

import type { ConfigDoEmail } from "./config";

export interface PedidoDeEnvio {
  para: string;
  assunto: string;
  texto: string;
  html: string;
  /** Message-ID ao qual este responde (cabeçalhos de fio). */
  emRespostaA?: string | null;
  /** Marca para o leitor da caixa reconhecer a cópia oculta. */
  marca: string;
}

export type ResultadoDoEnvio =
  | { ok: true; id: string | null }
  | { ok: false; erro: "sem_chave" | "send_failed" | "rate_limited" | "dominio_nao_verificado"; detalhe?: string };

/** Porta de envio — o teste troca por um dublê. */
export type Remetedor = (cfg: ConfigDoEmail, chave: string, p: PedidoDeEnvio) => Promise<ResultadoDoEnvio>;

export const enviarPelaResend: Remetedor = async (cfg, chave, p) => {
  const headers: Record<string, string> = { "X-Helo-Crm": p.marca };
  if (p.emRespostaA) {
    headers["In-Reply-To"] = p.emRespostaA;
    headers.References = p.emRespostaA;
  }
  try {
    const cliente = new Resend(chave);
    const { data, error } = await cliente.emails.send({
      from: remetenteComNome(cfg.remetente.endereco, cfg.remetente.nome),
      to: [p.para],
      ...(cfg.copia_oculta.length > 0 ? { bcc: cfg.copia_oculta } : {}),
      replyTo: cfg.responder_para,
      subject: p.assunto,
      text: p.texto,
      html: p.html,
      headers,
      tags: [{ name: "origem", value: "email_da_helo" }],
    });
    if (error) {
      return {
        ok: false,
        erro: classificarErroResend(String(error.name || ""), error.message ?? "") as
          | "send_failed"
          | "rate_limited"
          | "dominio_nao_verificado",
        detalhe: (error.message ?? "").slice(0, 200),
      };
    }
    return { ok: true, id: data?.id ?? null };
  } catch (err) {
    return { ok: false, erro: "send_failed", detalhe: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
};

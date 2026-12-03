/**
 * Fork elllo (email1): UM envio de e-mail da assistente, do pedido ao registro.
 *
 * Ordem (cada passo pode recusar, e a recusa volta com um código que o modelo entende):
 *   1. configuração e chave (no ensaio e na prévia, a chave não é exigida);
 *   2. o endereço tem de ser CONHECIDO: escrito pelo contato nesta conversa, ou no
 *      cadastro dele, ou de alguém já ligado ao negócio dele — nada inventado;
 *   3. limites do livro-caixa (abordagem por destino, abordagens e e-mails por dia);
 *   4. redação (ou o texto já aprovado, no envio manual do ensaio) + conferência;
 *      recusada, UMA segunda redação com o motivo; recusada de novo, desiste;
 *   5. saudação pela hora, assinatura fixa, HTML;
 *   6. entrega (nunca no ensaio nem na prévia);
 *   7. registro (nunca na prévia).
 */
import { randomUUID } from "node:crypto";

import type pg from "pg";

import type { LlmEdgeConfig } from "@/lib/agent-engine/edge/llm/run-model-call";

import { CODIGOS_QUE_ADIAM, registrarAdiado } from "./adiados";
import { carregarConfigDoEmail, lerChaveDoProvedor, type ConfigDoEmail } from "./config";
import { enviarPelaResend, type Remetedor } from "./enviar";
import { redigirEmail, type PedidoDeRedacao, type ResultadoDaRedacao } from "./redigir";
import { contarEnvios, enderecosConhecidos, registrarEnvio, type MotivoDoEmail } from "./registro";
import {
  comAssinatura,
  conferirTexto,
  corrigirSaudacao,
  emailsNoTexto,
  horaEDataNoFuso,
  htmlDoTexto,
  normalizarEmail,
  saudacaoPelaHora,
  trechosVencidos,
  type Recusa,
} from "./regras";

export interface PedidoDeEmail {
  tenantId: string;
  agentId: string;
  conversationId: string;
  /** Contato da conversa (o do WhatsApp). */
  contactId: string;
  leadId: string | null;
  para: string;
  motivo: MotivoDoEmail;
  instrucao?: string | null;
  emRespostaA?: string | null;
  /** Texto pronto (aprovado por gente). Sem ele, a redação escreve. */
  textoPronto?: { assunto: string; corpo: string } | null;
  /** Prévia do agente: redige e confere, sem entregar e sem gravar nada. */
  previa?: boolean;
  /** Ensaio: redige, confere e grava marcado como ensaio, sem entregar. */
  ensaio?: boolean;
  /** Tentativa de um ADIADO (não registra outro adiado se falhar de novo). */
  deAdiado?: boolean;
  agora?: Date;
}

export type DesfechoDoEmail =
  | {
      ok: true;
      entregue: boolean;
      ensaio: boolean;
      previa: boolean;
      para: string;
      assunto: string;
      corpo: string;
      html: string;
      idDoProvedor: string | null;
      leadId: string | null;
    }
  | { ok: false; codigo: CodigoDeRecusa; mensagem: string; detalhe?: string };

export type CodigoDeRecusa =
  | "email_indisponivel"
  | "endereco_invalido"
  | "endereco_desconhecido"
  | "ja_abordado"
  | "limite_do_dia"
  | "redacao_falhou"
  | "texto_recusado"
  | "entrega_falhou";

export interface DependenciasDoEmail {
  pool: pg.Pool;
  llmCfg: LlmEdgeConfig;
  fonte?: NodeJS.ProcessEnv;
  remetedor?: Remetedor;
  /** Troca a redação (teste). */
  redigir?: (cfg: ConfigDoEmail, p: PedidoDeRedacao) => Promise<ResultadoDaRedacao>;
  carregarConfig?: typeof carregarConfigDoEmail;
  lerChave?: typeof lerChaveDoProvedor;
}

const ENDERECO = /^[^@\s<>"',;]+@[^@\s<>"',;]+\.[a-z]{2,}$/i;

/**
 * O envio, e o ADIADO quando ele não sai por motivo passageiro (limite do dia, provedor,
 * redação, regras, configuração): o pedido fica guardado e sai sozinho depois
 * (`adiados.ts`). Prévia, ensaio, texto aprovado à mão e a própria tentativa do adiado
 * não geram adiado.
 */
export async function executarEmail(deps: DependenciasDoEmail, p: PedidoDeEmail): Promise<DesfechoDoEmail> {
  const r = await executarEmailUmaVez(deps, p);
  if (r.ok || p.previa || p.ensaio || p.deAdiado || p.textoPronto || !CODIGOS_QUE_ADIAM.has(r.codigo)) return r;
  try {
    await registrarAdiado(
      deps.pool,
      {
        tenantId: p.tenantId,
        agentId: p.agentId,
        conversationId: p.conversationId,
        contactId: p.contactId,
        para: normalizarEmail(p.para),
        motivo: p.motivo,
        instrucao: p.instrucao ?? null,
        emRespostaA: p.emRespostaA ?? null,
      },
      r.codigo,
    );
    return {
      ...r,
      mensagem:
        "o e-mail não saiu agora, mas ficou guardado e sai sozinho no próximo horário útil. " +
        "Diga ao contato, em uma frase, que vai chegar; não tente de novo neste turno.",
    };
  } catch {
    return r;
  }
}

async function executarEmailUmaVez(deps: DependenciasDoEmail, p: PedidoDeEmail): Promise<DesfechoDoEmail> {
  const fonte = deps.fonte ?? process.env;
  const agora = p.agora ?? new Date();
  const previa = p.previa === true;
  const ensaio = p.ensaio === true;

  // 1. configuração e chave
  const carga = await (deps.carregarConfig ?? carregarConfigDoEmail)(fonte);
  if (!carga.ok) {
    return {
      ok: false,
      codigo: "email_indisponivel",
      mensagem: "o e-mail não está disponível agora; avise que manda depois e siga a conversa.",
      detalhe: carga.motivo,
    };
  }
  const cfg = carga.config;
  let chave: string | null = null;
  if (!previa && !ensaio) {
    chave = await (deps.lerChave ?? lerChaveDoProvedor)(fonte);
    if (chave === null) {
      return {
        ok: false,
        codigo: "email_indisponivel",
        mensagem: "o e-mail não está disponível agora; avise que manda depois e siga a conversa.",
        detalhe: "sem_chave",
      };
    }
  }

  // 2. endereço conhecido
  const para = normalizarEmail(p.para);
  if (!ENDERECO.test(para)) {
    return { ok: false, codigo: "endereco_invalido", mensagem: "endereço de e-mail inválido; confira com o contato." };
  }
  const conhecidos = await enderecosConhecidos(deps.pool, {
    organizationId: p.tenantId,
    conversationId: p.conversationId,
    contactId: p.contactId,
  });
  const vistos = new Set([...conhecidos.cadastrados, ...conhecidos.textosRecebidos.flatMap(emailsNoTexto)]);
  if (!vistos.has(para)) {
    return {
      ok: false,
      codigo: "endereco_desconhecido",
      mensagem:
        "esse endereço não foi escrito pelo contato nesta conversa nem está no cadastro. Peça o e-mail ao contato, com educação, e use exatamente o que ele escrever.",
    };
  }

  // 3. limites
  const contagem = await contarEnvios(deps.pool, { organizationId: p.tenantId, para, fuso: cfg.fuso });
  if (p.motivo === "abordagem" && contagem.abordagensAoDestino >= cfg.limites.abordagens_por_destino) {
    return {
      ok: false,
      codigo: "ja_abordado",
      mensagem: "já foi enviado um e-mail de apresentação para esse endereço; não mande outro. Siga a conversa.",
    };
  }
  if (
    contagem.emailsHoje >= cfg.limites.emails_por_dia ||
    (p.motivo === "abordagem" && contagem.abordagensHoje >= cfg.limites.abordagens_por_dia)
  ) {
    return {
      ok: false,
      codigo: "limite_do_dia",
      mensagem: "o limite de e-mails de hoje foi atingido; diga que o e-mail sai no próximo dia útil.",
    };
  }

  // 4. redação + conferência
  const { hora, data: hoje } = horaEDataNoFuso(agora, cfg.fuso);
  const saudacao = saudacaoPelaHora(hora);
  const pedidoBase: PedidoDeRedacao = {
    tenantId: p.tenantId,
    agentId: p.agentId,
    leadId: p.leadId,
    conversationId: p.conversationId,
    para,
    motivo: p.motivo,
    instrucao: p.instrucao ?? null,
    saudacao,
    hoje,
    trechosVencidos: trechosVencidos(cfg, hoje),
  };
  const redigir = deps.redigir ?? ((c: ConfigDoEmail, r: PedidoDeRedacao) => redigirEmail(deps.pool, deps.llmCfg, c, r));

  let texto: { assunto: string; corpo: string } | null = null;
  let recusa: Recusa | null = null;
  const tentativas = p.textoPronto ? 1 : 2;
  for (let i = 0; i < tentativas; i++) {
    let candidato: { assunto: string; corpo: string };
    if (p.textoPronto) {
      candidato = { assunto: p.textoPronto.assunto.trim(), corpo: p.textoPronto.corpo.trim() };
    } else {
      const r = await redigir(cfg, { ...pedidoBase, recusaAnterior: recusa });
      if (!r.ok) {
        return { ok: false, codigo: "redacao_falhou", mensagem: "não consegui escrever o e-mail agora; avise que manda depois.", detalhe: r.motivo };
      }
      candidato = { assunto: r.assunto, corpo: r.corpo };
    }
    candidato.corpo = corrigirSaudacao(candidato.corpo, saudacao);
    recusa = conferirTexto(cfg, candidato, hoje);
    if (recusa === null) {
      texto = candidato;
      break;
    }
  }
  if (texto === null) {
    return {
      ok: false,
      codigo: "texto_recusado",
      mensagem: "o texto do e-mail não passou nas regras; não envie agora e avise que manda depois.",
      detalhe: recusa ? `${recusa.motivo}${recusa.trecho ? `: ${recusa.trecho}` : ""}` : undefined,
    };
  }

  // 5. forma final
  const corpo = comAssinatura(texto.corpo, cfg.assinatura);
  const html = htmlDoTexto(corpo, cfg.links_permitidos);

  // 6. entrega
  let idDoProvedor: string | null = null;
  let entregue = false;
  if (!previa && !ensaio && chave !== null) {
    const remetedor = deps.remetedor ?? enviarPelaResend;
    const r = await remetedor(cfg, chave, {
      para,
      assunto: texto.assunto,
      texto: corpo,
      html,
      emRespostaA: p.emRespostaA ?? null,
      marca: randomUUID(),
    });
    if (!r.ok) {
      return {
        ok: false,
        codigo: "entrega_falhou",
        mensagem: "o e-mail não saiu agora; avise que manda depois e não tente de novo neste turno.",
        detalhe: r.erro,
      };
    }
    idDoProvedor = r.id;
    entregue = true;
  }

  // 7. registro
  let leadId: string | null = null;
  if (!previa) {
    const reg = await registrarEnvio(deps.pool, {
      organizationId: p.tenantId,
      conversationId: p.conversationId,
      contactId: p.contactId,
      agentId: p.agentId,
      para,
      assunto: texto.assunto,
      corpo,
      motivo: p.motivo,
      idDoProvedor,
      ensaio,
      emRespostaA: p.emRespostaA ?? null,
    });
    leadId = reg.leadId;
  }

  return { ok: true, entregue, ensaio, previa, para, assunto: texto.assunto, corpo, html, idDoProvedor, leadId };
}

/**
 * Fork elllo (email1): a ferramenta `send_email` do turno da assistente.
 *
 * Só existe na organização de `EMAIL_DA_HELO_ORGS` (quem monta o turno confere). O
 * modelo escolhe PARA QUEM e POR QUÊ; o texto sai de `redigir.ts` com o modelo da
 * organização, e as travas de `executar.ts` valem sempre. Ids (organização,
 * conversa, contato, agente) vêm do fechamento do turno — nunca do modelo.
 */
import { tool } from "ai";
import type pg from "pg";
import { z } from "zod";

import type { LlmEdgeConfig } from "@/lib/agent-engine/edge/llm/run-model-call";

import { emModoEnsaio } from "./config";
import { executarEmail, type DependenciasDoEmail } from "./executar";

export const DESCRICAO_DO_SEND_EMAIL =
  "Envia UM e-mail em nome da empresa, pelo endereço oficial, com cópia para a equipe. Use quando: " +
  "(1) o contato pedir que a apresentação ou a proposta vá por e-mail e escrever o endereço na conversa — mande na hora, " +
  "no mesmo turno, sem esperar outra mensagem; (2) chegar uma RESPOSTA por e-mail de alguém (aparece na conversa como " +
  "registro de e-mail recebido) — responda por aqui, com motivo='resposta'. " +
  "Você escolhe o destinatário e o que destacar; o texto é escrito a partir do modelo da empresa e citando esta conversa. " +
  "Use SOMENTE um endereço que o contato escreveu nesta conversa ou que já está no cadastro; nunca deduza nem invente. " +
  "Sem o endereço: pergunte no WhatsApp, com educação, a quem já está falando com você, e só depois use esta ferramenta. " +
  "Um e-mail de apresentação por endereço: se a ferramenta disser que já foi, não insista. " +
  "Depois de enviar, conte no WhatsApp, em uma frase, que mandou (sem colar o e-mail). Se a ferramenta recusar, siga a orientação dela.";

export const inputDoSendEmail = z.object({
  para: z.string().min(3).max(200).describe("o endereço exatamente como apareceu na conversa ou no cadastro"),
  motivo: z
    .enum(["abordagem", "resposta"])
    .describe("'abordagem' para o primeiro e-mail de apresentação; 'resposta' para responder a um e-mail recebido"),
  o_que_incluir: z
    .string()
    .max(600)
    .optional()
    .describe("curto: o que este e-mail precisa citar ou responder (quem passou o contato, o que pediram, a pergunta feita)"),
  em_resposta_a: z
    .string()
    .max(300)
    .optional()
    .describe("só em motivo='resposta': o identificador do e-mail recebido, se o registro trouxer"),
});

export interface ContextoDaFerramenta {
  pool: pg.Pool;
  llmCfg: LlmEdgeConfig;
  tenantId: string;
  agentId: string;
  conversationId: string;
  contactId: string;
  leadId: string | null;
  previa: boolean;
  fonte?: NodeJS.ProcessEnv;
  /**
   * Falha inesperada: só AVISA no log, e o turno segue. De propósito NÃO derruba o
   * job (`noteRunError`): o e-mail pode ter saído antes da falha, e o job refeito
   * mandaria de novo — envio em dobro é pior que registro incompleto.
   */
  avisar?: (msg: string, extra: Record<string, unknown>) => void;
  deps?: Partial<DependenciasDoEmail>;
}

export function montarFerramentaDeEmail(ctx: ContextoDaFerramenta) {
  const fonte = ctx.fonte ?? process.env;
  let enviadosNoTurno = 0;
  return tool({
    description: DESCRICAO_DO_SEND_EMAIL,
    inputSchema: inputDoSendEmail,
    execute: async (raw) => {
      const parsed = inputDoSendEmail.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: { code: "invalid_payload", message: "informe para (endereço) e motivo." } };
      }
      // Um e-mail por turno: o segundo, no mesmo turno, é quase sempre repetição.
      if (enviadosNoTurno >= 1) {
        return { ok: false, error: { code: "um_por_turno", message: "um e-mail por vez; o anterior já foi. Siga a conversa." } };
      }
      try {
        const desfecho = await executarEmail(
          { pool: ctx.pool, llmCfg: ctx.llmCfg, fonte, ...(ctx.deps ?? {}) },
          {
            tenantId: ctx.tenantId,
            agentId: ctx.agentId,
            conversationId: ctx.conversationId,
            contactId: ctx.contactId,
            leadId: ctx.leadId,
            para: parsed.data.para,
            motivo: parsed.data.motivo,
            instrucao: parsed.data.o_que_incluir ?? null,
            emRespostaA: parsed.data.em_resposta_a ?? null,
            previa: ctx.previa,
            ensaio: emModoEnsaio(fonte),
          },
        );
        if (!desfecho.ok) {
          return { ok: false, error: { code: desfecho.codigo, message: desfecho.mensagem } };
        }
        enviadosNoTurno += 1;
        return {
          ok: true,
          para: desfecho.para,
          assunto: desfecho.assunto,
          message: desfecho.previa
            ? "prévia: o e-mail foi escrito e conferido, mas não foi enviado."
            : desfecho.ensaio
              ? "ensaio: o e-mail foi escrito e registrado, mas não foi enviado."
              : "e-mail enviado e registrado no CRM. Conte ao contato em uma frase, sem colar o texto.",
          ...(desfecho.previa ? { corpo: desfecho.corpo } : {}),
        };
      } catch (err) {
        ctx.avisar?.("send_email falhou", { error: (err instanceof Error ? err.message : String(err)).slice(0, 160) });
        return {
          ok: false,
          error: { code: "internal_error", message: "erro interno no e-mail; não tente de novo neste turno e avise que manda depois." },
        };
      }
    },
  });
}

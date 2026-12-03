/**
 * Fork elllo (email1): o e-mail da assistente FORA do turno — ensaio e envio aprovado.
 *
 * Roda dentro do contêiner do worker (mesmas variáveis de ambiente):
 *
 *   node --import tsx scripts/email-da-helo.ts --conversa <uuid> --para <endereço> \
 *        [--motivo abordagem|resposta] [--instrucao "..."] [--agente <uuid>] [--saida <arquivo.json>]
 *     → PRÉVIA: redige com o agente publicado, aplica as regras e imprime o e-mail.
 *       Não entrega e não grava NADA no CRM.
 *
 *   ... --enviar --texto <arquivo.json>
 *     → ENVIO do texto EXATO do arquivo ({"assunto","corpo"} — o que gente aprovou),
 *       com as mesmas travas (endereço conhecido, limites, regras) e o registro no CRM.
 *       Só na organização de EMAIL_DA_HELO_ORGS.
 *
 * O corpo do arquivo de `--texto` é o corpo SEM a assinatura (o código a põe), como
 * a prévia grava em `corpo_sem_assinatura`.
 */
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { createPool } from "@/lib/agent-engine/db/pool";
import { llmEdgeConfigFromEnv } from "@/lib/agent-engine/edge/llm/run-model-call";
import { carregarConfigDoEmail, emailDaHeloLigado } from "@/lib/email-da-helo/config";
import { executarEmail } from "@/lib/email-da-helo/executar";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      conversa: { type: "string" },
      para: { type: "string" },
      motivo: { type: "string", default: "abordagem" },
      instrucao: { type: "string" },
      agente: { type: "string" },
      saida: { type: "string" },
      texto: { type: "string" },
      enviar: { type: "boolean", default: false },
    },
  });
  if (!values.conversa || !UUID.test(values.conversa) || !values.para) {
    console.error("uso: --conversa <uuid> --para <endereço> [--enviar --texto arquivo.json]");
    return 2;
  }
  const motivo = values.motivo === "resposta" ? "resposta" : "abordagem";
  if (values.enviar && !values.texto) {
    console.error("--enviar exige --texto (o e-mail aprovado). Nada foi enviado.");
    return 2;
  }
  const db = process.env.SUPABASE_DB_URL;
  if (!db) {
    console.error("SUPABASE_DB_URL ausente (rode dentro do contêiner do worker).");
    return 2;
  }
  const pool = createPool(db);
  try {
    const conv = await pool.query<{ organization_id: string; contact_id: string }>(
      "select organization_id, contact_id from conversations where id = $1",
      [values.conversa],
    );
    const c = conv.rows[0];
    if (!c) {
      console.error("conversa não encontrada.");
      return 1;
    }
    if (!emailDaHeloLigado(c.organization_id)) {
      console.error("a organização desta conversa não está em EMAIL_DA_HELO_ORGS. Nada foi feito.");
      return 1;
    }
    let agentId = values.agente ?? "";
    if (!agentId) {
      const ag = await pool.query<{ id: string }>("select id from ai_agents where organization_id = $1", [c.organization_id]);
      if (ag.rows.length !== 1) {
        console.error(`a organização tem ${ag.rows.length} agentes; informe --agente.`);
        return 2;
      }
      agentId = ag.rows[0]!.id;
    }
    let textoPronto: { assunto: string; corpo: string } | null = null;
    if (values.texto) {
      const j = JSON.parse(await readFile(values.texto, "utf8")) as Record<string, unknown>;
      const assunto = String(j.assunto ?? "");
      const corpo = String(j.corpo_sem_assinatura ?? j.corpo ?? "");
      if (!assunto || !corpo) {
        console.error("o arquivo de --texto precisa de assunto e corpo_sem_assinatura.");
        return 2;
      }
      textoPronto = { assunto, corpo };
    }
    const carga = await carregarConfigDoEmail();
    const assinatura = carga.ok ? carga.config.assinatura : "";

    const r = await executarEmail(
      { pool, llmCfg: llmEdgeConfigFromEnv(process.env) },
      {
        tenantId: c.organization_id,
        agentId,
        conversationId: values.conversa,
        contactId: c.contact_id,
        leadId: null,
        para: values.para,
        motivo,
        instrucao: values.instrucao ?? null,
        textoPronto,
        previa: !values.enviar,
      },
    );
    if (!r.ok) {
      console.error(`RECUSADO: ${r.codigo} — ${r.mensagem}${r.detalhe ? ` (${r.detalhe})` : ""}`);
      return 1;
    }
    const corpoSemAssinatura =
      assinatura && r.corpo.endsWith(assinatura.trim()) ? r.corpo.slice(0, r.corpo.length - assinatura.trim().length).trimEnd() : r.corpo;
    const saida = {
      modo: r.previa ? "previa" : "enviado",
      para: r.para,
      assunto: r.assunto,
      corpo_sem_assinatura: corpoSemAssinatura,
      corpo: r.corpo,
      id_do_provedor: r.idDoProvedor,
      negocio: r.leadId,
    };
    if (values.saida) await writeFile(values.saida, JSON.stringify(saida, null, 2), "utf8");
    console.info(r.previa ? "PRÉVIA (nada enviado, nada gravado)" : "ENVIADO e registrado");
    console.info(`Para: ${r.para}\nAssunto: ${r.assunto}\n\n${r.corpo}`);
    return 0;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error("erro:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);

/**
 * Fork elllo (recusa1) — a recusa que ensina: o texto diz o campo, o que ele aceita, como corrigir e que
 * nada foi feito; nunca repete o valor errado; e a chamada corrigida passa. Roda o `generateText` de
 * verdade com o modelo fake, porque o texto que o modelo lê é o que o SDK devolve.
 */
import { generateText, stepCountIs, tool, type ToolSet } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/lib/audit", () => ({ audit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/app/api/v1/leads/_handler", async (original) => ({
  ...(await original<object>()),
  moveLeadHandler: vi.fn(),
}));
vi.mock("@/lib/leads/campos-exigidos", async (original) => ({
  ...(await original<object>()),
  settingsDoFunil: vi.fn(),
}));
vi.mock("@/lib/agenda/consulta", async (original) => ({
  ...(await original<object>()),
  horariosLivresDaOrg: vi.fn(),
  idDoTipoPorSlug: vi.fn(),
  listaTiposDeAtendimento: vi.fn(),
}));

import { moveLeadHandler } from "@/app/api/v1/leads/_handler";
import { horariosLivresDaOrg, idDoTipoPorSlug, listaTiposDeAtendimento } from "@/lib/agenda/consulta";
import {
  openHumanCaseInputSchema,
  provideCaseUpdateInputSchema,
  recusaDosCamposDaAtualizacao,
  recusaDosCamposDoCaso,
} from "@/lib/agent-engine/agent/human-cases";
import { AGENT_TOOL_DEFS } from "@/lib/agent-engine/agent/inbound-turn";
import { zodIssuesSummary, updateLeadStateInputSchema } from "@/lib/agent-engine/agent/lead-state";
import { requestHumanHandoffInputSchema } from "@/lib/agent-engine/agent/human-handoff";
import { chamadaPeloNomeDoCatalogo } from "@/lib/agent-engine/edge/llm/chamada-pelo-nome-do-catalogo";
import { createFakeRegistry } from "@/lib/agent-engine/edge/llm/providers";
import { camposRecusados, recusaDeCampos } from "@/lib/ai/recusa-que-ensina";
import { shapeToZodObject } from "@/lib/ai/runtime/tools";
import { ApiError } from "@/lib/api/types";
import { settingsDoFunil } from "@/lib/leads/campos-exigidos";
import { getToolByName } from "@/lib/mcp/tools";
import type { McpContext } from "@/lib/mcp/types";

const ID = "11111111-2222-4333-8444-555555555555";
const ERRADO = "VALOR-ERRADO-67999990000";
const USO = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** Chama a ferramenta com o texto cru `entrada`; devolve o erro que o modelo leria e o que executou. */
async function chamar(nome: string, inputSchema: unknown, entrada: string) {
  const executou = vi.fn(async () => ({ ok: true }));
  let n = 0;
  const factory = createFakeRegistry(async () => {
    n += 1;
    return n === 1
      ? {
          content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: nome, input: entrada }],
          finishReason: { unified: "tool-calls" as const, raw: undefined },
          usage: USO,
          warnings: [],
        }
      : {
          content: [{ type: "text" as const, text: "pronto" }],
          finishReason: { unified: "stop" as const, raw: undefined },
          usage: USO,
          warnings: [],
        };
  }).anthropic!;
  const r = await generateText({
    model: factory("k", "m"),
    prompt: "oi",
    tools: { [nome]: tool({ inputSchema: inputSchema as never, execute: executou as never }) } as ToolSet,
    stopWhen: stepCountIs(3),
    repairToolCall: chamadaPeloNomeDoCatalogo,
  });
  // O que VOLTA ao modelo é a mensagem `tool` do passo, não só o objeto de erro.
  const volta = r.steps[0]!.response.messages.filter((m) => m.role === "tool");
  return { volta: JSON.stringify(volta), executou };
}

function ensina(texto: string) {
  expect(texto).toContain("nada foi feito");
  expect(texto).toContain("Não repita a chamada igual");
  expect(texto).not.toContain(ERRADO);
  expect(texto).not.toMatch(/AI_InvalidTool|Invalid input|Value:|invalid_|too_big|too_small|zod/i);
}

const HORA = "2026-12-21T14:00:00-04:00";
/** ferramenta do CRM ligada na Helô → [chamada errada, trecho que tem de vir no texto, chamada certa] */
const CATALOGO: Record<string, [Record<string, unknown>, string, Record<string, unknown>]> = {
  crm_get_contact: [{ contact_id: ERRADO }, "contact_id: mande o id completo", { contact_id: ID }],
  crm_search_contacts: [{ query: "ana", limit: 999 }, "limit: aceita no máximo 50", { query: "ana", limit: 5 }],
  crm_list_tags: [{ limit: 9999 }, "limit: aceita no máximo 200", { limit: 10 }],
  crm_manage_tags: [
    { target_kind: ERRADO, target_id: ID, add: ["x"] },
    "target_kind: aceita só conversation, contact, lead",
    { target_kind: "contact", target_id: ID, add: ["x"] },
  ],
  crm_list_pipelines: [{ include_archived: ERRADO }, "include_archived: falta ou veio no tipo errado; mande true ou false", {}],
  crm_list_stages: [{ pipeline_id: ERRADO }, "pipeline_id: mande o id completo", { pipeline_id: ID }],
  crm_list_leads: [{ status: ERRADO }, "status: aceita só open, won, lost", { status: "open" }],
  crm_get_lead: [{ lead_id: ERRADO }, "lead_id: mande o id completo", { lead_id: ID }],
  crm_create_lead: [
    { title: "Aula", expected_close_date: ERRADO },
    "expected_close_date: mande data no formato AAAA-MM-DD",
    { title: "Aula", expected_close_date: "2026-12-30" },
  ],
  crm_update_lead: [
    { lead_id: ID, value_cents: ERRADO },
    "value_cents: falta ou veio no tipo errado; mande um número",
    { lead_id: ID, value_cents: 1000 },
  ],
  crm_move_lead_stage: [{ lead_id: ID }, "to_stage_id: falta ou veio no tipo errado", { lead_id: ID, to_stage_id: ID }],
  crm_search_knowledge: [{ pergunta: "preço", quantidade: 99 }, "quantidade: aceita no máximo 10", { pergunta: "preço" }],
  crm_get_org_memory: [{ limite: 999 }, "limite: aceita no máximo 50", {}],
  crm_request_human_handoff: [
    { conversation_id: ID, urgency: ERRADO },
    "urgency: aceita só low, normal, high",
    { conversation_id: ID, urgency: "normal", reason: "pediu uma pessoa" },
  ],
  crm_propose_contact_field: [
    { contact_id: ID, campo: ERRADO, valor: "x" },
    "campo: aceita só email, name, phone_number, birthdate",
    { contact_id: ID, campo: "email", valor: "a@b.com" },
  ],
  crm_find_free_slots: [
    { event_type_slug: "reuniao", dia: ERRADO },
    "dia: mande data no formato AAAA-MM-DD",
    { event_type_slug: "reuniao", dia: "2026-12-22" },
  ],
  crm_book_appointment: [
    { event_type_slug: "reuniao", starts_at: ERRADO, contact_id: ID },
    "starts_at: mande data e hora com fuso",
    { event_type_slug: "reuniao", starts_at: HORA, contact_id: ID },
  ],
  crm_schedule_followup: [
    { reason: "r", promise: "p", in_hours: 99999 },
    "in_hours: aceita no máximo 4320",
    { reason: "r", promise: "p", in_hours: 24 },
  ],
  crm_list_followups: [{ limit: 999 }, "limit: aceita no máximo 100", {}],
  crm_cancel_followup: [{ followup_id: ERRADO, reason: "r" }, "followup_id: mande o id completo", { followup_id: ID, reason: "r" }],
  crm_create_task: [
    { title: "Ligar", priority: ERRADO },
    "priority: aceita só low, medium, high, urgent",
    { title: "Ligar", priority: "high" },
  ],
  crm_pause_ai: [{ conversation_id: ERRADO }, "conversation_id: mande o id completo", { conversation_id: ID }],
};

describe("recusa do SDK nas ferramentas do catálogo ligadas na Helô", () => {
  it.each(Object.entries(CATALOGO))("%s: ensina, não executa, e a corrigida passa", async (nome, [errada, trecho, certa]) => {
    const schema = shapeToZodObject(getToolByName(nome)!.inputSchema as Record<string, z.ZodTypeAny>);
    const ruim = await chamar(nome, schema, JSON.stringify(errada));
    ensina(ruim.volta);
    expect(ruim.volta).toContain(trecho);
    expect(ruim.executou).not.toHaveBeenCalled();

    const boa = await chamar(nome, schema, JSON.stringify(certa));
    expect(boa.executou).toHaveBeenCalledTimes(1);
    expect(boa.volta).not.toContain("Recusado");
  });
});

/** Nativas: o schema largo do SDK. */
const NATIVAS: Record<string, [Record<string, unknown>, string, Record<string, unknown>]> = {
  send_message: [{}, "body: falta ou veio no tipo errado; mande um texto", { body: "oi" }],
  schedule_followup: [
    { reason: "r", promise: "p" },
    "promised_at: falta ou veio no tipo errado; mande um texto",
    { reason: "r", promise: "p", promised_at: HORA },
  ],
  save_lead_note: [{ headline: "h" }, "body: falta", { headline: "h", body: "b" }],
  get_lead_note: [{}, "note_id: falta", { note_id: "1" }],
  search_knowledge: [{ query: "a" }, "query: precisa de no mínimo 2 caractere(s)", { query: "aula" }],
  open_human_case: [
    { title: "t", summary: "s", blocker: "b", kind: ERRADO },
    "kind: aceita só ",
    { title: "t", summary: "s", blocker: "b", kind: "outro" },
  ],
  provide_case_update: [{ case_id: ID }, "info: falta", { case_id: ID, info: "i" }],
};

describe("recusa do SDK nas ferramentas nativas", () => {
  it.each(Object.entries(NATIVAS))("%s", async (nome, [errada, trecho, certa]) => {
    const { inputSchema } = AGENT_TOOL_DEFS[nome as keyof typeof AGENT_TOOL_DEFS];
    const ruim = await chamar(nome, inputSchema, JSON.stringify(errada));
    ensina(ruim.volta);
    expect(ruim.volta).toContain(trecho);
    expect(ruim.executou).not.toHaveBeenCalled();
    const boa = await chamar(nome, inputSchema, JSON.stringify(certa));
    expect(boa.executou).toHaveBeenCalledTimes(1);
  });

  it("argumentos que não são JSON", async () => {
    const r = await chamar("send_message", AGENT_TOOL_DEFS.send_message.inputSchema, `{"body": ${ERRADO}`);
    // O SDK devolve a entrada crua na chamada; a RECUSA não a repete.
    ensina(r.volta);
    expect(r.volta).toContain("não chegaram como um JSON válido");
  });

  it("o caso medido: marcação grudada no enum — diz os valores e o campo próprio de cada dado, sem o lixo", async () => {
    const schema = z.object({ tom: z.enum(["claro", "medio", "escuro"]).optional(), data: z.string().optional() }).strict();
    const r = await chamar("buscar", schema, JSON.stringify({ tom: `escuro</arg_value><arg_key>${ERRADO}` }));
    ensina(r.volta);
    expect(r.volta).toContain("tom: aceita só claro, medio, escuro");
    expect(r.volta).toContain("cada informação no campo dela");
    expect(r.volta).not.toContain("arg_value");
  });
});

describe("os textos próprios das nativas", () => {
  const resumo = (s: z.ZodTypeAny, v: unknown) => zodIssuesSummary(s.safeParse(v).error as z.ZodError);

  it("passagem: diz o limite que passou (caso real de 18/11)", () => {
    const t = resumo(requestHumanHandoffInputSchema, { o_que_tentei: [{ o_que: "a" }, { o_que: "x".repeat(300) }] });
    expect(t).toBe("o_que_tentei.1.o_que: aceita no máximo 200 caractere(s)");
  });
  it("estágio: diz os valores aceitos", () => {
    const t = resumo(updateLeadStateInputSchema, { stage: ERRADO });
    expect(t).toMatch(/^stage: aceita só new, /);
    expect(t).not.toContain(ERRADO);
  });
  it("campo que não existe: nome com cara de campo aparece; texto solto não", () => {
    expect(resumo(updateLeadStateInputSchema, { telefone: "x" })).toContain("não existe este campo aqui: telefone");
    expect(resumo(updateLeadStateInputSchema, { [`${ERRADO} com espaço`]: "x" })).not.toContain(ERRADO);
  });
  it("caso e atualização do caso", () => {
    expect(resumo(openHumanCaseInputSchema, { title: "t", summary: "s", blocker: "x".repeat(1001) })).toBe(
      "blocker: aceita no máximo 1000 caractere(s)",
    );
    expect(resumo(provideCaseUpdateInputSchema, { case_id: ERRADO, info: "i" })).toContain("case_id: mande o id completo");
    const caso = recusaDosCamposDoCaso(openHumanCaseInputSchema.safeParse({ title: ERRADO }).error!);
    expect(caso).toMatch(/summary: falta.*blocker: falta.*Nenhum caso foi aberto e ninguém foi avisado/);
    const nota = recusaDosCamposDaAtualizacao(provideCaseUpdateInputSchema.safeParse({ info: ERRADO }).error!);
    expect(nota).toMatch(/case_id: falta.*Nada foi registrado no caso/);
    expect(caso + nota).not.toContain(ERRADO);
  });
  it("muitos campos errados não viram um muro de texto", () => {
    const s = z.object(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`c${i}`, z.string()])));
    const t = camposRecusados(s.safeParse({}).error!);
    expect(t.match(/falta/g)).toHaveLength(6);
    expect(t).toContain("e mais 6 campo(s)");
  });
});

describe("as recusas de dentro das ferramentas", () => {
  /** Banco falso: `linha` responde qualquer `maybeSingle`. */
  const ctxCom = (linha: unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ["from", "select", "eq", "update", "insert", "order", "limit", "is", "in"]) c[m] = () => c;
    c.maybeSingle = async () => ({ data: linha, error: null });
    return {
      supabase: c,
      organizationId: ID,
      requestId: "r",
      actor: { type: "ai_agent", id: ID },
      contatoDoTurno: ID,
    } as unknown as McpContext;
  };
  const rodar = (nome: string, entrada: Record<string, unknown>, linha: unknown = null) =>
    getToolByName(nome)!.handler(entrada as never, ctxCom(linha)) as Promise<Record<string, unknown>>;
  const recusa = async (p: Promise<unknown>) => p.then(() => { throw new Error("não recusou"); }, (e: Error) => e);

  beforeEach(() => {
    vi.mocked(listaTiposDeAtendimento).mockResolvedValue({
      ok: true,
      tipos: [{ slug: "reuniao-30", nome: "Reunião" }, { slug: "visita", nome: "Visita" }],
    } as never);
  });

  it.each([["lost_reason_required"], ["lost_reason_invalid"]])("mover para perda (%s): lista os motivos do funil", async (codigo) => {
    vi.mocked(moveLeadHandler).mockRejectedValueOnce(new ApiError(422, codigo, undefined, "r", "frase da tela"));
    vi.mocked(settingsDoFunil).mockResolvedValueOnce({ lost_reasons: ["Sem verba", { label: "Escolheu outro sistema" }] });
    const e = (await recusa(rodar("crm_move_lead_stage", { lead_id: ID, to_stage_id: ID, lost_reason: ERRADO }, { pipeline_id: ID }))) as ApiError;
    expect(e.message).toContain('"Sem verba", "Escolheu outro sistema", "other"');
    expect(e.message).toContain("NÃO foi movido");
    expect(e.message).not.toContain(ERRADO);
    expect([e.status, e.code]).toEqual([422, codigo]); // a recusa é a mesma; mudou o texto
  });

  it("mover com id que não existe: diz de onde vêm os ids", async () => {
    vi.mocked(moveLeadHandler).mockRejectedValueOnce(new ApiError(404, "not_found", undefined, "r", "Stage não encontrado."));
    const e = await recusa(rodar("crm_move_lead_stage", { lead_id: ID, to_stage_id: ID }));
    expect((e as Error).message).toMatch(/NÃO foi movido.*crm_list_leads.*crm_list_stages/);
  });

  it("mover: outra recusa passa intacta", async () => {
    const original = new ApiError(500, "internal_error", undefined, "r", "falhou");
    vi.mocked(moveLeadHandler).mockRejectedValueOnce(original);
    expect(await recusa(rodar("crm_move_lead_stage", { lead_id: ID, to_stage_id: ID }))).toBe(original);
  });

  it("marcar e consultar horário: listam os tipos que existem, sem o errado", async () => {
    vi.mocked(idDoTipoPorSlug).mockResolvedValueOnce(null);
    vi.mocked(horariosLivresDaOrg).mockResolvedValueOnce({
      ok: false,
      codigo: "tipo_desconhecido",
      motivoParaOperador: "o",
      motivoParaCliente: `Não existe atendimento chamado "${ERRADO}".`,
    } as never);
    const m = await rodar("crm_book_appointment", { event_type_slug: ERRADO, starts_at: HORA, contact_id: ID });
    const h = await rodar("crm_find_free_slots", { event_type_slug: ERRADO });
    for (const [r, feito] of [[m, "NADA foi marcado"], [h, "Nenhum horário foi consultado"]] as const) {
      expect(r.motivo).toBe("tipo_desconhecido");
      expect(r.mensagem).toContain(feito);
      expect(r.mensagem).toContain("reuniao-30 (Reunião), visita (Visita)");
      expect(r.mensagem).not.toContain(ERRADO);
    }
  });

  it("tipo desconhecido com a lista fora do ar: manda consultar, não inventa", async () => {
    vi.mocked(listaTiposDeAtendimento).mockRejectedValueOnce(new Error("fora"));
    vi.mocked(idDoTipoPorSlug).mockResolvedValueOnce(null);
    const m = await rodar("crm_book_appointment", { event_type_slug: ERRADO, starts_at: HORA, contact_id: ID });
    expect(m.mensagem).toContain("Consulte crm_list_event_types");
  });

  it("etiquetas: vazia, longa demais, passou de 20, e alvo que não existe", async () => {
    const base = { target_kind: "contact", target_id: ID };
    expect((await recusa(rodar("crm_manage_tags", base))).message).toContain("nenhuma etiqueta foi mudada");
    const longa = (await recusa(rodar("crm_manage_tags", { ...base, add: ["ok", "x".repeat(41)] }))) as unknown as z.ZodError;
    expect(recusaDeCampos(longa)).toContain("add.1: aceita no máximo 40 caractere(s)");
    const cheia = (await recusa(
      rodar("crm_manage_tags", { ...base, add: ["nova"] }, { tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }),
    )) as unknown as z.ZodError;
    expect(recusaDeCampos(cheia)).toContain("tags: aceita no máximo 20 item(ns)");
    expect((await recusa(rodar("crm_manage_tags", { ...base, add: ["x"] }))).message).toContain("Use o id que veio de uma consulta");
  });
});

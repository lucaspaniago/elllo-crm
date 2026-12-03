import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * O ENVIO do e-mail da assistente, com banco, redação e provedor trocados por dublês.
 * O que este arquivo prova: endereço inventado não sai; limite por destino e por dia
 * seguram; texto recusado ganha UMA segunda redação; ensaio e prévia nunca entregam;
 * a prévia não grava; o envio real leva remetente, cópia oculta e assinatura.
 */
vi.mock("./registro", () => ({
  enderecosConhecidos: vi.fn(),
  contarEnvios: vi.fn(),
  registrarEnvio: vi.fn(async () => ({ leadId: "lead-1", destinoContatoId: "ct-2" })),
}));

vi.mock("./adiados", async () => {
  const real = await vi.importActual<typeof import("./adiados")>("./adiados");
  return { ...real, registrarAdiado: vi.fn(async () => "novo") };
});

const registro = await import("./registro");
const adiados = await import("./adiados");
const { executarEmail } = await import("./executar");
const { configDoEmailSchema } = await import("./config");

const cfg = configDoEmailSchema.parse({
  remetente: { nome: "Assistente · Empresa", endereco: "contato@empresa.com.br" },
  responder_para: "contato@empresa.com.br",
  copia_oculta: ["contato@empresa.com.br"],
  fuso: "America/Campo_Grande",
  modelo: { assunto: "A apresentação", corpo: "Boa tarde!\n\nBase." },
  assinatura: "Um abraço,\nAssistente",
  links_permitidos: ["empresa.com.br"],
  proibido: [{ padrao: "\\bsou humana\\b", motivo: "afirma ser humana" }],
  limites: { abordagens_por_destino: 1, abordagens_por_dia: 3, emails_por_dia: 10 },
});

const base = {
  tenantId: "org-1",
  agentId: "ag-1",
  conversationId: "cv-1",
  contactId: "ct-1",
  leadId: null,
  para: "Contato@Cliente.com.br",
  motivo: "abordagem" as const,
  agora: new Date("2026-12-03T13:30:00Z"), // 09:30 em Campo Grande
};

function deps(over: Record<string, unknown> = {}) {
  const remetedor = vi.fn(async () => ({ ok: true as const, id: "re-123" }));
  const redigir = vi.fn(async () => ({ ok: true as const, assunto: "A apresentação", corpo: "Boa tarde!\n\nTexto da conversa." }));
  return {
    remetedor,
    redigir,
    d: {
      pool: {} as never,
      llmCfg: {} as never,
      fonte: { EMAIL_DA_HELO_DIR: "/nao/existe" } as unknown as NodeJS.ProcessEnv,
      carregarConfig: vi.fn(async () => ({ ok: true as const, config: cfg })),
      remetedor,
      redigir,
      ...over,
    },
  };
}

beforeEach(() => {
  vi.mocked(registro.enderecosConhecidos).mockResolvedValue({
    textosRecebidos: ["mande para contato@cliente.com.br, aos cuidados da direção"],
    cadastrados: [],
  });
  vi.mocked(registro.contarEnvios).mockResolvedValue({ abordagensAoDestino: 0, abordagensHoje: 0, emailsHoje: 0 });
  vi.mocked(registro.registrarEnvio).mockClear();
});

describe("executarEmail", () => {
  it("sem chave do provedor, nada sai (envio real)", async () => {
    const { d, remetedor } = deps();
    const r = await executarEmail(d, base);
    expect(r).toMatchObject({ ok: false, codigo: "email_indisponivel" });
    expect(remetedor).not.toHaveBeenCalled();
  });

  it("endereço que o contato não escreveu é recusado", async () => {
    const { d, remetedor } = deps();
    const r = await executarEmail(d, { ...base, para: "diretor@cliente.com.br", ensaio: true });
    expect(r).toMatchObject({ ok: false, codigo: "endereco_desconhecido" });
    expect(remetedor).not.toHaveBeenCalled();
  });

  it("segunda abordagem ao mesmo destino é recusada; resposta passa", async () => {
    vi.mocked(registro.contarEnvios).mockResolvedValue({ abordagensAoDestino: 1, abordagensHoje: 1, emailsHoje: 1 });
    const { d } = deps();
    expect(await executarEmail(d, { ...base, ensaio: true })).toMatchObject({ ok: false, codigo: "ja_abordado" });
    expect(await executarEmail(d, { ...base, motivo: "resposta", ensaio: true })).toMatchObject({ ok: true });
  });

  it("limite do dia segura abordagem e e-mail", async () => {
    vi.mocked(registro.contarEnvios).mockResolvedValue({ abordagensAoDestino: 0, abordagensHoje: 3, emailsHoje: 3 });
    const { d } = deps();
    expect(await executarEmail(d, { ...base, ensaio: true })).toMatchObject({ ok: false, codigo: "limite_do_dia" });
    vi.mocked(registro.contarEnvios).mockResolvedValue({ abordagensAoDestino: 0, abordagensHoje: 0, emailsHoje: 10 });
    expect(await executarEmail(d, { ...base, motivo: "resposta", ensaio: true })).toMatchObject({
      ok: false,
      codigo: "limite_do_dia",
    });
  });

  it("limite do dia no turno: o pedido vira ADIADO e a mensagem diz que sai sozinho", async () => {
    vi.mocked(registro.contarEnvios).mockResolvedValue({ abordagensAoDestino: 0, abordagensHoje: 3, emailsHoje: 3 });
    vi.mocked(adiados.registrarAdiado).mockClear();
    const { d } = deps({ lerChave: async () => "re_chave_de_teste_123" });
    const r = await executarEmail(d, base);
    expect(r).toMatchObject({ ok: false, codigo: "limite_do_dia" });
    if (r.ok) throw new Error("não devia passar");
    expect(r.mensagem).toContain("sai sozinho");
    expect(vi.mocked(adiados.registrarAdiado)).toHaveBeenCalledWith(
      d.pool,
      expect.objectContaining({ para: "contato@cliente.com.br", motivo: "abordagem", conversationId: "cv-1" }),
      "limite_do_dia",
    );
    // prévia, ensaio e a tentativa do próprio adiado não geram adiado
    vi.mocked(adiados.registrarAdiado).mockClear();
    await executarEmail(d, { ...base, ensaio: true });
    await executarEmail(d, { ...base, deAdiado: true });
    expect(vi.mocked(adiados.registrarAdiado)).not.toHaveBeenCalled();
  });

  it("endereço desconhecido NÃO vira adiado (não adianta repetir)", async () => {
    vi.mocked(adiados.registrarAdiado).mockClear();
    const { d } = deps({ lerChave: async () => "re_chave_de_teste_123" });
    await executarEmail(d, { ...base, para: "outro@x.com.br" });
    expect(vi.mocked(adiados.registrarAdiado)).not.toHaveBeenCalled();
  });

  it("texto recusado ganha uma segunda redação com o motivo", async () => {
    const redigir = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, assunto: "x", corpo: "Boa tarde!\n\nPode confiar, sou humana." })
      .mockResolvedValueOnce({ ok: true, assunto: "x", corpo: "Boa tarde!\n\nTexto certo." });
    const { d } = deps({ redigir });
    const r = await executarEmail(d, { ...base, ensaio: true });
    expect(r).toMatchObject({ ok: true, ensaio: true, entregue: false });
    expect(redigir).toHaveBeenCalledTimes(2);
    expect(redigir.mock.calls[1]?.[1]).toMatchObject({ recusaAnterior: { motivo: "afirma ser humana" } });
  });

  it("recusado duas vezes, desiste sem enviar nem gravar", async () => {
    const redigir = vi.fn(async () => ({ ok: true as const, assunto: "x", corpo: "sou humana" }));
    const { d } = deps({ redigir });
    const r = await executarEmail(d, { ...base, ensaio: true });
    expect(r).toMatchObject({ ok: false, codigo: "texto_recusado" });
    expect(registro.registrarEnvio).not.toHaveBeenCalled();
  });

  it("ensaio: redige, corrige a saudação, assina e grava como ensaio, sem entregar", async () => {
    const { d, remetedor } = deps();
    const r = await executarEmail(d, { ...base, ensaio: true });
    expect(remetedor).not.toHaveBeenCalled();
    if (!r.ok) throw new Error("devia passar");
    expect(r.corpo).toBe("Bom dia!\n\nTexto da conversa.\n\nUm abraço,\nAssistente");
    expect(r.para).toBe("contato@cliente.com.br");
    expect(registro.registrarEnvio).toHaveBeenCalledWith(
      d.pool,
      expect.objectContaining({ ensaio: true, idDoProvedor: null, para: "contato@cliente.com.br", motivo: "abordagem" }),
    );
  });

  it("prévia do agente: nada entrega e nada grava", async () => {
    const { d, remetedor } = deps();
    const r = await executarEmail(d, { ...base, previa: true });
    expect(r).toMatchObject({ ok: true, previa: true, entregue: false });
    expect(remetedor).not.toHaveBeenCalled();
    expect(registro.registrarEnvio).not.toHaveBeenCalled();
  });

  it("envio real: chave do arquivo, remetente da config e registro com o id do provedor", async () => {
    const { d, remetedor } = deps({ lerChave: async () => "re_chave_de_teste_123" });
    {
      const r = await executarEmail(d, base);
      expect(r).toMatchObject({ ok: true, entregue: true, idDoProvedor: "re-123" });
      expect(remetedor).toHaveBeenCalledTimes(1);
      const [cfgUsada, chave, pedido] = remetedor.mock.calls[0] as unknown as [typeof cfg, string, { para: string; html: string }];
      expect(cfgUsada.copia_oculta).toEqual(["contato@empresa.com.br"]);
      expect(chave).toBe("re_chave_de_teste_123");
      expect(pedido.para).toBe("contato@cliente.com.br");
      expect(registro.registrarEnvio).toHaveBeenCalledWith(d.pool, expect.objectContaining({ idDoProvedor: "re-123", ensaio: false }));
    }
  });

  it("falha do provedor não grava como enviado", async () => {
    const remetedor = vi.fn(async () => ({ ok: false as const, erro: "send_failed" as const }));
    const { d } = deps({ remetedor, lerChave: async () => "re_chave_de_teste_123" });
    expect(await executarEmail(d, base)).toMatchObject({ ok: false, codigo: "entrega_falhou" });
    expect(registro.registrarEnvio).not.toHaveBeenCalled();
  });
});

import { describe, expect, it } from "vitest";

import { configDoEmailSchema } from "./config";
import {
  comAssinatura,
  conferirTexto,
  corrigirSaudacao,
  emailsNoTexto,
  horaEDataNoFuso,
  htmlDoTexto,
  saudacaoPelaHora,
  trechosVencidos,
} from "./regras";
import { separarAssuntoECorpo } from "./redigir";

const cfg = configDoEmailSchema.parse({
  remetente: { nome: "Assistente · Empresa", endereco: "contato@empresa.com.br" },
  responder_para: "contato@empresa.com.br",
  copia_oculta: ["contato@empresa.com.br"],
  fuso: "America/Campo_Grande",
  modelo: { assunto: "A apresentação que combinamos", corpo: "Boa tarde!\n\nTexto base." },
  assinatura: "Um abraço,\nAssistente\nEmpresa · empresa.com.br",
  links_permitidos: ["empresa.com.br"],
  trechos_com_validade: [{ texto: "que está começando", ate: "2027-10-31" }],
  proibido: [
    {
      padrao:
        "5\\s*x\\s*2[^\\n]{0,80}?(20\\d\\d|janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|\\d{1,2}/\\d{1,2})",
      motivo: "data da 5x2",
    },
    { padrao: "\\bsou (uma )?(humana|pessoa de verdade)\\b", motivo: "afirma ser humana" },
  ],
});

describe("regras do texto do e-mail", () => {
  it("saudação pela hora do fuso (Campo Grande é UTC-4)", () => {
    // 13:30 UTC = 09:30 em Campo Grande
    const manha = horaEDataNoFuso(new Date("2026-12-03T13:30:00Z"), "America/Campo_Grande");
    expect(manha).toEqual({ hora: 9, data: "2026-12-03" });
    expect(saudacaoPelaHora(manha.hora)).toBe("Bom dia!");
    expect(saudacaoPelaHora(14)).toBe("Boa tarde!");
    expect(saudacaoPelaHora(19)).toBe("Boa noite!");
    expect(saudacaoPelaHora(2)).toBe("Boa noite!");
    // 03:00 UTC do dia 4 ainda é dia 3 em Campo Grande
    expect(horaEDataNoFuso(new Date("2026-12-04T03:00:00Z"), "America/Campo_Grande").data).toBe("2026-12-03");
  });

  it("troca só a 1ª linha quando ela é saudação", () => {
    expect(corrigirSaudacao("Boa tarde!\n\nOi.", "Bom dia!")).toBe("Bom dia!\n\nOi.");
    expect(corrigirSaudacao("Olá, boa noite!\nOi.", "Boa tarde!")).toBe("Boa tarde!\nOi.");
    expect(corrigirSaudacao("Prezada direção,\n\nBoa tarde.", "Bom dia!")).toBe("Prezada direção,\n\nBoa tarde.");
  });

  it("trecho com validade: vale até a data, inclusive", () => {
    expect(trechosVencidos(cfg, "2027-10-31")).toEqual([]);
    expect(trechosVencidos(cfg, "2027-11-01")).toEqual(["que está começando"]);
    const t = { assunto: "x", corpo: "Somos uma empresa que está começando." };
    expect(conferirTexto(cfg, t, "2027-10-31")).toBeNull();
    expect(conferirTexto(cfg, t, "2027-11-01")?.motivo).toContain("não vale mais");
  });

  it("recusa data da 5x2 e afirmação de ser humana", () => {
    expect(conferirTexto(cfg, { assunto: "x", corpo: "Ajuda na troca da 6x1 pela 5x2, que está chegando." }, "2026-12-03")).toBeNull();
    expect(conferirTexto(cfg, { assunto: "x", corpo: "A 5x2 começa em março de 2027." }, "2026-12-03")?.motivo).toBe(
      "data da 5x2",
    );
    expect(conferirTexto(cfg, { assunto: "x", corpo: "A escala 5x2 vale a partir de 01/03." }, "2026-12-03")?.motivo).toBe(
      "data da 5x2",
    );
    expect(conferirTexto(cfg, { assunto: "x", corpo: "Pode confiar, sou humana." }, "2026-12-03")?.motivo).toBe(
      "afirma ser humana",
    );
  });

  it("link só de domínio permitido; e-mail na conversa não conta como link", () => {
    const ok = { assunto: "x", corpo: "Veja empresa.com.br/academia e app.empresa.com.br/demo. Escreva a contato@cliente.com.br." };
    expect(conferirTexto(cfg, ok, "2026-12-03")).toBeNull();
    const ruim = { assunto: "x", corpo: "Veja https://outro-site.com/x" };
    expect(conferirTexto(cfg, ruim, "2026-12-03")).toEqual({ motivo: "link fora da lista permitida", trecho: "outro-site.com" });
    expect(conferirTexto(cfg, { assunto: "x", corpo: "Valor de R$ 1.500 por mês." }, "2026-12-03")).toBeNull();
  });

  it("assinatura fixa, sem duplicar a que o modelo escreveu", () => {
    const corpo = "Bom dia!\n\nTexto.\n\nUm abraço,\nAssistente";
    expect(comAssinatura(corpo, cfg.assinatura)).toBe("Bom dia!\n\nTexto.\n\nUm abraço,\nAssistente\nEmpresa · empresa.com.br");
    expect(comAssinatura("Texto.", cfg.assinatura)).toBe(`Texto.\n\n${cfg.assinatura}`);
  });

  it("HTML escapa o texto e só vira link o domínio permitido", () => {
    const h = htmlDoTexto("Oi <b>x</b>\n\nVeja empresa.com.br/demo e evil.com", ["empresa.com.br"]);
    expect(h).toContain("Oi &lt;b&gt;x&lt;/b&gt;");
    expect(h).toContain('<a href="https://empresa.com.br/demo">empresa.com.br/demo</a>');
    expect(h).not.toContain('href="https://evil.com"');
  });

  it("acha os endereços escritos pelo contato", () => {
    expect(
      emailsNoTexto("mande para o nosso e-mail: Contato@IntegrarePilates.com.br. Obrigada!"),
    ).toEqual(["contato@integrarepilates.com.br"]);
  });

  it("separa assunto e corpo da redação", () => {
    expect(separarAssuntoECorpo("Assunto: A apresentação\n\nBoa tarde!\n\nTexto.")).toEqual({
      assunto: "A apresentação",
      corpo: "Boa tarde!\n\nTexto.",
    });
    expect(separarAssuntoECorpo("**Assunto:** X\nCorpo: Y")).toEqual({ assunto: "X", corpo: "Y" });
    expect(separarAssuntoECorpo("sem assunto").assunto).toBe("");
  });
});

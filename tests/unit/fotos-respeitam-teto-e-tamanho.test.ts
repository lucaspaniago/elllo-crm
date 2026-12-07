import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Achados da revisão adversarial do #1502.
const ler = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("fotos do catálogo", () => {
  // Fork elllo (lote6): as fotos da PEÇA PEDIDA saem todas, fora do teto (pedido do Lucas); foto por URL e material
  // da empresa continuam no teto. O comportamento: lib/agent-engine/agent/fotos-do-produto.test.ts.
  it("o send_message só manda as fotos que cabem no teto de mensagens do turno (menos as da peça pedida)", () => {
    const turno = ler("lib/agent-engine/agent/inbound-turn.ts");
    const chamada = turno.slice(0, turno.indexOf("return enviarComFotos("));
    const recorte = chamada.slice(chamada.lastIndexOf("send: (finalBody"));
    // O teto é medido antes de CADA foto (`restantes`), depois do texto — que,
    // acima do teto de legenda, sai à parte e também gasta o teto. O
    // comportamento é provado em lib/agent-engine/agent/fotos-do-produto.test.ts.
    const envio = turno.slice(turno.indexOf("return enviarComFotos("));
    expect(envio.slice(0, envio.indexOf("});"))).toMatch(/restantes:\s*restantesDoTurno,/);
    expect(turno).toContain("let restantesDoTurno: (() => number) | undefined = () => maxSendsPerTurn - enviadasNoTeto();");
    expect(turno).toMatch(/fotosDaPecaSemTeto = produtoApresentado !== null;\s*if \(fotosDaPecaSemTeto\) \{\s*jitterDasFotos = \(\) => intervaloEntreFotos\(pacingDoTurno\?\.knobs\.throttleMs\);\s*restantesDoTurno = undefined;/);
    expect(envio).toContain("enviarFoto: (foto, legenda) => enviar(contarFotoDaPeca(legenda), foto).then(marcarFoto),");
    expect(turno).toContain("if (fotosDaPecaSemTeto && legenda === '') fotosForaDoTeto += 1;");
    // O teto que barra o próximo envio conta só o que está no teto.
    expect(turno.match(/if \(enviadasNoTeto\(\) >= maxSendsPerTurn\)/g)?.length).toBe(2);
    expect(turno).not.toMatch(/if \(seq >= maxSendsPerTurn\)/);
    expect(recorte).not.toMatch(/fotosDoProduto\.slice\(0,/);
  });

  it("a rota de upload só lê o corpo pelo teto (tests/unit/uploads-passam-pelo-teto)", () => {
    const rota = ler("app/api/v1/products/[id]/fotos/route.ts");
    const teto = rota.indexOf("lerCorpoComTeto(req");
    const leitura = rota.indexOf(".formData()");
    expect(teto).toBeGreaterThan(-1);
    expect(teto).toBeLessThan(leitura);
    expect(rota).not.toContain("req.formData()");
  });
});

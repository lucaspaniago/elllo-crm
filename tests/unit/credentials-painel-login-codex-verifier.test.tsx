/**
 * Fork elllo (pkce1) — O ENDEREÇO COLADO ACHA O VERIFIER DO LINK QUE FOI ABERTO.
 *
 * No iPhone, voltar da aba anônima recarrega a tela de Credenciais, e cada
 * renderização no servidor traz um par PKCE novo. Antes, o painel mandava o
 * verifier do par NOVO com o `code` do par ANTIGO e a OpenAI recusava
 * (`troca_recusada`). Agora o painel guarda `state -> verifier` no
 * `localStorage` e, ao colar, usa o do `state` que veio no endereço.
 *
 * Sabotagem que confirma que a guarda vigia: trocar `guardado ?? codeVerifier`
 * por `codeVerifier` em `PainelDeLoginCodex` deixa "recarregou" vermelho; tirar
 * o try/catch de `verifierGuardado` deixa "storage que lança" vermelho.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { PainelDeLoginCodex } from "@/app/app/ai/credentials/_components/PainelDeLoginCodex";
import {
  CHAVE_DOS_VERIFIERS,
  MAXIMO_DE_ENTRADAS,
  VALIDADE_DO_VERIFIER_MS,
  guardarVerifierDoLink,
  procurarVerifier,
  stateDoLink,
  stateDoRetornoColado,
  verifierGuardado,
} from "@/lib/ai/credenciais/verifier-do-link";

const conectar = vi.hoisted(() =>
  vi.fn(async (_entrada: unknown): Promise<{ ok: true } | { ok: false; error: string }> => ({ ok: true })),
);

vi.mock("@/app/actions/settings/conectarLoginCodex", () => ({
  conectarLoginCodex: conectar,
  desconectarLoginCodexAgora: vi.fn(async () => ({ ok: true }) as const),
}));

const VERIFIER_A = "a".repeat(60);
const VERIFIER_B = "b".repeat(60);
const linkDo = (state: string) =>
  `https://auth.openai.com/api/accounts/authorize?client_id=x&state=${encodeURIComponent(state)}&code_challenge=c`;
const coladoDo = (state: string) =>
  `http://127.0.0.1:1455/auth/callback?code=abc&state=${encodeURIComponent(state)}&client_id=x`;

function mostrar(state: string, verifier: string) {
  return render(
    <PainelDeLoginCodex
      url={linkDo(state)}
      codeVerifier={verifier}
      conectado={false}
      validada={false}
      siwcAutorizado={false}
    />,
  );
}

async function colarEConectar(texto: string) {
  const campo = screen.getByLabelText("Endereço em que o navegador parou");
  await userEvent.click(campo);
  await userEvent.paste(texto);
  await userEvent.click(screen.getByRole("button", { name: "Conectar" }));
  await vi.waitFor(() => expect(conectar).toHaveBeenCalled());
  return (conectar.mock.calls.at(-1)![0] as { codeVerifier: string }).codeVerifier;
}

/** O que o painel contou ao servidor sobre a origem do verifier (vai ao log). */
function origemMandada() {
  const { verifierDoStorage, entradaNoStorage } = conectar.mock.calls.at(-1)![0] as {
    verifierDoStorage?: boolean;
    entradaNoStorage?: string;
  };
  return { verifierDoStorage, entradaNoStorage };
}

function mapaGuardado(): Record<string, { verifier: string; expira: number }> {
  return JSON.parse(localStorage.getItem(CHAVE_DOS_VERIFIERS) ?? "{}");
}

beforeEach(() => {
  localStorage.clear();
  conectar.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("o painel guarda o verifier de cada link pelo state", () => {
  it("recarregou: o endereço do link antigo usa o verifier antigo, não o da prop nova", async () => {
    mostrar("state-A", VERIFIER_A);
    cleanup(); // a aba recarregou: o servidor mandou outro par
    mostrar("state-B", VERIFIER_B);

    expect(await colarEConectar(coladoDo("state-A"))).toBe(VERIFIER_A);
    expect(origemMandada()).toEqual({ verifierDoStorage: true, entradaNoStorage: "usada" });
  });

  it("o endereço do link atual segue usando o verifier atual", async () => {
    mostrar("state-A", VERIFIER_A);
    cleanup();
    mostrar("state-B", VERIFIER_B);

    expect(await colarEConectar(coladoDo("state-B"))).toBe(VERIFIER_B);
  });

  it("storage que lança erro: cai no verifier da prop, sem erro na tela", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    mostrar("state-B", VERIFIER_B);

    expect(await colarEConectar(coladoDo("state-A"))).toBe(VERIFIER_B);
    expect(origemMandada()).toEqual({ verifierDoStorage: false, entradaNoStorage: "sem_storage" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("localStorage inacessível (o próprio acesso lança): cai no verifier da prop", async () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      mostrar("state-B", VERIFIER_B);
      expect(await colarEConectar(coladoDo("state-A"))).toBe(VERIFIER_B);
    } finally {
      if (original) Object.defineProperty(window, "localStorage", original);
      else delete (window as { localStorage?: Storage }).localStorage;
    }
  });

  it("entrada vencida é ignorada: vale o verifier da prop", async () => {
    const t0 = Date.parse("2026-11-28T12:00:00Z");
    const agora = vi.spyOn(Date, "now").mockReturnValue(t0);
    mostrar("state-A", VERIFIER_A);
    cleanup();
    agora.mockReturnValue(t0 + VALIDADE_DO_VERIFIER_MS + 1);
    mostrar("state-B", VERIFIER_B);

    expect(await colarEConectar(coladoDo("state-A"))).toBe(VERIFIER_B);
    expect(origemMandada()).toEqual({ verifierDoStorage: false, entradaNoStorage: "ausente" });
    // E a vencida foi limpa quando o link novo foi guardado.
    expect(Object.keys(mapaGuardado())).toEqual(["state-B"]);
  });

  it("conectou: a entrada do state colado é apagada", async () => {
    mostrar("state-A", VERIFIER_A);
    cleanup();
    mostrar("state-B", VERIFIER_B);
    expect(Object.keys(mapaGuardado()).sort()).toEqual(["state-A", "state-B"]);

    await colarEConectar(coladoDo("state-A"));
    await vi.waitFor(() => expect(Object.keys(mapaGuardado())).toEqual(["state-B"]));
  });

  it("falhou: a entrada fica (o erro do servidor diz o que fazer)", async () => {
    conectar.mockResolvedValueOnce({ ok: false, error: "troca_recusada" });
    mostrar("state-A", VERIFIER_A);

    await colarEConectar(coladoDo("state-A"));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain("nesta mesma aba");
    expect(Object.keys(mapaGuardado())).toEqual(["state-A"]);
  });
});

describe("a leitura do state e o mapa no navegador", () => {
  it("lê o state do link e do endereço colado (com ou sem o começo do endereço)", () => {
    expect(stateDoLink(linkDo("s.1-2"))).toBe("s.1-2");
    expect(stateDoLink("u")).toBeNull();
    expect(stateDoLink("https://x.test/?code=1")).toBeNull();
    expect(stateDoRetornoColado(`  ${coladoDo("s.1-2")}#frag `)).toBe("s.1-2");
    expect(stateDoRetornoColado("code=abc&state=xyz")).toBe("xyz");
    expect(stateDoRetornoColado("abc")).toBeNull();
  });

  it("o mapa não cresce sem fim: guarda só os mais novos", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < MAXIMO_DE_ENTRADAS + 5; i++) {
      guardarVerifierDoLink(localStorage, `s${i}`, `v${i}`, t0 + i);
    }
    expect(Object.keys(mapaGuardado())).toHaveLength(MAXIMO_DE_ENTRADAS);
    expect(verifierGuardado(localStorage, `s${MAXIMO_DE_ENTRADAS + 4}`, t0 + 20)).toBe(`v${MAXIMO_DE_ENTRADAS + 4}`);
    expect(verifierGuardado(localStorage, "s0", t0 + 20)).toBeNull();
  });

  it("a procura diz o que achou: usada, vencida, ausente ou sem storage", () => {
    guardarVerifierDoLink(localStorage, "s", "v", 0);
    expect(procurarVerifier(localStorage, "s", 1)).toEqual({ verifier: "v", situacao: "usada" });
    expect(procurarVerifier(localStorage, "s", VALIDADE_DO_VERIFIER_MS)).toEqual({ verifier: null, situacao: "vencida" });
    expect(procurarVerifier(localStorage, "outro", 1)).toEqual({ verifier: null, situacao: "ausente" });
    expect(procurarVerifier(null, "s", 1)).toEqual({ verifier: null, situacao: "sem_storage" });
  });

  it("lixo no storage não quebra: lê nada e grava por cima", () => {
    localStorage.setItem(CHAVE_DOS_VERIFIERS, "{não é json");
    expect(verifierGuardado(localStorage, "s", 0)).toBeNull();
    localStorage.setItem(CHAVE_DOS_VERIFIERS, JSON.stringify({ s: { verifier: 1 }, __proto__: { x: 1 } }));
    expect(verifierGuardado(localStorage, "s", 0)).toBeNull();
    guardarVerifierDoLink(localStorage, "s", "v", 0);
    expect(verifierGuardado(localStorage, "s", 1)).toBe("v");
  });
});

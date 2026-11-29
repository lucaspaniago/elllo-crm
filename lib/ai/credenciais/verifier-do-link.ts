/**
 * Fork elllo (pkce1) — O VERIFIER DE CADA LINK MOSTRADO, GUARDADO NO NAVEGADOR.
 *
 * ─── O defeito ─────────────────────────────────────────────────────────────
 *
 * A página de Credenciais cria um par PKCE novo a CADA renderização no
 * servidor: o link (com o `state` assinado) e o `codeVerifier` nascem juntos e
 * só juntos valem. No iPhone, ao trocar para a aba anônima (onde se entra na
 * conta do ChatGPT) e voltar, o Safari recarrega a aba do CRM: o painel passa a
 * ter o verifier de OUTRO par, a OpenAI recusa a troca (`troca_recusada`) e a
 * segunda tentativa com o mesmo endereço já encontra o nonce queimado
 * (`estado_invalido`). Aconteceu três vezes seguidas.
 *
 * ─── A correção, só no cliente ─────────────────────────────────────────────
 *
 * O painel guarda, para cada link que mostrou, `state -> {verifier, expira}`
 * no `localStorage`. Ao colar, o `state` do endereço colado acha o verifier do
 * link que de fato foi aberto. Sem entrada (ou sem storage), vale o verifier
 * da prop, como antes. Sem migration e sem mudar o formato do `state`.
 *
 * ─── Por que isso não abre brecha ──────────────────────────────────────────
 *
 * O verifier já vai no HTML da página. O `state` é assinado com a empresa e a
 * pessoa, vale 10 minutos, e o nonce dele é de uso único no servidor. A
 * entrada vive 15 minutos no navegador de quem conectou e é apagada quando a
 * conexão dá certo.
 *
 * Todo acesso ao storage é protegido: aba privada, quota cheia ou storage
 * bloqueado caem no comportamento de antes, sem erro na tela. Nada aqui lê
 * `window` fora de `storageDoNavegador` (o resto recebe o storage injetado).
 */

/** A chave do mapa no `localStorage`. */
export const CHAVE_DOS_VERIFIERS = "siwc:verifier-por-state:v1";

/** Quanto a entrada vive no navegador (o `state` vale 10 min no servidor). */
export const VALIDADE_DO_VERIFIER_MS = 15 * 60 * 1000;

/** Teto de entradas: recarregar a tela muitas vezes não faz o mapa crescer sem fim. */
export const MAXIMO_DE_ENTRADAS = 10;

/** O recorte mínimo do Storage que usamos. */
export type StorageDoVerifier = Pick<Storage, "getItem" | "setItem">;

type Entrada = { verifier: string; expira: number };
/** Pares `[state, entrada]`: lista, e não objeto, para um `state` nunca virar chave especial. */
type Entradas = Array<[string, Entrada]>;

/** O `localStorage` do navegador, ou `null` quando não existe ou está bloqueado. */
export function storageDoNavegador(): StorageDoVerifier | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/** O `state` do link de autorização mostrado na tela. */
export function stateDoLink(url: string): string | null {
  try {
    const state = new URL(url).searchParams.get("state")?.trim() ?? "";
    return state === "" ? null : state;
  } catch {
    return null;
  }
}

/**
 * O `state` do endereço colado. Mesma leitura de `lerRetornoColado`
 * (`lib/ai/pontos/pkce-da-assinatura.ts`), que não pode vir ao cliente porque
 * aquele módulo importa `node:crypto`.
 */
export function stateDoRetornoColado(texto: string): string | null {
  const limpo = texto.trim();
  const inicio = limpo.indexOf("?");
  const consulta = inicio >= 0 ? limpo.slice(inicio + 1) : limpo.includes("=") ? limpo : "";
  if (consulta === "") return null;
  const state = new URLSearchParams(consulta.split("#")[0]).get("state")?.trim() ?? "";
  return state === "" ? null : state;
}

function lerEntradas(storage: StorageDoVerifier): Entradas {
  const bruto = storage.getItem(CHAVE_DOS_VERIFIERS);
  if (!bruto) return [];
  let lido: unknown;
  try {
    lido = JSON.parse(bruto);
  } catch {
    return []; // lixo de outra versão: a próxima gravação escreve por cima
  }
  if (!lido || typeof lido !== "object" || Array.isArray(lido)) return [];
  const entradas: Entradas = [];
  for (const [state, valor] of Object.entries(lido as Record<string, unknown>)) {
    const e = valor as Partial<Entrada> | null;
    if (e && typeof e.verifier === "string" && typeof e.expira === "number") {
      entradas.push([state, { verifier: e.verifier, expira: e.expira }]);
    }
  }
  return entradas;
}

function semVencidas(entradas: Entradas, agora: number): Entradas {
  return entradas
    .filter(([, e]) => e.expira > agora)
    .sort(([, a], [, b]) => b.expira - a.expira)
    .slice(0, MAXIMO_DE_ENTRADAS);
}

function gravarEntradas(storage: StorageDoVerifier, entradas: Entradas): void {
  storage.setItem(CHAVE_DOS_VERIFIERS, JSON.stringify(Object.fromEntries(entradas)));
}

/** Guarda o verifier do link mostrado e limpa as entradas vencidas. */
export function guardarVerifierDoLink(
  storage: StorageDoVerifier | null,
  state: string,
  verifier: string,
  agora: number,
): void {
  if (!storage) return;
  try {
    const outras = lerEntradas(storage).filter(([s]) => s !== state);
    const nova: [string, Entrada] = [state, { verifier, expira: agora + VALIDADE_DO_VERIFIER_MS }];
    gravarEntradas(storage, semVencidas([nova, ...outras], agora));
  } catch {
    // Storage bloqueado, cheio ou com lixo: segue sem guardar (vale a prop).
  }
}

/**
 * O que a procura achou — vai ao log do servidor (só a situação, nunca o
 * verifier), para saber se a reserva da prop foi usada e por quê.
 */
export type SituacaoDoVerifier = "usada" | "vencida" | "ausente" | "sem_storage";

/** Procura o verifier deste `state` e diz o que achou. */
export function procurarVerifier(
  storage: StorageDoVerifier | null,
  state: string,
  agora: number,
): { verifier: string | null; situacao: SituacaoDoVerifier } {
  if (!storage) return { verifier: null, situacao: "sem_storage" };
  try {
    const achada = lerEntradas(storage).find(([s]) => s === state)?.[1];
    if (!achada) return { verifier: null, situacao: "ausente" };
    if (achada.expira <= agora) return { verifier: null, situacao: "vencida" };
    return { verifier: achada.verifier, situacao: "usada" };
  } catch {
    return { verifier: null, situacao: "sem_storage" };
  }
}

/** O verifier guardado para este `state`, se ainda não venceu. */
export function verifierGuardado(
  storage: StorageDoVerifier | null,
  state: string,
  agora: number,
): string | null {
  return procurarVerifier(storage, state, agora).verifier;
}

/** Apaga a entrada deste `state` (e as vencidas), depois de conectar. */
export function esquecerVerifierDoLink(
  storage: StorageDoVerifier | null,
  state: string,
  agora: number,
): void {
  if (!storage) return;
  try {
    gravarEntradas(storage, semVencidas(lerEntradas(storage), agora).filter(([s]) => s !== state));
  } catch {
    // Sem storage utilizável não há o que apagar.
  }
}

/*
 * Fork elllo (pkce2) — O LINK DE REAUTORIZAÇÃO SOBREVIVE À RECARGA DA TELA.
 *
 * Depois de um `invalid_grant`, a action devolve um link novo com o client_id
 * que a OpenAI emitiu (a doc manda reautorizar com ele). O Safari do iPhone
 * recarrega a aba ao voltar do login; sem guardar, a tela recarregada mostraria
 * de novo o link de primeiro cadastro (`dynamic_agent_client`) e o ciclo
 * recomeçaria. O link fica aqui, por empresa, pelo mesmo prazo do `state` no
 * servidor (10 min). O verifier dele vai para o mapa de cima, como o de
 * qualquer link mostrado. O link não é segredo: o `state` é assinado e de uso
 * único, e sem o verifier o `code` não troca.
 */

/** A chave do link de reautorização no `localStorage`. */
export const CHAVE_DO_LINK_DE_REAUTORIZACAO = "siwc:link-de-reautorizacao:v1";

/** O mesmo prazo do `state` no servidor (`VALIDADE_DO_ESTADO_MS`, 10 min). */
export const VALIDADE_DO_LINK_DE_REAUTORIZACAO_MS = 10 * 60 * 1000;

export type StorageDoLink = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Guarda o link novo desta empresa. Storage bloqueado: segue sem guardar. */
export function guardarLinkDeReautorizacao(
  storage: StorageDoLink | null,
  empresaId: string,
  url: string,
  agora: number,
): void {
  if (!storage || !empresaId) return;
  try {
    storage.setItem(
      CHAVE_DO_LINK_DE_REAUTORIZACAO,
      JSON.stringify({ empresaId, url, expira: agora + VALIDADE_DO_LINK_DE_REAUTORIZACAO_MS }),
    );
  } catch {
    // Sem storage, vale o link da página.
  }
}

/** O link guardado desta empresa, se ainda vale e se o verifier dele está no mapa. */
export function lerLinkDeReautorizacao(
  storage: StorageDoLink | null,
  empresaId: string,
  agora: number,
): { url: string; codeVerifier: string } | null {
  if (!storage || !empresaId) return null;
  try {
    const bruto = storage.getItem(CHAVE_DO_LINK_DE_REAUTORIZACAO);
    if (!bruto) return null;
    const lido = JSON.parse(bruto) as { empresaId?: unknown; url?: unknown; expira?: unknown } | null;
    if (
      !lido ||
      lido.empresaId !== empresaId ||
      typeof lido.url !== "string" ||
      typeof lido.expira !== "number" ||
      lido.expira <= agora
    ) {
      return null;
    }
    const state = stateDoLink(lido.url);
    const verifier = state ? verifierGuardado(storage, state, agora) : null;
    return verifier ? { url: lido.url, codeVerifier: verifier } : null;
  } catch {
    return null;
  }
}

/** Apaga o link guardado (depois de conectar). */
export function esquecerLinkDeReautorizacao(storage: StorageDoLink | null): void {
  if (!storage) return;
  try {
    storage.removeItem(CHAVE_DO_LINK_DE_REAUTORIZACAO);
  } catch {
    // Sem storage utilizável não há o que apagar.
  }
}

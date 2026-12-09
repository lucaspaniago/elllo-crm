/**
 * SAÍDA BLOQUEADA — a organização inteira não manda NADA para fora (fork elllo, saida1).
 *
 * Pedido do dono para a instalação de teste de uma loja (Martinica, etapa 0): o número dela
 * fica ligado ao CRM só para RECEBER; nenhuma mensagem, mídia, áudio, reação, boas-vindas,
 * campanha, aniversário, follow-up, aviso, apanhado ou envio pelo painel pode sair, e o
 * WhatsApp dela nunca pode ver "lida" nem "online" vindos daqui.
 *
 * ## Onde barra (o mais baixo possível, para nenhum caminho escapar)
 *
 * - `lib/waha/client.ts`: TODO método que escreve no WAHA (texto, mídia, vCard, reação,
 *   editar, apagar, visto, presença, status, recusa de chamada) começa por
 *   `barrarSaidaDaSessao`. Como todo envio pelo WhatsApp não oficial passa por esse
 *   cliente, nenhum caminho de cima (agente, painel, campanha, regra, aviso) escapa.
 * - `lib/agent-engine/edge/crm/session-reconciler.ts`: o redrive do watchdog, o único que
 *   fala com o WAHA sem o cliente, marca a mensagem `failed` com `saida_bloqueada`.
 * - Os outros canais (`lib/channels/adapters/*`): `send`, `sendReaction` e `sendTemplate`
 *   começam por `barrarSaidaDaOrg`.
 * - A sessão do WAHA nasce (e converge) com `noweb.markOnline = false`: sem "online".
 *
 * ## Como barra
 *
 * Lança `SaidaBloqueadaError`, uma `FalhaDeEnvioDoCanal` PERMANENTE: quem envia grava a
 * mensagem como `failed` (fica o registro) e não tenta de novo. A ENTRADA não muda: as
 * mensagens recebidas seguem chegando à caixa do painel.
 *
 * ## A chave
 *
 * `SAIDA_BLOQUEADA_ORGS` — uuids das organizações, separados por vírgula. Vazia (o padrão)
 * = nada muda, byte a byte. A sessão do WAHA é reconhecida pelo nome, que sempre começa
 * por `org_<8 primeiros hex do uuid>` (`lib/channels/nome-da-sessao.ts`); um prefixo que
 * coincida com outra organização da mesma instalação bloquearia as duas — o lado seguro.
 *
 * ## A exceção (saidalib1, 08/12/2026 — pedido do dono: "Exceção na trava")
 *
 * `SAIDA_LIBERADA_PARA` — itens `org:numero`, separados por vírgula. Com a organização
 * bloqueada, SÓ o envio de TEXTO e de IMAGEM (`sendMessage` e `sendMedia` com `sendImage`
 * no cliente; os mesmos dois caminhos no adaptador do WAHA) para um número da lista
 * DAQUELA organização passa. Todo o resto continua barrado, inclusive para esse número:
 * visto, presença ("digitando"), status, áudio, vídeo, documento, figurinha, reação,
 * editar, apagar, cartão de contato, os outros adaptadores e o redrive do watchdog.
 * saidalib2 (08/12/2026): o item também pode ser `org:<dígitos>@lid`, o @lid EXATO do
 * contato da lista. O WhatsApp guarda muitos contatos só pelo @lid, e o adaptador manda
 * para ele sem converter (`resolveCanonicalCusChatId` só mexe em @c.us): sem isto nenhuma
 * resposta ao número liberado passava. Só esse @lid casa; qualquer outro continua barrado. O número casa só pelos dígitos de um chatId `<número>@c.us` /
 * `@s.whatsapp.net` (ou E.164), com e sem o nono dígito; `@lid`, grupo e canal nunca
 * casam. Item malformado é ignorado (o lado seguro). Vazia (o padrão) = nada muda.
 */
import { FalhaDeEnvioDoCanal } from "./falha-de-envio";
import { nomeCurtoDaSessao } from "./nome-da-sessao";

export const CODIGO_DA_SAIDA_BLOQUEADA = "saida_bloqueada";
export const MENSAGEM_DA_SAIDA_BLOQUEADA =
  "A saída desta organização está bloqueada: nada foi enviado.";

export class SaidaBloqueadaError extends FalhaDeEnvioDoCanal {
  readonly code = CODIGO_DA_SAIDA_BLOQUEADA;
  constructor(public readonly onde: string) {
    super(`${CODIGO_DA_SAIDA_BLOQUEADA}: ${MENSAGEM_DA_SAIDA_BLOQUEADA} (${onde})`, "permanente");
    this.name = "SaidaBloqueadaError";
  }
}

function orgsBloqueadas(fonte: NodeJS.ProcessEnv): string[] {
  return (fonte.SAIDA_BLOQUEADA_ORGS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
}

/** O começo do nome de TODA sessão do WAHA da organização (`org_<8 hex>`). */
export function prefixoDaSessaoDaOrg(orgId: string): string {
  // Os 8 primeiros caracteres do uuid não têm hífen: as duas grafias do nome
  // (`nomeCurtoDaSessao` e `nomeDaSessaoNovo`) começam pelo mesmo prefixo.
  return nomeCurtoDaSessao(orgId.trim().toLowerCase());
}

export function saidaBloqueadaDaOrg(orgId: string | null | undefined, fonte: NodeJS.ProcessEnv = process.env): boolean {
  if (!orgId) return false;
  return orgsBloqueadas(fonte).includes(orgId.trim().toLowerCase());
}

export function sessaoDeOrgBloqueada(sessao: string | null | undefined, fonte: NodeJS.ProcessEnv = process.env): boolean {
  if (!sessao) return false;
  const s = sessao.trim().toLowerCase();
  return orgsBloqueadas(fonte).some((o) => {
    const p = prefixoDaSessaoDaOrg(o);
    return s === p || s.startsWith(`${p}_`);
  });
}

/** Só para envio de TEXTO ou IMAGEM: o destino (chatId ou E.164) que a exceção pode liberar. */
export interface LiberacaoDeTexto {
  para: string | null | undefined;
}

/** As formas do número (com e sem o nono dígito do Brasil). */
function formasDoNumero(digitos: string): string[] {
  const d = digitos;
  if (/^55\d{2}9\d{8}$/.test(d)) return [d, d.slice(0, 4) + d.slice(5)];
  if (/^55\d{10}$/.test(d)) return [d, d.slice(0, 4) + "9" + d.slice(4)];
  return [d];
}

/** Chave de um @lid na lista (`lid:<dígitos>`): nunca colide com a forma de número. */
function chaveDoLid(destino: string | null | undefined): string | null {
  const m = /^(\d{6,20})@lid$/.exec(String(destino ?? "").trim());
  return m ? `lid:${m[1]!}` : null;
}

/** Os dígitos do destino, só de chatId de pessoa (`@c.us`, `@s.whatsapp.net`) ou E.164. `@lid`, grupo e canal: null. */
export function numeroDoDestino(destino: string | null | undefined): string | null {
  const s = String(destino ?? "").trim();
  const m = /^\+?(\d{10,15})(?:@(?:c\.us|s\.whatsapp\.net))?$/.exec(s);
  return m ? m[1]! : null;
}

/** Os números liberados (todas as formas) de UMA organização, lidos de `SAIDA_LIBERADA_PARA`. */
export function numerosLiberadosDaOrg(orgId: string | null | undefined, fonte: NodeJS.ProcessEnv = process.env): Set<string> {
  const alvo = String(orgId ?? "").trim().toLowerCase();
  const saida = new Set<string>();
  if (!alvo) return saida;
  for (const item of (fonte.SAIDA_LIBERADA_PARA ?? "").split(",")) {
    const i = item.indexOf(":");
    if (i <= 0) continue;
    const org = item.slice(0, i).trim().toLowerCase();
    if (org !== alvo) continue;
    const lid = chaveDoLid(item.slice(i + 1));
    if (lid) {
      saida.add(lid);
      continue;
    }
    if (/@/.test(item.slice(i + 1))) continue;
    const digitos = item.slice(i + 1).replace(/\D/g, "");
    if (org !== alvo || !/^55\d{10,11}$/.test(digitos)) continue;
    for (const f of formasDoNumero(digitos)) saida.add(f);
  }
  return saida;
}

/** O texto para este destino está liberado na organização (a exceção da trava). */
export function textoLiberadoPara(orgId: string | null | undefined, destino: string | null | undefined, fonte: NodeJS.ProcessEnv = process.env): boolean {
  const n = chaveDoLid(destino) ?? numeroDoDestino(destino);
  return n !== null && numerosLiberadosDaOrg(orgId, fonte).has(n);
}

/** A organização bloqueada dona da sessão (pelo prefixo), ou null. */
function orgBloqueadaDaSessao(sessao: string, fonte: NodeJS.ProcessEnv): string | null {
  const s = sessao.trim().toLowerCase();
  return (
    orgsBloqueadas(fonte).find((o) => {
      const p = prefixoDaSessaoDaOrg(o);
      return s === p || s.startsWith(`${p}_`);
    }) ?? null
  );
}

/**
 * Lança `SaidaBloqueadaError` se a organização está com a saída bloqueada. `liberacao` só
 * vem do envio de TEXTO ou IMAGEM: com o destino na lista da organização, passa (a exceção).
 */
export function barrarSaidaDaOrg(
  orgId: string | null | undefined,
  onde: string,
  fonte: NodeJS.ProcessEnv = process.env,
  liberacao?: LiberacaoDeTexto,
): void {
  if (!saidaBloqueadaDaOrg(orgId, fonte)) return;
  if (liberacao && textoLiberadoPara(orgId, liberacao.para, fonte)) return;
  throw new SaidaBloqueadaError(onde);
}

/**
 * Lança `SaidaBloqueadaError` se a sessão do WAHA é de organização com a saída bloqueada.
 * `liberacao` só vem do envio de TEXTO ou IMAGEM (ver `barrarSaidaDaOrg`).
 */
export function barrarSaidaDaSessao(
  sessao: string | null | undefined,
  onde: string,
  fonte: NodeJS.ProcessEnv = process.env,
  liberacao?: LiberacaoDeTexto,
): void {
  if (!sessaoDeOrgBloqueada(sessao, fonte)) return;
  const org = orgBloqueadaDaSessao(String(sessao), fonte);
  if (liberacao && org && textoLiberadoPara(org, liberacao.para, fonte)) return;
  throw new SaidaBloqueadaError(onde);
}

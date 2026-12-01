/**
 * O AVISO DE SAÍDA AO DONO (fork elllo, pausa-com-caso, 01/12/2026).
 *
 * Quando um contato da organização em `PAUSA_COM_CASO_ORGS` pede para sair (o PARAR que
 * `lib/channels/pos-entrada.ts` reconhece com `ehPedidoDeOptOut`) e é bloqueado AGORA, o
 * dono recebe uma nota curta no WhatsApp dizendo quem pediu para sair. Nada sai para a
 * pessoa, e o bloqueio continua exatamente igual (LGPD): este módulo só AVISA, depois do
 * bloqueio gravado.
 *
 * O caminho é o MESMO da nota de tom áspero (`tolerancia-ao-sentimento.ts`) e do aviso de
 * caso: a configuração do aviso (`config_aviso_de_caso`: a conexão que envia e o número do
 * dono), a prontidão da conexão, o transporte de `lib/channels/` e o espaçamento do número
 * (pacing). Sem linha de entrega e sem nova tentativa: a nota que não pode sair agora
 * (espaçamento, conexão fora) simplesmente não sai, e o motivo vai ao log. O bloqueio, que é
 * o que importa, já está gravado.
 *
 * NUNCA lança (`avisarDonoDaSaida`): roda dentro da ingestão, e uma exceção aqui não pode
 * derrubar a mensagem de ninguém.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import type { AvisoDb, PacingDoAviso, TransporteDoAviso } from "./aviso-ao-suporte";
import { enviarParte } from "./envio-em-partes";
import { sanitizarTextoDoLead } from "./sanitizar-texto-do-lead";
import { linkDaConversa } from "./texto-do-aviso-de-passagem";
import { primeiroNome } from "./texto-do-aviso";
import { urlPublicaUsavel } from "./url-publica";

export interface DepsDoAvisoDeSaida {
  canais: Pick<
    AvisoDb,
    | "carregaConfig"
    | "carregaCanal"
    | "destinoEhDaPropriaOrganizacao"
    | "nomeDoContato"
    | "marcaDaOrganizacao"
    | "registraJidDoAviso"
  >;
  transporte: TransporteDoAviso;
  pacing: PacingDoAviso;
  /** `env.NEXT_PUBLIC_APP_URL` já lido; inutilizável = a nota sai sem link. */
  urlPublica: string | null;
  clock: () => Date;
}

export interface EntradaDoAvisoDeSaida {
  organizationId: string;
  contactId: string;
  conversationId: string | null;
  /** A mensagem que pediu a saída (o "PARAR"), crua. */
  texto: string | null;
}

export type DesfechoDoAvisoDeSaida =
  | "enviado"
  | "aviso_desligado"
  | "canal_indisponivel"
  | "canal_desconectado"
  | "transporte_ausente"
  | "espacamento"
  | "teto_diario"
  | "destino_da_propria_organizacao"
  | "destino_invalido";

const TETO_DA_MENSAGEM = 120;

/** A nota, numa mensagem só. Pura e total. */
export function textoDoAvisoDeSaida(nota: {
  marca: string;
  nomeDoCliente: string | null;
  mensagem: string | null;
  link: string | null;
}): string {
  const cliente = primeiroNome(nota.nomeDoCliente);
  const linhas = [
    `🔕 ${nota.marca}: ${cliente ?? "um contato"} pediu para sair`,
    "Bloqueei o contato e não mandei nada para ele.",
  ];
  const trecho = sanitizarTextoDoLead(nota.mensagem, TETO_DA_MENSAGEM)?.replace(/["“”]/g, "'") ?? null;
  if (trecho) linhas.push(`Mensagem: "${trecho}"`);
  if (nota.link) linhas.push(`Abrir: ${nota.link}`);
  return linhas.join("\n");
}

/** O envio da nota. Lança só por defeito de programa ou do transporte; quem chama segura. */
export async function enviarAvisoDeSaida(
  deps: DepsDoAvisoDeSaida,
  entrada: EntradaDoAvisoDeSaida,
): Promise<DesfechoDoAvisoDeSaida> {
  const orgId = entrada.organizationId;
  const cfg = await deps.canais.carregaConfig(orgId);
  if (!cfg || !cfg.ligado || !cfg.channel_session_id || !cfg.telefone_destino) return "aviso_desligado";
  const channelSessionId = cfg.channel_session_id;

  const canal = await deps.canais.carregaCanal(orgId, channelSessionId);
  if (!canal || canal.archived_at || canal.desativado || !canal.aceitaMensagemLivre) return "canal_indisponivel";
  if (canal.status !== "WORKING") return "canal_desconectado";
  if (!(await deps.transporte.configurado(orgId, canal))) return "transporte_ausente";

  const agora = deps.clock();
  const pacing = await deps.pacing.decide(orgId, channelSessionId, agora);
  if (!pacing.liberado) return pacing.motivo === "teto_diario" ? "teto_diario" : "espacamento";

  if (await deps.canais.destinoEhDaPropriaOrganizacao(orgId, cfg.telefone_destino)) {
    return "destino_da_propria_organizacao";
  }
  const to = await deps.transporte.resolveDestino(orgId, canal, cfg.telefone_destino);
  if (!to) return "destino_invalido";

  const [marca, nome] = await Promise.all([
    deps.canais.marcaDaOrganizacao(orgId),
    deps.canais.nomeDoContato(orgId, entrada.contactId),
  ]);
  const link =
    entrada.conversationId && urlPublicaUsavel(deps.urlPublica)
      ? linkDaConversa(deps.urlPublica as string, entrada.conversationId)
      : null;
  const nota = textoDoAvisoDeSaida({ marca: marca.nome, nomeDoCliente: nome, mensagem: entrada.texto, link });

  await enviarParte({
    transporte: deps.transporte,
    pacing: deps.pacing,
    organizationId: orgId,
    canal,
    channelSessionId,
    to,
    partes: [nota],
    jaEnviadas: 0,
    agora,
  });
  try {
    await deps.canais.registraJidDoAviso(orgId, to);
  } catch (err) {
    logger.warn("[aviso-de-saida] JID do destino não registrado", {
      organizationId: orgId,
      causa: err instanceof Error ? err.message : String(err),
    });
  }
  return "enviado";
}

/**
 * A nota de produção: monta as dependências (imports tardios, como a tolerância — a
 * ingestão não arrasta transporte nem pacing para quem não liga a chave) e envia.
 * NUNCA lança.
 */
export async function avisarDonoDaSaida(
  admin: SupabaseClient,
  entrada: EntradaDoAvisoDeSaida,
): Promise<DesfechoDoAvisoDeSaida | "falhou"> {
  try {
    const [{ createSupabaseAvisoDb }, { criarTransporteDoAviso }, { criarPacingDoCanal }, { env }] =
      await Promise.all([
        import("./aviso-ao-suporte"),
        import("./aviso-ao-suporte.handler"),
        import("@/lib/agent-engine/pacing/ledger-supabase"),
        import("@/lib/env"),
      ]);
    const desfecho = await enviarAvisoDeSaida(
      {
        canais: createSupabaseAvisoDb(admin),
        transporte: await criarTransporteDoAviso(admin as never),
        pacing: await criarPacingDoCanal(admin),
        urlPublica: env.NEXT_PUBLIC_APP_URL,
        clock: () => new Date(),
      },
      entrada,
    );
    logger.info("[aviso-de-saida] pedido de saída avisado ao dono", {
      organizationId: entrada.organizationId,
      desfecho,
    });
    return desfecho;
  } catch (err) {
    logger.warn("[aviso-de-saida] a nota ao dono não saiu (o bloqueio está gravado)", {
      organizationId: entrada.organizationId,
      causa: err instanceof Error ? err.message.slice(0, 200) : String(err),
    });
    return "falhou";
  }
}

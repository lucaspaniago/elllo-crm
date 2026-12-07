/**
 * A FOTO VAI JUNTO — o agente apresenta o produto com a foto do catálogo.
 *
 * Ideia de @vgamkt, a partir do #1130 (lá, sob medida para uma loja de motos);
 * aqui, para todo nicho que cadastra produto com foto (migration 0390).
 *
 * O caminho do envio é o que o handler de mensagens JÁ sabe mandar: mídia com
 * `media_storage_path` em `whatsapp-media/<org>/<conversa>/…`, URL assinada curta
 * para o canal, nunca base64. Para chegar lá, a foto é COPIADA do catálogo para
 * a pasta da conversa. É essa cópia que a conversa possui: a inbox a mostra, a
 * LGPD a apaga junto com a conversa — e o catálogo não perde nada.
 *
 * O destino é determinístico (`catalogo-<arquivo>`): reenviar a mesma foto na
 * mesma conversa, ou o replay de um job que caiu depois da cópia, reaproveita o
 * arquivo em vez de encher a cota de Storage do cliente com duplicatas.
 */
import { BUCKET_DAS_FOTOS, fotoPertenceAoProduto, mimeDaFoto } from '@/lib/catalogo/fotos';
import type { TipoDeMidiaComLegenda } from '@/lib/messaging/media/midia-com-legenda';
import { createAdminClient } from '@/lib/supabase/admin';

import type { Queryable } from '../queue/queue';
import { OK_KINDS, type BubbleOutcome } from './split-message';

/** Teto de legenda de imagem do WhatsApp. Texto maior sai como texto, antes das fotos. */
export const LIMITE_DA_LEGENDA = 1024;

/**
 * Fotos da peça pedida num envio (fork elllo, lote6). Não é o teto de mensagens do turno (esse continua para texto
 * e o resto): é a proteção do job. A fila devolve o job depois de `QUEUE_VISIBILITY_TIMEOUT_MS` (10 min) sem
 * renovar a posse; com o intervalo de foto (média ~2,75 s), 60 fotos levam ~3 min e sobra folga para o modelo e
 * a rede. Acima disso, o envio repetiria fotos. Só as que vão sair são copiadas.
 */
export const FOTOS_DA_PECA_POR_ENVIO = 60;

/**
 * Intervalo entre as fotos da peça (lote6): 2 a 3,5 s, ao acaso. Mais largo que o das bolhas de texto (1,2 a 2 s):
 * foto é envio de arquivo, e uma pessoa mandando foto a foto pela galeria leva uns 2 a 4 s entre elas. O acaso
 * tira a cadência fixa, que é o que o WhatsApp lê como robô. O throttle do número, se for maior, vira o piso.
 */
export function intervaloEntreFotos(throttleMs: number = 1200, aleatorio: () => number = Math.random): number {
  return Math.max(throttleMs, 2000) + Math.floor(aleatorio() * 1500);
}

const BUCKET_DA_CONVERSA = 'whatsapp-media';

/**
 * A pasta em que o DRY-RUN deixa as fotos preparadas (#2490).
 *
 * O teste roda a MESMA `prepararFotosDoProduto` do envio real — mesma query no
 * catálogo, mesmo filtro de dono, mesma cópia por service role — mas o destino
 * não é a pasta de conversa nenhuma: o sandbox não tem conversa, e anexo em
 * pasta de conversa seria efeito permanente onde a issue manda não criar nenhum.
 * Segmento determinístico (não é UUID): repetir o teste reaproveita o arquivo
 * em vez de encher a cota de Storage do cliente com duplicatas.
 */
export const PASTA_DE_TESTE_DE_MIDIA = 'dry-run';

export interface FotoParaEnvio {
  /**
   * Marca da foto do catálogo (main, apresentação). Opcional porque a MESMA
   * cadeia de envio leva o documento do material da empresa (#4129), que não é
   * imagem; quem monta foto sempre declara.
   */
  kind?: 'image';
  /** caminho em `whatsapp-media`, dentro da pasta da conversa */
  storagePath: string;
  mime: string;
  /**
   * Tipo do anexo, quando NÃO é imagem. As fotos do produto não declaram (o
   * caminho de envio trata ausente como imagem, o comportamento de sempre); o
   * material da empresa (#4129) declara `document` e sai como arquivo, não como
   * foto.
   */
  type?: TipoDeMidiaComLegenda;
  /** Nome do documento para o cliente (material da empresa); foto não declara. */
  filename?: string;
}

/**
 * O que o dry-run apurou sobre a mídia que a resposta USARIA (#2490).
 *
 * É o mesmo preparo do caminho de produção, só que sem enviar nada: `anexos` é
 * o que sairia, `fotosCadastradas` × `fotosPreparadas` é a conta que a tela do
 * teste informa, e `falha` presente significa teste VERMELHO — o dry-run não
 * degrada para só texto nem se aprova com a mídia pendente.
 */
export interface MidiaPreparada {
  /** O `produto_codigo` da resposta — o mesmo `codigo` que `crm_search_products` devolve. */
  codigo: string;
  /** O produto foi achado ATIVO no catálogo da organização. */
  produtoResolvido: boolean;
  /** Fotos cadastradas do produto (as que o envio real veria). */
  fotosCadastradas: number;
  /** Fotos que a preparação deixou prontas. */
  fotosPreparadas: number;
  /** Os anexos previstos, no formato que o envio real montaria. */
  anexos: FotoParaEnvio[];
  /** Presente = falha explícita: código sem produto, ou foto que não copiou. */
  falha?: { code: string; message: string };
}

/** Copia do catálogo para a conversa. `true` = o arquivo está no destino. */
export type CopiarFoto = (origem: string, destino: string) => Promise<boolean>;

interface Log {
  warn(msg: string, fields?: Record<string, unknown>): void;
}

export function copiarFotoNoStorage(log: Log): CopiarFoto {
  return async (origem, destino) => {
    const { error } = await createAdminClient()
      .storage.from(BUCKET_DAS_FOTOS)
      .copy(origem, destino, { destinationBucket: BUCKET_DA_CONVERSA });
    if (!error) return true;
    // Já copiada antes para esta conversa: o arquivo que precisamos está lá.
    if (/already exists/i.test(error.message) || (error as { statusCode?: string }).statusCode === '409') {
      return true;
    }
    log.warn('foto do catálogo não copiada para a conversa', { detalhe: error.message.slice(0, 120) });
    return false;
  };
}

/**
 * Fotos da cor (lote5, pedido do site da Martinica, rodada 7). Na loja, as fotos da COR de um modelo moram numa peça
 * dessa cor, a "guardiã"; as outras peças da cor podem não ter foto própria. A view `gestao.fotos_da_peca` (só no
 * banco da loja) diz, para cada peça, de qual peça são as fotos que ela mostra: a própria, ou a guardiã da cor.
 *
 * Banco sem a view (o CRM do Lucas não tem o schema `gestao`): fica o jeito de sempre, só as fotos da peça. A falta
 * é lembrada por um tempo, para não perguntar ao banco a cada envio.
 */
const VIEW_DAS_FOTOS_DA_COR = 'gestao.fotos_da_peca';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Caminho de foto de QUALQUER peça desta organização: `<org>/<uuid da peça>/<arquivo>`, na forma do catálogo. */
function fotoDaOrganizacao(caminho: string, tenantId: string): boolean {
  const dono = caminho.split('/')[1] ?? '';
  return UUID.test(dono) && fotoPertenceAoProduto(caminho, tenantId, dono);
}
const SEM_VIEW_POR_MS = 10 * 60_000;
let semViewAte = 0;

/** Só para os testes: esquece que o banco não tinha a view. */
export function esquecerFaltaDaViewDasFotos(): void {
  semViewAte = 0;
}

/**
 * As fotos que a view dá para a peça. O contrato é só `organization_id`, `peca_id` e `fotos` (na ordem, a
 * primeira é a capa): a view decide de qual nível elas vêm — hoje a cor (lote5); depois unidade > tamanho > cor,
 * sem mudar nada aqui. Cada caminho já diz de qual peça é (`<org>/<peça>/<arquivo>`), e quem chama confere.
 */
async function fotosPelaView(db: Queryable, tenantId: string, pecaId: string): Promise<string[] | null> {
  if (Date.now() < semViewAte) return null;
  try {
    const { rows } = await db.query<{ fotos: string[] | null }>(
      `select fotos from ${VIEW_DAS_FOTOS_DA_COR} where organization_id = $1 and peca_id = $2`,
      [tenantId, pecaId],
    );
    return rows[0]?.fotos ?? null;
  } catch (e) {
    // 42P01: a view (ou o schema) não existe neste banco; 3F000: schema não existe. Qualquer outro erro também
    // degrada para o jeito de sempre, sem lembrar (pode ser passageiro).
    const code = (e as { code?: string }).code;
    if (code === '42P01' || code === '3F000') semViewAte = Date.now() + SEM_VIEW_POR_MS;
    return null;
  }
}

export type FotosPreparadas =
  | { ok: true; fotos: FotoParaEnvio[]; tinha: number }
  | { ok: false; code: 'produto_nao_encontrado'; message: string };

/**
 * Acha o produto pelo código e deixa as fotos dele prontas na pasta da conversa.
 *
 * Produto que não existe (ou está desativado) é erro de ENSINO, antes de enviar
 * qualquer coisa: o modelo corrige o código e tenta de novo. Foto que não copia
 * NÃO derruba o envio — ela fica de fora e o texto sai (degradar para só texto);
 * `tinha` deixa quem chama dizer ao modelo que faltou foto.
 *
 * Fotos da peça do acervo (lote5/lote6): quando o banco tem a view `gestao.fotos_da_peca` (só o da loja), ela
 * decide o que a peça mostra — as próprias, as do tamanho ou as da cor —, porque a lista da peça guardiã guarda
 * `[cor | tamanho | próprias]` e mandá-la inteira mandaria fotos de outro nível. Sem a view (o CRM do Lucas) ou
 * sem linha nela (produto fora do acervo), as próprias, como sempre. Uma ida a mais ao banco por envio.
 */
export async function prepararFotosDoProduto(
  db: Queryable,
  copiar: CopiarFoto,
  input: { tenantId: string; conversationId: string; codigo: string },
): Promise<FotosPreparadas> {
  const { rows } = await db.query<{ id: string; fotos: string[] | null }>(
    'select id, fotos from catalog_products where organization_id = $1 and codigo = $2 and ativo',
    [input.tenantId, input.codigo.trim()],
  );
  const produto = rows[0];
  if (!produto) {
    return {
      ok: false,
      code: 'produto_nao_encontrado',
      message:
        `não há produto ativo com o código ${JSON.stringify(input.codigo)} no catálogo. Use o ` +
        '`codigo` que crm_search_products devolveu, ou envie sem produto_codigo.',
    };
  }
  // Só caminho desta organização: a linha é gravável pelo PostgREST e a cópia é por service role — sem o
  // filtro, sairia foto de outra organização. As da view têm de ser da pasta de alguma peça da organização
  // (a própria, a guardiã do tamanho ou a da cor); as próprias, da pasta do produto.
  const daView = await fotosPelaView(db, input.tenantId, produto.id);
  const deste =
    daView !== null
      ? daView.filter((c) => fotoDaOrganizacao(c, input.tenantId))
      : (produto.fotos ?? []).filter((c) => fotoPertenceAoProduto(c, input.tenantId, produto.id));
  const fotos: FotoParaEnvio[] = [];
  // Só copia o que vai sair (lote6): a cópia é o que a conversa guarda.
  for (const origem of deste.slice(0, FOTOS_DA_PECA_POR_ENVIO)) {
    const destino = `${input.tenantId}/${input.conversationId}/catalogo-${origem.split('/').pop()}`;
    if (await copiar(origem, destino))
      fotos.push({ kind: 'image', storagePath: destino, mime: mimeDaFoto(origem) });
  }
  return { ok: true, fotos, tinha: deste.length };
}

/**
 * Manda o texto com as fotos. O texto vira a LEGENDA da primeira foto — uma
 * mensagem só, que é como uma pessoa apresenta um produto no WhatsApp. Texto
 * acima do teto de legenda sai primeiro, como texto, e as fotos depois sem
 * legenda. Entre uma e outra, o mesmo jitter anti-ban das bolhas; para no
 * primeiro desfecho que não seja de sucesso, como `sendInBubbles`.
 *
 * `restantes` é quantas mensagens físicas o turno ainda pode mandar
 * (`max_sends_per_turn`), consultado ANTES de cada foto. Consultar uma vez só,
 * antes de tudo, não contava o texto que sai à parte quando passa do teto de
 * legenda (uma ou mais bolhas): com teto 3, um produto de 3 fotos e descrição
 * longa mandava 4 mensagens. Sem `restantes`, nenhum teto (quem chama decide).
 */
export async function enviarComFotos<T extends BubbleOutcome>(
  body: string,
  fotos: readonly FotoParaEnvio[],
  opts: {
    enviarTexto: (body: string) => Promise<T>;
    enviarFoto: (foto: FotoParaEnvio, legenda: string) => Promise<T>;
    sleep: (ms: number) => Promise<void>;
    jitter: () => number;
    restantes?: () => number;
  },
): Promise<T> {
  const cabeMaisUma = () => (opts.restantes?.() ?? Number.POSITIVE_INFINITY) > 0;
  const [capa, ...demais] = fotos;
  if (!capa || !cabeMaisUma()) return opts.enviarTexto(body);
  const legendaCabe = body.length <= LIMITE_DA_LEGENDA;
  let ultimo = legendaCabe ? await opts.enviarFoto(capa, body) : await opts.enviarTexto(body);
  for (const foto of legendaCabe ? demais : fotos) {
    if (!OK_KINDS.has(ultimo.kind)) return ultimo;
    if (!cabeMaisUma()) return ultimo;
    await opts.sleep(opts.jitter());
    ultimo = await opts.enviarFoto(foto, '');
  }
  return ultimo;
}

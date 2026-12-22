/**
 * Fork elllo (sim1, 22/12/2026) — o "sim" do dono autoriza a data e a hora que estavam NA PERGUNTA do caso.
 *
 * `decisaoAutoriza` compara a frase só com a RESPOSTA do dono. "sim" e "pode confirmar" não têm número nem
 * assunto, então a Helô não conseguia repetir ao cliente o horário que ele acabou de aceitar (vetos de 03/12
 * e 11/12/2026, os dois em volta de caso). Aqui a pergunta que ele leu (`aviso_ao_dono` do MESMO caso) completa
 * o sim curto, e só ele.
 *
 * Na dúvida, `null` — e a trava segue barrando como antes:
 *  - resposta com qualquer palavra fora da lista do sim ("sim, mas…", "se der", "não", "acho que sim", "?");
 *  - pergunta que não pede aceite, que propõe recusar ou trocar, com "ou", ou com mais de um dia ou hora;
 *  - qualquer número que a leitura não entendeu (um "16 ou 17/12" não pode virar 17/12);
 *  - dinheiro, na pergunta ou na mensagem: preço, desconto e pagamento nunca saem daqui.
 * Dia ou hora que o dono escreveu na resposta vale no lugar do que estava na pergunta.
 *
 * Os dias viram data de calendário: "amanhã" na pergunta conta do dia em que o caso abriu; na mensagem ao
 * cliente, do dia do envio. Sem I/O aqui. Quem lê a pergunta no banco é `agent/case-reply-turn.ts`.
 */
import { instanteLocal } from './horario-da-agenda';
import { DINHEIRO, raizes, semAcento } from './voz-da-helo';

export interface PerguntaDoCaso {
  /** `context_snapshot.aviso_ao_dono`: o texto que o dono leu. Dia e hora só saem daqui. */
  aviso: string;
  /** Título e resumo do mesmo caso: só ajudam a reconhecer o assunto. */
  assunto: string;
  abertoEm: Date;
}

export interface SimDoDono {
  /** AAAA-MM-DD, ou null quando a pergunta não disse o dia. */
  dia: string | null;
  /** HH:MM, ou null quando a pergunta não disse a hora. */
  hora: string | null;
  assunto: string;
  fuso: string;
}

const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const SEMANA = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

/** Dia, hora ou período dito de um jeito que a leitura não resolve. Vale como número não entendido. */
const NAO_LIDO = new RegExp(
  `\\d|\\bas (uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)\\b|\\bmeio[ -]dia\\b|\\bmeia[ -]noite\\b|` +
    `\\bdia (primeiro|dois|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|quatorze|catorze|quinze|dezess|dezoito|dezenove|vinte|trinta)|` +
    `\\b(semana|mes|ano) que vem\\b|\\bproxim[oa]\\b|\\b(${MESES.join('|')})\\b`,
);

const NUCLEO_DO_SIM = /^(sim|pode|podem|confirma|confirmar|confirme|confirmado|ok|okay|fechado|combinado|claro|topo|aceito|consigo|serve|beleza|blz|perfeito|marca|marcar)$/;
const CORTESIA = /^(por|favor|obrigado|obg|valeu|isso|mesmo|com|certeza|pra|para|mim|eu|esta|ta|bom|otimo|e|o|a|as|no|nesse|esse|dia|hora|horario|entao|ai|la)$/;

const PEDE_ACEITE = /\b(serve|serviria|consegue|conseguiria|confirm|marc[ao]|agend|reserv|topa|aceit|fech|funciona|combinad|ponho|coloco|(da|bom|ok|certo) (pra|para) voce)/;
const PROPOE_OUTRA_COISA = /\b(nao|recus|cancel|desmarc|neg[ao]|outr[oa]s?|adi[ao]|depois(?! de amanha))\b|\b(recus|cancel|desmarc)/;
const NEGA_OU_DESFAZ = /\bnao (vai|pode|consegue|podera|ira|quer|confirm|aceit|top|estara|serve)|\b(cancel|desmarc|recus)/;
const OFERTA = /\bgrat(is|uit)|\bde graca\b|\bbrinde|\bcortesia|\bgarant|\bsem custo/;

/** "compromisso" casa com o `compr` de DINHEIRO e não é compra. */
const falaDeDinheiro = (t: string): boolean => DINHEIRO.test(semAcento(t).replace(/compromisso/g, ''));

interface Momentos {
  dias: Set<string>;
  horas: Set<string>;
  /** O texto (sem acento) sem os dias e as horas lidos. */
  resto: string;
  naoLido: boolean;
}

const dois = (n: number): string => String(n).padStart(2, '0');

/** Lê os dias e as horas do texto, com `ref` como o dia em que ele foi escrito. */
function momentos(texto: string, ref: Date, fuso: string): Momentos {
  const [ano, mes, dia] = new Intl.DateTimeFormat('en-CA', { timeZone: fuso, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(ref).split('-').map(Number) as [number, number, number];
  const hoje = Date.UTC(ano, mes - 1, dia);
  const dias = new Set<string>();
  const horas = new Set<string>();
  const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const daqui = (n: number): string => { dias.add(iso(hoje + n * 86_400_000)); return ' '; };
  // Data que não existe (31/02) fica no texto e conta como não lida.
  const data = (inteiro: string, d: number, m: number, a?: string): string => {
    // "05/01" dito em dezembro é janeiro que vem — a mesma régua de `horariosCitados`.
    const y = a ? Number(a.length === 2 ? `20${a}` : a) : m < mes - 2 || (m === mes - 2 && d < dia) ? ano + 1 : ano;
    const ms = Date.UTC(y, m - 1, d);
    if (iso(ms) !== `${y}-${dois(m)}-${dois(d)}`) return inteiro;
    dias.add(iso(ms));
    return ' ';
  };
  const resto = semAcento(texto)
    .replace(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?\b/g, (t, d, m, a) => data(t, Number(d), Number(m), a))
    .replace(new RegExp(`\\b(?:dia )?(\\d{1,2})[ºo]? de (${MESES.join('|')})(?: de (\\d{4}))?\\b`, 'g'), (t, d, m, a) =>
      data(t, Number(d), MESES.indexOf(m) + 1, a))
    .replace(/\bdia (\d{1,2})\b(?!\s*(?:h|:|\/))/g, (t, d) => {
      // Só o dia: o próximo dia com esse número, deste mês ou do que vem.
      const virou = Number(d) < dia;
      const m = virou ? (mes % 12) + 1 : mes;
      return data(t, Number(d), m, String(virou && mes === 12 ? ano + 1 : ano));
    })
    .replace(/\bdepois de amanha\b/g, () => daqui(2))
    .replace(/\bamanha\b/g, () => daqui(1))
    .replace(/\bhoje\b/g, () => daqui(0))
    .replace(new RegExp(`\\b(${SEMANA.join('|')})(?:[ -]feira)?\\b`, 'g'), (_t, s) =>
      daqui((SEMANA.indexOf(s) - new Date(hoje).getUTCDay() + 6) % 7 + 1))
    .replace(
      /\b(?:(\d{1,2})(?:\s*h(?:oras?|rs?|s)?\b(?:\s*(\d{2})\b)?|h(\d{2})\b|:(\d{2})\b(?:\s*h(?:oras?|rs?)?\b)?)(?:\s*min\b)?|as (\d{1,2})\b(?!:))(\s+da (?:tarde|noite))?/g,
      (t, h1, m1, m2, m3, h2, tarde) => {
        let h = Number(h1 ?? h2);
        const m = Number(m1 ?? m2 ?? m3 ?? 0);
        if (tarde && h < 12) h += 12;
        if (h > 23 || m > 59) return t;
        horas.add(`${dois(h)}:${dois(m)}`);
        return ' ';
      },
    );
  return { dias, horas, resto, naoLido: NAO_LIDO.test(resto) };
}

/** Um valor só, do lugar mais forte para o mais fraco. `undefined` = mais de uma opção. */
function escolher(...fontes: ReadonlySet<string>[]): string | null | undefined {
  const f = fontes.find((s) => s.size > 0);
  return f === undefined ? null : f.size === 1 ? [...f][0] : undefined;
}

/** O que o sim do dono autorizou, ou `null` quando ele não é um sim claro a UMA proposta clara. */
export function lerSimDoDono(resposta: string, pergunta: PerguntaDoCaso, agora: Date, fuso: string): SimDoDono | null {
  if (resposta.includes('?') || falaDeDinheiro(resposta) || falaDeDinheiro(pergunta.aviso)) return null;

  const r = momentos(resposta.replace(/👍|👌|✅/gu, ' sim '), agora, fuso);
  // Sobrou símbolo que não é pontuação (👎, 🤔): não é um sim claro.
  if (r.naoLido || /[^\sa-z.,;!"'\u{1F3FB}-\u{1F3FF}\uFE0F]/u.test(r.resto)) return null;
  const palavras = r.resto.split(/[^a-z]+/).filter(Boolean);
  if (!palavras.some((p) => NUCLEO_DO_SIM.test(p))) return null;
  if (!palavras.every((p) => NUCLEO_DO_SIM.test(p) || CORTESIA.test(p))) return null;

  const aviso = semAcento(pergunta.aviso);
  const perguntas = (aviso.match(/[^.!?\n]*\?/g) ?? []).join(' ');
  if (!PEDE_ACEITE.test(perguntas) || PROPOE_OUTRA_COISA.test(perguntas)) return null;
  if (/\bou\b/.test(aviso) && r.dias.size + r.horas.size === 0) return null;

  const todo = momentos(aviso, pergunta.abertoEm, fuso);
  if (todo.naoLido) return null;
  const p = momentos(perguntas, pergunta.abertoEm, fuso);
  const dia = escolher(r.dias, p.dias, todo.dias);
  const hora = escolher(r.horas, p.horas, todo.horas);
  if (dia === undefined || hora === undefined || (dia === null && hora === null)) return null;
  return { dia, hora, assunto: `${pergunta.aviso} ${pergunta.assunto}`, fuso };
}

/**
 * A mensagem só repete o que o sim autorizou? O corpo INTEIRO é conferido (dinheiro, oferta, outro dia, outra
 * hora), e não só a frase suspeita: o classificador aponta uma frase, e liberar por ela soltaria o resto.
 */
export function simAutoriza(frase: string | null | undefined, corpo: string, sim: SimDoDono, agora: Date): boolean {
  const f = (frase ?? '').trim();
  if (f === '') return false;
  const tudo = `${corpo}\n${f}`;
  const t = semAcento(tudo);
  if (falaDeDinheiro(tudo) || OFERTA.test(t) || NEGA_OU_DESFAZ.test(t)) return false;

  const m = momentos(tudo, agora, sim.fuso);
  if (m.naoLido) return false;
  if ([...m.dias].some((d) => d !== sim.dia) || [...m.horas].some((h) => h !== sim.hora)) return false;
  // "16/12 à tarde", com 9h20 combinado, também é outra hora.
  if (sim.hora !== null) {
    const manha = Number(sim.hora.slice(0, 2)) < 12;
    if (manha ? /\b[ad]a? (tarde|noite)\b/.test(m.resto) : /\b[ad][ae]? manha\b/.test(m.resto)) return false;
  }

  const daFrase = raizes(f);
  const doAssunto = raizes(sim.assunto);
  const iguais = [...daFrase].filter((r) => doAssunto.has(r)).length;
  return daFrase.size > 0 && iguais * 2 >= daFrase.size;
}

/** O instante autorizado, para a trava de horário. `null` sem dia ou sem hora. */
export function instanteDoSim(sim: SimDoDono): string | null {
  if (sim.dia === null || sim.hora === null) return null;
  const [a, m, d] = sim.dia.split('-').map(Number) as [number, number, number];
  const [h, min] = sim.hora.split(':').map(Number) as [number, number];
  return new Date(instanteLocal(a, m, d, h, min, sim.fuso)).toISOString();
}

/**
 * Fork elllo (recusa1): A RECUSA QUE ENSINA.
 *
 * Quando uma ferramenta recusa um campo, o texto que volta ao modelo diz: qual campo, o que ele
 * aceita, como corrigir, e que nada foi feito. Caso medido (19/12/2026, loja): diante de um
 * "Confira estes campos: tom.", o modelo repetiu a MESMA busca 16 vezes e a cliente ficou sem
 * resposta. Aqui muda só o TEXTO: o que é aceito e o que é recusado continua igual.
 *
 * ⚠️ NUNCA repete o valor recebido: ele pode ser dado de pessoa, e repetir o erro convida o modelo
 * a mandá-lo de novo. Por isso o texto sai das REGRAS do schema (`values`, `maximum`...), nunca de
 * `issue.message` nem do `Value: {...}` que o SDK põe na mensagem dele.
 */
import { InvalidToolInputError } from 'ai';

const NADA_FOI_FEITO = 'Recusado: nada foi feito.';
const COMO_CORRIGIR =
  'Corrija só isso e chame de novo, com cada informação no campo dela; campo opcional sem valor certo fica de fora. ' +
  'Não repita a chamada igual.';

const MAX_CAMPOS = 6;
const MAX_VALORES = 25;

type Issue = {
  code?: string;
  path?: readonly PropertyKey[];
  values?: readonly unknown[];
  keys?: readonly string[];
  expected?: string;
  origin?: string;
  format?: string;
  pattern?: string;
  errors?: readonly (readonly Issue[])[];
  minimum?: number | bigint;
  maximum?: number | bigint;
  inclusive?: boolean;
};

const TIPO: Record<string, string> = {
  string: 'um texto',
  number: 'um número',
  int: 'um número inteiro',
  boolean: 'true ou false',
  array: 'uma lista',
  object: 'um objeto com os campos dele',
  record: 'um objeto com os campos dele',
};

const FORMATO: Record<string, string> = {
  uuid: 'o id completo, copiado de uma consulta (nunca inventado)',
  guid: 'o id completo, copiado de uma consulta (nunca inventado)',
  datetime: 'data e hora com fuso, como 2026-12-21T14:00:00-04:00',
  date: 'data no formato AAAA-MM-DD',
  time: 'hora no formato HH:MM',
  email: 'um e-mail completo',
  url: 'um endereço completo, começando com https://',
};

/** Nome de campo vindo do modelo só aparece se tiver cara de nome de campo. */
const nomeSeguro = (n: string): boolean => /^[A-Za-z_][\w-]{0,39}$/.test(n);

function campo(path: readonly PropertyKey[] | undefined): string {
  const partes = (path ?? []).map((p) => (typeof p === 'number' || nomeSeguro(String(p)) ? String(p) : '?'));
  return partes.length > 0 ? partes.join('.') : 'argumentos';
}

function limite(i: Issue, valor: number | bigint, lado: 'no máximo' | 'no mínimo'): string {
  const fora = i.inclusive === false ? ' (sem incluir esse valor)' : '';
  if (i.origin === 'string') return `${lado} ${valor} caractere(s)`;
  if (i.origin === 'array' || i.origin === 'set') return `${lado} ${valor} item(ns)`;
  return `${lado} ${valor}${fora}`;
}

function regra(i: Issue): string {
  switch (i.code) {
    case 'invalid_value': {
      const valores = (i.values ?? []).map(String);
      const sobra = valores.length > MAX_VALORES ? ` e mais ${valores.length - MAX_VALORES}` : '';
      return `aceita só ${valores.slice(0, MAX_VALORES).join(', ')}${sobra}`;
    }
    case 'invalid_type':
      return `falta ou veio no tipo errado; mande ${TIPO[i.expected ?? ''] ?? 'o valor no tipo que a ferramenta pede'}`;
    case 'too_big':
      return i.maximum === undefined ? 'passou do limite' : `aceita ${limite(i, i.maximum, 'no máximo')}`;
    case 'too_small':
      return i.minimum === undefined ? 'veio vazio ou curto demais' : `precisa de ${limite(i, i.minimum, 'no mínimo')}`;
    case 'invalid_format': {
      // Data por regex (`^\\d{4}-\\d{2}-\\d{2}$`) é o caso comum das ferramentas de agenda.
      const formato = i.pattern?.includes('\\d{4}-\\d{2}-\\d{2}$') ? 'date' : (i.format ?? '');
      return `mande ${FORMATO[formato] ?? 'no formato que a descrição do campo pede'}`;
    }
    case 'invalid_union': {
      // Campo que aceita `null`: ensina o ramo que tem regra, não o do `null`.
      const ramo = (i.errors ?? []).map((e) => e[0]).find((e) => e !== undefined && e.expected !== 'null');
      return ramo ? regra(ramo) : 'valor não aceito; veja a descrição do campo';
    }
    case 'unrecognized_keys': {
      const nomes = (i.keys ?? []).filter(nomeSeguro).slice(0, MAX_CAMPOS);
      return nomes.length > 0 ? `não existe este campo aqui: ${nomes.join(', ')}; tire` : 'veio um campo que não existe aqui; tire';
    }
    default:
      return 'valor não aceito; veja a descrição do campo';
  }
}

/** Só a parte "campo: regra" — para quem já tem a própria frase em volta. */
export function camposRecusados(erro: { issues: readonly unknown[] }): string {
  const issues = erro.issues as readonly Issue[];
  const linhas = [...new Set(issues.map((i) => `${campo(i.path)}: ${regra(i)}`))];
  const sobra = linhas.length > MAX_CAMPOS ? `; e mais ${linhas.length - MAX_CAMPOS} campo(s)` : '';
  return linhas.slice(0, MAX_CAMPOS).join('; ') + sobra;
}

/** A frase inteira da recusa de campo. */
export function recusaDeCampos(erro: { issues: readonly unknown[] }): string {
  return `${NADA_FOI_FEITO} ${camposRecusados(erro)}. ${COMO_CORRIGIR}`;
}

/** O erro do schema dentro de uma cadeia de `cause` (o SDK embrulha duas vezes). */
export function erroDeSchema(e: unknown): { issues: readonly unknown[] } | null {
  let atual: unknown = e;
  for (let n = 0; n < 5 && atual !== null && typeof atual === 'object'; n += 1) {
    const { issues, cause } = atual as { issues?: unknown; cause?: unknown };
    if (Array.isArray(issues) && issues.length > 0) return { issues };
    atual = cause;
  }
  return null;
}

/**
 * A recusa do próprio SDK, antes de a ferramenta rodar ("Invalid input for tool X: ... Value: {...}").
 * O SDK devolve ao modelo o `message` DESTE erro, e não há gancho para trocar o texto: por isso ele é
 * reescrito no lugar. Aceitar ou recusar segue com o schema; outro tipo de erro não é tocado.
 */
export function ensinarRecusaDoSdk(erro: unknown): void {
  if (!InvalidToolInputError.isInstance(erro)) return;
  const schema = erroDeSchema(erro.cause);
  erro.message = schema
    ? recusaDeCampos(schema)
    : `${NADA_FOI_FEITO} Os argumentos não chegaram como um JSON válido. ${COMO_CORRIGIR}`;
  erro.name = ''; // o SDK manda `String(erro)`: com nome, o texto começaria por "AI_InvalidToolInputError:"
}

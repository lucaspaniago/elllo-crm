# E-mail da assistente (fork elllo, email1)

A assistente do atendimento ganha a ferramenta `send_email`, só nas organizações de
`EMAIL_DA_HELO_ORGS`. Código: `lib/email-da-helo/`.

## Ligar numa instalação
1. Pasta só leitura no contêiner do **worker**, em `/run/email-da-helo` (ou `EMAIL_DA_HELO_DIR`):
   - `config.json` — remetente, cópia oculta, fuso, modelo, orientações, assinatura, links permitidos,
     trechos com validade, frases proibidas e limites (exemplo abaixo);
   - `resend-key` — a chave da Resend, só de envio, presa ao domínio do remetente.
2. `EMAIL_DA_HELO_ORGS=<uuid da organização>` no worker.
3. Opcional: `EMAIL_DA_HELO_ENSAIO=1` grava o e-mail como ensaio e nunca chama a Resend.

Vazia a lista, nada muda. Sem `config.json` ou sem chave, a ferramenta responde que o e-mail está
indisponível e o turno segue.

## Travas (no código, não no prompt)
- Endereço só se o contato o escreveu nesta conversa, ou está no cadastro dele, ou de pessoa ligada ao negócio.
- Limites no livro-caixa (`event_log`, `email_da_helo.enviado`): abordagens por destino, por dia, e-mails por dia.
- Texto: saudação pela hora do fuso; trecho vencido, frase proibida ou link fora da lista recusam o texto
  (uma segunda redação com o motivo; recusada de novo, não envia); assinatura fixa no fim.
- Prévia do agente: redige e confere, não entrega nem grava.

## Fora do turno
`node --import tsx scripts/email-da-helo.ts --conversa <uuid> --para <endereço>` imprime a prévia.
`... --enviar --texto aprovado.json` envia o texto exato aprovado, com as mesmas travas e o registro.

## Exemplo de config.json
```json
{
  "remetente": { "nome": "Assistente · Empresa", "endereco": "contato@empresa.com.br" },
  "responder_para": "contato@empresa.com.br",
  "copia_oculta": ["contato@empresa.com.br"],
  "fuso": "America/Sao_Paulo",
  "modelo": { "assunto": "A apresentação que combinamos", "corpo": "Boa tarde!\n\n..." },
  "orientacoes": ["Texto curto e cordial."],
  "assinatura": "Um abraço,\nAssistente\nEmpresa · empresa.com.br",
  "links_permitidos": ["empresa.com.br"],
  "trechos_com_validade": [{ "texto": "que está começando", "ate": "2027-10-31" }],
  "proibido": [{ "padrao": "(?<!\\p{L})sou humana(?!\\p{L})", "motivo": "afirma ser humana" }],
  "limites": { "abordagens_por_destino": 1, "abordagens_por_dia": 3, "emails_por_dia": 10 }
}
```

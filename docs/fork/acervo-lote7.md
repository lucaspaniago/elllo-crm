# Acervo, lote7: excluir e editar em lote (07/12/2026)

Pedido da loja (Martinica), pelo Maestro da Martinica. Prova, no log do app da loja em 07/12 (21:22 a 21:23 UTC):
excluir o modelo M-0001 com 22 peças fez 23 pares `previa_excluir` (~250 ms) + `gravar` (~735 ms), um por peça,
com ~0,5 s entre eles: ~37 s com "Excluindo..." na tela. Editar as peças de um modelo seguia o mesmo caminho.

Base: `elllo-v1.123.0-lote6`. Migration **9011** (só a CHECK das ações). Vale para os dois CRMs (código do fork); só
responde onde `ACERVO_ORGS` liga.

## Por que o gravar de UMA peça levava ~735 ms

O banco fica fora da VPS: cada ida e volta custa ~120 ms (a `previa_excluir`, 2 idas, mede ~245 ms). O gravar do
excluir fazia 6 idas: `begin`, ler a prévia, travar a peça, `delete`, marcar a prévia e `commit`. Agora são **1**:
as travas e a conferência vão num envio só (três comandos numa consulta simples, que o Postgres roda numa transação
implícita, cada um com uma foto nova do banco). O mesmo vale para o `excluir` de uma peça que já existia: o site não
muda nada e ele cai de ~735 ms para ~125 ms.

Por que três comandos e não um, como no cadastro em lote: a conferência de reserva tem de ver o banco **depois** da
trava da peça. Num comando só, o Postgres lê com a foto do começo; uma reserva gravada enquanto o comando esperava a
trava não apareceria, e o `on delete cascade` a levaria junto. O teste com o Postgres de verdade
(`tests/invariants/acervo-lote7-com-postgres.test.ts`, "CORRIDA") prova que ela fica.

## O contrato

Tudo pela mesma rota, `POST /api/v1/acervo`, só por token (`mcp:write`), em dois passos: a prévia devolve
`id_previa` (30 min) e `vai_gravar`; `{"acao": "gravar", "id_previa"}` aplica exatamente aquilo, uma vez só (repetir
devolve o mesmo resultado com `repetido: true`). Tudo ou nada: se uma peça barra, nenhuma muda. Até **120** peças
por lote. Um modelo inteiro gasta **2 escritas** no teto do token, não 2 por peça.

### `previa_excluir_lote`

```json
{ "acao": "previa_excluir_lote", "codigos": ["M-0001-1", "M-0001-2", "..."] }
```

- Códigos normalizados (maiúsculas); repetido conta uma vez.
- Prévia: `{"ok": true, "id_previa", "expira_em", "vai_gravar": {"quantidade", "codigos", "excluidas": true}}`.
- Erros da prévia (nada guardado):
  - `peca_inexistente` (404), com `codigos` = as que não existem;
  - `peca_com_historico` (409), com `codigos` = as que já tiveram reserva (até cancelada), venda, locação ou venda com
    entrega depois (a mesma regra da `previa_excluir`);
  - `codigo_invalido` / `lote_invalido` (422).
- `gravar`: `{"ok": true, "acao": "excluir_lote", "repetido": false, "excluidas": 22, "pecas": [{"id", "codigo"}]}`
  na ordem da prévia. Se alguma ganhou reserva ou venda depois da prévia: `mudou_desde_a_previa` (409) com `codigos`;
  se alguma sumiu: `peca_inexistente` (404) com `codigos`. Nos dois casos nenhuma peça sai.
- O catálogo leva junto a peça, o histórico de status e as apresentações (como no excluir de uma peça). As fotos
  guardadas ficam.

### `previa_editar` (uma peça) e `previa_editar_lote` (várias)

```json
{ "acao": "previa_editar", "codigo": "A-0007", "preco_locacao_centavos": 69000, "descricao": null }

{ "acao": "previa_editar_lote",
  "pecas": [ { "codigo": "M-0003-1", "modelo": "Aurora Longo", "preco_locacao_centavos": 65000 },
             { "codigo": "M-0003-2", "modelo": "Aurora Longo", "preco_locacao_centavos": 65000, "descricao": "Própria" } ] }
```

- Campos: `modelo` (1..120), `cor` (1..60), `tamanho` (1..30), `uso` (`venda` | `locacao` | `ambos`),
  `preco_venda_centavos`, `preco_locacao_centavos` (inteiros, `null` permitido), `descricao` (até 1000, `null` apaga),
  `observacoes` (até 2000, `null` apaga). **Ausente = não muda.** Cada peça do lote leva os seus campos.
- As regras de preço do cadastro valem para o resultado: `venda` fica sem preço de locação, `locacao` sem preço de
  venda, e o que o uso pede tem de existir (`falta_preco`, 422).
- Prévia de uma peça: `vai_gravar` = `{"codigo", "muda": {"<campo>": {"de", "para"}}}`, mais `peca` (como está).
- Prévia do lote: `vai_gravar` = `{"quantidade", "pecas": [{"codigo", "muda": {…}}], "sem_mudanca": ["<códigos>"]}`.
  Peça em que nada muda fica de fora (`sem_mudanca`); se nenhuma muda, `nada_muda` (422).
- Erros da prévia: `peca_inexistente` (404), `peca_vendida` (409; peça vendida não é editada), `nada_muda`,
  `falta_preco`, `faltam_dados` (modelo, cor ou tamanho vazio), `codigo_repetido_no_lote` (422). No lote, erro de uma
  peça vem com `peca` (o índice, a partir de 0) e erro de várias com `codigos`.
- `gravar`: uma peça → `{"ok": true, "acao": "editar", "peca": {"id", "codigo", "muda": ["cor", …]}}`; lote →
  `{"acao": "editar_lote", "editadas": N, "pecas": [{"id", "codigo", "muda"}]}`. O espelho no catálogo (nome,
  descrição e preço) muda junto. Se qualquer campo de alguma peça mudou depois da prévia, ou ela foi vendida:
  `mudou_desde_a_previa` (409) com `codigos`, e nada grava.
- Diferença do pedido do site de 30/11 (`docs/contrato-previa-editar.md` do site): o preço que falta é
  `falta_preco` (o mesmo nome do cadastro), não `preco_faltando`.

## O tempo de cada ação (idas ao banco × ~120 ms)

Medido = log do app da loja (`[acervo] fim`, campo `ms`). O resto é contado no código.

| Ação | Prévia | Gravar antes | Gravar agora |
|---|---|---|---|
| `previa_excluir` (1 peça) | 2 idas, **~245 ms medido** | 6 idas, **~735 ms medido** | 1 ida, ~125 ms |
| `previa_excluir_lote` (22 peças) | 2 idas, ~250 ms | era 22 × (250 + 735) ms ≈ **~37 s** com as pausas | 1 ida, ~130 ms |
| `previa_editar` / `previa_editar_lote` (novas) | 2 idas, ~250 ms | não existia (o site recebia `corpo_invalido`) | 1 ida, ~130 ms |
| `previa_status` | 2 idas, ~250 ms | 9 idas, ~1,1 s | igual (o site manda uma peça por vez) |
| `previa_publicar` | 2 idas, ~250 ms | 8 idas, ~1 s | igual (o site manda uma peça por vez) |
| `previa_fotos` | 2 idas + a subida das fotos (~1,7 s medido com fotos) | 1 ida (lote4) | igual |

Excluir as 22 peças do M-0001 pelo CRM fica em ~0,4 s (prévia + gravar), mais o que o site faz do lado dele.
Prévia guardada por outro processo (ou antes de reiniciar o app) custa uma ida a mais no gravar.

## O que o site muda para usar

- `excluirModelo`: uma `previa_excluir_lote` com os códigos das peças e um `gravar`, no lugar do laço
  `excluirPeca` (a trava de histórico do site e a passagem das fotos dos níveis continuam do lado dele). Se a loja
  quiser, apagar as linhas de `gestao.pecas_extra` num comando só (`peca_id = any(...)`).
- `levarModeloAsPecas`: uma `previa_editar_lote` com as peças do modelo (cada uma com a sua descrição) e um `gravar`.
- `editarPeca`: a `previa_editar` que o site já manda passa a existir.

## Onde mora

`lib/acervo/acervo.ts` (`previaExcluirLote`, `previaEditar`, `previaEditarLote`, `gravarComTrava`), a rota
`app/api/v1/acervo/route.ts`, a migration `20261207230000_9011_acervo_excluir_e_editar_em_lote.sql` e o bloco no
baseline. Testes: `tests/unit/acervo-lote7-excluir-e-editar.test.ts` (30 peças, dublê),
`tests/unit/acervo-lote7-rota.test.ts` (rota) e `tests/invariants/acervo-lote7-com-postgres.test.ts` (Postgres de
verdade: 30 peças numa ida, `repetido`, a corrida da reserva, editar 30).

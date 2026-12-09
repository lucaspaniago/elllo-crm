-- manifest: Fork elllo — excluir e editar peças do acervo em lote: acervo_previas aceita as ações 'excluir_lote' (várias peças que nunca tiveram reserva, venda nem locação), 'editar' e 'editar_lote' (preço, modelo, cor, tamanho, uso, descrição e observações de uma ou várias peças). Tudo só do servidor.
-- ═══════════════════════════════════════════════════════════════════════════
-- 9011 (fork elllo) — excluir e editar em lote no acervo (lote7, 07/12/2026).
--
-- Pedido da loja: tirar um modelo com 22 peças levava ~37 s (23 pares prévia + gravar, um por peça), e editar
-- as peças de um modelo seguia o mesmo caminho. Mesmo esquema de prévia e gravar, agora com uma prévia para a lista
-- e um gravar numa ida só ao banco. Só a CHECK das ações muda; nenhuma tabela nova. A regra mora em
-- `lib/acervo/acervo.ts`. Idempotente; o código anterior continua funcionando com ela.
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.acervo_previas drop constraint if exists acervo_previas_acao_check;
alter table public.acervo_previas add constraint acervo_previas_acao_check
  check (acao in ('cadastro', 'cadastro_lote', 'publicar', 'status', 'reserva', 'cancelar_reserva', 'datas_reserva', 'venda_com_entrega', 'excluir', 'fotos', 'excluir_lote', 'editar', 'editar_lote'));

notify pgrst, 'reload schema';

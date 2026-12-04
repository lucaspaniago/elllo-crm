-- manifest: Fork elllo — tirar peça do acervo e fotos depois do cadastro: acervo_previas aceita as ações 'excluir' (peça que nunca teve reserva, venda nem locação) e 'fotos' (acrescentar ou trocar as fotos de uma peça). Tudo só do servidor.
-- ═══════════════════════════════════════════════════════════════════════════
-- 9009 (fork elllo) — excluir e fotos no acervo (lote4, 04/12/2026).
--
-- Pedido da loja (rodada 6 do site): tirar uma peça cadastrada errado e mandar as fotos de uma cor depois do
-- cadastro. Mesmo esquema de prévia e gravar. Só a CHECK das ações muda; nenhuma tabela nova. A regra mora em
-- `lib/acervo/acervo.ts`. Idempotente; o código anterior continua funcionando com ela.
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.acervo_previas drop constraint if exists acervo_previas_acao_check;
alter table public.acervo_previas add constraint acervo_previas_acao_check
  check (acao in ('cadastro', 'cadastro_lote', 'publicar', 'status', 'reserva', 'cancelar_reserva', 'datas_reserva', 'venda_com_entrega', 'excluir', 'fotos'));

notify pgrst, 'reload schema';

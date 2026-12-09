-- manifest: Fork elllo — cadastro em lote no acervo: acervo_previas aceita a ação 'cadastro_lote' (uma prévia para até 120 peças, gravadas numa transação só). Tudo só do servidor.
-- ═══════════════════════════════════════════════════════════════════════════
-- 9008 (fork elllo) — cadastro em lote no acervo (lote1, 04/12/2026).
--
-- Pedido da loja: cadastrar um modelo com 22 peças levava ~3 minutos e batia no teto de 30
-- escritas por minuto do token (4 chamadas por peça). A ação `previa_cadastro_lote` confere o
-- lote inteiro numa prévia só e o `gravar` cria todas as peças numa transação (todas ou
-- nenhuma). Só a CHECK das ações muda; nenhuma tabela nova. A regra mora em
-- `lib/acervo/acervo.ts`. Idempotente; o código anterior continua funcionando com ela.
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.acervo_previas drop constraint if exists acervo_previas_acao_check;
alter table public.acervo_previas add constraint acervo_previas_acao_check
  check (acao in ('cadastro', 'cadastro_lote', 'publicar', 'status', 'reserva', 'cancelar_reserva', 'datas_reserva', 'venda_com_entrega'));

notify pgrst, 'reload schema';

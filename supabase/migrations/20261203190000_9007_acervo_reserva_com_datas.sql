-- manifest: Fork elllo — reserva com datas combinadas e peça vendida com entrega depois: acervo_pecas ganha vendida_com_entrega_em (a marca que impede nova reserva sem mexer nas reservas já feitas), e acervo_previas aceita as ações 'datas_reserva' (mudar retirada e devolução de uma reserva ativa) e 'venda_com_entrega' (pôr ou tirar a marca). Tudo só do servidor.
-- ═══════════════════════════════════════════════════════════════════════════
-- 9007 (fork elllo) — reservas com datas combinadas (foto2, 03/12/2026).
--
-- Pedido da loja: "tem cliente que leva o vestido na quarta para uma festa no sábado". A
-- reserva passa a aceitar retirada e devolução combinadas (a CHECK da 9006, retirada <=
-- evento < devolução, continua sendo a régua), e uma reserva ativa pode mudar de datas pela
-- prévia `datas_reserva`. A peça vendida com entrega posterior (ainda com locação marcada)
-- recebe `vendida_com_entrega_em`: nenhuma reserva NOVA a alcança, e as que já existiam
-- seguem. A regra mora em `lib/acervo/acervo.ts`. Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.acervo_pecas add column if not exists vendida_com_entrega_em timestamptz;

comment on column public.acervo_pecas.vendida_com_entrega_em is
  'Fork elllo (9007): a peça foi vendida e só sai para a compradora depois das locações já marcadas. Preenchida = nenhuma reserva nova; nula = sem a marca.';

alter table public.acervo_previas drop constraint if exists acervo_previas_acao_check;
alter table public.acervo_previas add constraint acervo_previas_acao_check
  check (acao in ('cadastro', 'publicar', 'status', 'reserva', 'cancelar_reserva', 'datas_reserva', 'venda_com_entrega'));

notify pgrst, 'reload schema';

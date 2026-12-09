-- manifest: Fork elllo — fotos sem teto por peça: sai o CHECK catalog_products_fotos_no_maximo_5 da 0390. Aditiva (só relaxa).
-- ═══════════════════════════════════════════════════════════════════════════
-- 9010 (fork elllo) — fotos sem teto por peça (lote6, 07/12/2026).
--
-- Pedido do Lucas para a loja: "não quero essa limitação de 5 fotos". O acervo (`lib/acervo/acervo.ts`) não
-- conta mais fotos por peça; o que limita um envio é o corpo da rota (48 MiB). Sem o CHECK, o banco aceita a
-- lista que a rota aceitar. A tela de produtos do autor (`lib/catalogo/fotos.ts`, MAXIMO_DE_FOTOS) continua
-- pondo até 5 pela tela; isso é dela, não do banco.
--
-- No baseline, o bloco da 0390 não recria mais o CHECK (senão cada reaplicação o traria de volta, e falharia
-- em peça com mais de 5). Idempotente; o código anterior continua funcionando com ela.
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.catalog_products drop constraint if exists catalog_products_fotos_no_maximo_5;

notify pgrst, 'reload schema';

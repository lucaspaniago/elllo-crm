import { describe, expect, it } from "vitest";

import { MAXIMO_DE_FOTOS, TAMANHO_MAXIMO_DA_FOTO } from "@/lib/catalogo/fotos";

import { lastLine, sql } from "./gov-helpers";

/**
 * AS FOTOS DO CATÁLOGO (migration 0390) — o que o banco promete à rota.
 *
 * A rota confere tamanho, tipo e quantidade antes de gravar; estes casos provam
 * que o banco diz o MESMO número. Dois tetos diferentes fariam a rota aceitar o
 * que o Storage recusa (e a tela mostraria "erro ao subir a foto"), ou o banco
 * aceitar pelo PostgREST o que a rota recusa.
 */

const ORG = "f0700390-0000-4000-8000-000000000001";

describe("catalog-photos — o bucket que o produto supõe", () => {
  it("existe PRIVADO, com o teto e os tipos de lib/catalogo/fotos.ts", () => {
    const linha = lastLine(
      sql(`select public::text || '|' || file_size_limit::text || '|' ||
                  coalesce(array_to_string(allowed_mime_types, ','), 'NULO')
             from storage.buckets where id = 'catalog-photos';`),
    );
    expect(linha).toBe(`false|${TAMANHO_MAXIMO_DA_FOTO}|image/jpeg,image/png`);
  });

  it("NENHUMA policy de storage.objects nomeia o bucket — só o service_role lê e grava", () => {
    const policies = lastLine(
      sql(`select coalesce(string_agg(policyname, ',' order by policyname), 'NENHUMA')
             from pg_policies
            where schemaname = 'storage' and tablename = 'objects'
              and (coalesce(qual, '') || coalesce(with_check, '')) like '%catalog-photos%';`),
    );
    expect(policies).toBe("NENHUMA");
  });
});

// Fork elllo (lote6, migration 9010): o banco NÃO limita mais a quantidade (a loja põe mais de 5 fotos por peça
// pelo acervo). A tela de produtos continua pondo até MAXIMO_DE_FOTOS pela rota dela; o banco aceita a lista inteira.
describe("catalog_products.fotos — sem teto no banco (fork elllo, 9010)", () => {
  it(`aceita ${MAXIMO_DE_FOTOS} e também ${MAXIMO_DE_FOTOS + 7} (sem o CHECK da 0390)`, () => {
    const caminhos = (n: number) =>
      `array[${Array.from({ length: n }, (_, i) => `'${ORG}/x/${i}.jpg'`).join(",")}]::text[]`;
    const resultado = lastLine(
      sql(`
        insert into public.organizations (id, slug, legal_name, display_name)
          values ('${ORG}', 'fotos-0390', 'Fotos 0390', 'Fotos 0390') on conflict (id) do nothing;
        delete from public.catalog_products where organization_id = '${ORG}';
        insert into public.catalog_products (organization_id, codigo, nome, preco_cents, fotos)
          values ('${ORG}', 'CINCO', 'Cinco fotos', 100, ${caminhos(MAXIMO_DE_FOTOS)});
        do $$ begin
          insert into public.catalog_products (organization_id, codigo, nome, preco_cents, fotos)
            values ('${ORG}', 'DOZE', 'Doze fotos', 100, ${caminhos(MAXIMO_DE_FOTOS + 7)});
        exception when check_violation then null;
        end $$;
        select string_agg(codigo, ',' order by codigo) from public.catalog_products
         where organization_id = '${ORG}';`),
    );
    expect(resultado).toBe("CINCO,DOZE");
  });

  it("o CHECK catalog_products_fotos_no_maximo_5 não existe (nem depois de reaplicar o baseline)", () => {
    const n = lastLine(sql(`select count(*) from pg_constraint where conname = 'catalog_products_fotos_no_maximo_5';`));
    expect(n).toBe("0");
  });

  it("produto que já existia nasce com a lista vazia, não nula", () => {
    const linha = lastLine(
      sql(`select column_default || '|' || is_nullable from information_schema.columns
            where table_schema = 'public' and table_name = 'catalog_products' and column_name = 'fotos';`),
    );
    expect(linha).toBe("'{}'::text[]|NO");
  });
});

-- Contagem exata de linhas de cada tabela do schema "public" (inclui _prisma_migrations).
-- Uso: psql -d <banco> -At -f scripts/ops/row-counts.sql
-- Compare a saída do banco de origem com a do banco restaurado: devem ser idênticas.
SELECT table_name || E'\t' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name;

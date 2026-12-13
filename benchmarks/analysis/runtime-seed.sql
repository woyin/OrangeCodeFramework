\set ON_ERROR_STOP on
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users) OR EXISTS (SELECT 1 FROM categories) OR EXISTS (SELECT 1 FROM articles) THEN
    RAISE EXCEPTION 'Runtime fixtures require an empty migrated database';
  END IF;
END $$;

INSERT INTO users (id, email, display_name, role, password_hash, active, created_at)
SELECT md5('runtime-user:' || n)::uuid, 'runtime-' || n || '@example.test', 'Runtime User ' || n,
       CASE n WHEN 1 THEN 'admin' WHEN 2 THEN 'editor' ELSE 'author' END,
       :'fixture_hash', true, timestamptz '2026-01-01 00:00:00+00'
FROM generate_series(1, 100) AS n;

INSERT INTO categories (id, name, slug)
SELECT md5('runtime-category:' || n)::uuid, 'Runtime Category ' || n, 'runtime-category-' || n
FROM generate_series(1, 100) AS n;

CREATE TEMPORARY TABLE runtime_articles ON COMMIT DROP AS
SELECT md5('runtime-article:' || n)::uuid AS id, 'Runtime Article ' || n AS title,
       'runtime-article-' || n AS slug, repeat('Synthetic editorial content. ', 16) || n AS body,
       md5('runtime-category:' || (1 + n % 100))::uuid AS category_id,
       md5('runtime-user:' || (3 + n % 98))::uuid AS author_id,
       CASE WHEN n <= 3000 THEN 'published' WHEN n <= 6000 THEN 'in_review'
            WHEN n <= 8000 THEN 'draft' ELSE 'archived' END AS status,
       1 AS version, timestamptz '2026-01-01 00:00:00+00' + n * interval '1 minute' AS created_at,
       CASE WHEN n <= 3000 THEN timestamptz '2026-02-01 00:00:00+00' + n * interval '1 minute' END AS published_at
FROM generate_series(1, 10000) AS n;

SELECT to_regclass('article_revisions') IS NOT NULL AS has_revisions \gset
\if :has_revisions
INSERT INTO articles (id, title, slug, body, category_id, tags, author_id, status, version, created_at, updated_at, published_at)
SELECT id, title, slug, body, category_id, ARRAY['runtime'], author_id, status, version, created_at, created_at, published_at
FROM runtime_articles;

INSERT INTO article_revisions (id, article_id, version, title, slug, body, category_id, tags, status, created_at)
SELECT md5('runtime-revision:' || id)::uuid, id, version, title, slug, body, category_id, ARRAY['runtime'], status, created_at
FROM runtime_articles;
\else
INSERT INTO articles (id, title, slug, body, category_id, tags, author_id, status, version, created_at, updated_at, published_at)
SELECT id, title, slug, body, category_id, '["runtime"]'::jsonb, author_id, status, version, created_at, created_at, published_at
FROM runtime_articles;
\endif

COMMIT;
ANALYZE;

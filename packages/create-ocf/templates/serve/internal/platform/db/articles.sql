-- name: ListArticles :many
SELECT id, title FROM articles ORDER BY id;

-- name: SeedArticle :exec
INSERT INTO articles (id, title) VALUES ($1, $2)
ON CONFLICT (id) DO NOTHING;

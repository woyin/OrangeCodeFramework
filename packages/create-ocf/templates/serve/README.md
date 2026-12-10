# OrangeServe starter

Run these commands in this directory with Go 1.27.4.

```sh
go test -race ./...
go vet ./...
go run ./cmd/server
```

`GET http://127.0.0.1:8080/api/articles` returns the standalone article fixture. Set `OCF_ADDR` to change the bind address.

For PostgreSQL, set `DATABASE_URL` to the connection string for an application database. Apply the schema, optionally seed the example row, then serve database articles.

```sh
go run ./cmd/server migrate
go run ./cmd/server seed
go run ./cmd/server
```

`migrate` and `seed` are repeatable. The seed leaves an existing row with the same ID intact.

Regenerate SQL types after editing the schema or queries. Regenerate HTTP types after editing the shared OpenAPI document. Run these commands in the scaffolded application. In the framework repository, the template's OpenAPI document is at `../common/api/openapi.json`.

```sh
go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate
go run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.8.0 -generate types -package generated -o internal/generated/articles.gen.go ../api/openapi.json
```

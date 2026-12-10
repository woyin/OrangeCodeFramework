// Package migrations contains the starter's database schema.
package migrations

import _ "embed"

// Articles is the initial article table migration.
//
//go:embed 001_articles.sql
var Articles string

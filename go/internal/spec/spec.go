// Package spec holds the files that every server shares. spec/sync.mjs copies them here from the repo's spec folder.
package spec

import (
	_ "embed"
	"regexp"
)

//go:embed queries.sql
var postgres string

//go:embed queries.mysql.sql
var mysql string

//go:embed queries.sqlite.sql
var sqlite string

// MongoDBOperations does what the queries do, in MongoDB.
//
//go:embed mongodb.json
var MongoDBOperations []byte

// RedisScript does what the queries do, in Redis and Valkey.
//
//go:embed redis.lua
var RedisScript string

// Signatures are the rules for file types, as JSON.
//
//go:embed signatures.json
var Signatures []byte

// The shared SQL by name.
var (
	PostgresQueries = queries(postgres)
	MySQLQueries    = queries(mysql)
	SQLiteQueries   = queries(sqlite)
)

func queries(file string) map[string]string {
	found := map[string]string{}
	for _, m := range regexp.MustCompile(`(?m)^-- name: (\w+)\n([^;]+)`).FindAllStringSubmatch(file, -1) {
		found[m[1]] = m[2]
	}

	return found
}

var parameter = regexp.MustCompile(`\$\d`)

// Positional replaces each $1 with the ? that MySQL and SQLite know, and returns the arguments in that order.
func Positional(query string, args []any) (text string, used []any) {
	text = parameter.ReplaceAllStringFunc(query, func(name string) string {
		used = append(used, args[name[1]-'1'])

		return "?"
	})

	return text, used
}

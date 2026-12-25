// Package sqlitestate keeps Longshore's upload state in SQLite. The table is in spec/schema.sqlite.sql.
package sqlitestate

import (
	"context"
	"database/sql"
	"errors"

	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/internal/spec"
)

type state struct{ db *sql.DB }

// New returns a State that runs its queries on db, which can use any driver for SQLite 3.35 or later. Every process that
// opens the file must run on the same machine. Set a busy timeout, so that they wait for each other.
func New(db *sql.DB) longshore.State { return state{db} }

func (s state) Run(ctx context.Context, query string, args []any, dest ...any) (bool, error) {
	if len(dest) == 0 {
		// Every query returns at least the ID, and Scan needs a place for it.
		dest = []any{new(string)}
	}

	text, used := spec.Positional(spec.SQLiteQueries[query], args)

	err := s.db.QueryRowContext(ctx, text, used...).Scan(dest...)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}

	return err == nil, err
}

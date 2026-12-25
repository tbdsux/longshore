// Package pgstate keeps Longshore's upload state in Postgres. The table is in spec/schema.sql.
package pgstate

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/internal/spec"
)

// DB is a *pgxpool.Pool, or anything else with its QueryRow method.
type DB interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

type state struct{ db DB }

// New returns a State that runs its queries on db.
func New(db DB) longshore.State { return state{db} }

func (s state) Run(ctx context.Context, query string, args []any, dest ...any) (bool, error) {
	// Without named prepared statements, this also works behind transaction-mode poolers such as PgBouncer.
	args = append([]any{pgx.QueryExecModeExec}, args...)

	err := s.db.QueryRow(ctx, spec.PostgresQueries[query], args...).Scan(dest...)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}

	return err == nil, err
}

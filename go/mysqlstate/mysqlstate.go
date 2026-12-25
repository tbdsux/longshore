// Package mysqlstate keeps Longshore's upload state in MySQL 8. The table is in spec/schema.mysql.sql.
package mysqlstate

import (
	"context"
	"database/sql"
	"errors"

	"github.com/go-sql-driver/mysql"
	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/internal/spec"
)

type state struct{ db *sql.DB }

// New returns a State that runs its queries on db, which must use github.com/go-sql-driver/mysql.
func New(db *sql.DB) longshore.State { return state{db} }

func (s state) Run(ctx context.Context, query string, args []any, dest ...any) (bool, error) {
	if change, ok := spec.MySQLQueries[query]; ok {
		text, used := spec.Positional(change, args)

		result, err := s.db.ExecContext(ctx, text, used...)
		if err != nil {
			if e, ok := errors.AsType[*mysql.MySQLError](err); ok {
				return false, stateError{e}
			}

			return false, err
		}

		if changed, err := result.RowsAffected(); err != nil || changed == 0 {
			return false, err
		}
	}

	read, ok := spec.MySQLQueries[query+"_row"]
	if !ok {
		return true, nil
	}

	text, used := spec.Positional(read, args)

	err := s.db.QueryRowContext(ctx, text, used...).Scan(dest...)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}

	return err == nil, err
}

// stateError has the SQLState method of pgx's errors, which tells the handler that MySQL refused a value.
type stateError struct{ *mysql.MySQLError }

func (e stateError) SQLState() string { return string(e.MySQLError.SQLState[:]) }

func (e stateError) Unwrap() error { return e.MySQLError }

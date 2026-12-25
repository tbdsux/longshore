// Package redisstate keeps Longshore's upload state in Redis or Valkey.
package redisstate

import (
	"context"
	"errors"
	"fmt"
	"strconv"

	"github.com/redis/go-redis/v9"
	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/internal/spec"
)

const unfinished = "{longshore}:unfinished"

var script = redis.NewScript(spec.RedisScript)

type state struct{ client redis.Scripter }

// New returns a State that keeps everything in the Redis or Valkey server of client, such as a *redis.Client.
func New(client redis.Scripter) longshore.State { return state{client} }

func (s state) Run(ctx context.Context, query string, args []any, dest ...any) (bool, error) {
	if query != "lock_stale" {
		return s.run(ctx, []string{key(args[0]), unfinished}, query, args, dest)
	}

	// Redis does nothing else while a script runs, so each run only looks at some of the uploads.
	after := args[1]

	for {
		ids, err := script.Run(ctx, s.client, []string{unfinished}, "unfinished", after).StringSlice()
		if err != nil || len(ids) == 0 {
			return false, err
		}

		keys := make([]string, len(ids))
		for i, id := range ids {
			keys[i] = key(id)
		}

		if found, err := s.run(ctx, keys, query, args, dest); found || err != nil {
			return found, err
		}

		after = ids[len(ids)-1]
	}
}

func key(id any) string { return fmt.Sprintf("{longshore}:upload:%s", id) }

func (s state) run(ctx context.Context, keys []string, query string, args, dest []any) (bool, error) {
	values := []any{query}

	for _, arg := range args {
		// Only the file name can be missing. It comes last, and the script expects one value less then.
		if name, ok := arg.(*string); !ok {
			values = append(values, arg)
		} else if name != nil {
			values = append(values, *name)
		}
	}

	row, err := script.Run(ctx, s.client, keys, values...).Slice()
	if errors.Is(err, redis.Nil) {
		return false, nil
	}

	if err != nil {
		return false, err
	}

	for i, target := range dest {
		if err := scan(row[i], target); err != nil {
			return false, err
		}
	}

	return true, nil
}

// scan copies one column of the script's answer. Text and numbers from the hash arrive as strings.
func scan(value, target any) (err error) {
	text, _ := value.(string)

	switch target := target.(type) {
	case *string:
		*target = text
	case **string:
		if value != nil {
			*target = &text
		}
	case *int64:
		*target, err = strconv.ParseInt(text, 10, 64)
	case *bool:
		*target = value == int64(1)
	default:
		err = fmt.Errorf("redisstate: can't scan into %T", target)
	}

	return err
}

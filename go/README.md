# Longshore for Go

```bash
go get github.com/tbdsux/longshore/go
```

Typed, resumable uploads through your own server. The browser sends the file in chunks to a `http.Handler` in your app,
which stores it in S3, Google Cloud Storage, Azure Blob Storage, Dropbox or a directory. An upload counts as done only
when your code has run.

It needs Go 1.26 or later, and Postgres, MySQL 8, SQLite, MongoDB, Redis or Valkey.

## Create the table

Copy [`schema.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.sql) into your own migrations. All upload
state lives in that one table. For MySQL and SQLite, use
[`schema.mysql.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.mysql.sql) or
[`schema.sqlite.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.sqlite.sql). MongoDB, Redis and Valkey
need none.

## Define routes

```go
import (
	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/pgstate"
	"github.com/tbdsux/longshore/go/s3store"
)

type VideoInput struct {
	ProjectID string `json:"projectId"`
}

// Optional. The message is sent to the client.
func (in VideoInput) Validate() error {
	if in.ProjectID == "" {
		return errors.New("projectId is required")
	}

	return nil
}

type VideoResult struct {
	FileID string `json:"fileId"`
}

uploads, err := longshore.New(longshore.Config{
	BasePath: "/api/upload",
	Store:    s3store.New(s3Client, bucket),
	State:    pgstate.New(pool),
	Routes: longshore.Routes{
		"video": longshore.Route[VideoInput, VideoResult]{
			MaxSize: 500 * longshore.MB,
			Types:   []string{"video/mp4", "video/quicktime"},
			Authorize: func(r *http.Request, in VideoInput) (string, error) {
				return requireEditor(r, in.ProjectID) // returns the user's ID
			},
			OnStart: func(ctx context.Context, u longshore.Upload[VideoInput]) error {
				return files.Create(ctx, u.ID, u.Key, u.Owner)
			},
			OnStored: func(ctx context.Context, u longshore.Upload[VideoInput]) (VideoResult, error) {
				if err := files.MarkReady(ctx, u.ID, u.File.Size); err != nil {
					return VideoResult{}, err
				}

				if err := queue.EnqueueOnce(ctx, "process-video", u.ID); err != nil {
					return VideoResult{}, err
				}

				return VideoResult{FileID: u.ID}, nil
			},
			OnFailed: func(ctx context.Context, u longshore.Upload[VideoInput], reason longshore.Reason) error {
				return files.MarkFailed(ctx, u.ID, string(reason))
			},
		},
	},
})
```

- `Store` can also come from `gcsstore`, `azurestore`, `dropboxstore` or `diskstore`. See
  [Choose where files go](https://longshore.tbdh.dev/guides/storage/).
- `State` can also come from `mysqlstate` or `sqlitestate`, both with a `*sql.DB`, `mongodbstate`, with a `*mongo.Database`,
  or `redisstate`, with a `go-redis` client for Redis or Valkey. See
  [Store upload progress](https://longshore.tbdh.dev/guides/progress/).
- `encoding/json` doesn't reject missing fields, so check required ones in `Validate`.
- `Authorize` runs on every request for an upload, about 12 times for a 500 MB file. The owner it returns must stay the
  same. Return `longshore.ErrUnauthorized` for a 401; any other error is a 403.
- A route needs either `Authorize` or `Public: true`, which lets anyone upload.
- A route without input uses `struct{}` as its input type.
- `MaxConcurrent` limits how many requests carrying file bytes one process serves at once. Each holds up to 8 MB, and
  the default is 20.

## Mount it

`uploads` is a standard `http.Handler`, so it works with `net/http`, Chi and any compatible router. It must see the full
path, so don't strip the prefix.

```go
mux.Handle("/api/upload", uploads)
mux.Handle("/api/upload/", uploads)
```

## Types for the frontend

Export your routes as a schema file, for example from a subcommand of your app:

```go
err := uploads.WriteSchema(os.Stdout)
```

```bash
go run . schema > longshore.json
npx longshore generate longshore.json --out src/uploads.gen.ts
```

Then use it with the [hooks or client](https://github.com/tbdsux/longshore/blob/main/js/README.md). Field names come
from `json` tags. Nil slices and maps are `null` in JSON, so their types include `null`.

## Write safe hooks

- `OnStored` and `OnFailed` can run more than once, for example when the process dies before the result is saved. Make
  them give the same outcome each time: update by ID, and use the upload ID as the job ID.
- If `OnStored` returns an error, the file is kept. The client retries, and cleanup tries again for a week.
- The hooks' `ctx` isn't cancelled when the browser disconnects. It is cancelled if the upload's lock is lost.
- Errors from hooks go to `slog`, not to the client.

## Clean up

Run this on a schedule, such as every five minutes. It finishes uploads whose bytes all arrived and expires the ones that
didn't change for a day. Several processes can run it at the same time.

```go
result, err := uploads.Cleanup(ctx, 24*time.Hour)
```

## Server timeouts

`WriteTimeout` on `http.Server` starts before a chunk is read, and a chunk has 48 MB by default. Leave it unset or allow
several minutes, and use `ReadHeaderTimeout` against slow headers. Longshore replaces `ReadTimeout` while it reads a chunk,
and gives the client 60 seconds for every 512 KB.

Middleware that wraps `http.ResponseWriter` should have an `Unwrap` method. Longshore uses it to stop a chunk that is too
slow, or that stalled before the client reconnected. Without it, slow chunks are never cut, and a client that reconnects
waits about 17 seconds for the old lock to expire.

See [the deploy guide](https://longshore.tbdh.dev/guides/deploy/) for storage permissions, the lifecycle rule, CORS
and load balancer settings, and [`examples/go-http`](https://github.com/tbdsux/longshore/tree/main/examples/go-http) for
a complete app.

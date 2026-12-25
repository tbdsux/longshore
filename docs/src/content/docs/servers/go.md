---
title: Go server
description: Every option of the Go server, and the http.Server timeouts that matter for uploads.
---

```bash
go get github.com/tbdsux/longshore/go
```

It needs Go 1.26 or later. The [quickstart](/start/quickstart/) shows a complete setup.

## `longshore.New(config)`

| Field | Notes |
| --- | --- |
| `BasePath` | Where the handler is mounted, such as `/api/upload` |
| `Store` | From `s3store`, `gcsstore`, `azurestore`, `dropboxstore` or `diskstore`. See [Choose where files go](/guides/storage/) |
| `State` | From `pgstate`, `mysqlstate`, `sqlitestate`, `mongodbstate` or `redisstate`. See [Store upload progress](/guides/progress/) |
| `Routes` | A `longshore.Routes` map of route names to `longshore.Route` values |
| `MaxConcurrent` | Requests with file bytes at once in this process. Default 20 |

It returns a `*longshore.Handler`, or an error if a route is misconfigured.

| Method | Notes |
| --- | --- |
| `ServeHTTP` | It is a standard `http.Handler` |
| `Cleanup(ctx, olderThan)` | Runs [cleanup](/guides/cleanup/) and returns a `CleanupResult` |
| `WriteSchema(w)` | Writes the schema for `longshore generate` |

## `longshore.Route[Input, Result]`

| Field | Required | Notes |
| --- | --- | --- |
| `MaxSize` | Yes | Bytes, such as `500 * longshore.MB` |
| `Types` | Yes | Allowed MIME types |
| `Authorize` or `Public` | One of them | `Public: true` lets anyone upload |
| `OnStored` | Yes | What it returns is the client's result |
| `OnStart`, `OnFailed` | No | See [Write safe hooks](/guides/hooks/) |

- Use `struct{}` as the input type of a route without input.
- An input type can have a `Validate() error` method. Its message goes to the client.
- A hook's `ctx` isn't cancelled when the browser disconnects. It is cancelled if the upload's lock is lost.

## Mount it

```go
mux.Handle("/api/upload", uploads)
mux.Handle("/api/upload/", uploads)
```

This works with `net/http`, Chi and any router that takes an `http.Handler`. The handler must see the full path, so don't
strip the prefix.

## Server timeouts

A chunk is one request of up to 48 MB, and `WriteTimeout` covers all of it. Longshore replaces `ReadTimeout` while it reads a
chunk, and gives the client 60 seconds for every 512 KB.

```go
server := &http.Server{
	Addr:              ":8080",
	Handler:           mux,
	ReadHeaderTimeout: 10 * time.Second,
	// Leave WriteTimeout unset, or allow several minutes.
}
```

## Middleware

Middleware that wraps `http.ResponseWriter` should have an `Unwrap() http.ResponseWriter` method. Longshore uses it to
stop a chunk that is too slow, or that stalled before the client reconnected. Without it, slow chunks are never cut, and a
client that reconnects waits about 17 seconds for the old lock to expire.

If Longshore answers before the whole chunk has arrived, it reads the rest for up to 60 seconds before the handler returns.
Middleware that measures time counts that too.

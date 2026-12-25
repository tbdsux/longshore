---
title: Rust server
description: Every option of the Rust server, and how to mount it in Axum.
---

```bash
cargo add longshore-rs
```

It needs Rust 1.94 or later and Tokio, and imports as `longshore_rs`. The [quickstart](/start/quickstart/) shows a
complete setup.

## `Longshore::builder()`

| Method | Notes |
| --- | --- |
| `.store(store)` | An `S3Store`, `GcsStore`, `AzureStore`, `DropboxStore` or `DiskStore`. See [Choose where files go](/guides/storage/) |
| `.state(…)` | A `PostgresState`, `MysqlState`, `SqliteState`, `MongodbState` or `RedisState`. See [Store upload progress](/guides/progress/) |
| `.route(value)` | Adds a type that implements `Route`. Call it once per route |
| `.max_concurrent(n)` | Requests with file bytes at once in this process. Default 20 |
| `.build()?` | Fails if a route is misconfigured |

`GcsStore`, `AzureStore`, `DropboxStore` and every state but `PostgresState` need a Cargo feature: `gcs`, `azure`,
`dropbox`, `mysql`, `sqlite`, `mongodb` or `redis`. `S3Store` is the default feature `s3`, so without it you can leave
out the AWS SDK with `default-features = false`.

The result is cheap to clone, and every clone shares the same uploads.

| Method | Notes |
| --- | --- |
| `into_service()` | A Tower service for your router |
| `cleanup(older_than).await` | Runs [cleanup](/guides/cleanup/) and returns the counts |
| `write_schema(writer)` | Writes the schema for `longshore generate` |

## The `Route` trait

| Item | Required | Notes |
| --- | --- | --- |
| `type Input` | Yes | `Deserialize` and `JsonSchema`, or `()` for no input |
| `type Output` | Yes | `Serialize` and `JsonSchema`. The client receives it |
| `const NAME`, `TYPES`, `MAX_SIZE` | Yes | `MAX_SIZE` is in bytes, such as `500 * MB` |
| `authorize` | Yes | Return `Ok(PUBLIC.into())` to let anyone upload |
| `on_stored` | Yes | See [Write safe hooks](/guides/hooks/) |
| `on_start`, `on_failed` | No | They do nothing by default |

Write the methods as `async fn`. `HookError` is any boxed error, so `?` works on whatever your hooks call.

Route types hold your own state, such as a database pool. They must be `Send`, `Sync` and `'static`.

## Mount it

```rust
let router = Router::new().nest_service("/api/upload", uploads.clone().into_service());
```

Longshore reads the original path from Axum, so nested routers work without telling it where it is mounted.

## Disconnects and panics

Hyper drops a handler when its client disconnects. Longshore runs each request in its own Tokio task, so your hooks
always run to their end.

A hook that panics counts as failed. The next attempt can take up to 15 seconds, because the lock has to expire first.

# longshore-rs

```bash
cargo add longshore-rs
```

The crate is `longshore-rs` and imports as `longshore_rs`. Plain `longshore` on crates.io is a different project.

Longshore gives you typed, resumable uploads through your own server into S3, Google Cloud Storage, Azure Blob Storage,
Dropbox or a directory. An upload counts as done only when your code has run. This crate is a
[Tower](https://docs.rs/tower) service that runs on Tokio and mounts in Axum. The browser client is the `longshore`
package on npm.

## Create the table

Add [`schema.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.sql) to your migrations.
For MySQL and SQLite, use [`schema.mysql.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.mysql.sql) or
[`schema.sqlite.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.sqlite.sql). MongoDB, Redis and Valkey
need none.

## Define and mount a route

```rust,no_run
use axum::{Router, http::request::Parts};
use longshore_rs::{
    HookError, Longshore, MB, PostgresState, Reason, Reject, Route, S3Store, Upload,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct VideoInput {
    project_id: String,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct VideoResult {
    file_id: String,
}

struct Video {
    pool: PgPool,
}

impl Route for Video {
    type Input = VideoInput;
    type Output = VideoResult;
    const NAME: &'static str = "video";
    const TYPES: &'static [&'static str] = &["video/mp4", "video/quicktime"];
    const MAX_SIZE: u64 = 500 * MB;

    // Runs on every request for the upload. Returns the user who owns it.
    async fn authorize(&self, req: &Parts, input: &VideoInput) -> Result<String, Reject> {
        let user = req.headers.get("x-user").ok_or(Reject::Unauthorized)?;
        let user = user.to_str().map_err(|_| Reject::Unauthorized)?;

        if input.project_id.is_empty() {
            return Err(Reject::Forbidden);
        }

        Ok(user.to_owned())
    }

    // Runs once, before any bytes are stored.
    async fn on_start(&self, upload: &Upload<VideoInput>) -> Result<(), HookError> {
        sqlx::query("insert into files (id, key, user_id) values ($1::text::uuid, $2, $3)")
            .bind(&upload.id)
            .bind(&upload.key)
            .bind(&upload.owner)
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    // Runs at least once, after the stored file is verified. The client receives the result.
    async fn on_stored(&self, upload: &Upload<VideoInput>) -> Result<VideoResult, HookError> {
        sqlx::query("update files set status = 'ready', size = $2 where id = $1::text::uuid")
            .bind(&upload.id)
            .bind(upload.file.size as i64)
            .execute(&self.pool)
            .await?;

        Ok(VideoResult { file_id: upload.id.clone() })
    }

    // Runs at least once when an upload is cancelled, rejected or expired.
    async fn on_failed(
        &self,
        upload: &Upload<VideoInput>,
        reason: Reason,
    ) -> Result<(), HookError> {
        sqlx::query("update files set status = 'failed', reason = $2 where id = $1::text::uuid")
            .bind(&upload.id)
            .bind(reason.as_str())
            .execute(&self.pool)
            .await?;

        Ok(())
    }
}

#[tokio::main]
async fn main() -> Result<(), HookError> {
    let pool = PgPool::connect("postgres://localhost/app").await?;
    let aws = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;

    let uploads = Longshore::builder()
        .store(S3Store::new(aws_sdk_s3::Client::new(&aws), "my-bucket"))
        .state(PostgresState::new(pool.clone()))
        .route(Video { pool })
        .build()?;

    let app = Router::new().nest_service("/api/upload", uploads.clone().into_service());
    axum::serve(tokio::net::TcpListener::bind("0.0.0.0:8080").await?, app).await?;

    Ok(())
}
```

- `build()` fails if a route is misconfigured.
- The store can also be a `GcsStore` (Cargo feature `gcs`), an `AzureStore` (feature `azure`), a `DropboxStore`
  (feature `dropbox`) or a `DiskStore`. See
  [Choose where files go](https://longshore.tbdh.dev/guides/storage/).
- The state can also be a `MysqlState` (feature `mysql`), a `SqliteState` (feature `sqlite`), a `MongodbState` (feature
  `mongodb`) or a `RedisState` (feature `redis`), which works with Valkey too. See
  [Store upload progress](https://longshore.tbdh.dev/guides/progress/).
- A public route returns `Ok(longshore_rs::PUBLIC.into())` from `authorize`.
- A route without input uses `()` as its `Input`.
- One process serves 20 requests with file bytes at once and answers `503` to the rest. Each holds up to 8 MB. Change
  the limit with `.max_concurrent(n)`.
- Causes of `500` and `502` responses go to [`tracing`](https://docs.rs/tracing), never to the client.

## Types for your frontend

Write the schema from a small binary or a flag in your app, then turn it into TypeScript:

```rust,ignore
uploads.write_schema(std::fs::File::create("longshore.json")?)?;
```

```bash
npx longshore generate longshore.json --out src/uploads.gen.ts
```

Field names stay as Serde writes them.

## Write safe hooks

`on_stored` and `on_failed` can run more than once, for example when a server dies before saving the result. Give a
repeat the same outcome: update rows by upload ID, and use the upload ID as the job ID. They get no request, because
cleanup can trigger them. A client that disconnects never stops a hook, and a hook that panics counts as failed.

## Clean up on a schedule

`cleanup` finishes uploads whose bytes all arrived and expires those that nobody touched for the given time. Several
processes can run it at once.

```rust,ignore
let counts = uploads.cleanup(Duration::from_secs(86_400)).await?;
```

If your hooks keep failing for an upload, cleanup tries again for a week. The file stays in your storage after that.

## Deploy

The [deploy guide](https://longshore.tbdh.dev/guides/deploy/) covers storage permissions, the
lifecycle rule, CORS and load balancer settings.

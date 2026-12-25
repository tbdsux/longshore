//! The app that spec/conformance tests. See spec/conformance/README.md.
use axum::{
    Json, Router,
    extract::{Query, State},
    http::{StatusCode, request::Parts},
    routing::{get, post},
};
use azure_storage_blob::BlobContainerClient;
use google_cloud_auth::credentials::Builder as GoogleCredentials;
use longshore_rs::{
    AzureStore, DiskStore, DropboxStore, GcsStore, HookError, Longshore, MB, MongodbState,
    MysqlState, PUBLIC, PostgresState, Reason, RedisState, Reject, Route, S3Store, SqliteState,
    Upload,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{MySqlPool, PgPool, SqlitePool, sqlite::SqliteConnectOptions};
use std::{env, time::Duration};

struct Events(PgPool);

impl Events {
    /// Records a hook call and returns how many of its kind the upload has had.
    async fn record<I>(
        &self,
        upload: &Upload<I>,
        event: &str,
        detail: &str,
    ) -> Result<i64, HookError> {
        let insert = "insert into conformance_events (upload_id, event, detail) values ($1::text::uuid, $2, $3)";
        sqlx::query(insert).bind(&upload.id).bind(event).bind(detail).execute(&self.0).await?;
        let count = "select count(*) from conformance_events where upload_id = $1::text::uuid and event = $2";

        Ok(sqlx::query_scalar(count).bind(&upload.id).bind(event).fetch_one(&self.0).await?)
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct VideoInput {
    #[allow(dead_code)]
    project_id: String,
    #[serde(default)]
    fail_start: bool,
    #[serde(default)]
    fail_stored: i64,
    #[serde(default)]
    fail_failed: i64,
    #[serde(default)]
    slow_stored: u64,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Stored {
    file_id: String,
    size: u64,
}

struct Video(Events);

impl Route for Video {
    type Input = VideoInput;
    type Output = Stored;
    const NAME: &'static str = "video";
    const TYPES: &'static [&'static str] = &["video/mp4", "video/quicktime"];
    const MAX_SIZE: u64 = 500 * MB;

    async fn authorize(&self, req: &Parts, _: &VideoInput) -> Result<String, Reject> {
        let header = req.headers.get("authorization").and_then(|value| value.to_str().ok());

        match header.and_then(|value| value.strip_prefix("Bearer ")) {
            None => Err(Reject::Unauthorized),
            Some("mallory") => Err(Reject::Forbidden),
            Some(user) => Ok(user.into()),
        }
    }

    async fn on_start(&self, upload: &Upload<VideoInput>) -> Result<(), HookError> {
        self.0.record(upload, "start", &upload.owner).await?;

        if upload.input.fail_start { Err("failStart".into()) } else { Ok(()) }
    }

    async fn on_stored(&self, upload: &Upload<VideoInput>) -> Result<Stored, HookError> {
        let calls = self.0.record(upload, "stored", &upload.file.size.to_string()).await?;
        tokio::time::sleep(Duration::from_millis(upload.input.slow_stored)).await;

        if calls <= upload.input.fail_stored {
            return Err("failStored".into());
        }

        Ok(Stored { file_id: upload.id.clone(), size: upload.file.size })
    }

    async fn on_failed(
        &self,
        upload: &Upload<VideoInput>,
        reason: Reason,
    ) -> Result<(), HookError> {
        let calls = self.0.record(upload, "failed", reason.as_str()).await?;

        if calls <= upload.input.fail_failed { Err("failFailed".into()) } else { Ok(()) }
    }
}

struct Notes(Events);

impl Route for Notes {
    type Input = ();
    type Output = Stored;
    const NAME: &'static str = "notes";
    const TYPES: &'static [&'static str] = &["text/plain"];
    const MAX_SIZE: u64 = MB;

    async fn authorize(&self, _: &Parts, _: &()) -> Result<String, Reject> {
        Ok(PUBLIC.into())
    }

    async fn on_start(&self, upload: &Upload<()>) -> Result<(), HookError> {
        self.0.record(upload, "start", &upload.owner).await?;

        Ok(())
    }

    async fn on_stored(&self, upload: &Upload<()>) -> Result<Stored, HookError> {
        self.0.record(upload, "stored", &upload.file.size.to_string()).await?;

        Ok(Stored { file_id: upload.id.clone(), size: upload.file.size })
    }

    async fn on_failed(&self, upload: &Upload<()>, reason: Reason) -> Result<(), HookError> {
        self.0.record(upload, "failed", reason.as_str()).await?;

        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CleanupQuery {
    older_than: u64,
}

async fn cleanup(
    State(uploads): State<Longshore>,
    Query(query): Query<CleanupQuery>,
) -> Result<Json<Value>, StatusCode> {
    let counts = uploads.cleanup(Duration::from_secs(query.older_than * 60)).await;
    let counts = counts.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok(Json(json!({ "finished": counts.finished, "expired": counts.expired })))
}

#[tokio::main]
async fn main() -> Result<(), HookError> {
    tracing_subscriber::fmt().with_writer(std::io::stderr).init();
    let pool = PgPool::connect(&env::var("DATABASE_URL")?).await?;
    let builder = Longshore::builder();
    let builder = match env::var("STORE")?.as_str() {
        "s3" => {
            let config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
            let config = aws_sdk_s3::config::Builder::from(&config)
                .endpoint_url(env::var("S3_ENDPOINT")?)
                .force_path_style(true)
                .build();
            let client = aws_sdk_s3::Client::from_conf(config);

            builder.store(S3Store::new(client, env::var("S3_BUCKET")?))
        }
        "gcs" => {
            let credentials = GoogleCredentials::default().build()?;
            let store = GcsStore::new(credentials, env::var("GCS_BUCKET")?);

            builder.store(store.endpoint(env::var("GCS_ENDPOINT")?))
        }
        "azure" => {
            let url = env::var("AZURE_CONTAINER_URL")?.parse()?;

            builder.store(AzureStore::new(BlobContainerClient::new(url, None, None)?))
        }
        "dropbox" => {
            let store = DropboxStore::new(
                env::var("DROPBOX_APP_KEY")?,
                env::var("DROPBOX_APP_SECRET")?,
                env::var("DROPBOX_REFRESH_TOKEN")?,
            );

            builder.store(store.endpoint(env::var("DROPBOX_ENDPOINT")?))
        }
        "disk" => builder.store(DiskStore::new(env::var("DISK_DIRECTORY")?)),
        name => return Err(format!("unknown STORE: {name}").into()),
    };
    let address = env::var("STATE_URL")?;
    let builder = match env::var("STATE")?.as_str() {
        "postgres" => builder.state(PostgresState::new(pool.clone())),
        "redis" => {
            let client = redis::Client::open(address)?;

            builder.state(RedisState::new(client.get_connection_manager().await?))
        }
        "mysql" => builder.state(MysqlState::new(MySqlPool::connect(&address).await?)),
        "sqlite" => {
            let options = SqliteConnectOptions::new().filename(address);

            builder.state(SqliteState::new(SqlitePool::connect_with(options).await?))
        }
        "mongodb" => {
            let client = mongodb::Client::with_uri_str(&address).await?;
            let database = client.default_database().ok_or("STATE_URL names no database")?;

            builder.state(MongodbState::new(database))
        }
        name => return Err(format!("unknown STATE: {name}").into()),
    };
    let uploads = builder
        .max_concurrent(4)
        .route(Video(Events(pool.clone())))
        .route(Notes(Events(pool)))
        .build()?;
    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/cleanup", post(cleanup))
        .with_state(uploads.clone())
        .nest_service("/api/upload", uploads.into_service());
    let port: u16 = env::var("PORT")?.parse()?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    axum::serve(listener, app).await?;

    Ok(())
}

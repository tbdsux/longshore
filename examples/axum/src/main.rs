use axum::{
    Router,
    http::{HeaderName, HeaderValue, Method, header, request::Parts},
    routing::get,
};
use longshore_rs::{
    HookError, Longshore, MB, PostgresState, Reason, Reject, Route, S3Store, Upload,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, postgres::PgPoolOptions};
use std::{env, fs::File, time::Duration};
use tokio::signal::unix::{SignalKind, signal};
use tower_http::cors::CorsLayer;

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

    // The token is the user name, which is only good enough for a demo. Check a real session here.
    async fn authorize(&self, req: &Parts, _input: &VideoInput) -> Result<String, Reject> {
        let header = req.headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok());
        let user = header.and_then(|value| value.strip_prefix("Bearer "));

        user.filter(|user| !user.is_empty()).map(str::to_owned).ok_or(Reject::Unauthorized)
    }

    async fn on_start(&self, upload: &Upload<VideoInput>) -> Result<(), HookError> {
        sqlx::query(
            "insert into files (id, key, user_id, project_id) values ($1::text::uuid, $2, $3, $4)",
        )
        .bind(&upload.id)
        .bind(&upload.key)
        .bind(&upload.owner)
        .bind(&upload.input.project_id)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    // Can run more than once, so both queries give the same outcome every time.
    async fn on_stored(&self, upload: &Upload<VideoInput>) -> Result<VideoResult, HookError> {
        sqlx::query("update files set status = 'ready', size = $2 where id = $1::text::uuid")
            .bind(&upload.id)
            .bind(upload.file.size as i64)
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "insert into jobs (id, name) values ($1, 'process-video') on conflict do nothing",
        )
        .bind(&upload.id)
        .execute(&self.pool)
        .await?;

        Ok(VideoResult { file_id: upload.id.clone() })
    }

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

fn cors() -> Result<CorsLayer, HookError> {
    let origin = env::var("WEB_ORIGIN").unwrap_or_else(|_| "http://localhost:3000".into());
    let names = |names: &[&'static str]| -> Vec<HeaderName> {
        names.iter().map(|name| HeaderName::from_static(name)).collect()
    };

    Ok(CorsLayer::new()
        .allow_origin(HeaderValue::try_from(origin)?)
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::HEAD, Method::DELETE])
        .allow_headers(names(&[
            "authorization",
            "content-type",
            "tus-resumable",
            "upload-length",
            "upload-metadata",
            "upload-offset",
            "x-longshore",
        ]))
        .expose_headers(names(&["location", "upload-offset", "upload-length", "retry-after"])))
}

#[tokio::main]
async fn main() -> Result<(), HookError> {
    tracing_subscriber::fmt::init();
    let pool = PgPoolOptions::new().connect_lazy(&env::var("DATABASE_URL")?)?;
    let aws = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let mut s3 = aws_sdk_s3::config::Builder::from(&aws);

    if let Ok(endpoint) = env::var("S3_ENDPOINT") {
        s3 = s3.endpoint_url(endpoint).force_path_style(true);
    }

    let uploads = Longshore::builder()
        .store(S3Store::new(aws_sdk_s3::Client::from_conf(s3.build()), env::var("S3_BUCKET")?))
        .state(PostgresState::new(pool.clone()))
        .route(Video { pool })
        .build()?;

    // `cargo run -- schema longshore.json` writes the input for `npx longshore generate`.
    let args: Vec<String> = env::args().skip(1).collect();

    if let [command, path] = args.as_slice()
        && command == "schema"
    {
        uploads.write_schema(File::create(path)?)?;

        return Ok(());
    }

    let cleaner = uploads.clone();
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(300));

        loop {
            timer.tick().await;

            match cleaner.cleanup(Duration::from_secs(86_400)).await {
                Ok(counts) => tracing::info!("cleanup: {counts:?}"),
                Err(error) => tracing::error!("cleanup failed: {error}"),
            }
        }
    });

    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .nest_service("/api/upload", uploads.into_service())
        .layer(cors()?);
    let port: u16 = env::var("PORT").map_or(Ok(8080), |port| port.parse())?;
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    // Lets requests that are already running end before a deploy stops this process.
    let mut terminate = signal(SignalKind::terminate())?;
    let stop = async move {
        terminate.recv().await;
    };
    axum::serve(listener, app).with_graceful_shutdown(stop).await?;

    Ok(())
}

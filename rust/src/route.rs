use crate::{
    error::{Code, Error},
    state::Row,
};
use axum::http::request::Parts;
use schemars::{JsonSchema, generate::SchemaSettings};
use serde::{Serialize, de::DeserializeOwned};
use std::{any::TypeId, fmt, pin::Pin};

/// Any error, so `?` works in hooks. It is logged and never sent to the client.
pub type HookError = Box<dyn std::error::Error + Send + Sync>;

/// Why `authorize` refused a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reject {
    /// 401: nobody is signed in.
    Unauthorized,
    /// 403: this user may not upload here.
    Forbidden,
}

/// Why an upload failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    Cancelled,
    TypeNotAllowed,
    Expired,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::TypeNotAllowed => "type_not_allowed",
            Self::Expired => "expired",
        }
    }
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// What every hook receives.
#[derive(Clone, Debug)]
pub struct Upload<I> {
    pub id: String,
    /// Object key in the bucket.
    pub key: String,
    /// What `authorize` returned.
    pub owner: String,
    pub input: I,
    pub file: File,
}

#[derive(Clone, Debug)]
pub struct File {
    /// The user's file name. Never use it as a path or key.
    pub name: Option<String>,
    pub content_type: String,
    pub size: u64,
}

/// One kind of upload. Write the methods as `async fn`.
pub trait Route: Send + Sync + 'static {
    /// What the client sends along, or `()` if there is nothing.
    type Input: DeserializeOwned + JsonSchema + Send + Sync;
    /// What the client gets back.
    type Output: Serialize + JsonSchema + Send;

    const NAME: &'static str;
    /// Allowed MIME types.
    const TYPES: &'static [&'static str];
    /// Largest file in bytes, such as `500 * MB`.
    const MAX_SIZE: u64;

    /// Runs on every request for the upload and returns its owner. Public routes return [`crate::PUBLIC`].
    fn authorize(
        &self,
        req: &Parts,
        input: &Self::Input,
    ) -> impl Future<Output = Result<String, Reject>> + Send;

    /// Runs once, before any bytes are stored.
    fn on_start(
        &self,
        _upload: &Upload<Self::Input>,
    ) -> impl Future<Output = Result<(), HookError>> + Send {
        async { Ok(()) }
    }

    /// Runs at least once, after the stored file is verified. The client receives what it returns.
    fn on_stored(
        &self,
        upload: &Upload<Self::Input>,
    ) -> impl Future<Output = Result<Self::Output, HookError>> + Send;

    /// Runs at least once when an upload is cancelled, rejected or expired.
    fn on_failed(
        &self,
        _upload: &Upload<Self::Input>,
        _reason: Reason,
    ) -> impl Future<Output = Result<(), HookError>> + Send {
        async { Ok(()) }
    }
}

pub(crate) type Task<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

/// A [`Route`] without its types. Input and output cross this boundary as JSON text.
pub(crate) trait AnyRoute: Send + Sync {
    fn authorize<'a>(&'a self, req: &'a Parts, input: &'a str) -> Task<'a, String>;
    fn on_start<'a>(&'a self, row: &'a Row) -> Task<'a, ()>;
    fn on_stored<'a>(&'a self, row: &'a Row) -> Task<'a, String>;
    fn on_failed<'a>(&'a self, row: &'a Row, reason: Reason) -> Task<'a, ()>;
    fn schema(&self) -> serde_json::Value;
}

fn has_input<I: 'static>() -> bool {
    TypeId::of::<I>() != TypeId::of::<()>()
}

fn parse<I: DeserializeOwned + 'static>(input: &str) -> Result<I, Error> {
    serde_json::from_str(if has_input::<I>() { input } else { "null" })
        .map_err(|error| Error::new(Code::InvalidInput, error.to_string()))
}

fn upload<I: DeserializeOwned + 'static>(row: &Row) -> Result<Upload<I>, Error> {
    Ok(Upload {
        id: row.id.clone(),
        key: row.key.clone(),
        owner: row.owner.clone(),
        input: parse(&row.input)?,
        file: File {
            name: row.file_name.clone(),
            content_type: row.content_type.clone(),
            size: row.size as u64,
        },
    })
}

fn callback_failed(name: &str, error: HookError) -> Error {
    tracing::error!("longshore: {name} failed: {error}");

    Error::new(Code::CallbackFailed, "The server could not process this upload")
}

impl<R: Route> AnyRoute for R {
    fn authorize<'a>(&'a self, req: &'a Parts, input: &'a str) -> Task<'a, String> {
        Box::pin(async move {
            let input = parse(input)?;

            match Route::authorize(self, req, &input).await {
                Ok(owner) if !owner.is_empty() => return Ok(owner),
                Ok(_) => tracing::error!("longshore: authorize for {} returned no owner", R::NAME),
                Err(Reject::Forbidden) => {}
                Err(Reject::Unauthorized) => {
                    return Err(Error::new(Code::Unauthorized, "Sign in to upload"));
                }
            }

            Err(Error::new(Code::Forbidden, "You can't use this upload"))
        })
    }

    fn on_start<'a>(&'a self, row: &'a Row) -> Task<'a, ()> {
        Box::pin(async move {
            let result = Route::on_start(self, &upload(row)?).await;

            result.map_err(|error| callback_failed("on_start", error))
        })
    }

    fn on_stored<'a>(&'a self, row: &'a Row) -> Task<'a, String> {
        Box::pin(async move {
            let result = Route::on_stored(self, &upload(row)?).await;

            result
                .and_then(|output| Ok(serde_json::to_string(&output)?))
                .map_err(|error| callback_failed("on_stored", error))
        })
    }

    fn on_failed<'a>(&'a self, row: &'a Row, reason: Reason) -> Task<'a, ()> {
        Box::pin(async move {
            let result = Route::on_failed(self, &upload(row)?, reason).await;

            result.map_err(|error| callback_failed("on_failed", error))
        })
    }

    fn schema(&self) -> serde_json::Value {
        let input = SchemaSettings::draft2020_12()
            .into_generator()
            .into_root_schema_for::<R::Input>()
            .to_value();
        let output = SchemaSettings::draft2020_12().for_serialize().into_generator();

        serde_json::json!({
            "input": if has_input::<R::Input>() { input } else { serde_json::json!({}) },
            "output": output.into_root_schema_for::<R::Output>(),
        })
    }
}

use crate::store::StoreError;
use axum::{
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};

macro_rules! codes {
    ($($code:ident $name:literal $status:literal,)*) => {
        #[derive(Clone, Copy, Debug, PartialEq)]
        pub(crate) enum Code { $($code),* }

        impl Code {
            fn parts(self) -> (&'static str, u16) {
                match self { $(Self::$code => ($name, $status)),* }
            }
        }
    };
}

codes! {
    InvalidInput "invalid_input" 400,
    ChunkTooSmall "chunk_too_small" 400,
    Unauthorized "unauthorized" 401,
    Forbidden "forbidden" 403,
    UnknownRoute "unknown_route" 404,
    NotFound "not_found" 404,
    OffsetMismatch "offset_mismatch" 409,
    Incomplete "incomplete" 409,
    Expired "expired" 410,
    UnsupportedVersion "unsupported_version" 412,
    TooLarge "too_large" 413,
    TypeNotAllowed "type_not_allowed" 415,
    Locked "locked" 423,
    CallbackFailed "callback_failed" 500,
    StorageFailed "storage_failed" 502,
    Busy "busy" 503,
}

/// An error the client sees. Causes are logged where they happen and never sent.
#[derive(Debug)]
pub(crate) struct Error {
    pub code: Code,
    message: String,
}

impl Error {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    pub fn locked() -> Self {
        Self::new(Code::Locked, "Another request is using this upload")
    }

    pub fn storage(cause: impl std::fmt::Display) -> Self {
        tracing::error!("longshore: storage failed: {cause}");

        Self::new(Code::StorageFailed, "Storage is unavailable")
    }
}

impl From<StoreError> for Error {
    /// Logs an error with its causes, because many SDKs only say what went wrong in those.
    fn from(error: StoreError) -> Self {
        let first: &dyn std::error::Error = &*error;
        let causes = std::iter::successors(Some(first), |error| error.source());

        Self::storage(causes.map(ToString::to_string).collect::<Vec<_>>().join(": "))
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let (code, status) = self.code.parts();
        let body = serde_json::json!({ "error": { "code": code, "message": self.message } });
        let mut response = json(body.to_string());
        *response.status_mut() = StatusCode::from_u16(status).expect("valid status");
        let headers = response.headers_mut();

        match self.code {
            Code::Busy => drop(headers.insert(header::RETRY_AFTER, HeaderValue::from_static("5"))),
            Code::UnsupportedVersion => {
                drop(headers.insert("tus-version", HeaderValue::from_static("1.0.0")))
            }
            _ => {}
        }

        response
    }
}

pub(crate) fn json(body: String) -> Response {
    ([(header::CONTENT_TYPE, "application/json")], body).into_response()
}

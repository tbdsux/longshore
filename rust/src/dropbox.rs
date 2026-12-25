use crate::store::{PART_SIZE, Part, Store, StoreError};
use bytes::Bytes;
use reqwest::{Client, RequestBuilder, StatusCode, header};
use serde_json::{Value, json};
use std::{
    fmt,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

/// Stores files in one Dropbox account.
pub struct DropboxStore {
    client: Client,
    api: String,
    content: String,
    app_key: String,
    app_secret: String,
    refresh_token: String,
    /// The access token, and when to get another one.
    token: Mutex<Option<(String, Instant)>>,
}

#[derive(Debug)]
struct Refused {
    status: StatusCode,
    retry_after: Option<u64>,
    body: String,
}

impl Refused {
    /// The reason of a refused call, such as `path/not_found/`. It ends in a random number of dots.
    fn summary(&self) -> String {
        self.json()["error_summary"].as_str().unwrap_or_default().into()
    }

    /// Only a 409 always comes with JSON.
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_default()
    }
}

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Dropbox answered {}: {}", self.status, self.body)
    }
}

impl std::error::Error for Refused {}

fn unless(result: Result<String, StoreError>, reasons: &[&str]) -> Result<(), StoreError> {
    match result {
        Err(error) if !has_reason(&error, reasons) => Err(error),
        _ => Ok(()),
    }
}

fn has_reason(error: &StoreError, reasons: &[&str]) -> bool {
    error.downcast_ref::<Refused>().is_some_and(|refused| {
        let summary = refused.summary();

        reasons.iter().any(|reason| summary.starts_with(reason))
    })
}

fn is_temporary(error: &StoreError) -> bool {
    if let Some(refused) = error.downcast_ref::<Refused>() {
        return refused.status.is_server_error()
            || matches!(
                refused.status,
                StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS
            )
            || refused.summary().contains("too_many_write_operations");
    }

    error.downcast_ref::<reqwest::Error>().is_some_and(|error| !error.is_timeout())
}

/// Sends a request, up to three times if Dropbox is briefly unavailable. Every step can safely run twice.
async fn send(request: impl Fn() -> RequestBuilder) -> Result<String, StoreError> {
    for wait in [500, 1000] {
        match send_once(request()).await {
            Err(error) if is_temporary(&error) => {
                let seconds = error.downcast_ref::<Refused>().and_then(|e| e.retry_after);
                // The client tries again too, so a long wait isn't worth holding the lock for.
                let wait = seconds.map_or(wait, |seconds| seconds.min(10) * 1000);
                tokio::time::sleep(Duration::from_millis(wait)).await;
            }
            result => return result,
        }
    }

    send_once(request()).await
}

async fn send_once(request: RequestBuilder) -> Result<String, StoreError> {
    // A request that hangs would keep the upload locked.
    let response = request.timeout(Duration::from_secs(300)).send().await?;
    let status = response.status();
    let retry_after = response.headers().get(header::RETRY_AFTER);
    let retry_after = retry_after.and_then(|value| value.to_str().ok()?.parse().ok());
    let body = response.text().await?;

    if status.is_success() {
        return Ok(body);
    }

    Err(Refused { status, retry_after, body }.into())
}

impl DropboxStore {
    /// The refresh token belongs to the account that gets the files. It comes from an authorization with
    /// `token_access_type=offline`.
    pub fn new(
        app_key: impl Into<String>,
        app_secret: impl Into<String>,
        refresh_token: impl Into<String>,
    ) -> Self {
        Self {
            client: Client::new(),
            api: "https://api.dropboxapi.com".into(),
            content: "https://content.dropboxapi.com".into(),
            app_key: app_key.into(),
            app_secret: app_secret.into(),
            refresh_token: refresh_token.into(),
            token: Mutex::new(None),
        }
    }

    /// Replaces both `https://api.dropboxapi.com` and `https://content.dropboxapi.com`, for a proxy or tests.
    pub fn endpoint(mut self, url: impl Into<String>) -> Self {
        self.api = url.into();
        self.content = self.api.clone();

        self
    }

    /// Requests that come in while there is no token wait for the same one.
    async fn token(&self) -> Result<String, StoreError> {
        let mut token = self.token.lock().await;

        if let Some((token, renew_at)) = &*token
            && Instant::now() < *renew_at
        {
            return Ok(token.clone());
        }

        let form = [
            ("grant_type", "refresh_token"),
            ("refresh_token", &self.refresh_token),
            ("client_id", &self.app_key),
            ("client_secret", &self.app_secret),
        ];
        let url = format!("{}/oauth2/token", self.api);
        let reply = send(|| self.client.post(&url).form(&form)).await?;
        let reply: Value = serde_json::from_str(&reply)?;
        let access = reply["access_token"].as_str().ok_or("Dropbox returned no access token")?;
        let seconds = reply["expires_in"].as_u64().unwrap_or_default().saturating_sub(300);
        *token = Some((access.into(), Instant::now() + Duration::from_secs(seconds)));

        Ok(access.into())
    }

    /// Runs one of the calls for finished files.
    async fn call(&self, name: &str, key: &str) -> Result<String, StoreError> {
        let token = self.token().await?;
        let url = format!("{}/2/files/{name}", self.api);
        let body = json!({ "path": format!("/{key}") }).to_string();

        send(|| {
            let request = self.client.post(&url).bearer_auth(&token);

            request.header(header::CONTENT_TYPE, "application/json").body(body.clone())
        })
        .await
    }

    /// Runs one of the calls for upload sessions.
    async fn upload(&self, name: &str, arg: Value, body: Bytes) -> Result<String, StoreError> {
        let token = self.token().await?;
        let url = format!("{}/2/files/upload_session/{name}", self.content);
        // A header can only be ASCII, which keys and session IDs are.
        let arg = arg.to_string();

        send(|| {
            let request = self.client.post(&url).bearer_auth(&token);
            let request = request.header("Dropbox-API-Arg", &arg);
            let request = request.header(header::CONTENT_LENGTH, body.len());

            request.header(header::CONTENT_TYPE, "application/octet-stream").body(body.clone())
        })
        .await
    }
}

impl Store for DropboxStore {
    async fn create(&self, _key: &str, _content_type: &str) -> Result<String, StoreError> {
        let reply = self.upload("start", json!({}), Bytes::new()).await?;
        let reply: Value = serde_json::from_str(&reply)?;

        Ok(reply["session_id"].as_str().ok_or("Dropbox returned no session ID")?.into())
    }

    /// Returns where the part ends, because Dropbox needs the size of the file at the end. The ETag of the last part
    /// carries it there.
    async fn put_part(
        &self,
        _key: &str,
        multipart_id: &str,
        number: i32,
        body: Bytes,
    ) -> Result<String, StoreError> {
        let offset = u64::try_from(number - 1)? * PART_SIZE;
        let end = offset + body.len() as u64;
        let cursor = json!({ "session_id": multipart_id, "offset": offset });

        if let Err(error) = self.upload("append_v2", json!({ "cursor": cursor }), body).await {
            let refused = error.downcast_ref::<Refused>();

            // Otherwise Dropbox already has this part, but the answer or the saved offset was lost.
            if refused.and_then(|e| e.json()["error"]["correct_offset"].as_u64()) != Some(end) {
                return Err(error);
            }
        }

        Ok(end.to_string())
    }

    async fn complete(
        &self,
        key: &str,
        multipart_id: &str,
        parts: &[Part],
    ) -> Result<(), StoreError> {
        let size: u64 = parts.last().ok_or("the upload has no parts")?.etag.parse()?;
        let cursor = json!({ "session_id": multipart_id, "offset": size });
        let arg = json!({ "cursor": cursor, "commit": { "path": format!("/{key}") } });
        let reply = self.upload("finish", arg, Bytes::new()).await;

        unless(reply, &["lookup_failed/not_found", "lookup_failed/closed", "path/conflict"])
    }

    async fn size(&self, key: &str) -> Result<Option<u64>, StoreError> {
        match self.call("get_metadata", key).await {
            Ok(reply) => {
                let reply: Value = serde_json::from_str(&reply)?;

                Ok(Some(reply["size"].as_u64().ok_or("Dropbox returned no size")?))
            }
            Err(error) if has_reason(&error, &["path/not_found"]) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Does nothing. Dropbox can't drop a session, which expires after a week.
    async fn abort(&self, _key: &str, _multipart_id: &str) -> Result<(), StoreError> {
        Ok(())
    }

    async fn delete(&self, key: &str) -> Result<(), StoreError> {
        unless(self.call("delete_v2", key).await, &["path_lookup/not_found"])
    }
}

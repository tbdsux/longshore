use crate::{
    detect::type_allowed,
    error::{Code, Error, json},
    route::{AnyRoute, Reason, Route},
    state::{Row, State},
    store::{self, AnyStore, Part, Store, StoreError},
};
use axum::{
    body::{Body, HttpBody},
    extract::{OriginalUri, Request},
    http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
};
use base64::{Engine, prelude::BASE64_STANDARD};
use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt;
use serde_json::{Value, json as value};
use std::{
    collections::{BTreeMap, HashMap},
    convert::Infallible,
    fmt, io,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{Notify, Semaphore, SemaphorePermit},
    time::Instant,
};
use tower::Service;
use uuid::Uuid;

const PART_SIZE: i64 = store::PART_SIZE as i64;
const MAX_PARTS: u64 = 10_000;
const MAX_METADATA: usize = 8 * 1024;
const RENEW: Duration = Duration::from_secs(2);
// Every SLOW_BYTES of a chunk must arrive within SLOW.
const SLOW: Duration = Duration::from_secs(60);
const SLOW_BYTES: usize = 512 * 1024;
// How long a chunk that must stop waits for the store. Shorter than a lock's lifetime.
const LATE: Duration = Duration::from_secs(10);
// Cleanup gives up on failing hooks and input after this long.
const GIVE_UP: Duration = Duration::from_secs(7 * 86_400);
const DRAIN: Duration = Duration::from_secs(60);
const DRAIN_BYTES: usize = 64 * crate::MB as usize;
const CHUNK_TYPE: &str = "application/offset+octet-stream";

struct Entry {
    name: &'static str,
    types: Vec<String>,
    max_size: u64,
    route: Box<dyn AnyRoute>,
}

/// Why [`Builder::build`] refused the configuration.
#[derive(Debug)]
pub struct BuildError(String);

impl fmt::Display for BuildError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "longshore: {}", self.0)
    }
}

impl std::error::Error for BuildError {}

pub struct Builder {
    store: Option<Box<dyn AnyStore>>,
    state: Option<Box<dyn State>>,
    max_concurrent: usize,
    routes: Vec<Entry>,
}

impl Builder {
    pub fn store(mut self, store: impl Store) -> Self {
        self.store = Some(Box::new(store));

        self
    }

    /// Where upload progress and locks go: a [`PostgresState`](crate::PostgresState), or with the Cargo feature of that
    /// name a `MysqlState`, `SqliteState`, `MongodbState` or `RedisState`.
    pub fn state(mut self, state: impl State) -> Self {
        self.state = Some(Box::new(state));

        self
    }

    /// Requests carrying file bytes that one process serves at once. Each holds up to 8 MB. Default 20.
    pub fn max_concurrent(mut self, limit: usize) -> Self {
        self.max_concurrent = limit;

        self
    }

    pub fn route<R: Route>(mut self, route: R) -> Self {
        self.routes.push(Entry {
            name: R::NAME,
            types: R::TYPES.iter().map(|t| normalize_type(t)).collect(),
            max_size: R::MAX_SIZE,
            route: Box::new(route),
        });

        self
    }

    pub fn build(self) -> Result<Longshore, BuildError> {
        let mut routes = BTreeMap::new();

        for entry in self.routes {
            let name = entry.name;
            let invalid = |problem: &str| Err(BuildError(format!("route \"{name}\" {problem}")));
            let allowed = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';

            if name.is_empty() || !name.chars().all(allowed) {
                return invalid("may only use letters, digits, - and _ in its name");
            }

            if entry.max_size == 0 || entry.max_size > PART_SIZE as u64 * MAX_PARTS {
                return invalid(
                    "needs a MAX_SIZE from 1 byte to 80 GB, which is 10,000 parts of 8 MB",
                );
            }

            if entry.types.is_empty() {
                return invalid("needs at least one entry in TYPES");
            }

            if routes.insert(name, entry).is_some() {
                return invalid("is defined twice");
            }
        }

        if self.max_concurrent == 0 {
            return Err(BuildError("max_concurrent must be at least 1".into()));
        }

        Ok(Longshore {
            inner: Arc::new(Inner {
                store: self.store.ok_or_else(|| BuildError("no store".into()))?,
                state: self.state.ok_or_else(|| BuildError("no state".into()))?,
                slots: Semaphore::new(self.max_concurrent),
                routes,
            }),
        })
    }
}

/// How many uploads a cleanup run ended.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Cleanup {
    pub finished: u64,
    pub expired: u64,
}

/// The upload server. Clones are cheap and share everything.
#[derive(Clone)]
pub struct Longshore {
    inner: Arc<Inner>,
}

struct Inner {
    store: Box<dyn AnyStore>,
    state: Box<dyn State>,
    slots: Semaphore,
    routes: BTreeMap<&'static str, Entry>,
}

impl Longshore {
    pub fn builder() -> Builder {
        Builder { store: None, state: None, max_concurrent: 20, routes: Vec::new() }
    }

    /// A Tower service for `Router::nest_service("/api/upload", …)`.
    pub fn into_service(
        self,
    ) -> impl Service<
        Request,
        Response = Response,
        Error = Infallible,
        Future = impl Future<Output = Result<Response, Infallible>> + Send + 'static,
    > + Clone
    + Send
    + Sync
    + 'static {
        tower::service_fn(move |request: Request| {
            let inner = self.inner.clone();
            async move {
                // Hyper drops this future when the client disconnects, but hooks must run to their end.
                let task = tokio::spawn(async move {
                    let (parts, mut body) = request.into_parts();
                    let result = inner.dispatch(parts, &mut body).await;

                    if !body.is_end_stream() {
                        // Closing the connection on a client that is still sending would hide the response.
                        let drain = async move {
                            let mut left = DRAIN_BYTES;

                            while left > 0
                                && let Some(Ok(frame)) = body.frame().await
                            {
                                left = left.saturating_sub(frame.data_ref().map_or(0, Bytes::len));
                            }
                        };
                        tokio::spawn(tokio::time::timeout(DRAIN, drain));
                    }

                    result
                });
                let mut response = match task.await {
                    Ok(result) => result.unwrap_or_else(Error::into_response),
                    Err(panic) => {
                        tracing::error!("longshore: a request panicked: {panic}");
                        let message = "The server could not process this upload";

                        Error::new(Code::CallbackFailed, message).into_response()
                    }
                };
                let headers = response.headers_mut();
                headers.insert("tus-resumable", HeaderValue::from_static("1.0.0"));

                Ok(response)
            }
        })
    }

    /// Finishes uploads whose bytes all arrived and expires the rest. Run it on a schedule.
    pub async fn cleanup(&self, older_than: Duration) -> Result<Cleanup, StoreError> {
        let inner = &self.inner;
        let mut counts = Cleanup::default();
        let mut after = Uuid::nil().to_string();

        loop {
            let token = Uuid::new_v4().to_string();
            let Some(row) = inner.state.lock_stale(&token, &after, older_than).await? else {
                return Ok(counts);
            };

            let work = inner.end(&row, &token, older_than);

            match inner.hold(&row.id, &token, None, work).await {
                Ok(true) => counts.finished += 1,
                Ok(false) => counts.expired += 1,
                // finish_upload ends an upload without a usable object, and then says so with this error.
                Err(error) if error.code == Code::Expired => counts.expired += 1,
                Err(error) => {
                    tracing::error!(
                        "longshore: cleanup could not end upload {}: {error:?}",
                        row.id
                    );
                }
            }

            after = row.id;
        }
    }

    /// Writes the schema file for `npx longshore generate`.
    pub fn write_schema(&self, mut writer: impl io::Write) -> io::Result<()> {
        let routes: BTreeMap<_, _> =
            self.inner.routes.iter().map(|(name, entry)| (name, entry.route.schema())).collect();
        serde_json::to_writer_pretty(&mut writer, &value!({ "longshore": 1, "routes": routes }))?;

        writeln!(writer)
    }
}

fn normalize_type(value: &str) -> String {
    value.split(';').next().unwrap_or_default().trim().to_ascii_lowercase()
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn invalid(message: impl Into<String>) -> Error {
    Error::new(Code::InvalidInput, message)
}

fn not_found() -> Error {
    Error::new(Code::NotFound, "No such upload")
}

fn expired() -> Error {
    Error::new(Code::Expired, "This upload has ended")
}

fn type_not_allowed() -> Error {
    Error::new(Code::TypeNotAllowed, "This file type is not allowed")
}

fn unknown_route() -> Error {
    Error::new(Code::UnknownRoute, "No upload route with that name")
}

fn dropped() -> Error {
    Error::new(Code::StorageFailed, "The connection dropped or was too slow")
}

fn past_the_end() -> Error {
    Error::new(Code::TooLarge, "The chunk runs past Upload-Length")
}

fn chunk_too_small() -> Error {
    Error::new(Code::ChunkTooSmall, "Chunks must be a multiple of 8 MB")
}

fn wrong_offset() -> Error {
    Error::new(Code::OffsetMismatch, "The chunk starts at the wrong byte")
}

fn parse_metadata(header: &str) -> Result<HashMap<&str, String>, Error> {
    if header.len() > MAX_METADATA {
        return Err(invalid("Upload-Metadata is over 8 KB"));
    }

    let mut values = HashMap::new();

    for pair in header.split(',') {
        let (key, encoded) = pair.trim().split_once(' ').unwrap_or((pair.trim(), ""));

        if key.is_empty() {
            continue;
        }

        let text = BASE64_STANDARD.decode(encoded).ok().and_then(|b| String::from_utf8(b).ok());
        let text = text
            .filter(|text| !text.contains('\0'))
            .ok_or_else(|| invalid(format!("Upload-Metadata has an invalid value for {key}")))?;
        values.insert(key, text);
    }

    Ok(values)
}

fn parse_integer(headers: &HeaderMap, name: &str) -> Result<i64, Error> {
    header(headers, name)
        .filter(|text| text.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|text| text.parse().ok())
        .filter(|number| *number < 1 << 53)
        .ok_or_else(|| invalid(format!("{name} is missing or invalid")))
}

fn is_empty(headers: &HeaderMap) -> bool {
    header(headers, "content-length") == Some("0")
}

/// Checks a chunk's declared length before reading any of it.
fn check_length(headers: &HeaderMap, offset: i64, size: i64) -> Result<(), Error> {
    if !headers.contains_key(header::CONTENT_LENGTH) {
        return Ok(());
    }

    let length = parse_integer(headers, "Content-Length")?;

    if length > size - offset {
        return Err(past_the_end());
    }

    if length > 0 && length < size - offset && length < PART_SIZE {
        return Err(chunk_too_small());
    }

    Ok(())
}

fn check_version(headers: &HeaderMap, name: &str, version: &str) -> Result<(), Error> {
    if header(headers, name) == Some(version) {
        return Ok(());
    }

    Err(Error::new(Code::UnsupportedVersion, format!("{name} must be {version}")))
}

fn finished(id: &str, data: &str) -> Response {
    json(format!(r#"{{"uploadId":"{id}","data":{data}}}"#))
}

impl Inner {
    async fn dispatch(&self, parts: Parts, body: &mut Body) -> Result<Response, Error> {
        let method = header(&parts.headers, "x-http-method-override")
            .unwrap_or(parts.method.as_str())
            .to_owned();
        let path = parts.uri.path().to_owned();
        let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        let tus = || check_version(&parts.headers, "Tus-Resumable", "1.0.0");

        match (method.as_str(), segments.as_slice()) {
            ("OPTIONS", [] | [_] | [_, _]) => Ok(self.options()),
            ("GET", []) => Ok(self.limits()),
            ("POST", []) => {
                tus()?;

                self.create(parts, body).await
            }
            ("PATCH", [id]) => {
                tus()?;

                self.patch(&parts, id, body).await
            }
            ("HEAD", [id]) => {
                tus()?;

                self.head(&parts, id).await
            }
            ("DELETE", [id]) => {
                tus()?;

                self.cancel(&parts, id).await
            }
            ("POST", [id, "finish"]) => {
                check_version(&parts.headers, "X-Longshore", "1")?;

                self.finish(&parts, id).await
            }
            _ => Err(not_found()),
        }
    }

    fn options(&self) -> Response {
        let largest = self.routes.values().map(|entry| entry.max_size).max().unwrap_or(0);
        let headers = [
            ("tus-version", "1.0.0".to_owned()),
            ("tus-extension", "creation,creation-with-upload,termination".to_owned()),
            ("tus-max-size", largest.to_string()),
        ];

        (StatusCode::NO_CONTENT, headers).into_response()
    }

    fn limits(&self) -> Response {
        let routes: BTreeMap<_, Value> = self
            .routes
            .iter()
            .map(|(name, e)| (name, value!({ "maxSize": e.max_size, "types": e.types })))
            .collect();

        json(value!({ "routes": routes }).to_string())
    }

    fn entry(&self, name: &str) -> Result<&Entry, Error> {
        self.routes.get(name).ok_or_else(unknown_route)
    }

    fn slot(&self) -> Result<SemaphorePermit<'_>, Error> {
        let busy = |_| Error::new(Code::Busy, "Too many uploads right now");

        self.slots.try_acquire().map_err(busy)
    }

    /// Steps shared by every request for an existing upload.
    async fn load(&self, parts: &Parts, id: &str) -> Result<(Row, &Entry), Error> {
        // Uuid also parses forms that the other servers don't treat as an ID.
        if id.len() != 36 || Uuid::try_parse(id).is_err() {
            return Err(not_found());
        }

        // Only Postgres ignores the case of an ID.
        let row = self.state.get(&id.to_ascii_lowercase()).await?.ok_or_else(not_found)?;
        let entry = self.entry(&row.route)?;

        if entry.route.authorize(parts, &row.input).await? != row.owner {
            return Err(Error::new(Code::Forbidden, "You can't use this upload"));
        }

        match (row.status.as_str(), row.failure_reason.as_deref()) {
            ("failed", Some("type_not_allowed")) => Err(type_not_allowed()),
            ("failed", _) => Err(expired()),
            _ => Ok((row, entry)),
        }
    }

    async fn lock(&self, id: &str) -> Result<(Row, String), Error> {
        let token = Uuid::new_v4().to_string();

        match self.state.lock(id, &token).await? {
            Some(row) => Ok((row, token)),
            None => {
                self.state.request_release(id).await?;

                Err(Error::locked())
            }
        }
    }

    /// Renews a lock while `work` runs, then releases it. `lost` hears when chunk work should stop.
    async fn hold<T>(
        &self,
        id: &str,
        token: &str,
        lost: Option<&Notify>,
        work: impl Future<Output = Result<T, Error>>,
    ) -> Result<T, Error> {
        let heartbeat = async {
            loop {
                tokio::time::sleep(RENEW).await;

                match (self.state.renew_lock(id, token).await, lost) {
                    (Ok(None | Some(true)), Some(lost)) => lost.notify_one(),
                    // Not fatal: every write checks the token again.
                    (Err(error), _) => {
                        tracing::warn!("longshore: could not renew a lock: {error}");
                    }
                    _ => {}
                }
            }
        };
        let result = tokio::select! {
            result = work => result,
            () = heartbeat => unreachable!("the heartbeat never ends"),
        };

        if let Err(error) = self.state.unlock(id, token).await {
            tracing::warn!("longshore: could not release a lock: {error}");
        }

        result
    }

    /// Stores a request body part by part. Returns the new offset.
    async fn receive(
        &self,
        entry: &Entry,
        row: &Row,
        token: &str,
        body: &mut Body,
        lost: &Notify,
    ) -> Result<i64, Error> {
        let mut offset = row.stored_bytes;
        let mut target = PART_SIZE.min(row.size - offset) as usize;
        let mut buffer = BytesMut::with_capacity(target);
        let mut awaited = SLOW_BYTES;
        let mut deadline = Instant::now() + SLOW;

        loop {
            let frame = tokio::select! {
                frame = tokio::time::timeout_at(deadline, body.frame()) => frame,
                () = lost.notified() => return Err(Error::locked()),
            };
            let Some(frame) = frame.map_err(|_| dropped())? else { break };
            let Ok(mut rest) = frame.map_err(|_| dropped())?.into_data() else { continue };
            awaited = awaited.saturating_sub(rest.len());

            while !rest.is_empty() {
                if offset + buffer.len() as i64 == row.size {
                    return Err(past_the_end());
                }

                buffer.extend_from_slice(&rest.split_to(rest.len().min(target - buffer.len())));

                if buffer.len() < target || offset + target as i64 == row.size {
                    continue;
                }

                let part = buffer.split().freeze();
                offset = self.store_part(entry, row, token, offset, part, lost).await?;
                target = PART_SIZE.min(row.size - offset) as usize;
                buffer.reserve(target);
                // Only the client's time counts, so it starts again.
                awaited = 0;
            }

            if awaited == 0 {
                awaited = SLOW_BYTES;
                deadline = Instant::now() + SLOW;
            }
        }

        // The last part waits until here, so that a body which runs past the end doesn't complete the file.
        if !buffer.is_empty() && offset + buffer.len() as i64 == row.size {
            return self.store_part(entry, row, token, offset, buffer.freeze(), lost).await;
        }

        if !buffer.is_empty() && offset == row.stored_bytes {
            return Err(chunk_too_small());
        }

        Ok(offset)
    }

    /// Returns the offset after the part.
    async fn store_part(
        &self,
        entry: &Entry,
        row: &Row,
        token: &str,
        offset: i64,
        part: Bytes,
        lost: &Notify,
    ) -> Result<i64, Error> {
        if offset == 0 && !type_allowed(&part, &row.content_type, &entry.types) {
            return Err(type_not_allowed());
        }

        let number = (offset / PART_SIZE + 1) as i32;
        let end = offset + part.len() as i64;
        let mut storing =
            std::pin::pin!(self.store.put_part(&row.key, &row.multipart_id, number, part));
        let etag = tokio::select! {
            etag = &mut storing => etag?,
            () = lost.notified() => {
                // A part that reached the store after the lock was released could replace what the next request sent.
                let etag = tokio::time::timeout(LATE, storing).await;
                // The next read has to stop too.
                lost.notify_one();

                etag.map_err(|_| Error::locked())??
            }
        };

        if !self.state.save_part(&row.id, token, end, Part { number, etag }).await? {
            return Err(Error::locked());
        }

        Ok(end)
    }

    async fn store_chunk(
        &self,
        entry: &Entry,
        id: &str,
        offset: i64,
        body: &mut Body,
    ) -> Result<i64, Error> {
        let (row, token) = self.lock(id).await?;
        let lost = Notify::new();
        let work = async {
            if row.stored_bytes != offset {
                return Err(wrong_offset());
            }

            let result = self.receive(entry, &row, &token, body, &lost).await;

            if result.as_ref().is_err_and(|error| error.code == Code::TypeNotAllowed) {
                self.fail_upload(entry, &row, &token, Reason::TypeNotAllowed).await?;
            }

            result
        };

        self.hold(&row.id, &token, Some(&lost), work).await
    }

    async fn fail_upload(
        &self,
        entry: &Entry,
        row: &Row,
        token: &str,
        reason: Reason,
    ) -> Result<(), Error> {
        entry.route.on_failed(row, reason).await?;

        if !self.state.mark_failed(&row.id, token, reason.as_str()).await? {
            return Err(Error::locked());
        }

        // Errors are logged where they happen. The bucket's lifecycle rule is the safety net.
        let _ = self.store.abort(&row.key, &row.multipart_id).await;

        if reason == Reason::Cancelled && row.stored_bytes == row.size {
            let _ = self.store.delete(&row.key).await;
        }

        Ok(())
    }

    /// Finishes or expires an upload for cleanup. Returns whether it finished.
    async fn end(&self, row: &Row, token: &str, older_than: Duration) -> Result<bool, Error> {
        let Some(entry) = self.routes.get(row.route.as_str()) else {
            // Cleanup takes complete uploads after a minute. That is too early here, because a server that is about to be
            // updated doesn't know the newest routes.
            if !self.expire_without_hook(row, token, older_than).await? {
                return Err(unknown_route());
            }

            return Ok(false);
        };

        let complete = row.stored_bytes == row.size;
        let result = if complete {
            self.finish_upload(entry, row, token, true).await.map(drop)
        } else {
            self.fail_upload(entry, row, token, Reason::Expired).await
        };
        let Err(error) = result else {
            return Ok(complete);
        };

        // Only the hooks and the input can't recover by themselves. A store or database that fails can come back.
        let stuck = matches!(error.code, Code::CallbackFailed | Code::InvalidInput);

        if !stuck || !self.expire_without_hook(row, token, older_than.max(GIVE_UP)).await? {
            return Err(error);
        }

        tracing::error!("longshore: cleanup gave up on upload {}: {error:?}", row.id);
        // The upload has ended, and a hook that fails logs its error.
        let _ = entry.route.on_failed(row, Reason::Expired).await;

        Ok(false)
    }

    /// Ends an upload that didn't change for that long, without calling a hook. A file that arrived stays in the store.
    async fn expire_without_hook(
        &self,
        row: &Row,
        token: &str,
        older_than: Duration,
    ) -> Result<bool, Error> {
        let complete = row.stored_bytes == row.size;

        if complete {
            self.store.complete(&row.key, &row.multipart_id, &row.parts).await?;
        }

        if !self.state.mark_expired(&row.id, token, older_than).await? {
            return Ok(false);
        }

        if !complete {
            let _ = self.store.abort(&row.key, &row.multipart_id).await;
        }

        Ok(true)
    }

    /// Returns the result as JSON text.
    async fn finish_upload(
        &self,
        entry: &Entry,
        row: &Row,
        token: &str,
        cleaning: bool,
    ) -> Result<String, Error> {
        self.store.complete(&row.key, &row.multipart_id, &row.parts).await?;
        let size = self.store.size(&row.key).await?;

        if size != Some(row.size as u64) {
            if let Some(size) = size {
                let (key, expected) = (&row.key, row.size);
                let problem = format!("object {key} has {size} bytes instead of {expected}");

                // A shared disk can show an old size for a moment, so clients try again. By the time of cleanup it is final.
                if !cleaning {
                    return Err(Error::storage(problem));
                }

                tracing::error!("longshore: upload {} is damaged: {problem}", row.id);
            }

            self.fail_upload(entry, row, token, Reason::Expired).await?;

            return Err(expired());
        }

        let result = entry.route.on_stored(row).await?;

        if !self.state.mark_stored(&row.id, token, &result).await? {
            return Err(Error::locked());
        }

        Ok(result)
    }

    async fn create(&self, parts: Parts, body: &mut Body) -> Result<Response, Error> {
        let headers = &parts.headers;
        let mut metadata = match headers.get("upload-metadata").map(HeaderValue::to_str) {
            Some(Err(_)) => return Err(invalid("Upload-Metadata is invalid")),
            Some(Ok(text)) => parse_metadata(text)?,
            None => HashMap::new(),
        };
        let entry = self.entry(metadata.get("route").map_or("", String::as_str))?;
        let size = parse_integer(headers, "Upload-Length")?;

        if size == 0 {
            return Err(invalid("The file is empty"));
        }

        if size as u64 > entry.max_size {
            return Err(Error::new(Code::TooLarge, "The file is too large"));
        }

        let content_type = normalize_type(metadata.get("filetype").map_or("", String::as_str));

        if !entry.types.contains(&content_type) {
            return Err(type_not_allowed());
        }

        let input = metadata.remove("input").unwrap_or_else(|| "{}".into());
        serde_json::from_str::<Value>(&input)
            .map_err(|_| invalid("The input is not valid JSON"))?;
        let owner = entry.route.authorize(&parts, &input).await?;
        let has_chunk = header(headers, "content-type") == Some(CHUNK_TYPE) && !is_empty(headers);
        let _slot = if has_chunk {
            check_length(headers, 0, size)?;

            Some(self.slot()?)
        } else {
            None
        };

        let id = Uuid::new_v4().to_string();
        let key = format!("uploads/{}/{id}", entry.name);
        let row = Row {
            multipart_id: self.store.create(&key, &content_type).await?,
            id,
            route: entry.name.into(),
            key,
            owner,
            input,
            file_name: metadata.remove("filename"),
            content_type,
            size,
            ..Row::default()
        };

        if let Err(error) = self.state.insert(&row).await {
            let _ = self.store.abort(&row.key, &row.multipart_id).await;
            // SQLSTATE class 22 means the database can't store a value, and a retry won't change that.
            let refused = error.downcast_ref::<sqlx::Error>().and_then(|e| e.as_database_error());
            let code = refused.and_then(|error| error.code());

            if code.is_some_and(|code| code.starts_with("22")) {
                return Err(invalid("The input can't be stored"));
            }

            return Err(error.into());
        }

        if let Err(error) = entry.route.on_start(&row).await {
            let _ = self.store.abort(&row.key, &row.multipart_id).await;
            self.state.delete(&row.id).await?;

            return Err(error);
        }

        let mut offset = 0;

        if has_chunk {
            offset = match self.store_chunk(entry, &row.id, 0, body).await {
                Ok(offset) => offset,
                Err(error) if error.code == Code::TypeNotAllowed => return Err(error),
                // The upload exists, so the client continues from what was saved.
                Err(_) => self.state.get(&row.id).await?.map_or(0, |row| row.stored_bytes),
            };
        }

        // Nesting strips the prefix from the URI, and the client needs the whole path.
        let uri = parts.extensions.get::<OriginalUri>().map_or(&parts.uri, |original| &original.0);
        let location = format!("{}/{}", uri.path().trim_end_matches('/'), row.id);
        let headers = [("location", location), ("upload-offset", offset.to_string())];

        Ok((StatusCode::CREATED, headers).into_response())
    }

    async fn patch(&self, parts: &Parts, id: &str, body: &mut Body) -> Result<Response, Error> {
        let (row, entry) = self.load(parts, id).await?;

        if header(&parts.headers, "content-type") != Some(CHUNK_TYPE) {
            let message = format!("Content-Type must be {CHUNK_TYPE}");

            return Err(Error::new(Code::TypeNotAllowed, message));
        }

        let mut offset = parse_integer(&parts.headers, "Upload-Offset")?;

        if offset != row.stored_bytes {
            return Err(wrong_offset());
        }

        check_length(&parts.headers, offset, row.size)?;

        if offset < row.size && !is_empty(&parts.headers) {
            let _slot = self.slot()?;
            offset = self.store_chunk(entry, &row.id, offset, body).await?;
        }

        Ok((StatusCode::NO_CONTENT, [("upload-offset", offset.to_string())]).into_response())
    }

    async fn head(&self, parts: &Parts, id: &str) -> Result<Response, Error> {
        let (row, _) = self.load(parts, id).await?;
        let encode = |key: &str, text: &str| format!("{key} {}", BASE64_STANDARD.encode(text));
        let mut metadata = vec![
            encode("route", &row.route),
            encode("filetype", &row.content_type),
            encode("input", &row.input),
        ];
        metadata.extend(row.file_name.map(|name| encode("filename", &name)));
        let headers = [
            ("upload-offset", row.stored_bytes.to_string()),
            ("upload-length", row.size.to_string()),
            ("upload-metadata", metadata.join(",")),
            ("cache-control", "no-store".into()),
        ];

        Ok(headers.into_response())
    }

    async fn cancel(&self, parts: &Parts, id: &str) -> Result<Response, Error> {
        let (row, entry) = self.load(parts, id).await?;

        if row.status == "stored" {
            return Err(Error::new(Code::Forbidden, "This upload is already finished"));
        }

        let (row, token) = self.lock(&row.id).await?;
        let work = self.fail_upload(entry, &row, &token, Reason::Cancelled);
        self.hold(&row.id, &token, None, work).await?;

        Ok(StatusCode::NO_CONTENT.into_response())
    }

    async fn finish(&self, parts: &Parts, id: &str) -> Result<Response, Error> {
        let (row, entry) = self.load(parts, id).await?;

        if row.status == "stored" {
            return Ok(finished(&row.id, row.result.as_deref().unwrap_or("null")));
        }

        if row.stored_bytes < row.size {
            return Err(Error::new(Code::Incomplete, "Some bytes have not arrived yet"));
        }

        let (row, token) = self.lock(&row.id).await?;
        let work = self.finish_upload(entry, &row, &token, false);

        Ok(finished(&row.id, &self.hold(&row.id, &token, None, work).await?))
    }
}

#[cfg(test)]
mod tests {
    use crate::*;
    use axum::http::request::Parts;
    use schemars::JsonSchema;
    use serde::{Deserialize, Serialize};

    #[derive(Deserialize, JsonSchema)]
    #[serde(rename_all = "camelCase")]
    #[allow(dead_code)]
    struct Input {
        project_id: String,
        note: Option<String>,
    }

    #[derive(Serialize, JsonSchema)]
    #[serde(rename_all = "camelCase")]
    struct Output {
        file_id: String,
    }

    struct Test<const NAME: char, const TYPES: usize, const SIZE: u64>;

    impl<const NAME: char, const TYPES: usize, const SIZE: u64> Route for Test<NAME, TYPES, SIZE> {
        type Input = Input;
        type Output = Output;
        const NAME: &'static str = if NAME == '/' { "a/b" } else { "video" };
        const TYPES: &'static [&'static str] = if TYPES == 0 { &[] } else { &["Video/MP4"] };
        const MAX_SIZE: u64 = SIZE;

        async fn authorize(&self, _: &Parts, _: &Input) -> Result<String, Reject> {
            Ok(PUBLIC.into())
        }

        async fn on_stored(&self, upload: &Upload<Input>) -> Result<Output, HookError> {
            Ok(Output { file_id: upload.id.clone() })
        }
    }

    type Valid = Test<'v', 1, MB>;

    fn builder() -> Builder {
        let pool = sqlx::PgPool::connect_lazy("postgres://localhost/none").unwrap();

        Longshore::builder().store(DiskStore::new("uploads")).state(PostgresState::new(pool))
    }

    #[tokio::test]
    async fn refuses_bad_routes() {
        let problem = |builder: Builder| builder.build().err().unwrap().to_string();
        assert!(problem(builder().route(Test::<'/', 1, MB>)).contains("in its name"));
        assert!(problem(builder().route(Test::<'v', 0, MB>)).contains("TYPES"));
        assert!(problem(builder().route(Test::<'v', 1, 0>)).contains("MAX_SIZE"));
        assert!(problem(builder().route(Test::<'v', 1, { 81 * GB }>)).contains("80 GB"));
        assert!(problem(builder().route(Test::<'v', 1, MB>).route(Valid {})).contains("twice"));
        assert!(problem(Longshore::builder().route(Valid {})).contains("no store"));
        assert!(problem(builder().max_concurrent(0)).contains("max_concurrent"));
        assert!(builder().route(Valid {}).build().is_ok());
    }

    #[tokio::test]
    async fn exports_schemas() {
        let mut file = Vec::new();
        builder().route(Valid {}).build().unwrap().write_schema(&mut file).unwrap();
        let file: serde_json::Value = serde_json::from_slice(&file).unwrap();
        let video = &file["routes"]["video"];
        assert_eq!(file["longshore"], 1);
        assert_eq!(video["input"]["properties"]["projectId"]["type"], "string");
        assert_eq!(video["input"]["required"], serde_json::json!(["projectId"]));
        assert_eq!(video["output"]["required"], serde_json::json!(["fileId"]));
    }
}

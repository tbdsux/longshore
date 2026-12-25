use crate::store::{Part, Store, StoreError};
use bytes::Bytes;
use google_cloud_auth::credentials::{CacheableResource, Credentials};
use reqwest::{Client, Method, Response, StatusCode, header};
use std::{fmt, fmt::Write, time::Duration};

/// Stores files in a Google Cloud Storage bucket.
#[derive(Clone, Debug)]
pub struct GcsStore {
    client: Client,
    credentials: Credentials,
    endpoint: String,
    bucket: String,
}

#[derive(Debug)]
struct Refused {
    status: StatusCode,
    body: String,
}

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Google Cloud Storage answered {}: {}", self.status, self.body)
    }
}

impl std::error::Error for Refused {}

fn unless(result: Result<Response, StoreError>, code: &str) -> Result<(), StoreError> {
    let code = format!("<Code>{code}</Code>");

    match result {
        Err(error) if !error.downcast_ref::<Refused>().is_some_and(|e| e.body.contains(&code)) => {
            Err(error)
        }
        _ => Ok(()),
    }
}

fn is_temporary(error: &StoreError) -> bool {
    if let Some(Refused { status, .. }) = error.downcast_ref() {
        return status.is_server_error()
            || matches!(*status, StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS);
    }

    error.downcast_ref::<reqwest::Error>().is_some_and(|error| !error.is_timeout())
}

impl GcsStore {
    /// `google_cloud_auth::credentials::Builder::default().build()` finds the credentials of the environment.
    pub fn new(credentials: Credentials, bucket: impl Into<String>) -> Self {
        Self {
            client: Client::new(),
            credentials,
            endpoint: "https://storage.googleapis.com".into(),
            bucket: bucket.into(),
        }
    }

    /// Uses another address than `https://storage.googleapis.com`, such as a regional endpoint.
    pub fn endpoint(mut self, url: impl Into<String>) -> Self {
        self.endpoint = url.into().trim_end_matches('/').into();

        self
    }

    /// Sends a request, up to three times if Google is briefly unavailable. Every step can safely run twice.
    async fn send(
        &self,
        method: Method,
        key: &str,
        query: &[(&str, &str)],
        content_type: &str,
        body: Bytes,
    ) -> Result<Response, StoreError> {
        for wait in [500, 1000] {
            let request = self.send_once(method.clone(), key, query, content_type, body.clone());

            match request.await {
                Err(error) if is_temporary(&error) => {
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                }
                result => return result,
            }
        }

        self.send_once(method, key, query, content_type, body).await
    }

    /// Sends one request to the XML API, the only one with multipart uploads.
    async fn send_once(
        &self,
        method: Method,
        key: &str,
        query: &[(&str, &str)],
        content_type: &str,
        body: Bytes,
    ) -> Result<Response, StoreError> {
        let CacheableResource::New { data: credentials, .. } =
            self.credentials.headers(Default::default()).await?
        else {
            return Err("the credentials returned no headers".into());
        };

        let request =
            self.client.request(method, format!("{}/{}/{key}", self.endpoint, self.bucket));
        let request = request
            .query(query)
            .headers(credentials)
            .header(header::CONTENT_TYPE, content_type)
            .header(header::CONTENT_LENGTH, body.len())
            // A request that hangs would keep the upload locked.
            .timeout(Duration::from_secs(300));
        let response = request.body(body).send().await?;
        let status = response.status();

        if status.is_success() {
            return Ok(response);
        }

        Err(Refused { status, body: response.text().await? }.into())
    }
}

const BYTES: &str = "application/octet-stream";

impl Store for GcsStore {
    async fn create(&self, key: &str, content_type: &str) -> Result<String, StoreError> {
        let query = [("uploads", "")];
        let reply = self.send(Method::POST, key, &query, content_type, Bytes::new()).await?;
        let reply = reply.text().await?;
        let id = reply.split_once("<UploadId>").and_then(|(_, rest)| rest.split_once('<'));

        Ok(id.ok_or("Google Cloud Storage returned no upload ID")?.0.into())
    }

    async fn put_part(
        &self,
        key: &str,
        multipart_id: &str,
        number: i32,
        body: Bytes,
    ) -> Result<String, StoreError> {
        let query = [("partNumber", &*number.to_string()), ("uploadId", multipart_id)];
        let reply = self.send(Method::PUT, key, &query, BYTES, body).await?;
        let etag = reply.headers().get(header::ETAG);

        Ok(etag.ok_or("Google Cloud Storage returned no ETag")?.to_str()?.into())
    }

    async fn complete(
        &self,
        key: &str,
        multipart_id: &str,
        parts: &[Part],
    ) -> Result<(), StoreError> {
        let mut body = String::from("<CompleteMultipartUpload>");

        for Part { number, etag } in parts {
            write!(body, "<Part><PartNumber>{number}</PartNumber><ETag>{etag}</ETag></Part>")?;
        }

        body.push_str("</CompleteMultipartUpload>");
        let query = [("uploadId", multipart_id)];
        let reply = self.send(Method::POST, key, &query, "application/xml", body.into()).await;

        unless(reply, "NoSuchUpload")
    }

    async fn size(&self, key: &str) -> Result<Option<u64>, StoreError> {
        match self.send(Method::HEAD, key, &[], BYTES, Bytes::new()).await {
            Ok(reply) => {
                let size = reply.headers().get("x-goog-stored-content-length");
                let size = size.ok_or("Google Cloud Storage returned no size")?;

                Ok(Some(size.to_str()?.parse()?))
            }
            Err(error) => match error.downcast_ref::<Refused>() {
                Some(refused) if refused.status == StatusCode::NOT_FOUND => Ok(None),
                _ => Err(error),
            },
        }
    }

    async fn abort(&self, key: &str, multipart_id: &str) -> Result<(), StoreError> {
        let query = [("uploadId", multipart_id)];
        let reply = self.send(Method::DELETE, key, &query, BYTES, Bytes::new()).await;

        unless(reply, "NoSuchUpload")
    }

    async fn delete(&self, key: &str) -> Result<(), StoreError> {
        let reply = self.send(Method::DELETE, key, &[], BYTES, Bytes::new()).await;

        unless(reply, "NoSuchKey")
    }
}

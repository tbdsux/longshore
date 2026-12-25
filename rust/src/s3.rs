use crate::store::{Part, Store, StoreError};
use aws_sdk_s3::{
    Client,
    config::{Config, RequestChecksumCalculation},
    error::{DisplayErrorContext, ProvideErrorMetadata, SdkError},
    primitives::ByteStream,
    types::{CompletedMultipartUpload, CompletedPart},
};
use bytes::Bytes;

/// Stores files in an S3 bucket.
#[derive(Clone, Debug)]
pub struct S3Store {
    client: Client,
    bucket: String,
}

fn failed<E: std::error::Error + 'static>(error: E) -> StoreError {
    DisplayErrorContext(error).to_string().into()
}

/// An upload that no longer exists is what the caller wanted, or is checked next.
fn unless_gone<T, E>(result: Result<T, SdkError<E>>) -> Result<(), StoreError>
where
    E: std::error::Error + ProvideErrorMetadata + 'static,
{
    match result {
        Err(error) if error.code() != Some("NoSuchUpload") => Err(failed(error)),
        _ => Ok(()),
    }
}

/// Checksum defaults differ between AWS SDKs, and S3 refuses to mix them within one upload.
fn no_checksums() -> aws_sdk_s3::config::Builder {
    Config::builder().request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
}

impl S3Store {
    pub fn new(client: Client, bucket: impl Into<String>) -> Self {
        Self { client, bucket: bucket.into() }
    }

    /// Returns false if S3 has other parts than these.
    async fn try_complete(
        &self,
        key: &str,
        multipart_id: &str,
        parts: Vec<CompletedPart>,
    ) -> Result<bool, StoreError> {
        let parts = CompletedMultipartUpload::builder().set_parts(Some(parts)).build();
        let request = self.client.complete_multipart_upload().bucket(&self.bucket).key(key);
        let request = request.upload_id(multipart_id).multipart_upload(parts).customize();
        let result = request.config_override(no_checksums()).send().await;

        if result.as_ref().is_err_and(|error| error.code() == Some("InvalidPart")) {
            return Ok(false);
        }

        unless_gone(result).map(|()| true)
    }

    async fn current_parts(
        &self,
        key: &str,
        multipart_id: &str,
    ) -> Result<Vec<CompletedPart>, StoreError> {
        let request = self.client.list_parts().bucket(&self.bucket).key(key);
        let mut found = request.upload_id(multipart_id).into_paginator().items().send();
        let mut parts = Vec::new();

        while let Some(part) = found.next().await {
            let part = part.map_err(failed)?;
            parts.push(completed(part.part_number, part.e_tag));
        }

        Ok(parts)
    }
}

fn completed(number: Option<i32>, etag: Option<String>) -> CompletedPart {
    CompletedPart::builder().set_part_number(number).set_e_tag(etag).build()
}

impl Store for S3Store {
    async fn create(&self, key: &str, content_type: &str) -> Result<String, StoreError> {
        let request = self.client.create_multipart_upload().bucket(&self.bucket).key(key);
        let request = request.content_type(content_type).customize();
        let output = request.config_override(no_checksums()).send().await.map_err(failed)?;

        output.upload_id.ok_or_else(|| "S3 returned no upload ID".into())
    }

    async fn put_part(
        &self,
        key: &str,
        multipart_id: &str,
        number: i32,
        body: Bytes,
    ) -> Result<String, StoreError> {
        let request = self.client.upload_part().bucket(&self.bucket).key(key);
        let request = request.upload_id(multipart_id).part_number(number);
        let request = request.body(ByteStream::from(body)).customize();
        let output = request.config_override(no_checksums()).send().await.map_err(failed)?;

        output.e_tag.ok_or_else(|| "S3 returned no ETag".into())
    }

    async fn complete(
        &self,
        key: &str,
        multipart_id: &str,
        parts: &[Part],
    ) -> Result<(), StoreError> {
        let saved = parts.iter().map(|p| completed(Some(p.number), Some(p.etag.clone()))).collect();

        if self.try_complete(key, multipart_id, saved).await? {
            return Ok(());
        }

        // A late copy replaced a part. With a KMS key, even the same bytes get another ETag.
        let current = self.current_parts(key, multipart_id).await?;

        if !self.try_complete(key, multipart_id, current).await? {
            return Err("S3 refused the parts that it listed".into());
        }

        Ok(())
    }

    async fn size(&self, key: &str) -> Result<Option<u64>, StoreError> {
        match self.client.head_object().bucket(&self.bucket).key(key).send().await {
            Ok(head) => Ok(Some(head.content_length.unwrap_or(0) as u64)),
            Err(error) if error.as_service_error().is_some_and(|e| e.is_not_found()) => Ok(None),
            Err(error) => Err(failed(error)),
        }
    }

    async fn abort(&self, key: &str, multipart_id: &str) -> Result<(), StoreError> {
        let request = self.client.abort_multipart_upload().bucket(&self.bucket).key(key);

        unless_gone(request.upload_id(multipart_id).send().await)
    }

    async fn delete(&self, key: &str) -> Result<(), StoreError> {
        let request = self.client.delete_object().bucket(&self.bucket).key(key);

        request.send().await.map(drop).map_err(failed)
    }
}

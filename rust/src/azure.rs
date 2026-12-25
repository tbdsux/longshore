use crate::store::{Part, Store, StoreError};
use azure_core::{error::ErrorKind, http::Etag};
use azure_storage_blob::{
    BlobClient, BlobContainerClient,
    models::{
        BlobClientGetPropertiesResultHeaders, BlockBlobClientCommitBlockListOptions,
        BlockLookupList,
    },
};
use bytes::Bytes;

/// Stores files in an Azure Blob Storage container.
pub struct AzureStore {
    container: BlobContainerClient,
}

fn unless<T>(result: azure_core::Result<T>, codes: &[&str]) -> Result<(), StoreError> {
    match result {
        Err(error) if !has_code(&error, codes) => Err(error.into()),
        _ => Ok(()),
    }
}

fn has_code(error: &azure_core::Error, codes: &[&str]) -> bool {
    matches!(error.kind(), ErrorKind::HttpResponse { error_code: Some(code), .. } if codes.contains(&code.as_str()))
}

impl AzureStore {
    pub fn new(container: BlobContainerClient) -> Self {
        Self { container }
    }

    fn blob(&self, key: &str) -> BlobClient {
        self.container.blob_client(key)
    }

    /// Keeps a finished blob as it is, so completing twice or aborting too late changes nothing.
    async fn commit(
        &self,
        key: &str,
        content_type: &str,
        blocks: Vec<Vec<u8>>,
    ) -> azure_core::Result<()> {
        let blocks = BlockLookupList { latest: Some(blocks), ..Default::default() };
        let options = BlockBlobClientCommitBlockListOptions {
            blob_content_type: Some(content_type.into()),
            if_none_match: Some(Etag::from("*")),
            ..Default::default()
        };
        let blob = self.blob(key).block_blob_client();

        blob.commit_block_list(blocks.try_into()?, Some(options)).await.map(drop)
    }
}

impl Store for AzureStore {
    /// Returns the content type. Azure has nothing to start, but needs the content type at the end.
    async fn create(&self, _: &str, content_type: &str) -> Result<String, StoreError> {
        Ok(content_type.into())
    }

    async fn put_part(
        &self,
        key: &str,
        _: &str,
        number: i32,
        body: Bytes,
    ) -> Result<String, StoreError> {
        let id = format!("{number:05}");
        let blob = self.blob(key).block_blob_client();
        blob.stage_block(id.as_bytes(), body.len() as u64, body.into(), None).await?;

        Ok(id)
    }

    async fn complete(
        &self,
        key: &str,
        multipart_id: &str,
        parts: &[Part],
    ) -> Result<(), StoreError> {
        let blocks = parts.iter().map(|part| part.etag.clone().into_bytes()).collect();
        let result = self.commit(key, multipart_id, blocks).await;

        unless(result, &["BlobAlreadyExists", "InvalidBlockList"])
    }

    async fn size(&self, key: &str) -> Result<Option<u64>, StoreError> {
        match self.blob(key).get_properties(None).await {
            Ok(properties) => Ok(properties.content_length()?),
            Err(error) if has_code(&error, &["BlobNotFound"]) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// Only a commit drops uncommitted blocks before their week is over. It leaves an empty file, which goes next.
    async fn abort(&self, key: &str, multipart_id: &str) -> Result<(), StoreError> {
        match self.commit(key, multipart_id, Vec::new()).await {
            Ok(()) => Store::delete(self, key).await,
            result => unless(result, &["BlobAlreadyExists"]),
        }
    }

    async fn delete(&self, key: &str) -> Result<(), StoreError> {
        unless(self.blob(key).delete(None).await, &["BlobNotFound"])
    }
}

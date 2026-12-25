use crate::{error::Error, route::Task};
use bytes::Bytes;
use serde::{Deserialize, Serialize};

/// Any error, so `?` works in a store. It is logged and never sent to the client.
pub type StoreError = Box<dyn std::error::Error + Send + Sync>;

/// Every part of a file has this many bytes, except the last.
pub const PART_SIZE: u64 = 8 * crate::MB;

/// One stored part of a file.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Part {
    pub number: i32,
    /// What [`Store::put_part`] returned.
    pub etag: String,
}

/// Where file bytes go. Write the methods as `async fn`.
pub trait Store: Send + Sync + 'static {
    /// Starts a multipart upload and returns its ID.
    fn create(
        &self,
        key: &str,
        content_type: &str,
    ) -> impl Future<Output = Result<String, StoreError>> + Send;

    /// Stores one part and returns its ETag. The same number again replaces the part.
    fn put_part(
        &self,
        key: &str,
        multipart_id: &str,
        number: i32,
        body: Bytes,
    ) -> impl Future<Output = Result<String, StoreError>> + Send;

    /// Makes the object visible. Must succeed if the multipart upload no longer exists.
    fn complete(
        &self,
        key: &str,
        multipart_id: &str,
        parts: &[Part],
    ) -> impl Future<Output = Result<(), StoreError>> + Send;

    /// Size of the finished object, or `None` if there is none.
    fn size(&self, key: &str) -> impl Future<Output = Result<Option<u64>, StoreError>> + Send;

    /// Drops an unfinished multipart upload. Must succeed if it no longer exists.
    fn abort(
        &self,
        key: &str,
        multipart_id: &str,
    ) -> impl Future<Output = Result<(), StoreError>> + Send;

    /// Deletes a finished object. Must succeed if there is none.
    fn delete(&self, key: &str) -> impl Future<Output = Result<(), StoreError>> + Send;
}

/// A [`Store`] whose type is erased. Its errors are already logged.
pub(crate) trait AnyStore: Send + Sync {
    fn create<'a>(&'a self, key: &'a str, content_type: &'a str) -> Task<'a, String>;
    fn put_part<'a>(
        &'a self,
        key: &'a str,
        multipart_id: &'a str,
        number: i32,
        body: Bytes,
    ) -> Task<'a, String>;
    fn complete<'a>(
        &'a self,
        key: &'a str,
        multipart_id: &'a str,
        parts: &'a [Part],
    ) -> Task<'a, ()>;
    fn size<'a>(&'a self, key: &'a str) -> Task<'a, Option<u64>>;
    fn abort<'a>(&'a self, key: &'a str, multipart_id: &'a str) -> Task<'a, ()>;
    fn delete<'a>(&'a self, key: &'a str) -> Task<'a, ()>;
}

impl<S: Store> AnyStore for S {
    fn create<'a>(&'a self, key: &'a str, content_type: &'a str) -> Task<'a, String> {
        Box::pin(async move { Store::create(self, key, content_type).await.map_err(Error::from) })
    }

    fn put_part<'a>(
        &'a self,
        key: &'a str,
        multipart_id: &'a str,
        number: i32,
        body: Bytes,
    ) -> Task<'a, String> {
        Box::pin(async move {
            Store::put_part(self, key, multipart_id, number, body).await.map_err(Error::from)
        })
    }

    fn complete<'a>(
        &'a self,
        key: &'a str,
        multipart_id: &'a str,
        parts: &'a [Part],
    ) -> Task<'a, ()> {
        Box::pin(async move {
            Store::complete(self, key, multipart_id, parts).await.map_err(Error::from)
        })
    }

    fn size<'a>(&'a self, key: &'a str) -> Task<'a, Option<u64>> {
        Box::pin(async move { Store::size(self, key).await.map_err(Error::from) })
    }

    fn abort<'a>(&'a self, key: &'a str, multipart_id: &'a str) -> Task<'a, ()> {
        Box::pin(async move { Store::abort(self, key, multipart_id).await.map_err(Error::from) })
    }

    fn delete<'a>(&'a self, key: &'a str) -> Task<'a, ()> {
        Box::pin(async move { Store::delete(self, key).await.map_err(Error::from) })
    }
}

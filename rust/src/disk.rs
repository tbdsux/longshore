use crate::store::{PART_SIZE, Part, Store, StoreError};
use bytes::Bytes;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Seek, SeekFrom, Write},
    path::PathBuf,
};

/// Stores files in a directory. With more than one server, it must be on a volume that all of them share.
#[derive(Clone, Debug)]
pub struct DiskStore {
    directory: PathBuf,
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, StoreError> {
    Ok(tokio::task::spawn_blocking(work).await??)
}

/// Returns `None` if the file is missing.
fn existing<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        result => result.map(Some),
    }
}

impl DiskStore {
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self { directory: directory.into() }
    }
}

impl Store for DiskStore {
    async fn create(&self, key: &str, _: &str) -> Result<String, StoreError> {
        let name = format!("{key}.part");
        let path = self.directory.join(&name);
        blocking(move || {
            fs::create_dir_all(path.parent().unwrap_or(&path))?;

            File::create_new(path)
        })
        .await?;

        Ok(name)
    }

    async fn put_part(
        &self,
        _: &str,
        multipart_id: &str,
        number: i32,
        body: Bytes,
    ) -> Result<String, StoreError> {
        let path = self.directory.join(multipart_id);
        blocking(move || {
            let mut file = OpenOptions::new().write(true).open(path)?;
            file.seek(SeekFrom::Start((number as u64 - 1) * PART_SIZE))?;
            file.write_all(&body)?;

            file.sync_all()
        })
        .await?;

        Ok(String::new())
    }

    async fn complete(&self, key: &str, multipart_id: &str, _: &[Part]) -> Result<(), StoreError> {
        let (from, to) = (self.directory.join(multipart_id), self.directory.join(key));

        blocking(move || {
            existing(fs::rename(from, &to))?;

            // Makes the new name survive a power cut. Windows can't sync a directory.
            if let Some(Ok(parent)) = to.parent().map(File::open) {
                let _ = parent.sync_all();
            }

            Ok(())
        })
        .await
    }

    async fn size(&self, key: &str) -> Result<Option<u64>, StoreError> {
        let path = self.directory.join(key);

        blocking(move || Ok(existing(fs::metadata(path))?.map(|file| file.len()))).await
    }

    async fn abort(&self, _: &str, multipart_id: &str) -> Result<(), StoreError> {
        self.delete(multipart_id).await
    }

    async fn delete(&self, key: &str) -> Result<(), StoreError> {
        let path = self.directory.join(key);

        blocking(move || existing(fs::remove_file(path)).map(drop)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn keeps_a_file_out_of_sight_until_it_is_complete() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = DiskStore::new(&directory);
        let key = "uploads/video/a";
        let first = Bytes::from(vec![1; PART_SIZE as usize]);

        let id = store.create(key, "video/mp4").await.unwrap();
        store.put_part(key, &id, 2, Bytes::from_static(b"999")).await.unwrap();
        store.put_part(key, &id, 1, first.clone()).await.unwrap();
        store.put_part(key, &id, 2, Bytes::from_static(b"222")).await.unwrap();
        assert_eq!(store.size(key).await.unwrap(), None);

        for _ in 0..2 {
            store.complete(key, &id, &[]).await.unwrap();
        }

        assert_eq!(store.size(key).await.unwrap(), Some(PART_SIZE + 3));
        assert!(fs::read(directory.join(key)).unwrap() == [&first[..], b"222"].concat());

        store.abort(key, &id).await.unwrap();
        assert_eq!(store.size(key).await.unwrap(), Some(PART_SIZE + 3));

        for _ in 0..2 {
            store.delete(key).await.unwrap();
        }

        assert_eq!(store.size(key).await.unwrap(), None);
        // A server that doesn't share the directory must not start a file in the middle.
        assert!(store.put_part(key, &id, 2, first).await.is_err());
        fs::remove_dir_all(directory).unwrap();
    }
}

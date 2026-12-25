#![doc = include_str!("../README.md")]

#[cfg(feature = "azure")]
mod azure;
mod detect;
mod disk;
#[cfg(feature = "dropbox")]
mod dropbox;
mod error;
#[cfg(feature = "gcs")]
mod gcs;
#[cfg(feature = "mongodb")]
mod mongodb;
#[cfg(feature = "mysql")]
mod mysql;
mod postgres;
#[cfg(feature = "redis")]
mod redis;
mod route;
#[cfg(feature = "s3")]
mod s3;
mod server;
#[cfg(feature = "sqlite")]
mod sqlite;
mod state;
mod store;

#[cfg(feature = "mongodb")]
pub use self::mongodb::MongodbState;
#[cfg(feature = "redis")]
pub use self::redis::RedisState;
#[cfg(feature = "azure")]
pub use azure::AzureStore;
pub use disk::DiskStore;
#[cfg(feature = "dropbox")]
pub use dropbox::DropboxStore;
#[cfg(feature = "gcs")]
pub use gcs::GcsStore;
#[cfg(feature = "mysql")]
pub use mysql::MysqlState;
pub use postgres::PostgresState;
pub use route::{File, HookError, Reason, Reject, Route, Upload};
#[cfg(feature = "s3")]
pub use s3::S3Store;
pub use server::{BuildError, Builder, Cleanup, Longshore};
#[cfg(feature = "sqlite")]
pub use sqlite::SqliteState;
pub use store::{PART_SIZE, Part, Store, StoreError};

pub const KB: u64 = 1024;
pub const MB: u64 = 1024 * KB;
pub const GB: u64 = 1024 * MB;

/// Return this owner from `authorize` to let anyone upload.
pub const PUBLIC: &str = "public";

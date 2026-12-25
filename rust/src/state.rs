use crate::store::{Part, StoreError};
use std::{collections::HashMap, pin::Pin, time::Duration};

pub type Answer<'a, T> = Pin<Box<dyn Future<Output = Result<T, StoreError>> + Send + 'a>>;

#[derive(Default)]
pub struct Row {
    pub id: String,
    pub route: String,
    pub key: String,
    pub owner: String,
    /// JSON text.
    pub input: String,
    pub file_name: Option<String>,
    pub content_type: String,
    pub size: i64,
    pub stored_bytes: i64,
    pub multipart_id: String,
    pub parts: Vec<Part>,
    pub status: String,
    /// JSON text.
    pub result: Option<String>,
    pub failure_reason: Option<String>,
}

/// A parameter of a query.
#[derive(Clone, Copy)]
pub enum Value<'a> {
    Text(Option<&'a str>),
    Number(i64),
    Seconds(f64),
}

fn text(value: &str) -> Value<'_> {
    Value::Text(Some(value))
}

/// Keeps upload progress and locks. `query` is a name in spec/queries.sql, and each database has its own version of it.
pub trait State: Send + Sync + 'static {
    /// Runs a query that returns an upload.
    fn upload<'a>(
        &'a self,
        query: &'static str,
        values: &'a [Value<'a>],
    ) -> Answer<'a, Option<Row>>;

    /// Runs `renew`. Returns whether a release was requested, or `None` if the lock was lost.
    fn renew<'a>(&'a self, values: &'a [Value<'a>]) -> Answer<'a, Option<bool>>;

    /// Runs any other query. If it needs the lock, false means that the lock was lost.
    fn change<'a>(&'a self, query: &'static str, values: &'a [Value<'a>]) -> Answer<'a, bool>;
}

impl dyn State {
    pub async fn insert(&self, row: &Row) -> Result<(), StoreError> {
        let values = [
            text(&row.id),
            text(&row.route),
            text(&row.key),
            text(&row.owner),
            text(&row.input),
            text(&row.content_type),
            Value::Number(row.size),
            text(&row.multipart_id),
            Value::Text(row.file_name.as_deref()),
        ];
        self.change("insert", &values).await?;

        Ok(())
    }

    pub async fn get(&self, id: &str) -> Result<Option<Row>, StoreError> {
        self.upload("get", &[text(id)]).await
    }

    pub async fn delete(&self, id: &str) -> Result<(), StoreError> {
        self.change("delete", &[text(id)]).await?;

        Ok(())
    }

    pub async fn lock(&self, id: &str, token: &str) -> Result<Option<Row>, StoreError> {
        self.upload("lock", &[text(id), text(token)]).await
    }

    pub async fn lock_stale(
        &self,
        token: &str,
        after_id: &str,
        older_than: Duration,
    ) -> Result<Option<Row>, StoreError> {
        let values = [text(token), text(after_id), Value::Seconds(older_than.as_secs_f64())];

        self.upload("lock_stale", &values).await
    }

    pub async fn request_release(&self, id: &str) -> Result<(), StoreError> {
        self.change("request_release", &[text(id)]).await?;

        Ok(())
    }

    /// Returns whether a release was requested, or `None` if the lock was lost.
    pub async fn renew_lock(&self, id: &str, token: &str) -> Result<Option<bool>, StoreError> {
        self.renew(&[text(id), text(token)]).await
    }

    /// Returns false if the lock was lost, like the three below.
    pub async fn save_part(
        &self,
        id: &str,
        token: &str,
        stored_bytes: i64,
        part: Part,
    ) -> Result<bool, StoreError> {
        let part = serde_json::to_string(&[part])?;
        let values = [text(id), text(token), Value::Number(stored_bytes), text(&part)];

        self.change("save_part", &values).await
    }

    pub async fn mark_stored(
        &self,
        id: &str,
        token: &str,
        result: &str,
    ) -> Result<bool, StoreError> {
        self.change("mark_stored", &[text(id), text(token), text(result)]).await
    }

    pub async fn mark_failed(
        &self,
        id: &str,
        token: &str,
        reason: &str,
    ) -> Result<bool, StoreError> {
        self.change("mark_failed", &[text(id), text(token), text(reason)]).await
    }

    /// Fails an upload with `expired`. Also returns false if it changed less than `older_than` ago.
    pub async fn mark_expired(
        &self,
        id: &str,
        token: &str,
        older_than: Duration,
    ) -> Result<bool, StoreError> {
        let values = [text(id), text(token), Value::Seconds(older_than.as_secs_f64())];

        self.change("mark_expired", &values).await
    }

    pub async fn unlock(&self, id: &str, token: &str) -> Result<(), StoreError> {
        self.change("unlock", &[text(id), text(token)]).await?;

        Ok(())
    }
}

/// Splits a file with queries by name.
pub fn queries(file: &'static str) -> HashMap<&'static str, &'static str> {
    file.split("-- name: ")
        .skip(1)
        .filter_map(|block| block.split_once(';')?.0.split_once('\n'))
        .collect()
}

/// SQL with a `?` for each parameter, and which value goes where.
#[cfg(any(feature = "mysql", feature = "sqlite"))]
pub struct Query {
    pub sql: String,
    pub order: Vec<usize>,
}

/// Like [`queries`], but replaces each `$1` with the `?` that MySQL and SQLite know.
#[cfg(any(feature = "mysql", feature = "sqlite"))]
pub fn positional(file: &'static str) -> HashMap<&'static str, Query> {
    let replace = |numbered: &str| {
        let mut pieces = numbered.split('$');
        let mut sql = pieces.next().unwrap_or_default().to_owned();
        let mut order = Vec::new();

        for piece in pieces {
            let (number, rest) = piece.split_at(1);
            order.push(number.parse::<usize>().expect("a parameter has a number") - 1);
            sql.push('?');
            sql.push_str(rest);
        }

        Query { sql, order }
    };

    queries(file).into_iter().map(|(name, sql)| (name, replace(sql))).collect()
}

pub fn to_row<R: sqlx::Row>(row: &R) -> Result<Row, StoreError>
where
    for<'a> &'a str: sqlx::ColumnIndex<R>,
    for<'a> String: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> i64: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
{
    Ok(Row {
        id: row.try_get("id")?,
        route: row.try_get("route")?,
        key: row.try_get("object_key")?,
        owner: row.try_get("owner")?,
        input: row.try_get("input")?,
        file_name: row.try_get("file_name")?,
        content_type: row.try_get("content_type")?,
        size: row.try_get("size")?,
        stored_bytes: row.try_get("stored_bytes")?,
        multipart_id: row.try_get("multipart_id")?,
        parts: serde_json::from_str(&row.try_get::<String, _>("parts")?)?,
        status: row.try_get("status")?,
        result: row.try_get("result")?,
        failure_reason: row.try_get("failure_reason")?,
    })
}

use crate::{
    state::{Answer, Row, State, Value},
    store::StoreError,
};
use redis::{RedisError, Script, aio::ConnectionLike};
use std::sync::LazyLock;

const UNFINISHED: &str = "{longshore}:unfinished";

static SCRIPT: LazyLock<Script> = LazyLock::new(|| Script::new(include_str!("spec/redis.lua")));

/// The columns of a row, as text.
type Columns = Vec<Option<String>>;

fn key(id: &str) -> String {
    format!("{{longshore}}:upload:{id}")
}

/// Keeps upload state in Redis or Valkey.
#[derive(Clone, Debug)]
pub struct RedisState<C> {
    connection: C,
}

impl<C: ConnectionLike + Clone + Send + Sync + 'static> RedisState<C> {
    /// Takes a connection that can be shared. A `redis::aio::ConnectionManager` also connects again after an error.
    pub fn new(connection: C) -> Self {
        Self { connection }
    }

    async fn script(
        &self,
        keys: &[String],
        operation: &str,
        values: &[Value<'_>],
    ) -> Result<Option<Columns>, RedisError> {
        let mut call = SCRIPT.prepare_invoke();
        call.key(keys).arg(operation);

        for value in values {
            match *value {
                Value::Text(Some(text)) => call.arg(text),
                // Only the file name can be missing. It comes last, and the script expects one value less then.
                Value::Text(None) => &mut call,
                Value::Number(number) => call.arg(number),
                Value::Seconds(seconds) => call.arg(seconds),
            };
        }

        call.invoke_async(&mut self.connection.clone()).await
    }

    async fn run(
        &self,
        operation: &str,
        values: &[Value<'_>],
    ) -> Result<Option<Columns>, RedisError> {
        let Value::Text(Some(id)) = values[0] else { return Ok(None) };

        self.script(&[key(id), UNFINISHED.into()], operation, values).await
    }

    /// Redis does nothing else while a script runs, so each run only looks at some of the uploads.
    async fn lock_stale(&self, values: &[Value<'_>]) -> Result<Option<Columns>, RedisError> {
        let unfinished = [UNFINISHED.to_owned()];
        let mut page = self.script(&unfinished, "unfinished", &values[1..2]).await?;

        while let Some(ids) = page {
            let ids: Vec<String> = ids.into_iter().flatten().collect();
            let Some(last) = ids.last() else { break };
            let keys: Vec<String> = ids.iter().map(|id| key(id)).collect();
            let row = self.script(&keys, "lock_stale", values).await?;

            if row.is_some() {
                return Ok(row);
            }

            page = self.script(&unfinished, "unfinished", &[Value::Text(Some(last))]).await?;
        }

        Ok(None)
    }
}

fn to_row(columns: Columns) -> Result<Row, StoreError> {
    let columns: [Option<String>; 14] =
        columns.try_into().map_err(|_| "the Redis script returned a wrong number of columns")?;
    let [id, route, key, owner, input, file_name, content_type, size, stored_bytes, ..] = &columns;
    let [.., multipart_id, parts, status, result, failure_reason] = &columns;
    let text = |column: &Option<String>| column.clone().ok_or("an upload in Redis lacks a field");

    Ok(Row {
        id: text(id)?,
        route: text(route)?,
        key: text(key)?,
        owner: text(owner)?,
        input: text(input)?,
        file_name: file_name.clone(),
        content_type: text(content_type)?,
        size: text(size)?.parse()?,
        stored_bytes: text(stored_bytes)?.parse()?,
        multipart_id: text(multipart_id)?,
        parts: serde_json::from_str(&text(parts)?)?,
        status: text(status)?,
        result: result.clone(),
        failure_reason: failure_reason.clone(),
    })
}

impl<C: ConnectionLike + Clone + Send + Sync + 'static> State for RedisState<C> {
    fn upload<'a>(
        &'a self,
        query: &'static str,
        values: &'a [Value<'a>],
    ) -> Answer<'a, Option<Row>> {
        Box::pin(async move {
            let columns = match query {
                "lock_stale" => self.lock_stale(values).await?,
                _ => self.run(query, values).await?,
            };

            columns.map(to_row).transpose()
        })
    }

    fn renew<'a>(&'a self, values: &'a [Value<'a>]) -> Answer<'a, Option<bool>> {
        Box::pin(async move {
            let columns = self.run("renew", values).await?;

            Ok(columns.map(|columns| columns[0].as_deref() == Some("1")))
        })
    }

    fn change<'a>(&'a self, query: &'static str, values: &'a [Value<'a>]) -> Answer<'a, bool> {
        Box::pin(async move { Ok(self.run(query, values).await?.is_some()) })
    }
}

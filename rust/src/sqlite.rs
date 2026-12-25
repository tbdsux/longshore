use crate::state::{Answer, Query, Row, State, Value, positional, to_row};
use sqlx::{Row as _, SqlitePool, sqlite::SqliteRow};
use std::{collections::HashMap, sync::LazyLock};

static QUERIES: LazyLock<HashMap<&str, Query>> =
    LazyLock::new(|| positional(include_str!("spec/queries.sqlite.sql")));

/// Keeps upload state in the `longshore_uploads` table of a SQLite file. Every process that opens the file must run on the
/// same machine.
#[derive(Clone, Debug)]
pub struct SqliteState {
    pool: SqlitePool,
}

impl SqliteState {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// Runs a query and returns its first row, if any.
    async fn fetch(
        &self,
        name: &str,
        values: &[Value<'_>],
    ) -> Result<Option<SqliteRow>, sqlx::Error> {
        let Query { sql, order } = &QUERIES[name];
        let mut query = sqlx::query(sql.as_str());

        for &index in order {
            query = match values[index] {
                Value::Text(text) => query.bind(text.map(str::to_owned)),
                Value::Number(number) => query.bind(number),
                Value::Seconds(seconds) => query.bind(seconds),
            };
        }

        query.fetch_optional(&self.pool).await
    }
}

impl State for SqliteState {
    fn upload<'a>(
        &'a self,
        query: &'static str,
        values: &'a [Value<'a>],
    ) -> Answer<'a, Option<Row>> {
        Box::pin(async move { self.fetch(query, values).await?.as_ref().map(to_row).transpose() })
    }

    fn renew<'a>(&'a self, values: &'a [Value<'a>]) -> Answer<'a, Option<bool>> {
        Box::pin(async move {
            let row = self.fetch("renew", values).await?;

            Ok(row.map(|row| row.try_get(0)).transpose()?)
        })
    }

    fn change<'a>(&'a self, query: &'static str, values: &'a [Value<'a>]) -> Answer<'a, bool> {
        Box::pin(async move { Ok(self.fetch(query, values).await?.is_some()) })
    }
}

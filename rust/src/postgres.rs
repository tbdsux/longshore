use crate::state::{Answer, Row, State, Value, queries, to_row};
use sqlx::{PgPool, Row as _, postgres::PgRow};
use std::{collections::HashMap, sync::LazyLock};

static QUERIES: LazyLock<HashMap<&str, &str>> =
    LazyLock::new(|| queries(include_str!("spec/queries.sql")));

/// Keeps upload state in the `longshore_uploads` table.
#[derive(Clone, Debug)]
pub struct PostgresState {
    pool: PgPool,
}

impl PostgresState {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Runs a query and returns its first row, if any.
    ///
    /// sqlx prepares a statement in one round trip and runs it in the next. Behind a transaction-mode pooler such as
    /// PgBouncer those can reach different connections, where another client's statement has the same name. A transaction
    /// prevents that.
    async fn fetch(&self, name: &str, values: &[Value<'_>]) -> Result<Option<PgRow>, sqlx::Error> {
        let mut transaction = self.pool.begin().await?;
        let mut query = sqlx::query(QUERIES[name]).persistent(false);

        for value in values {
            query = match *value {
                Value::Text(text) => query.bind(text),
                Value::Number(number) => query.bind(number),
                Value::Seconds(seconds) => query.bind(seconds),
            };
        }

        let row = query.fetch_optional(&mut *transaction).await?;
        transaction.commit().await?;

        Ok(row)
    }
}

impl State for PostgresState {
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

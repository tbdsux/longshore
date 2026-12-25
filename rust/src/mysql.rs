use crate::state::{Answer, Query, Row, State, Value, positional, to_row};
use sqlx::{
    MySqlPool, Row as _,
    mysql::{MySqlArguments, MySqlRow},
};
use std::{collections::HashMap, sync::LazyLock};

static QUERIES: LazyLock<HashMap<&str, Query>> =
    LazyLock::new(|| positional(include_str!("spec/queries.mysql.sql")));

fn query(
    name: &str,
    values: &[Value<'_>],
) -> sqlx::query::Query<'static, sqlx::MySql, MySqlArguments> {
    let Query { sql, order } = &QUERIES[name];
    let mut query = sqlx::query(sql.as_str());

    for &index in order {
        query = match values[index] {
            Value::Text(text) => query.bind(text.map(str::to_owned)),
            Value::Number(number) => query.bind(number),
            Value::Seconds(seconds) => query.bind(seconds),
        };
    }

    query
}

/// Keeps upload state in the `longshore_uploads` table of MySQL 8.
#[derive(Clone, Debug)]
pub struct MysqlState {
    pool: MySqlPool,
}

impl MysqlState {
    pub fn new(pool: MySqlPool) -> Self {
        Self { pool }
    }

    /// Runs the query with this name, if there is one, and then the one that reads the row it changed.
    async fn fetch(
        &self,
        name: &str,
        values: &[Value<'_>],
    ) -> Result<Option<MySqlRow>, sqlx::Error> {
        if QUERIES.contains_key(name) && !self.changes(name, values).await? {
            return Ok(None);
        }

        query(&format!("{name}_row"), values).fetch_optional(&self.pool).await
    }

    async fn changes(&self, name: &str, values: &[Value<'_>]) -> Result<bool, sqlx::Error> {
        Ok(query(name, values).execute(&self.pool).await?.rows_affected() > 0)
    }
}

impl State for MysqlState {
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
        Box::pin(async move { Ok(self.changes(query, values).await?) })
    }
}

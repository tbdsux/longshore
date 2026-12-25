use crate::{
    state::{Answer, Row, State, Value},
    store::StoreError,
};
use mongodb::{
    Collection, Database,
    bson::{Bson, Document},
    error::Error,
    options::UpdateModifications,
};
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

/// One entry of spec/mongodb.json.
#[derive(Deserialize)]
struct Operation {
    filter: Document,
    update: Option<Bson>,
    #[serde(default)]
    upsert: bool,
    #[serde(default)]
    delete: bool,
    sort: Option<Document>,
}

static OPERATIONS: LazyLock<HashMap<String, Operation>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("spec/mongodb.json")).expect("the operations are valid")
});

/// Puts the values in the place of "$1", "$2" and so on.
fn fill(template: &Bson, values: &[Value<'_>]) -> Bson {
    match template {
        Bson::String(text) => match text.strip_prefix('$').map(str::parse::<usize>) {
            Some(Ok(number)) => match values[number - 1] {
                Value::Text(text) => text.into(),
                Value::Number(number) => number.into(),
                Value::Seconds(seconds) => seconds.into(),
            },
            _ => template.clone(),
        },
        Bson::Array(items) => items.iter().map(|item| fill(item, values)).collect(),
        Bson::Document(document) => fill_document(document, values).into(),
        _ => template.clone(),
    }
}

fn fill_document(template: &Document, values: &[Value<'_>]) -> Document {
    template.iter().map(|(key, value)| (key.clone(), fill(value, values))).collect()
}

/// Keeps upload state in the `longshore_uploads` collection of MongoDB.
#[derive(Clone, Debug)]
pub struct MongodbState {
    uploads: Collection<Document>,
}

impl MongodbState {
    pub fn new(database: Database) -> Self {
        Self { uploads: database.collection("longshore_uploads") }
    }

    async fn run(&self, name: &str, values: &[Value<'_>]) -> Result<Option<Document>, Error> {
        let operation = &OPERATIONS[name];
        let filter = fill_document(&operation.filter, values);

        if operation.delete {
            return self.uploads.find_one_and_delete(filter).await;
        }

        let update = match operation.update.as_ref().map(|update| fill(update, values)) {
            None => return self.uploads.find_one(filter).await,
            Some(Bson::Document(update)) => UpdateModifications::Document(update),
            Some(pipeline) => {
                let stages = pipeline.as_array().into_iter().flatten();

                stages.filter_map(Bson::as_document).cloned().collect::<Vec<_>>().into()
            }
        };

        let change = self.uploads.find_one_and_update(filter, update).upsert(operation.upsert);

        match operation.sort.clone() {
            Some(sort) => change.sort(sort).await,
            None => change.await,
        }
    }
}

fn to_row(document: Document) -> Result<Row, StoreError> {
    let text = |name| document.get_str(name).map(str::to_owned);
    let optional = |name| document.get(name).and_then(Bson::as_str).map(str::to_owned);
    // Other languages can save numbers in another type.
    let number = |name| match document.get(name) {
        Some(Bson::Int32(number)) => Ok(i64::from(*number)),
        Some(Bson::Int64(number)) => Ok(*number),
        Some(Bson::Double(number)) => Ok(*number as i64),
        _ => Err("an upload in MongoDB lacks a number"),
    };

    Ok(Row {
        id: text("_id")?,
        route: text("route")?,
        key: text("object_key")?,
        owner: text("owner")?,
        input: text("input")?,
        file_name: optional("file_name"),
        content_type: text("content_type")?,
        size: number("size")?,
        stored_bytes: number("stored_bytes")?,
        multipart_id: text("multipart_id")?,
        parts: serde_json::from_str(document.get_str("parts")?)?,
        status: text("status")?,
        result: optional("result"),
        failure_reason: optional("failure_reason"),
    })
}

impl State for MongodbState {
    fn upload<'a>(
        &'a self,
        query: &'static str,
        values: &'a [Value<'a>],
    ) -> Answer<'a, Option<Row>> {
        Box::pin(async move { self.run(query, values).await?.map(to_row).transpose() })
    }

    fn renew<'a>(&'a self, values: &'a [Value<'a>]) -> Answer<'a, Option<bool>> {
        Box::pin(async move {
            let document = self.run("renew", values).await?;

            Ok(document.map(|document| document.get_bool("release_requested")).transpose()?)
        })
    }

    fn change<'a>(&'a self, query: &'static str, values: &'a [Value<'a>]) -> Answer<'a, bool> {
        Box::pin(async move { Ok(self.run(query, values).await?.is_some()) })
    }
}

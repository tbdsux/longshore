import { mongodbOperations } from "./spec.gen.ts";
import { createState } from "./state.ts";
import type { State } from "./store.ts";

/** Anything with the collection method of `mongodb`'s `Db`. */
export interface MongoDatabase {
  collection(name: string): any;
}

/** Puts the values in the place of "$1", "$2" and so on. */
function fill(template: unknown, values: unknown[]): unknown {
  if (typeof template === "string") return /^\$\d$/.test(template) ? values[Number(template[1]) - 1] : template;

  if (Array.isArray(template)) return template.map((item) => fill(item, values));

  if (template === null || typeof template !== "object") return template;

  return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, fill(value, values)]));
}

/** Keeps upload progress and locks in the `longshore_uploads` collection of MongoDB. */
export function mongodb(db: MongoDatabase): State {
  const uploads = db.collection("longshore_uploads");

  return createState(async (name, ...values) => {
    const { update, upsert, sort, columns = [], ...operation } = mongodbOperations[name]!;
    const filter = fill(operation.filter, values);
    let doc;

    if (operation.delete) doc = await uploads.findOneAndDelete(filter, { includeResultMetadata: false });
    else if (update) doc = await uploads.findOneAndUpdate(filter, fill(update, values), { upsert, sort, includeResultMetadata: false });
    else doc = await uploads.findOne(filter);

    return doc ? columns.map((column) => doc[column]) : undefined;
  });
}

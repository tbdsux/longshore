---
title: Protocol
description: Every request, error code and retry rule that Longshore servers and clients follow.
editUrl: https://github.com/tbdsux/longshore/edit/main/spec/protocol.md
---

Every Longshore server implements this document. It is [tus 1.0](https://tus.io/protocols/resumable-upload) plus one
request of its own, finish. These files in [`spec/`](https://github.com/tbdsux/longshore/tree/main/spec) are part of
the protocol:

- `schema.sql`: the one Postgres table
- `queries.sql`: every state change, copied by every server
- `schema.mysql.sql`, `queries.mysql.sql`, `schema.sqlite.sql`, `queries.sqlite.sql`, `mongodb.json` and `redis.lua`: the
  same for MySQL, SQLite, MongoDB, and Redis or Valkey
- `signatures.json`: file type detection
- `conformance/`: HTTP tests that run against any server

To change the protocol, update `spec/` first, then the conformance suite, then each server.

## Constants

| Name | Value |
| --- | --- |
| Part size | 8 MB (8,388,608 bytes) |
| Largest file | 10,000 parts, about 80 GB |
| Lock lifetime | 15 seconds, renewed every 2 seconds |
| Slowest body | 512 KB in 60 seconds, about 70 kbps |
| Wait for a part that is on its way to the store | 10 seconds |
| Cleanup gives up on failing hooks and input | After 7 days |
| `Upload-Metadata` limit | 8 KB |
| Default upload limit | 20 requests carrying file bytes per process |

`KB`, `MB` and `GB` are powers of 1,024 everywhere.

## Requests

Paths are relative to where the handler is mounted. A trailing slash is ignored.

| Request | Purpose | Success |
| --- | --- | --- |
| `GET /` | Report each route's limits | `200` |
| `OPTIONS /` | Report tus support | `204` |
| `POST /` | Create an upload, optionally with the first chunk | `201` |
| `PATCH /:id` | Send the next chunk | `204` |
| `HEAD /:id` | Ask how many bytes are stored | `200` |
| `DELETE /:id` | Cancel an unfinished upload | `204` |
| `POST /:id/finish` | Complete the file and run `onStored` | `200` |

`OPTIONS` gets the same answer on every path of up to two segments, so that a CORS preflight which reaches the server
succeeds. Anything else, including `GET /:id`, is `404 not_found`. If `X-HTTP-Method-Override` is present, its value replaces the
request method.

Numbers in request headers go up to 2^53 - 1. A larger one is `invalid_input`.

Every response carries `Tus-Resumable: 1.0.0`. `POST /`, `PATCH`, `HEAD` and `DELETE` must send the same header, and
finish must send `X-Longshore: 1`. A missing or different value is `412 unsupported_version` with `Tus-Version: 1.0.0`.
These headers also force a CORS preflight, so another site can't act with a user's cookies.

Longshore sends no CORS headers. An app that serves another origin adds its own CORS middleware, which must expose
`Location`, `Upload-Offset`, `Upload-Length` and `Retry-After`.

### Errors

Every error body is `{ "error": { "code", "message" } }`. Messages never contain storage or database errors, bucket
names or object keys. Servers log those instead.

| Status | Code | Cause | Client does |
| --- | --- | --- | --- |
| 400 | `invalid_input` | Bad header, input failed the route schema, or the file is empty | Stops |
| 400 | `chunk_too_small` | A chunk that isn't the last is under 8 MB | Stops |
| 401 | `unauthorized` | `authorize` rejected with status 401 | Stops |
| 403 | `forbidden` | `authorize` rejected any other way, the owner differs, or the file is already finished | Stops |
| 404 | `unknown_route` / `not_found` | No such route or upload | Stops |
| 409 | `offset_mismatch` | The chunk starts at the wrong byte | Asks for the offset, then resumes |
| 409 | `incomplete` | Finish came before all bytes arrived | Asks for the offset, then resumes |
| 410 | `expired` | The upload was cancelled or cleaned up | Starts again |
| 412 | `unsupported_version` | Unknown protocol version | Stops |
| 413 | `too_large` | Size is over `maxSize`, or the chunk runs past `Upload-Length` | Stops |
| 415 | `type_not_allowed` | Declared or detected type is not in `types`, or a chunk has the wrong `Content-Type` | Stops |
| 423 | `locked` | Another request holds this upload | Retries |
| 500 | `callback_failed` | A hook failed | Retries |
| 502 | `storage_failed` | The store or the database failed, or the chunk stopped arriving | Retries |
| 503 | `busy` | The server's upload limit is reached. Includes `Retry-After: 5` | Retries after `Retry-After` |

A server often answers before the whole body has arrived. It must then keep reading and discard the rest, for up to 60
seconds or 64 MB, because closing the connection on a browser that is still sending hides the answer from it. This also
applies to a `201` or `204` that didn't need the whole body.

### Limits: `GET /`

```json
{ "routes": { "video": { "maxSize": 524288000, "types": ["video/mp4", "video/quicktime"] } } }
```

### tus support: `OPTIONS /`

`Tus-Version: 1.0.0`, `Tus-Extension: creation,creation-with-upload,termination` and `Tus-Max-Size`, the largest
`maxSize` of any route.

### Create: `POST /`

`Upload-Length` is the file size. `Upload-Metadata` carries these keys:

| Key | Required | Value |
| --- | --- | --- |
| `route` | Yes | Route name |
| `filetype` | Yes | Declared MIME type. Case and parameters such as `; charset=utf-8` are ignored |
| `input` | No | Route input as JSON. Missing means `{}` |
| `filename` | No | Original file name, kept as metadata only |

A pair is a key, one space and a value. Values are UTF-8 in base64 with its `=` padding. A value with a NUL character is
`invalid_input`, because Postgres can't store it. So is any input that the database refuses with an SQLSTATE of class 22.
Postgres and MySQL refuse half of a surrogate pair and numbers that are out of range, and Postgres also refuses `\u0000`.
The other databases keep input as text and refuse nothing. Other keys are ignored.

The server checks, in order: version, metadata, route, size, declared type, input, `authorize`, first chunk size and the
upload limit. It then:

1. Generates a random UUID and the key `uploads/<route>/<id>`.
2. Starts the multipart upload and inserts the row. If the insert fails, it aborts the multipart upload.
3. Calls `onStart`. If that fails, it aborts the multipart upload, deletes the row and returns `callback_failed`.
4. Stores the body like a `PATCH`, if `Content-Type` is `application/offset+octet-stream` and `Content-Length` isn't 0.

The response has `Location` and `Upload-Offset`. Once the upload exists, a problem storing the first chunk is not an
error: the response is still `201` with the offset that was saved, and the client continues from there. The exception is
`type_not_allowed`, which ends the upload. If `onFailed` fails at that point, the upload hasn't ended, so the response is
`201` again and the next chunk repeats the check.

### Loading an upload

`PATCH`, `HEAD`, `DELETE` and finish all start the same way:

1. Load the row. No row, or an ID that isn't a UUID, is `not_found`. The case of the ID doesn't matter, and servers make it
   lower case because not every database ignores it. A route that no longer exists is `unknown_route`.
2. Read the saved input through the route schema again, then call `authorize`.
3. Compare the returned owner with the saved one. A difference is `forbidden`.
4. If the upload failed, return `type_not_allowed` when that was the reason, and `expired` otherwise.

`authorize` must return a non-empty owner; anything else is `forbidden`. Public routes store the owner `public`.

### Ask for the offset: `HEAD /:id`

Returns `Upload-Offset`, `Upload-Length`, `Upload-Metadata` rebuilt from the saved values and `Cache-Control: no-store`.
It takes no lock.

### Send a chunk: `PATCH /:id`

Needs `Content-Type: application/offset+octet-stream` and `Upload-Offset`. In order:

1. An offset other than the stored one is `offset_mismatch`.
2. If `Content-Length` runs past the end of the file, return `too_large`. If it is above zero, under one part and doesn't
   reach the end, return `chunk_too_small`.
3. If every byte is already stored or `Content-Length` is 0, return `204`. A chunk without bytes needs no slot and no lock.
4. Take one of the process's upload slots, or return `busy`.
5. Take the lock, or return `locked`. Check the offset again.
6. Cut the body into parts. For each: send it to the store, then save the new offset and part in one query. The part number
   is `offset / 8 MB + 1`, so a part sent again replaces the first copy. The last part of the file is only stored once the
   body has ended. If more bytes follow, which only a body without `Content-Length` can have, return `too_large` instead.
7. Before the first part of a file reaches the store, detect its type. If it isn't allowed, fail the upload with
   `type_not_allowed`.

Every 512 KB of the body must arrive within 60 seconds. The time it takes to store a part doesn't count. A slower body ends
the request with `storage_failed`, like a lost connection, so that a client which hardly sends anything can't keep an upload
slot.

Trailing bytes that don't fill a part are dropped unless they end the file, so the returned `Upload-Offset` can be lower
than the client expects. If the body ends normally and no part was filled, that is `chunk_too_small`.

### Finish: `POST /:id/finish`

1. If the upload is stored, return the saved result.
2. If bytes are missing, return `incomplete`.
3. Take the lock, or return `locked`.
4. Complete the multipart upload. If the store says it no longer exists, continue.
5. Check the object. If it is missing, fail the upload with `expired`. If its size is wrong, return `storage_failed`.
6. Call `onStored`. If it fails, return `callback_failed` and keep everything, so the next finish can try again.
7. Save the result as JSON and set the status to `stored`.

The response is `{ "uploadId": "…", "data": … }`. `data` is `null` when `onStored` returns nothing.

### Cancel: `DELETE /:id`

A stored upload is `forbidden`. Otherwise take the lock and fail the upload with `cancelled`.

## Failing an upload

Reasons are `cancelled`, `type_not_allowed` and `expired`. While holding the lock:

1. Call `onFailed`. If it fails, return `callback_failed` and change nothing, so a retry or cleanup calls it again.
2. Set the status to `failed` with the reason.
3. Abort the multipart upload. If the reason is `cancelled` and every byte had arrived, also delete the object. Errors here
   are only logged.

`onFailed` can therefore run more than once, like `onStored`.

## Storage

The steps above use the words of S3. Every store gives them the same meaning, and servers in different languages can
share one store, so what each store writes is part of the protocol:

| Step | S3 | Google Cloud Storage | Azure Blob Storage | Dropbox | Disk |
| --- | --- | --- | --- | --- | --- |
| Start | `CreateMultipartUpload` | `POST /key?uploads` | Nothing | `upload_session/start` | Create the empty file `<key>.part` |
| `multipart_id` | Upload ID | Upload ID | Content type of the file | Session ID | `<key>.part` |
| Store a part | `UploadPart` | `PUT /key?partNumber&uploadId` | Put Block | `upload_session/append_v2` at `(number - 1) * 8 MB` | Write at `(number - 1) * 8 MB`, then sync |
| `etag` | ETag | ETag | Block ID before base64: the number as 5 digits, such as `00001` | Offset where the part ends, such as `8388608` | Empty |
| Complete | `CompleteMultipartUpload` | `POST /key?uploadId` | Put Block List with `If-None-Match: *` | `upload_session/finish` to `/<key>`, at the last part's `etag` | Rename to `<key>` |
| It no longer exists | `NoSuchUpload` | `NoSuchUpload` | `BlobAlreadyExists` or `InvalidBlockList` | `lookup_failed/not_found`, `lookup_failed/closed` or `path/conflict` | There is no `<key>.part` |
| Abort | `AbortMultipartUpload` | `DELETE /key?uploadId` | Commit an empty list with `If-None-Match: *`, then delete the blob | Nothing | Delete `<key>.part` |

- Completing twice, aborting twice and deleting a missing object all succeed.
- If S3 refuses to complete with `InvalidPart`, a late copy replaced a part after its ETag was saved. With a KMS key, even the
  same bytes get another ETag. The server then asks for the current ETags with `ListParts` and completes once more with those.
- Google Cloud Storage uses its XML API, because only that one has multipart uploads.
- Azure needs the content type when the upload completes, so `multipart_id` carries it.
- Dropbox needs the size of the file when the upload completes, so each `etag` carries the bytes so far. A part that it
  already has is refused with `incorrect_offset`. If the `correct_offset` in that answer is where the part ends, the part is
  stored. The first copy stays, unlike in the other stores.
- Dropbox can't drop a session. It expires seven days after the start. It also doesn't save the content type.
- On disk, keys are paths inside one directory. Storing a part never creates the file, so a server that doesn't share the
  directory fails with `storage_failed` instead of leaving a hole.

## State

Upload progress and locks are in one database. The steps have the same names, parameters and results in all of them, and
servers in different languages can share one, so what they write is part of the protocol:

| Database | An upload | Its parts | Times |
| --- | --- | --- | --- |
| Postgres | A row of `schema.sql` | JSON in `parts` | `timestamptz` |
| MySQL 8 | A row of `schema.mysql.sql` | JSON in `parts` | `datetime(3)` in UTC |
| SQLite 3.35 or later | A row of `schema.sqlite.sql` | JSON text in `parts` | Text in UTC, such as `2026-12-25 13:30:00.000` |
| MongoDB 7 or later | A document in `longshore_uploads`, with the same fields and the ID in `_id` | JSON text in `parts` | Dates |
| Redis 6.2 or later, and Valkey | The hash `{longshore}:upload:<id>`, with the same fields | The fields `part:<number>`, each with its JSON | Milliseconds since 1970 |

- Every step is atomic. In MySQL a second query then reads the changed row, which only the lock's holder can change.
- Only the database's clock counts, so servers don't need to agree on the time.
- A missing value is null, or a missing field in Redis.
- In `mongodb.json`, `$1` stands for the first parameter. Each step is one `findOneAndUpdate`, `findOneAndDelete` or
  `findOne`, and `columns` are what it returns.
- In Redis, the sorted set `{longshore}:unfinished` has the ID of every unfinished upload, all with the score 0. Ended uploads
  expire after a day.
- SQLite is one file, so only servers on one machine can share it.
- Drivers for Redis repeat a command whose answer was lost. Locking twice with the same token and saving the same part twice
  therefore change nothing.

## Locking

Only one request may write to an upload at a time.

1. A request takes the lock by setting its own random `lock_token`, if there is no lock or it has expired.
2. It renews the lock every 2 seconds while it works.
3. Every write includes the token. If no row changes, the lock was lost and the request stops with `locked`.
4. A request that finds the lock taken sets `release_requested` and returns `locked`. A chunk that sees this on its next
   renewal stops, unlocks and returns `locked`. Finish, cancel and cleanup ignore it, so a hook never runs twice at once.
5. A chunk that has to stop while a part is on its way to the store first waits up to 10 seconds for the store's answer, and
   saves the part if the token still holds the lock. Otherwise that copy could arrive after the next request sent the same
   part, or even after the file was completed. The wait is shorter than the lock's lifetime, so it needs no renewal.

Losing the client connection must not cancel a hook or leave the lock held. The work after `authorize` runs to its end.

## Type detection

`signatures.json` is a list of rules. A rule matches when all of its `match` entries do: `offset` compares bytes at that
position, and `within` searches the first that many bytes. Detection sees the first part of the file, and the first
matching rule wins.

- **A rule matched:** at least one of its `types` must be in the route's `types`.
- **No rule matched:** the declared type must not appear in any rule. Text formats such as CSV have no signature, so
  their declared type is all there is.

A rule with `weak` looks for letters that text can start with too, such as `mdat` in `col,mdate`. It is skipped if the declared
type doesn't appear in any rule.

Office files are ZIP files, so their rules also have the types of ZIP. Some of them look for a folder name with a zero byte before
it. In a ZIP file, that byte belongs to the length that comes before each name. It keeps `password/` from being taken for
`word/`.

## Cleanup

`cleanup(olderThan)` goes through unfinished, unlocked uploads in ID order, locking each one:

- **Every byte arrived**, and nothing changed for a minute: run finish. If the object has the wrong size, log that and fail the
  upload with `expired`, because trying again can't help any more.
- **Bytes are missing**, and nothing changed for `olderThan`: fail the upload with `expired`.
- **The route no longer exists**, and nothing changed for `olderThan`: set the status to `failed` with the reason `expired`. There
  is no `onFailed` left to call. If every byte arrived, complete the multipart upload first, so that the file stays in the
  store. Otherwise abort it. An upload that changed since then counts as a failure, because its route can also be a new one
  that this server doesn't know yet.

Cleanup never deletes a file whose bytes all arrived. It returns the number of uploads it finished and expired. A failure is
logged and doesn't stop the run; the next run tries that upload again. Several processes can run it at the same time.

If a hook fails or the route's schema refuses the saved input, and nothing changed for 7 days or for `olderThan`, whichever is
longer, cleanup gives up. It ends the upload like one without a route, and then calls `onFailed` with `expired` one last time if
the input is valid. An error there is only logged. A failure of the store or the database never makes cleanup give up, because
both can come back. Giving up counts as expired.

Longshore never deletes ended uploads, except in Redis. An app may delete `stored` and `failed` ones once clients no longer
retry, for example after a day, which is when Redis drops them.

## Schema file

Python, Go and Rust servers export their routes for `npx longshore generate`:

```json
{ "longshore": 1, "routes": { "video": { "input": { "type": "object" }, "output": { "type": "object" } } } }
```

`input` and `output` are JSON Schemas. A route without input exports `{}` as its `input`, and the client then can't pass
one. A route that takes any input exports `true`. `$ref` may only point inside the same schema, such as `#/$defs/Name`.

## Client

- Creates every upload without bytes, and lets that request finish even if the user pauses or cancels. If its answer is
  lost, the upload nobody knows about is empty and expires. With bytes inside, cleanup would finish it, and `onStored`
  would run for a cancelled file or twice for one that was sent again.
- Uses 48 MB chunks by default. A custom size must be a multiple of 8 MB.
- After any retryable failure, waits, asks for the offset with `HEAD` and continues.
- Waits 0.5 s, then doubles up to 8 s, and gives up after 10 failures in a row without progress. That outlasts the lock
  of a crashed server. While the browser is offline it waits for it to come back and doesn't count failures.
- Treats a request with no progress for 60 seconds as failed, because a connection can die without an error.
- Remembers the upload ID in `localStorage` until the upload ends, keyed by endpoint, route, input and the file's name,
  size, type and modification time.

# Conformance suite

HTTP tests that every server must pass unchanged. They also read the database and the store directly to check what
was really stored.

```bash
docker compose up -d --wait
npm run conformance -- js                  # two TypeScript servers, on Hono
npm run conformance -- express fastify     # the same app on the other Node frameworks
npm run conformance -- js go python rust   # one of each, every request goes to the next server
```

`STORE` picks where the files go. The default is `s3`:

```bash
STORE=disk npm run conformance -- js
STORE=gcs npm run conformance -- js
STORE=dropbox npm run conformance -- js
docker compose --profile azure up -d --wait && STORE=azure npm run conformance -- js
```

Azure runs against Azurite, Microsoft's emulator. No emulator has Google Cloud Storage's multipart uploads, so `gcs.ts`
stands in for them. It follows Google's documentation, keeps the bytes in the S3-compatible server, and answers `503` now
and then to check that stores try again.

Dropbox has no emulator either. `dropbox.ts` follows its documentation and keeps the bytes in a directory. Now and then it
fails, limits the rate, or does the work and loses the answer.

`STATE` picks where the upload progress goes. The default is `postgres`:

```bash
STATE=sqlite npm run conformance -- js
docker compose --profile state up -d --wait
STATE=mysql npm run conformance -- js
STATE=mongodb npm run conformance -- js
STATE=redis npm run conformance -- js
STATE=valkey npm run conformance -- js
```

Runs with `redis` or `valkey` use the numbered databases 1 and 2 and empty them first, so only do one at a time on each
server. `STATE_URL` picks another server than the one in `compose.yaml`, except for `sqlite`.

## The app under test

Each language has a small app with the same routes and hooks. It reads `PORT`, `DATABASE_URL`, `STORE`, `STATE`
and `STATE_URL`, and allows 4 uploads at once. `DATABASE_URL` is always Postgres, because the hooks write there. `STATE` is
`postgres`, `mysql`, `sqlite`, `mongodb` or `redis`, which also stands for Valkey. For `sqlite`, `STATE_URL` is a path.
Each store has its own variables:

| `STORE` | Variables |
| --- | --- |
| `s3` | `S3_ENDPOINT`, `S3_BUCKET`, `AWS_REGION` and the usual AWS credentials |
| `gcs` | `GCS_ENDPOINT`, `GCS_BUCKET` and `GOOGLE_APPLICATION_CREDENTIALS` |
| `azure` | `AZURE_CONTAINER_URL`, with a SAS token |
| `dropbox` | `DROPBOX_ENDPOINT`, which stands for every Dropbox host, `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` and `DROPBOX_REFRESH_TOKEN` |
| `disk` | `DISK_DIRECTORY` |

| Route | `maxSize` | `types` | `authorize` |
| --- | --- | --- | --- |
| `video` | 500 MB | `video/mp4`, `video/quicktime` | `Authorization: Bearer <user>`. Missing is 401, `mallory` is 403 |
| `notes` | 1 MB | `text/plain` | Public, no input |

Input of `video`:

| Field | Type | Effect |
| --- | --- | --- |
| `projectId` | string, required | None |
| `failStart` | boolean | `onStart` fails |
| `failStored` | integer | `onStored` fails this many times |
| `failFailed` | integer | `onFailed` fails this many times |
| `slowStored` | integer | `onStored` takes this many milliseconds |

Every hook first inserts a row into `conformance_events (upload_id, event, detail)`. `event` is `start`, `stored` or
`failed`, and `detail` is the owner, the file size or the reason. The number of rows so far decides whether it fails.
`onStored` returns `{ "fileId": <upload ID>, "size": <bytes> }`.

`POST /cleanup?olderThan=<minutes>` runs cleanup and returns `{ "finished", "expired" }`. `GET /health` returns 200.

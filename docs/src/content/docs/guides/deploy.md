---
title: Deploy
description: Storage permissions, the lifecycle rule, timeouts, CORS and ECS, for every server.
---

This applies to all four servers.

## Storage permissions

Keep the bucket or container private, whichever [store](/guides/storage/) you use.

### S3

The server needs five actions on the upload prefix, and no access to the rest of the bucket:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": "arn:aws:s3:::YOUR_BUCKET/uploads/*"
    }
  ]
}
```

Without `s3:ListBucket`, S3 answers 403 instead of 404 for a missing object. Longshore only looks for an object that may
be missing when a multipart upload disappeared before it was finished. To have those uploads expire at once instead of
returning `storage_failed`, also allow `s3:ListBucket` on the bucket:

```json
{ "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::YOUR_BUCKET" }
```

A bucket that uses a KMS key also needs `kms:GenerateDataKey` and `kms:Decrypt` on that key.

`s3:ListMultipartUploadParts` is for the rare upload where S3 received the same part twice. With a KMS key, the second copy
gets another ETag, and Longshore has to ask S3 for it before it can complete the file.

### Google Cloud Storage

Give the server's service account the role Storage Object User on the bucket:

```bash
gcloud storage buckets add-iam-policy-binding gs://YOUR_BUCKET --member=serviceAccount:YOUR_ACCOUNT --role=roles/storage.objectUser
```

### Azure Blob Storage

Give the server's identity the role Storage Blob Data Contributor on the container. A SAS token needs read, create, write
and delete.

### Dropbox

The app needs the permissions `files.content.write` and `files.metadata.read`. After you change them, authorize the app
again, because a refresh token keeps the permissions it was made with.

### Disk

The server needs to read and write the directory, and to create folders in it.

## Lifecycle rule

Cleanup aborts abandoned uploads. Add this rule as a safety net in case cleanup stops running.

For S3:

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "uploads/" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    }
  ]
}
```

For Google Cloud Storage:

```json
{
  "rule": [
    {
      "action": { "type": "AbortIncompleteMultipartUpload" },
      "condition": { "age": 7, "matchesPrefix": ["uploads/"] }
    }
  ]
}
```

Azure and Dropbox drop the parts of an unfinished upload by themselves after a week. On disk, delete `.part` files that
haven't changed for longer than your cleanup age.

On Azure, Longshore drops parts sooner by creating an empty blob and deleting it. A server that dies between the two leaves the
empty blob, which you can delete.

## Cleanup

Schedule it, for example every five minutes. It finishes uploads whose tab closed after the last byte, and expires
uploads that nobody touched for the time you give. Every process may run it, because each upload is locked first.

See [Schedule cleanup](/guides/cleanup/) for the code in each language.

## Timeouts and body limits

A 48 MB chunk is one request, so limits have to allow for that and not for the whole file.

| Setting | Default | Effect with 48 MB chunks | What to do |
| --- | --- | --- | --- |
| Node `requestTimeout` | 300 s for the whole request | A chunk needs about 1.3 Mbps | Usually nothing. Use smaller chunks for slow networks |
| Go `http.Server.WriteTimeout` | None | Covers the whole chunk when set | Leave it unset and set `ReadHeaderTimeout` |
| Longshore, in every language | 512 KB in 60 s | A connection below about 70 kbps can't upload | Nothing. It keeps dead connections from holding an [upload slot](/guides/routes/#upload-limit) |
| ALB idle timeout | 60 s without traffic | Stalled chunks are cut, then resumed | Keep `onStored` short, and queue slow work |
| nginx `client_max_body_size` | 1 MB | Every chunk is refused | Use the [nginx settings](/guides/reverse-proxies/#nginx) |
| Traefik `readTimeout` | 60 s for the whole request | A chunk needs about 7 Mbps | [Raise it](/guides/reverse-proxies/#traefik) |
| Next.js proxy body limit | 10 MB | The route receives part of each chunk | Exclude the upload path from the proxy matcher |
| SvelteKit `BODY_SIZE_LIMIT` | 512 KB | Nothing is stored | Set it to at least your chunk size, such as `50M` |
| ECS `stopTimeout` | 30 s | A deploy cuts a chunk, then the client resumes | Nothing |

[Reverse proxies](/guides/reverse-proxies/) has complete settings for nginx, Traefik, Caddy, Apache and Cloudflare.

If `onStored` outlasts the load balancer's timeout, the client asks again and gets the saved result once it is ready.

Smaller chunks are set in the client, as a multiple of 8 MB:

```ts
createUploadHook<Uploads>({ endpoint: "/api/upload", chunkSize: 16 * 1024 * 1024 });
```

## Memory

Each request that carries file bytes holds one 8 MB part, and up to about 16 MB with runtime buffers. A process serves
20 of these at once by default and answers `503 busy` beyond that; clients wait and retry. Lower the limit if memory is
tight.

## Another origin

Longshore sends no CORS headers. When the page and the server have different origins, use your framework's CORS
middleware with:

- **Methods:** `GET`, `POST`, `PATCH`, `HEAD`, `DELETE`
- **Request headers:** `Authorization`, `Content-Type`, `Tus-Resumable`, `Upload-Length`, `Upload-Metadata`,
  `Upload-Offset`, `X-Longshore`
- **Exposed headers:** `Location`, `Upload-Offset`, `Upload-Length`, `Retry-After`

Allow only origins you trust. The required custom headers are what stops other sites from uploading with your users'
cookies, and a permissive CORS policy removes that protection.

## Postgres

Longshore holds no connection during a chunk, so transaction-mode poolers such as PgBouncer work. Python's asyncpg also
needs `statement_cache_size=0` behind one.

In Rust, Longshore runs each query in a transaction, because sqlx is only safe behind such a pooler that way. Do the same in
your own code. sqlx also sends a setting that PgBouncer refuses by default, which
`PgConnectOptions::extra_float_digits(None)` turns off.

## ECS

[`examples/ecs.yaml`](https://github.com/tbdsux/longshore/blob/main/examples/ecs.yaml) is a CloudFormation template that runs any example image as two Fargate tasks
behind a load balancer, with the permissions and lifecycle rule above. It expects an existing VPC and Postgres database.

Create the tables first with [`schema.sql`](/reference/database/) and
[`app.sql`](https://github.com/tbdsux/longshore/blob/main/examples/app.sql). Then store the database URL and deploy:

```bash
aws secretsmanager create-secret --name longshore-database-url --secret-string "postgres://…"
```

```bash
aws cloudformation deploy --stack-name longshore --template-file examples/ecs.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides Image=… VpcId=… PublicSubnets=…,… PrivateSubnets=…,… CertificateArn=… DatabaseUrlSecretArn=… WebOrigin=https://…
```

A rolling deploy cuts the chunks in progress. Clients get an error, wait, ask another task for the offset and continue.
If a task dies without releasing its lock, that takes up to 15 seconds.

---
title: How it works
description: The three steps of an upload, how it resumes, and why it has its own finish request.
---

An upload is a short series of requests, and any of your servers can answer each one.

1. **Create.** The browser sends the route name, input, file name, type and size. The server checks them, calls your
   `authorize` and `onStart`, and answers with an upload ID.
2. **Chunks.** The file follows in requests of 48 MB. The server cuts each one into 8 MB parts, sends a part to your
   storage, saves the new offset in your database, and goes on to the next part.
3. **Finish.** The server completes the file in your storage, checks its size and calls your `onStored`. What you return is the
   client's result.

The create request carries no bytes. If its answer gets lost, all that is left is an empty upload that expires, never a
second copy of the file.

## Resuming

After any failure, the browser asks how many bytes were stored and continues from there. At most the part that was on its
way, up to 8 MB, is sent again.

This works after a dropped connection, a server restart and a deploy, because nothing about an upload lives in a
server's memory. After a page refresh the browser no longer has the file, so the user picks it again. The client
recognizes it by its name, size, type and modification time.

## Why finish is a separate step

Longshore uses the [tus protocol](https://tus.io/protocols/resumable-upload) to move bytes. tus tracks whether the bytes
arrived, not whether your code ran. If the server fails right after the last chunk, a plain tus client reports success
and your code never runs again.

Longshore's client calls finish after the last chunk and repeats it until it has a result. The result is saved with the
upload, so a repeat after a lost response returns the same answer without running `onStored` again.

:::note
`onStored` runs again only if it failed, or if the server died before the result was saved. That is why it must be
[safe to repeat](/guides/hooks/).
:::

## One writer at a time

Two requests for the same upload can meet, for example when a phone switches networks and the server hasn't noticed the
old connection is gone. Each request takes a short lock on the upload in your database and renews it while it works. A new
request asks the old one to let go, which takes about two seconds. The lock of a server that crashed expires after 15.

No database connection stays open during a chunk, so this also works behind PgBouncer.

## What reaches your storage

- The file appears under its key only when finish completes it. A partial upload never looks like a finished file.
- The server picks the key, `uploads/<route>/<upload ID>`. The user's file name is only metadata.
- The browser never talks to the storage. There are no presigned URLs, bucket CORS rules or storage events to set up.

Files can be up to 80 GB, which is 10,000 parts of 8 MB. This works the same in S3, Google Cloud Storage, Azure Blob
Storage, Dropbox and on disk. See [Choose where files go](/guides/storage/) and, for the offsets and locks, [Store
upload progress](/guides/progress/).

---
title: Troubleshooting
description: Fix the problems that come up most often, from hidden CORS headers to uploads stuck at finishing.
---

Server logs have the cause of every 500 and 502. The browser only gets an error code, so start with the log.

## "The Location header is hidden"

Or "The Upload-Offset header is hidden". The page and the server have different origins, and the server doesn't expose
the headers the client needs. Add the [exposed headers](/guides/deploy/#another-origin) to your CORS settings.

## Every chunk fails with 413

Something in front of your server refuses 48 MB bodies. nginx allows 1 MB by default. Raise its limit, or set a smaller
[`chunkSize`](/guides/client/#options) in the client. See [Reverse proxies](/guides/reverse-proxies/) and
[body limits](/guides/deploy/#timeouts-and-body-limits).

If the response body has the code `too_large`, it came from Longshore and the file is over the route's limit.

## Uploads are slow or stop behind a proxy

- **Chunks fail after exactly 60 seconds.** Something limits the time for a whole request. Traefik
  [does this by default](/guides/reverse-proxies/#traefik).
- **Uploads are slow for users far away.** nginx needs a [bigger body buffer](/guides/reverse-proxies/#nginx).
- **Progress jumps ahead and falls back after a lost connection.** The proxy collects whole chunks. Turn off its
  [request buffering](/guides/reverse-proxies/#any-other-proxy).

## A valid file gets `type_not_allowed`

- **The browser declares another type.** It guesses from the file extension and differs between systems. Log `file.type`,
  and add the type to the route.
- **The browser declares nothing.** `file.type` is empty for extensions it doesn't know. Create the file with a type:
  `new File([file], file.name, { type: "video/x-matroska", lastModified: file.lastModified })`. Keep `lastModified`, or the
  upload can't resume after a refresh.
- **The bytes are something else.** A `.mp4` can really be QuickTime. Allow `video/quicktime` too.

## The upload stays at "finishing"

`onStored` is failing or slow. The client tries again for about a minute and then reports `callback_failed`. Check the
log, fix the hook within a week, and the next [cleanup](/guides/cleanup/) finishes the upload.

## Finish returns `storage_failed`

With S3, if the log shows a 403 from `HeadObject`, the parts have disappeared and the server may not list the bucket. S3
then hides the fact that the object is missing. [Allow `s3:ListBucket`](/guides/deploy/#s3) and the upload expires as it
should.

## Uploads fail as soon as a second server runs

If the log says that a `.part` file doesn't exist, the [disk store](/guides/storage/#disk) is writing to a directory that
the servers don't share.

## SvelteKit stores nothing, or answers 403

If every chunk returns `storage_failed`, `BODY_SIZE_LIMIT` is still 512 KB. If the response is "Cross-site POST form
submissions are forbidden", `ORIGIN` doesn't match the address in the browser. See
[SvelteKit](/servers/typescript/#sveltekit).

## `forbidden` halfway through an upload

`authorize` returned a different owner than before, or the user lost access. Return a user ID, not a session ID.

## The client keeps getting `locked`

Another request holds the upload. That is normal for up to 15 seconds after a server crashed. If it goes on, the same
file is being uploaded in two tabs.

In Go, check that your [middleware can be unwrapped](/servers/go/#middleware).

## Uploads start over after a refresh

The client recognizes a file by its name, size, type, modification time and input. A different input, or a browser that
blocks `localStorage`, starts a new upload.

## FastAPI receives every create request twice

`app.mount` redirects `/api/upload` to `/api/upload/`. Add the [`add_route` line](/servers/python/#mount-it).

---
title: Reverse proxies
description: Settings for nginx, Traefik, Caddy, Apache, Cloudflare and any other proxy in front of a Longshore server.
---

The browser sends a file in chunks of 48 MB, and each chunk is one `PATCH` request. Most proxies pass those on as they are.
nginx and Traefik need a few settings first:

| Proxy | What to change |
| --- | --- |
| [nginx](#nginx) | Allow bigger bodies, turn off request buffering and raise the body buffer |
| [Traefik](#traefik) | Raise the time limit of 60 seconds for a whole request |
| [Caddy](#caddy), [Apache](#apache), [Cloudflare](#cloudflare) | Nothing |
| [Any other proxy](#any-other-proxy) | Check the list |

In the examples, your app listens on port 8080 and Longshore is mounted at `/api/upload`.

## nginx

```nginx
location /api/upload {
    proxy_pass http://127.0.0.1:8080;
    client_max_body_size 50m;
    proxy_request_buffering off;
    client_body_buffer_size 1m;
}
```

| Setting | Default | What happens with the default |
| --- | --- | --- |
| `client_max_body_size` | 1 MB | nginx refuses every chunk with a 413 |
| `proxy_request_buffering` | `on` | nginx collects a whole chunk before your app sees any of it. A lost connection then costs up to 48 MB instead of 8 MB, and the progress bar runs ahead |
| `client_body_buffer_size` | 8 or 16 KB | Without request buffering, uploads over HTTP/2 are slow for users far away. With a round trip of 100 ms, we measured about 5 Mbps with the default and 70 Mbps with `1m` |

Don't put a slash or a path after the port in `proxy_pass`. nginx then removes `/api/upload` from the path, and your app answers
404.

Before nginx 1.29.7, also add `proxy_http_version 1.1;`. Otherwise nginx still collects chunks that come without a
`Content-Length`. Browsers always send one, but other tus clients may not.

## Traefik

Since version 2.11.2, Traefik gives a whole request 60 seconds, including its body. A 48 MB chunk only makes that at about
7 Mbps. Slower chunks are cut and the client resumes them, but below about 1.1 Mbps not even one 8 MB part gets through, so the
upload fails. Raise the limit in the static configuration:

```yaml title="traefik.yaml"
entryPoints:
  websecure:
    address: ":443"
    transport:
      respondingTimeouts:
        readTimeout: 10m
```

As a command line flag, that is `--entryPoints.websecure.transport.respondingTimeouts.readTimeout=10m`.

Since version 3.8, you can raise it for the upload path alone, in the dynamic configuration:

```yaml title="dynamic.yaml"
http:
  routers:
    uploads:
      rule: "PathPrefix(`/api/upload`)"
      service: app
      entryPoints: [websecure]
      respondingTimeouts:
        readTimeout: 10m
  services:
    app:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:8080"
```

Leave the `buffering` and `stripPrefix` middlewares off this router.

## Caddy

```text title="Caddyfile"
example.com {
	reverse_proxy /api/upload* 127.0.0.1:8080
}
```

Don't use `handle_path` for the upload path, because it removes the prefix. If your site sets `request_body` with a `max_size`,
allow at least 50 MB.

## Apache

Turn on `mod_proxy` and `mod_proxy_http`. The path has to be the same on both sides:

```apache
ProxyPass /api/upload http://127.0.0.1:8080/api/upload
```

If you turned on HTTP/2, also set `H2WindowSize 1048576`. It makes uploads faster for users far away.

## Cloudflare

The defaults work with chunks of 48 MB:

- **Body size.** The Free and Pro plans allow 100 MB, so keep [`chunkSize`](/guides/client/#options) below that.
- **Request Body Buffering.** Leave it at Standard. With Full, Cloudflare holds back each chunk until all of it has arrived.
- **Time limit.** Cloudflare answers 524 if your app stays silent for 125 seconds. If `onStored` takes longer, the client asks
  again and gets the result once it is ready.

If your own server also runs nginx or Traefik, that one needs its settings from above.

## Any other proxy

- **Body size.** Allow at least one chunk, so 50 MB. The smallest [`chunkSize`](/guides/client/#options) is 8 MB, so a proxy that
  allows less can't work.
- **Request buffering.** Turn it off. If you can't, set `chunkSize` to 8 MB, so that a lost connection never costs more than
  that.
- **Time limits.** A limit on silence can stay at 60 seconds. A limit on the whole request has to fit a chunk on a slow
  connection. With 10 minutes, 0.7 Mbps is enough for 48 MB.
- **Path.** Pass on the full path, with `/api/upload` in it.
- **Methods and headers.** Let `GET`, `POST`, `PATCH`, `HEAD`, `DELETE` and `OPTIONS` through, with all their headers. Firewalls
  may block `PATCH`, `DELETE` or the content type `application/offset+octet-stream`.
- **Rules by method.** As tus requires, the header `X-HTTP-Method-Override` replaces the method of any request, even a `GET`. If
  the proxy itself allows or blocks requests by their method, let it remove this header. Longshore's client never sends it.
- **Cache.** Leave the upload path out of it. Some caches, such as the one in nginx, turn `HEAD` into `GET`, which your app
  answers with 404.

For load balancers, see also [Timeouts and body limits](/guides/deploy/#timeouts-and-body-limits).

You don't need:

- **Sticky sessions.** Progress and locks are in your database, so each request can go to another server. Servers that use
  the [disk store](/guides/storage/#disk) have to share the directory, and SQLite only works on one machine.
- **`X-Forwarded-*` headers.** Longshore only answers with paths, never with a host or `https`. Your framework may still want
  them, for redirects or its own checks.

## Test it

This sends a 48 MB chunk for an upload that doesn't exist:

```bash
head -c 50331648 /dev/zero | curl -i -X PATCH --data-binary @- \
  -H "Tus-Resumable: 1.0.0" -H "Upload-Offset: 0" -H "Content-Type: application/offset+octet-stream" \
  https://example.com/api/upload/00000000-0000-0000-0000-000000000000
```

curl may print `100 Continue` first. The answer comes after it:

| Answer | Meaning |
| --- | --- |
| 404 with `{"error":{"code":"not_found",…}}` | The chunk reached Longshore, so size, method and path are fine |
| 413 | The proxy's body limit is too low |
| 403 or 405 | A firewall or the proxy blocks `PATCH` |
| Any other 404 | The proxy changed the path, or sent the request to another app |

When Longshore refuses a chunk that is still being sent, some proxies close the connection or answer 502 themselves, as nginx
1.27 does. The network tab then shows a failed request without the reason. The client asks for the offset next, and gets the
reason or continues from there.

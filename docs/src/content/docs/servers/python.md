---
title: Python server
description: Every option of the Python server, and how to mount it in FastAPI, Starlette and other ASGI apps.
---

```bash
pip install longshore-py
```

It needs Python 3.11 or later and imports as `longshore_py`. It is async and ASGI only, which covers FastAPI, Starlette
and Django under ASGI. WSGI apps such as Flask don't work. The [quickstart](/start/quickstart/) shows a complete setup.

## `Longshore(...)`

| Argument | Notes |
| --- | --- |
| `store` | `S3Store`, `GcsStore`, `AzureStore`, `DropboxStore` or `DiskStore`. See [Choose where files go](/guides/storage/) |
| `state` | `PostgresState`, `MysqlState`, `SqliteState`, `MongodbState` or `RedisState`. See [Store upload progress](/guides/progress/) |
| `max_concurrent` | Requests with file bytes at once in this process. Default 20 |

| Method | Notes |
| --- | --- |
| `route(name, *, max_size, types)` | Decorator that registers a `Route` class |
| `asgi(base_path="")` | The ASGI app |
| `await cleanup(older_than="24h")` | Runs [cleanup](/guides/cleanup/) and returns the counts |
| `schema()` | The schema for `longshore generate`, as a dictionary |

## Routes

Subclass `Route[Input, Result]` with two Pydantic types, or anything else a `TypeAdapter` accepts. `authorize` and
`on_stored` are required, and every hook is `async`.

- Use `Route[None, Result]` for a route without input.
- Set `public = True` on the class to let anyone upload. It can't have an `authorize` too.
- A mistake fails when the class is registered, so it stops your app at startup.

## Storage and state

`S3Store` passes other options to the boto3 client, such as `endpoint_url` or `config`. Call `await store.close()` when
the app shuts down.

`PostgresState` takes an `asyncpg` pool, or a function that returns one. Use the function when the pool is created in
your app's lifespan, after the module is imported:

```python
uploads = Longshore(store=store, state=PostgresState(lambda: pool))
```

Behind PgBouncer in transaction mode, create the pool with `statement_cache_size=0`.

## Mount it

```python
app.add_route("/api/upload", uploads.asgi("/api/upload"))
app.mount("/api/upload", uploads.asgi())
```

FastAPI and Starlette need both lines. `mount` alone answers `/api/upload` with a redirect to `/api/upload/`, which sends
every create request twice and breaks behind a load balancer that ends TLS.

If Longshore answers before the whole chunk has arrived, it reads the rest for up to 60 seconds before the request ends.
Middleware that measures time counts that too.

In an ASGI app without mounting, send every path under `/api/upload` to `uploads.asgi("/api/upload")`.

:::caution
Don't block the event loop in a hook. Longshore renews its lock from the same loop, and a lock that isn't renewed for 15
seconds is lost.
:::

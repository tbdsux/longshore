---
title: Test your app
description: Test hooks and authorization without cloud storage.
---

## TypeScript

`longshore/testing` keeps files and upload state in memory. The handler takes a standard `Request`, so tests need no
server either.

```ts title="uploads.test.ts"
import { createLongshore } from "longshore";
import { memoryState, memoryStore } from "longshore/testing";
import { expect, test } from "vitest";
import { routes } from "./uploads";

test("a finished upload is marked ready", async () => {
  const store = memoryStore();
  const uploads = createLongshore({ basePath: "/api/upload", store, state: memoryState(), routes });
  const file = new TextEncoder().encode("\0\0\0\x20ftypisom");
  const auth = { Authorization: "Bearer test-user" };

  const created = await uploads.handler(
    new Request("http://test/api/upload", {
      method: "POST",
      headers: {
        ...auth,
        "Tus-Resumable": "1.0.0",
        "Content-Type": "application/offset+octet-stream",
        "Upload-Length": String(file.length),
        "Upload-Metadata": `route ${btoa("video")},filetype ${btoa("video/mp4")},input ${btoa('{"projectId":"p1"}')}`,
      },
      body: file,
    }),
  );
  expect(created.status).toBe(201);

  const finished = await uploads.handler(
    new Request(`http://test${created.headers.get("Location")}/finish`, {
      method: "POST",
      headers: { ...auth, "X-Longshore": "1" },
    }),
  );
  expect(await finished.json()).toMatchObject({ data: { fileId: expect.any(String) } });
  expect(store.objects.size).toBe(1);
});
```

Export your `routes` object on its own, so that the app and its tests can share it.

To check that `onStored` is safe to repeat, let it fail once and send finish again. The second answer should be the normal
result.

## Python, Go and Rust

Neither files nor progress need a server in tests. Use the [disk store](/guides/storage/#disk) with a temporary directory and
[SQLite](/guides/progress/#sqlite) with a temporary file, and send the same requests as above. You can also call a hook
directly with an upload that you build yourself.

Create the table in that file first, with [`schema.sqlite.sql`](/reference/database/#sqlite). In Python:

```python title="conftest.py"
import sqlite3
from pathlib import Path

import pytest
from longshore_py import Longshore
from longshore_py.disk import DiskStore
from longshore_py.sqlite import SqliteState


@pytest.fixture
def uploads(tmp_path: Path) -> Longshore:
    database = tmp_path / "test.db"
    connection = sqlite3.connect(database)
    connection.executescript(Path("migrations/schema.sqlite.sql").read_text())
    connection.close()

    return Longshore(store=DiskStore(tmp_path / "files"), state=SqliteState(database))
```

If your hooks use your own database, they need that one too, for example in a container.

## With S3 or Azure

To test against a real storage API, run one in a container, as Longshore's own tests do:

```yaml title="compose.yaml"
services:
  s3:
    image: versity/versitygw:v1.12.0
    command: ["posix", "/data"]
    environment: { ROOT_ACCESS_KEY: longshore, ROOT_SECRET_KEY: longshore-secret }
    ports: ["127.0.0.1:7070:7070"]
    volumes: ["s3:/data"]
  azure:
    image: mcr.microsoft.com/azure-storage/azurite:3.38.0
    command: ["azurite-blob", "--blobHost", "0.0.0.0", "--skipApiVersionCheck"]
    ports: ["127.0.0.1:10000:10000"]
volumes:
  s3:
```

For S3, point the client at `http://127.0.0.1:7070` with path-style addressing and create a bucket. For Azure, use
[Azurite's account](https://learn.microsoft.com/azure/storage/common/storage-connect-azurite) and create a container.

Google Cloud Storage has no emulator with multipart uploads, so test that one with a real bucket. Dropbox has none at
all, so use a second app with its own folder.

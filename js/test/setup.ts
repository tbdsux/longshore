import { z } from "zod";
import { createLongshore, type Longshore, Reject, route } from "../src/index.ts";
import { memoryState, memoryStore } from "../src/testing.ts";

export const MB = 1024 * 1024;

export function video(size: number, name = "a.mp4"): File {
  const bytes = new Uint8Array(size).fill(7);
  bytes.set(new TextEncoder().encode("\0\0\0\x20ftypisom"));

  return new File([bytes], name, { type: "video/mp4", lastModified: 1 });
}

/** A server in memory. `calls` lists the hooks that ran, and `failStored` makes `onStored` fail that many times. */
export function createServer() {
  const store = memoryStore();
  const test = { store, calls: [] as string[], failStored: 0, uploads };
  function uploads() {
    return longshore;
  }

  const longshore = createLongshore({
    basePath: "/api/upload",
    store,
    state: memoryState(),
    routes: {
      video: route({
        maxSize: "100MB",
        types: ["video/mp4"],
        input: z.object({ projectId: z.string(), due: z.coerce.date().optional() }),
        authorize: ({ req }) => {
          const owner = req.headers.get("authorization");

          if (!owner) throw new Reject(401);

          return { owner };
        },
        onStart: () => void test.calls.push("start"),
        onStored: ({ uploadId, input, file }) => {
          test.calls.push("stored");

          if (test.failStored-- > 0) throw new Error("onStored failed");

          return { fileId: uploadId, size: file.size, due: input.due };
        },
        onFailed: ({ reason }) => void test.calls.push(`failed:${reason}`),
      }),
      avatar: route({ maxSize: 1000, types: ["image/png"], authorize: "public", onStored: () => {} }),
    },
  });

  return test;
}

export type Uploads = ReturnType<ReturnType<typeof createServer>["uploads"]>;

export interface Call {
  method: string;
  path: string;
  size: number;
}

/**
 * Sends the client's XMLHttpRequest calls straight to a handler. `intercept` can drop a request before the server
 * sees it ("before"), or lose the response after the server is done ("after").
 */
export function installXhr(server: Longshore<any>, intercept: (call: Call) => "before" | "after" | void | Promise<void> = () => {}) {
  const calls: Call[] = [];
  class FakeXhr {
    status = 0;
    responseText = "";
    withCredentials = false;
    upload: { onprogress?: (event: { loaded: number }) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    onloadend?: () => void;
    #method = "";
    #url = "";
    #headers = new Headers();
    #response?: Response;
    #aborted = false;

    open(method: string, url: string) {
      this.#method = method;
      this.#url = `http://test${url}`;
    }
    setRequestHeader(name: string, value: string) {
      this.#headers.append(name, value); // Like a browser, which sends both values.
    }
    getResponseHeader(name: string) {
      return this.#response!.headers.get(name);
    }
    abort() {
      this.#aborted = true;
      this.onabort?.();
      this.onloadend?.();
    }
    async send(body?: Blob) {
      const call = { method: this.#method, path: new URL(this.#url).pathname.slice("/api/upload".length), size: body?.size ?? 0 };
      calls.push(call);
      const lost = await intercept(call);

      if (this.#aborted) return;

      if (lost !== "before") {
        const bytes = body && new Uint8Array(await body.arrayBuffer());
        this.#response = await server.handler(new Request(this.#url, { method: this.#method, headers: this.#headers, body: bytes }));
      }

      if (this.#aborted) return;

      if (lost) this.onerror?.();
      else {
        this.upload.onprogress?.({ loaded: call.size });
        this.status = this.#response!.status;
        this.responseText = await this.#response!.text();
        this.onload?.();
      }

      this.onloadend?.();
    }
  }
  Object.assign(globalThis, { XMLHttpRequest: FakeXhr });

  return calls;
}

export function installStorage(): Map<string, string> {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });

  return values;
}

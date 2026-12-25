import { PART_SIZE, type Store } from "./store.ts";

export interface DropboxOptions {
  appKey: string;
  appSecret: string;
  /** Belongs to the account that gets the files. Comes from an authorization with `token_access_type=offline`. */
  refreshToken: string;
  /** Replaces both `https://api.dropboxapi.com` and `https://content.dropboxapi.com`, for a proxy or tests. */
  endpoint?: string;
}

class DropboxError extends Error {
  status: number;
  /** Seconds to wait before the next try, or 0 if Dropbox didn't say. */
  retryAfter: number;
  /** Starts with the reason, such as `path/not_found/`, and ends in a random number of dots. */
  summary = "";
  correctOffset: number | undefined;

  constructor(reply: Response, body: string) {
    super(`Dropbox answered ${reply.status}: ${body}`);
    this.status = reply.status;
    this.retryAfter = Number(reply.headers.get("retry-after")) || 0;

    // Only this status always comes with JSON.
    if (reply.status === 409) {
      const { error_summary, error } = JSON.parse(body);
      this.summary = error_summary;
      this.correctOffset = error?.correct_offset;
    }
  }
}

function isTemporary(error: unknown): boolean {
  // fetch throws a TypeError when the connection fails.
  if (!(error instanceof DropboxError)) return error instanceof TypeError;

  return error.status === 408 || error.status === 429 || error.status >= 500 || error.summary.includes("too_many_write_operations");
}

/** Stores files in one Dropbox account. */
export function dropbox({ appKey, appSecret, refreshToken, endpoint }: DropboxOptions): Store {
  const api = endpoint ?? "https://api.dropboxapi.com";
  const content = endpoint ?? "https://content.dropboxapi.com";
  let token: Promise<string> | undefined;
  let renewAt = 0;

  /** Sends a request, up to three times if Dropbox is briefly unavailable. Every step can safely run twice. */
  async function send(url: string, headers: Record<string, string>, body: BodyInit, signal?: AbortSignal): Promise<string> {
    for (let wait = 500; ; wait *= 2) {
      try {
        // A request that hangs would keep the upload locked.
        const timeout = AbortSignal.timeout(300_000);
        const reply = await fetch(url, { method: "POST", headers, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        const text = await reply.text();

        if (!reply.ok) throw new DropboxError(reply, text);

        return text;
      } catch (error) {
        if (wait > 1000 || !isTemporary(error)) throw error;

        const seconds = error instanceof DropboxError ? error.retryAfter : 0;
        // The client tries again too, so a long wait isn't worth holding the lock for.
        await new Promise((done) => setTimeout(done, Math.min(seconds * 1000, 10_000) || wait));
      }
    }
  }

  async function newToken(): Promise<string> {
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: appKey, client_secret: appSecret });
    const { access_token, expires_in } = JSON.parse(await send(`${api}/oauth2/token`, {}, form));
    renewAt = Date.now() + (expires_in - 300) * 1000;

    return access_token;
  }

  async function authorization(): Promise<string> {
    if (Date.now() >= renewAt) {
      // Requests that come in meanwhile wait for the same token.
      renewAt = Infinity;
      token = newToken();
      token.catch(() => { renewAt = 0; });
    }

    return `Bearer ${await token}`;
  }

  const call = async (name: string, path: string) =>
    send(`${api}/2/files/${name}`, { Authorization: await authorization(), "Content-Type": "application/json" }, JSON.stringify({ path }));
  const upload = async (name: string, arg: object, body: Uint8Array = new Uint8Array(), signal?: AbortSignal) =>
    send(
      `${content}/2/files/upload_session/${name}`,
      // A header can only be ASCII, which keys and session IDs are.
      { Authorization: await authorization(), "Content-Type": "application/octet-stream", "Dropbox-API-Arg": JSON.stringify(arg) },
      body as BodyInit,
      signal,
    );
  const ignore = (...reasons: string[]) => (error: unknown) => {
    if (!(error instanceof DropboxError && reasons.some((reason) => error.summary.startsWith(reason)))) throw error;
  };

  return {
    async create() {
      return JSON.parse(await upload("start", {})).session_id;
    },
    async putPart(_key, session_id, number, body, signal) {
      const offset = (number - 1) * PART_SIZE;
      const end = offset + body.length;
      await upload("append_v2", { cursor: { session_id, offset } }, body, signal).catch((error) => {
        // Dropbox already has this part, but the answer or the saved offset was lost.
        if (!(error instanceof DropboxError && error.correctOffset === end)) throw error;
      });

      // Dropbox needs the size of the file at the end. The ETag of the last part carries it there.
      return String(end);
    },
    async complete(key, session_id, parts) {
      const cursor = { session_id, offset: Number(parts.at(-1)!.etag) };
      await upload("finish", { cursor, commit: { path: `/${key}` } }).catch(ignore("lookup_failed/not_found", "lookup_failed/closed", "path/conflict"));
    },
    async size(key) {
      const metadata = await call("get_metadata", `/${key}`).catch(ignore("path/not_found"));

      return metadata ? JSON.parse(metadata).size : null;
    },
    // Dropbox can't drop a session. It expires after a week.
    async abort() {},
    async delete(key) {
      await call("delete_v2", `/${key}`).catch(ignore("path_lookup/not_found"));
    },
  };
}

// The part of Dropbox that Longshore uses: upload sessions, two calls for finished files, and the token endpoint. Bytes go
// to a directory, where an unfinished session is a file named after its ID.
// https://docs.dropboxapi.com/dropbox-api/api-reference/user-endpoints/files/upload-session-start
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";

const APP = { DROPBOX_APP_KEY: "conformance-key", DROPBOX_APP_SECRET: "conformance-secret", DROPBOX_REFRESH_TOKEN: "conformance-refresh" };
interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body: string;
}
const json = (value: unknown, status = 200): Reply => ({ status, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
/** Every failure of a call is a 409. The summary ends in a random number of dots, as in Dropbox. */
const refuse = (reason: string, error: object = {}) => json({ error_summary: `${reason}/${".".repeat(Math.random() * 4)}`, error }, 409);

/** Starts the server and returns the variables that apps need. */
export async function startDropbox(directory: string) {
  const path = (name: string) => `${directory}/${name}`;
  const tokens = new Set<string>();
  const finished = new Set<string>();
  /** Requests that failed once, as if Dropbox was briefly unavailable. Trying again must work. */
  const failed = new Set<string>();
  let requests = 0;

  function token(req: http.IncomingMessage, body: Buffer): Reply {
    const form = new URLSearchParams(body.toString());
    const basic = Buffer.from(req.headers.authorization?.replace("Basic ", "") ?? "", "base64").toString();
    const client = basic || `${form.get("client_id")}:${form.get("client_secret")}`;

    if (client !== `${APP.DROPBOX_APP_KEY}:${APP.DROPBOX_APP_SECRET}`) return json({ error: "invalid_client" }, 400);

    if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== APP.DROPBOX_REFRESH_TOKEN) return json({ error: "invalid_grant" }, 400);

    const access_token = `token-${tokens.size}`;
    tokens.add(access_token);

    // Barely longer than the five minutes that stores keep in reserve, so they get many tokens during a run.
    return json({ access_token, token_type: "bearer", expires_in: 302 });
  }

  /** Runs one call. Nothing here waits, so two requests can't change a session at the same time. */
  function call(name: string, arg: any, body: Buffer): Reply {
    switch (name) {
      case "upload_session/start": {
        const session_id = `session-${crypto.randomUUID()}`;
        writeFileSync(path(session_id), body, { flag: "wx" });

        return json({ session_id });
      }

      case "upload_session/append_v2":
      case "upload_session/finish": {
        const { session_id, offset } = arg.cursor;
        const lookup = name === "upload_session/finish" ? "lookup_failed/" : "";

        if (finished.has(session_id)) return refuse(`${lookup}closed`);

        if (!existsSync(path(session_id))) return refuse(`${lookup}not_found`);

        const correct_offset = statSync(path(session_id)).size;
        const wrong = { ".tag": "incorrect_offset", correct_offset };

        if (offset !== correct_offset) return refuse(`${lookup}incorrect_offset`, lookup ? { ".tag": "lookup_failed", lookup_failed: wrong } : wrong);

        appendFileSync(path(session_id), body);

        if (!lookup) return json(null);

        const { path: to } = arg.commit;

        if (existsSync(path(to))) return refuse("path/conflict/file");

        mkdirSync(dirname(path(to)), { recursive: true });
        renameSync(path(session_id), path(to));
        finished.add(session_id);

        return json({ path_lower: to.toLowerCase(), size: correct_offset + body.length });
      }

      case "get_metadata":
        return existsSync(path(arg.path)) ? json({ ".tag": "file", size: statSync(path(arg.path)).size }) : refuse("path/not_found");
      case "delete_v2":
        if (!existsSync(path(arg.path))) return refuse("path_lookup/not_found");

        rmSync(path(arg.path));

        return json({ metadata: { ".tag": "file" } });
      default:
        return { status: 400, body: `Unknown API function: ${name}` };
    }
  }

  function answer(req: http.IncomingMessage, body: Buffer): Reply {
    if (req.method !== "POST") return { status: 405, body: "Method not allowed" };

    if (req.url === "/oauth2/token") return token(req, body);

    if (!tokens.has(req.headers.authorization?.replace("Bearer ", "") ?? "")) return json({ error_summary: "invalid_access_token/" }, 401);

    const name = req.url!.replace("/2/files/", "");
    const upload = name.startsWith("upload_session/");
    const type = upload ? "application/octet-stream" : "application/json";

    if (req.headers["content-type"] !== type) return { status: 400, body: `Bad HTTP "Content-Type" header, expecting "${type}"` };

    const arg = upload ? String(req.headers["dropbox-api-arg"]) : body.toString();

    if (++requests % 5 || failed.has(name + arg)) return call(name, JSON.parse(arg), upload ? body : Buffer.alloc(0));

    failed.add(name + arg);

    switch ((requests / 5) % 4) {
      case 0:
        // The work is done, but the answer is lost.
        call(name, JSON.parse(arg), upload ? body : Buffer.alloc(0));

        return { status: 500, body: "Internal server error" };
      case 1:
        return { ...json({ error_summary: "too_many_requests/", error: { reason: { ".tag": "too_many_requests" }, retry_after: 1 } }, 429), headers: { "Retry-After": "1" } };
      case 2:
        return name === "upload_session/finish" ? refuse("too_many_write_operations") : { status: 503, body: "Service unavailable" };
      default:
        return { status: 503, body: "Service unavailable" };
    }
  }

  mkdirSync(directory);
  const server = http.createServer(async (req, res) => {
    // A server that is killed takes its connection with it.
    const chunks = await req.toArray().catch(() => undefined);

    if (!chunks) return;

    const { status, headers, body } = answer(req, Buffer.concat(chunks));
    res.writeHead(status ?? 200, headers).end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

  return { ...APP, DROPBOX_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

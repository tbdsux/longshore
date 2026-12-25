import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, onTestFinished, test } from "vitest";
import { dropbox } from "../src/dropbox.ts";

/** A store whose requests go to `listener`, except the one for a token. */
async function serve(listener: RequestListener) {
  const server = createServer((req, res) => {
    if (req.url === "/oauth2/token") return res.end(JSON.stringify({ access_token: "t", expires_in: 14_400 }));

    listener(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });

  return dropbox({ appKey: "k", appSecret: "s", refreshToken: "r", endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
}

test("dropbox sends a part again after the connection dropped", async () => {
  const bodies: string[] = [];
  const store = await serve(async (req, res) => {
    bodies.push(Buffer.concat(await req.toArray()).toString());

    if (bodies.length === 1) return req.socket.destroy();

    res.end("null");
  });
  expect(await store.putPart("k", "session", 1, Buffer.from("part"), new AbortController().signal)).toBe("4");
  expect(bodies).toEqual(["part", "part"]);
});

test("dropbox stops a part at once when it is aborted", async () => {
  let requests = 0;
  const abort = new AbortController();
  const store = await serve(() => {
    requests++;
    abort.abort();
  });
  await expect(store.putPart("k", "session", 1, Buffer.from("part"), abort.signal)).rejects.toThrow("aborted");
  // A second try would come after half a second.
  await new Promise((done) => setTimeout(done, 700));
  expect(requests).toBe(1);
});

// Slow tests. The last one kills a server, so run.ts starts a fresh set for this file.
import { execFileSync } from "node:child_process";
import { afterAll, expect, test } from "vitest";
import { close, finish, head, MB, mp4, object, openPatch, patch, row, servers, sha256, sleep, start, until } from "./helpers.ts";

afterAll(close);

const rss = (pid: number) => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" })) / 1024;

test("a chunk that hardly arrives loses its slot, and one that is only slow doesn't", { timeout: 120_000 }, async () => {
  const KB = 1024;
  const file = mp4(800 * KB);

  await Promise.all(
    servers.map(async ({ name, url }) => {
      const [stuck, slow] = [await start({ size: file.length }), await start({ size: file.length })];
      const [trickle, steady] = [openPatch(stuck, 0, file.length, url), openPatch(slow, 0, file.length, url)];
      const started = Date.now();
      let seconds = 0;
      void trickle.status.then(() => (seconds = (Date.now() - started) / 1000));

      // 10 KB/s is enough, even though the whole chunk takes longer than a minute.
      for (let sent = 0; sent < file.length; sent += 50 * KB) {
        if (!seconds) void trickle.write(Buffer.from("x"));

        void steady.write(file.subarray(sent, sent + 50 * KB));
        await sleep(5000);
      }

      expect([502, 0], name).toContain(await trickle.status);
      expect(seconds, name).toBeGreaterThan(55);
      expect(seconds, name).toBeLessThan(70);
      expect(await row(stuck), name).toMatchObject({ status: "uploading", stored_bytes: "0", lock_token: null });
      expect(await steady.status, name).toBe(204);
      expect((await finish(slow)).status, name).toBe(200);
      expect(await object(slow), name).toBe(sha256(file));
    }),
  );
});

test("500 MB survives a server killed mid-chunk, within 100 MB of extra memory", { timeout: 120_000 }, async () => {
  const file = mp4(500 * MB);
  const CHUNK = 48 * MB;
  const [doomed, ...rest] = [...servers].reverse() as [(typeof servers)[number], ...typeof servers];
  const id = await start({ size: file.length, url: doomed.url });

  // Warm up first, so runtimes that grow their heap once are not blamed for it.
  let offset = 0;
  let turn = 0;
  const next = async (list: typeof servers) => {
    const res = await patch(id, offset, file.subarray(offset, offset + CHUNK), { url: list[turn++ % list.length]!.url });

    if (res.status === 423) await new Promise((done) => setTimeout(done, 500));
    else expect(res.status, JSON.stringify(res.json)).toBe(204);

    if (res.status === 204) offset = res.offset;
  };

  for (let i = 0; i < servers.length; i++) await next(servers);

  const before = new Map(servers.map(({ pid }) => [pid, rss(pid)]));
  const peak = new Map(before);
  const sampler = setInterval(() => {
    for (const { pid } of rest) peak.set(pid, Math.max(peak.get(pid)!, rss(pid)));
  }, 100);

  const cut = openPatch(id, offset, CHUNK, doomed.url);
  void cut.write(file.subarray(offset, offset + 20 * MB));
  await until(() => row(id), (r) => Number(r.stored_bytes) >= offset + 8 * MB);
  process.kill(doomed.pid, "SIGKILL");
  expect(await cut.status).toBe(0);

  offset = (await head(id, { url: rest[0]!.url })).offset;

  while (offset < file.length) await next(rest);

  clearInterval(sampler);
  expect((await finish(id, { url: rest[0]!.url })).status).toBe(200);
  expect(await object(id)).toBe(sha256(file));

  for (const { name, pid } of rest) {
    const growth = peak.get(pid)! - before.get(pid)!;
    process.stderr.write(`${name}: ${before.get(pid)!.toFixed(0)} MB before, grew ${growth.toFixed(0)} MB\n`);
    expect(growth, name).toBeLessThan(100);
  }
});

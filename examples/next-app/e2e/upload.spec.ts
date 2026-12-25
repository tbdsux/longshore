import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import pg from "pg";

const MB = 1024 * 1024;
const SIZE = 120 * MB;
const CHUNK = 48 * MB;
const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://longshore:longshore@127.0.0.1:55432/longshore",
  allowExitOnIdle: true,
});

const path = join(mkdtempSync(join(tmpdir(), "longshore-")), "video.mp4");
const bytes = Buffer.alloc(SIZE, 7);
bytes.write("\0\0\0\x20ftypisom", 0, "latin1");
writeFileSync(path, bytes);

/** Records upload requests, and lets a test act on the nth chunk. */
async function watch(page: Page, onChunk: (n: number) => Promise<"continue" | "drop" | "hold"> = async () => "continue") {
  const log: string[] = [];
  let chunks = 0;
  await page.route("**/api/upload/**", async (route) => {
    const request = route.request();

    if (request.method() === "OPTIONS") return route.continue();

    log.push(request.method() + (request.method() === "PATCH" ? ` ${Number(request.headers()["upload-offset"]) / MB}` : ""));
    const action = request.method() === "PATCH" ? await onChunk(++chunks) : "continue";

    if (action === "continue") await route.continue();

    if (action === "drop") await route.abort("internetdisconnected");
  });

  return log;
}

const pick = (page: Page) => page.getByLabel(/MP4 or MOV/).setInputFiles(path);
// The "Compiling..." badge of `next dev` has the same role, but it is a span.
const status = (page: Page) => page.locator("p[role=status]");

async function expectStored(page: Page) {
  await expect(status(page)).toHaveText(/^done: /, { timeout: 45_000 });
  const id = (await status(page).textContent())!.replace("done: ", "");
  const { rows } = await db.query("select f.status, f.size, count(j.id)::int as jobs from files f left join jobs j on j.id = f.id::text where f.id = $1 group by f.id", [id]);
  expect(rows).toEqual([{ status: "ready", size: String(SIZE), jobs: 1 }]);
}

test("uploads with progress", async ({ page }) => {
  await page.goto("/");
  const log = await watch(page);
  await pick(page);
  await expect(page.getByLabel("Upload progress")).toBeVisible();
  await expectStored(page);
  expect(log).toEqual(["PATCH 0", "PATCH 48", "PATCH 96", "POST"]);
  await expect(page.getByLabel("Upload progress")).toHaveJSProperty("value", 1);
});

test("resumes after going offline", async ({ page, context }) => {
  await page.goto("/");
  const log = await watch(page, async (n) => {
    if (n !== 2) return "continue";

    await context.setOffline(true);

    return "drop";
  });
  await pick(page);
  await expect.poll(() => log.length).toBe(2);
  await page.waitForTimeout(1500);
  await expect(status(page)).toHaveText("uploading");
  expect(log).toEqual(["PATCH 0", "PATCH 48"]);
  await context.setOffline(false);
  await expectStored(page);
  expect(log).toEqual(["PATCH 0", "PATCH 48", "HEAD", "PATCH 48", "PATCH 96", "POST"]);
});

test("resumes after a refresh", async ({ page }) => {
  await page.goto("/");
  const log = await watch(page, async (n) => (n === 2 ? "hold" : "continue"));
  await pick(page);
  await expect.poll(() => log.length).toBe(2);
  await page.reload();
  log.length = 0;
  await pick(page);
  await expectStored(page);
  expect(log).toEqual(["HEAD", "PATCH 48", "PATCH 96", "POST"]);
});

test("pauses, resumes and cancels", async ({ page }) => {
  await page.goto("/");
  const log = await watch(page, async (n) => (n === 2 || n === 4 ? "hold" : "continue"));
  await pick(page);
  await expect.poll(() => log.length).toBe(2);
  const id = await page.evaluate(() => Object.values(localStorage)[0]);
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(status(page)).toHaveText("paused");
  await page.getByRole("button", { name: "Resume" }).click();
  await expect.poll(() => log).toEqual(["PATCH 0", "PATCH 48", "HEAD", "PATCH 48", "PATCH 96"]);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(status(page)).toHaveText("idle");
  await expect.poll(() => log.at(-1)).toBe("DELETE");
  await expect.poll(async () => (await db.query("select reason from files where id = $1", [id])).rows[0].reason).toBe("cancelled");
});

test("explains a file that isn't allowed", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel(/MP4 or MOV/).setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await expect(page.getByRole("alert").filter({ hasText: "file type" })).toBeVisible();
});

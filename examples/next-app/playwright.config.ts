import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 3000);
const url = (offset: number) => `http://localhost:${port + offset}`;
// The other apps show the same page, but upload to the Hono example on another origin. Browsers differ only in the
// client, which all apps share, so one browser is enough for them.
const others = ["vue", "svelte", "solid"].map((name, i) => ({ name, offset: i + 1 }));
const api = 4;

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  // A 48 MB chunk can take a while on a busy machine.
  expect: { timeout: 30_000 },
  fullyParallel: true,
  use: { baseURL: url(0) },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    { name: "firefox", use: devices["Desktop Firefox"] },
    { name: "webkit", use: devices["Desktop Safari"] },
    ...others.map(({ name, offset }) => ({ name, use: { ...devices["Desktop Chrome"], baseURL: url(offset) } })),
  ],
  webServer: [
    { command: `npm run dev -- --port ${port}`, url: url(0), reuseExistingServer: true },
    {
      command: "node --env-file=../local.env server.ts",
      cwd: "../hono-ecs",
      env: { PORT: String(port + api), WEB_ORIGIN: "*" },
      url: `${url(api)}/health`,
      reuseExistingServer: true,
    },
    ...others.map(({ name, offset }) => ({
      command: `npx vite build && npx vite preview --port ${port + offset}`,
      cwd: `../${name}-app`,
      env: { VITE_UPLOAD_ENDPOINT: `${url(api)}/api/upload` },
      url: url(offset),
      reuseExistingServer: true,
    })),
  ],
});

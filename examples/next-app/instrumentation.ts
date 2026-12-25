/** Runs cleanup every five minutes. On several servers this is safe, because each upload is locked first. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { uploads } = await import("@/lib/uploads");
  setInterval(() => uploads.cleanup({ olderThan: "24h" }).catch(console.error), 5 * 60_000).unref();
}

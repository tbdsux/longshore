<script module lang="ts">
  import { createUploadHook } from "longshore/svelte";
  import type { Uploads } from "./uploads.gen";

  const useUpload = createUploadHook<Uploads>({
    endpoint: import.meta.env.VITE_UPLOAD_ENDPOINT ?? "http://localhost:8080/api/upload",
    headers: { Authorization: "Bearer demo" },
  });
</script>

<script lang="ts">
  let { projectId }: { projectId: string } = $props();
  const { upload, progress, status, error, pause, resume, cancel } = useUpload("video");
  let fileId = $state<string>();
  const running = $derived(["uploading", "paused", "finishing"].includes($status));

  async function onPick(event: Event & { currentTarget: HTMLInputElement }) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";

    if (!file) return;

    fileId = undefined;

    try {
      fileId = (await upload(file, { projectId })).fileId;
    } catch {
      // `error` already holds the reason.
    }
  }
</script>

<p>
  <label>
    MP4 or MOV, up to 500 MB
    <input type="file" accept="video/mp4,video/quicktime" disabled={running} onchange={onPick} />
  </label>
</p>
{#if $status !== "idle"}<progress value={$progress} aria-label="Upload progress"></progress>{/if}
<p role="status">{$status}{fileId ? `: ${fileId}` : ""}</p>
{#if $error}<p role="alert">{$error.message}</p>{/if}
{#if $status === "uploading"}<button onclick={pause}>Pause</button>{/if}
{#if $status === "paused"}<button onclick={resume}>Resume</button>{/if}
{#if running}<button onclick={cancel}>Cancel</button>{/if}

import { createUploadHook } from "longshore/solid";
import { createSignal, Show } from "solid-js";
import type { Uploads } from "./uploads.gen";

const useUpload = createUploadHook<Uploads>({
  endpoint: import.meta.env.VITE_UPLOAD_ENDPOINT ?? "http://localhost:8080/api/upload",
  headers: { Authorization: "Bearer demo" },
});

export function VideoPicker(props: { projectId: string }) {
  const { upload, progress, status, error, pause, resume, cancel } = useUpload("video");
  const [fileId, setFileId] = createSignal<string>();
  const running = () => ["uploading", "paused", "finishing"].includes(status());

  async function onPick(file: File) {
    setFileId(undefined);

    try {
      setFileId((await upload(file, { projectId: props.projectId })).fileId);
    } catch {
      // `error` already holds the reason.
    }
  }

  return (
    <>
      <p>
        <label>
          MP4 or MOV, up to 500 MB{" "}
          <input
            type="file"
            accept="video/mp4,video/quicktime"
            disabled={running()}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";

              if (file) void onPick(file);
            }}
          />
        </label>
      </p>
      <Show when={status() !== "idle"}><progress value={progress()} aria-label="Upload progress" /></Show>
      <p role="status">{status()}{fileId() && `: ${fileId()}`}</p>
      <Show when={error()}><p role="alert">{error()?.message}</p></Show>
      <Show when={status() === "uploading"}><button onClick={pause}>Pause</button></Show>
      <Show when={status() === "paused"}><button onClick={resume}>Resume</button></Show>
      <Show when={running()}><button onClick={cancel}>Cancel</button></Show>
    </>
  );
}

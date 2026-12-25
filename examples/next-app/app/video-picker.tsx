"use client";

import { createUploadHook } from "longshore/react";
import { useState } from "react";
import type { Uploads } from "@/lib/uploads"; // For another server: "@/lib/uploads.gen"

const useUpload = createUploadHook<Uploads>({
  endpoint: process.env.NEXT_PUBLIC_UPLOAD_ENDPOINT ?? "/api/upload",
  headers: { Authorization: "Bearer demo" },
});

export function VideoPicker({ projectId }: { projectId: string }) {
  const { upload, progress, status, error, pause, resume, cancel } = useUpload("video");
  const [fileId, setFileId] = useState<string>();
  const running = status === "uploading" || status === "paused" || status === "finishing";

  async function onPick(file: File) {
    setFileId(undefined);

    try {
      setFileId((await upload(file, { projectId })).fileId);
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
            disabled={running}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";

              if (file) void onPick(file);
            }}
          />
        </label>
      </p>
      {status !== "idle" && <progress value={progress} aria-label="Upload progress" />}
      <p role="status">
        {status}
        {fileId && `: ${fileId}`}
      </p>
      {error && <p role="alert">{error.message}</p>}
      {status === "uploading" && <button onClick={pause}>Pause</button>}
      {status === "paused" && <button onClick={resume}>Resume</button>}
      {running && <button onClick={cancel}>Cancel</button>}
    </>
  );
}

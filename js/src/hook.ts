import type { InputArg, UploadClient, UploadError, UploadHandle, UploadState } from "./client.ts";

export interface HookState extends UploadState {
  /** Why the last upload stopped. */
  error: UploadError | null;
}

export interface HookActions<R extends { input: any; output: any }> {
  /** Starts an upload, or resumes the same file from an earlier visit. */
  upload: (file: File, ...input: InputArg<R["input"]>) => Promise<R["output"]>;
  /** These three act on every upload that this hook started and that hasn't ended. */
  pause: () => void;
  resume: () => void;
  cancel: () => void;
}

export const idle: HookState = { status: "idle", progress: 0, error: null };

/** What the hooks of all frameworks share. `show` gets what the component should show now. */
export function trackUploads(client: UploadClient<any>, show: (state: HookState) => void) {
  let state = idle;
  // The newest upload, and earlier ones that still run.
  let handles: UploadHandle<unknown>[] = [];
  let turn = 0;

  return {
    async upload(route: string, file: File, input?: unknown): Promise<any> {
      // Only the newest upload may change what this component shows.
      const mine = ++turn;
      const update = (changes: Partial<HookState>) => {
        if (mine === turn) show((state = { ...state, ...changes }));
      };

      update({ status: "uploading", progress: 0, error: null });
      const handle = client.upload(route, file, input, update);
      handles = [...handles.filter(({ state }) => /uploading|paused|finishing/.test(state.status)), handle];

      try {
        return await handle.result;
      } catch (error) {
        // The client rejects with nothing else.
        const reason = error as UploadError;

        if (reason.code !== "cancelled") update({ error: reason });

        throw error;
      }
    },
    pause: () => handles.forEach((handle) => handle.pause()),
    resume: () => handles.forEach((handle) => handle.resume()),
    cancel: () => handles.forEach((handle) => handle.cancel()),
  };
}

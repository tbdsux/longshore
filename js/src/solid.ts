import { type Accessor, createSignal } from "solid-js";
import { type ClientOptions, createUploadClient, type RoutesOf, type UploadTypes } from "./client.ts";
import { type HookActions, type HookState, idle, trackUploads } from "./hook.ts";

type StateAccessors = { [K in keyof HookState]: Accessor<HookState[K]> };

export interface UseUpload<R extends { input: any; output: any }> extends StateAccessors, HookActions<R> {}

/** Creates a primitive that knows the routes of your server. */
export function createUploadHook<U extends UploadTypes>(
  options: ClientOptions,
): <K extends keyof RoutesOf<U> & string>(route: K) => UseUpload<RoutesOf<U>[K]> {
  const client = createUploadClient<any>(options);

  return function useUpload(route) {
    const [status, setStatus] = createSignal(idle.status);
    const [progress, setProgress] = createSignal(idle.progress);
    const [error, setError] = createSignal(idle.error);
    const uploads = trackUploads(client, (state) => {
      setStatus(state.status);
      setProgress(state.progress);
      setError(state.error);
    });

    return { status, progress, error, ...uploads, upload: (file: File, input?: unknown) => uploads.upload(route, file, input) };
  };
}

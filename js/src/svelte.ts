import { type Readable, writable } from "svelte/store";
import { type ClientOptions, createUploadClient, type RoutesOf, type UploadTypes } from "./client.ts";
import { type HookActions, type HookState, idle, trackUploads } from "./hook.ts";

type StateStores = { [K in keyof HookState]: Readable<HookState[K]> };

export interface UseUpload<R extends { input: any; output: any }> extends StateStores, HookActions<R> {}

/** Creates a function that knows the routes of your server and returns stores. */
export function createUploadHook<U extends UploadTypes>(
  options: ClientOptions,
): <K extends keyof RoutesOf<U> & string>(route: K) => UseUpload<RoutesOf<U>[K]> {
  const client = createUploadClient<any>(options);

  return function useUpload(route) {
    const status = writable(idle.status);
    const progress = writable(idle.progress);
    const error = writable(idle.error);
    const uploads = trackUploads(client, (state) => {
      status.set(state.status);
      progress.set(state.progress);
      error.set(state.error);
    });

    return {
      status: { subscribe: status.subscribe },
      progress: { subscribe: progress.subscribe },
      error: { subscribe: error.subscribe },
      ...uploads,
      upload: (file: File, input?: unknown) => uploads.upload(route, file, input),
    };
  };
}

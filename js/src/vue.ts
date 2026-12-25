import { type Ref, shallowReactive, toRefs } from "vue";
import { type ClientOptions, createUploadClient, type RoutesOf, type UploadTypes } from "./client.ts";
import { type HookActions, type HookState, idle, trackUploads } from "./hook.ts";

type StateRefs = { [K in keyof HookState]: Readonly<Ref<HookState[K]>> };

export interface UseUpload<R extends { input: any; output: any }> extends StateRefs, HookActions<R> {}

/** Creates a composable that knows the routes of your server. */
export function createUploadHook<U extends UploadTypes>(
  options: ClientOptions,
): <K extends keyof RoutesOf<U> & string>(route: K) => UseUpload<RoutesOf<U>[K]> {
  const client = createUploadClient<any>(options);

  return function useUpload(route) {
    const state = shallowReactive({ ...idle });
    const uploads = trackUploads(client, (next) => Object.assign(state, next));

    return { ...toRefs(state), ...uploads, upload: (file: File, input?: unknown) => uploads.upload(route, file, input) };
  };
}

import { useMemo, useState } from "react";
import { type ClientOptions, createUploadClient, type RoutesOf, type UploadTypes } from "./client.ts";
import { type HookActions, type HookState, idle, trackUploads } from "./hook.ts";

export interface UseUpload<R extends { input: any; output: any }> extends HookState, HookActions<R> {}

/** Creates a hook that knows the routes of your server. */
export function createUploadHook<U extends UploadTypes>(
  options: ClientOptions,
): <K extends keyof RoutesOf<U> & string>(route: K) => UseUpload<RoutesOf<U>[K]> {
  const client = createUploadClient<any>(options);

  return function useUpload(route) {
    const [state, setState] = useState(idle);
    const [uploads] = useState(() => trackUploads(client, setState));
    const actions = useMemo(
      () => ({ ...uploads, upload: (file: File, input?: unknown) => uploads.upload(route, file, input) }),
      [uploads, route],
    );

    return { ...state, ...actions };
  };
}

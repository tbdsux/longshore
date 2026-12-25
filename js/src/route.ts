/** The parts of https://standardschema.dev that Longshore uses. */
export interface Schema<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => SchemaResult<Output> | Promise<SchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}
type SchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly { readonly message: string }[] };

type InputOf<S> = S extends Schema<infer I, any> ? I : undefined;
type ParsedOf<S> = S extends Schema<any, infer O> ? O : undefined;
type MaybePromise<T> = T | Promise<T>;

/** What a value looks like after a trip through JSON. */
export type Serialized<T> = unknown extends T
  ? T
  : T extends { toJSON(): infer J }
    ? J
    : T extends string | number | boolean | null
      ? T
      : T extends undefined | void
        ? null
        : T extends readonly (infer E)[]
          ? Serialized<E>[]
          : T extends object
            ? { [K in keyof T]: undefined extends T[K] ? Serialized<Exclude<T[K], undefined>> | undefined : Serialized<T[K]> }
            : never;

export type Size = number | `${number}${"KB" | "MB" | "GB"}`;
export type FailureReason = "cancelled" | "type_not_allowed" | "expired";

export interface Upload<Input = unknown> {
  uploadId: string;
  key: string;
  owner: string;
  input: Input;
  file: { name: string | null; type: string; size: number };
}

export interface Route<S extends Schema<any, any> | undefined = any, Output = any> {
  /** Bytes, or a string such as `"500MB"`. */
  maxSize: Size;
  /** Allowed MIME types. */
  types: string[];
  input?: S;
  /** Runs on every request for the upload. Throw to reject. `"public"` lets anyone upload. */
  authorize: "public" | ((args: { req: Request; input: ParsedOf<S> }) => MaybePromise<{ owner: string }>);
  /** Runs once, before any bytes are stored. */
  onStart?: (upload: Upload<ParsedOf<S>>) => MaybePromise<unknown>;
  /** Runs at least once, after the stored file is verified. The client receives what it returns. */
  onStored: (upload: Upload<ParsedOf<S>>) => MaybePromise<Output>;
  /** Runs at least once when an upload is cancelled, rejected or expired. */
  onFailed?: (upload: Upload<ParsedOf<S>> & { reason: FailureReason }) => MaybePromise<unknown>;
}

export function route<Output, S extends Schema<any, any> | undefined = undefined>(
  config: Route<S, Output>,
): Route<S, Output> {
  return config;
}

export type Routes = Record<string, Route>;

/** Carries route names, inputs and results to the client as types only. */
export interface UploadTypes<R extends Record<string, { input: any; output: any }> = any> {
  readonly "~types"?: R;
}

export type TypesOf<R extends Routes> = {
  [K in keyof R]: R[K] extends Route<infer S, infer O> ? { input: InputOf<S>; output: Serialized<Awaited<O>> } : never;
};

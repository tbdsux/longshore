export const statuses = {
  invalid_input: 400,
  chunk_too_small: 400,
  unauthorized: 401,
  forbidden: 403,
  unknown_route: 404,
  not_found: 404,
  offset_mismatch: 409,
  incomplete: 409,
  expired: 410,
  unsupported_version: 412,
  too_large: 413,
  type_not_allowed: 415,
  locked: 423,
  callback_failed: 500,
  storage_failed: 502,
  busy: 503,
} as const;

export type ErrorCode = keyof typeof statuses;

export class LongshoreError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "LongshoreError";
    this.code = code;
    this.status = statuses[code];
  }
}

/** Throw from `authorize` to choose the status. Any other error is a 403, unless it has a `status` of 401 or a `code` of `UNAUTHORIZED`. */
export class Reject extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403) {
    super(status === 401 ? "Unauthorized" : "Forbidden");
    this.name = "Reject";
    this.status = status;
  }
}

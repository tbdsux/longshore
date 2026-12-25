from typing import Literal

ErrorCode = Literal[
    "invalid_input",
    "chunk_too_small",
    "unauthorized",
    "forbidden",
    "unknown_route",
    "not_found",
    "offset_mismatch",
    "incomplete",
    "expired",
    "unsupported_version",
    "too_large",
    "type_not_allowed",
    "locked",
    "callback_failed",
    "storage_failed",
    "busy",
]

STATUSES: dict[ErrorCode, int] = {
    "invalid_input": 400,
    "chunk_too_small": 400,
    "unauthorized": 401,
    "forbidden": 403,
    "unknown_route": 404,
    "not_found": 404,
    "offset_mismatch": 409,
    "incomplete": 409,
    "expired": 410,
    "unsupported_version": 412,
    "too_large": 413,
    "type_not_allowed": 415,
    "locked": 423,
    "callback_failed": 500,
    "storage_failed": 502,
    "busy": 503,
}


class LongshoreError(Exception):
    """An error the client sees. The message must never contain storage or Postgres details."""

    def __init__(self, code: ErrorCode, message: str) -> None:
        super().__init__(message)
        self.code: ErrorCode = code
        self.message = message


class Reject(Exception):
    """Raise from ``authorize`` to choose the status. Any other exception is a 403, unless it has a 401 status."""

    def __init__(self, status: Literal[401, 403]) -> None:
        super().__init__("Unauthorized" if status == 401 else "Forbidden")
        self.status = status

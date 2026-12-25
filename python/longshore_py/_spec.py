"""The shared queries, Redis script and type rules, copied from the repo's spec folder."""

import json
import re
from collections.abc import Sequence
from importlib.resources import files
from typing import Any

_spec = files(__package__) / "spec"


def _queries(file: str) -> dict[str, str]:
    return dict(re.findall(r"^-- name: (\w+)\n([^;]+)", (_spec / file).read_text("utf-8"), re.MULTILINE))


QUERIES = _queries("queries.sql")
MYSQL_QUERIES = _queries("queries.mysql.sql")
SQLITE_QUERIES = _queries("queries.sqlite.sql")
MONGODB_OPERATIONS: dict[str, Any] = json.loads((_spec / "mongodb.json").read_text("utf-8"))
REDIS_SCRIPT = (_spec / "redis.lua").read_text("utf-8")

_RULES = [
    (
        rule["types"],
        rule.get("weak", False),
        [(m.get("offset"), m.get("within"), bytes.fromhex(m["hex"])) for m in rule["match"]],
    )
    for rule in json.loads((_spec / "signatures.json").read_text("utf-8"))
]


def positional(query: str, args: Sequence[Any], mark: str) -> tuple[str, list[Any]]:
    """Replaces each ``$1`` with the driver's mark, and returns the arguments in that order."""
    used = [args[int(number) - 1] for number in re.findall(r"\$(\d)", query)]

    return re.sub(r"\$\d", mark, query), used


def type_allowed(head: bytes | bytearray, declared: str, allowed: list[str]) -> bool:
    """Applies the type rules in spec/protocol.md to the start of a file."""
    has_rule = any(declared in types for types, _, _ in _RULES)

    for types, weak, match in _RULES:
        if weak and not has_rule:
            continue

        if all(head.startswith(b, offset) if within is None else b in head[:within] for offset, within, b in match):
            return any(type in allowed for type in types)

    return not has_rule

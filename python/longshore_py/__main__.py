"""python -m longshore_py schema uploads:uploads > longshore.json"""

import asyncio
import importlib
import json
import sys

from .server import Longshore


async def main(arguments: list[str]) -> str | None:
    match arguments:
        case ["schema", target] if ":" in target:
            module, _, name = target.partition(":")
            # Imported inside a running loop, because an app may call asyncpg.create_pool at import, which needs one.
            found = getattr(importlib.import_module(module), name)

            if not isinstance(found, Longshore):
                return f"{target} is not a Longshore instance"

            print(json.dumps(found.schema(), indent=2))

            return None

    return "usage: python -m longshore_py schema <module>:<name>"


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))

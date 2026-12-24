"""Reference implementation of the built-in browser PoW v1 protocol."""
from __future__ import annotations

import hashlib
import hmac
import secrets

DOMAIN = "ScrcpyGate:login:pow:v1"
PUZZLES = 4


class BuiltinPow:
    """Issue and verify the four native browser puzzles."""

    name = "builtin"

    def issue(self, *, challenge_id: str, bits: int, expires_at: int) -> dict:
        # Four uniformly sampled bounded preimages have about 2**bits total
        # expected hashes, half the relative standard deviation of one puzzle.
        maximum = (1 << (bits - 1)) - 1
        salt = secrets.token_hex(16)
        targets = [
            hashlib.sha256(
                f"{DOMAIN}:{challenge_id}:{salt}:{index}:{secrets.randbelow(maximum + 1)}".encode("ascii")
            ).hexdigest()
            for index in range(PUZZLES)
        ]
        return {"algorithm": "SHA-256", "salt": salt, "max_number": maximum, "targets": targets}

    def verify(self, *, challenge_id: str, parameters: dict, solution: object) -> bool:
        if not isinstance(solution, list) or len(solution) != PUZZLES:
            return False
        maximum = parameters["max_number"]
        salt = parameters["salt"]
        for index, number in enumerate(solution):
            if type(number) is not int or not 0 <= number <= maximum:
                return False
            digest = hashlib.sha256(f"{DOMAIN}:{challenge_id}:{salt}:{index}:{number}".encode("ascii")).hexdigest()
            if not hmac.compare_digest(digest, parameters["targets"][index]):
                return False
        return True


BUILTIN = BuiltinPow()

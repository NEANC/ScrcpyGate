"""One delivery per invocation. Only the JSON result is written to stdout."""
import contextlib
import io
import json
import sys


def main():
    """Keep provider logs, tokens, response bodies and exception strings out of the result."""
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            from .sender import send
            request = json.loads(sys.stdin.buffer.read(131073))
            send(request["config"], request["variables"])
    except Exception:
        print('{"ok":false}')
        return 1
    print('{"ok":true}')
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Keep the existing docker exec entry point on images running the Go server."""
import os
import sys
from pathlib import Path


def main():
    """Replace this compatibility process with the sibling Go CLI."""
    binary = Path(__file__).resolve().parents[1] / "bin" / ("scrcpygate.exe" if os.name == "nt" else "scrcpygate")
    os.execv(binary, [str(binary), *(sys.argv[1:] or ["initial-password"])])


if __name__ == "__main__":
    main()

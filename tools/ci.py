"""Read-only source checks and image metadata for GitHub Actions."""

from __future__ import annotations

import argparse
import ast
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parent.parent
VERSION = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?")
LOCAL_DIRECTORIES = {
    ".agents", ".claude", ".codex", ".git", ".venv", "__pycache__",
    "backups", "browser-data", "data", "node_modules", "output",
    "playwright-report", "skill", "snapshots", "test-results", "test-tools", "tests",
}


def validate_release_tag(tag: str) -> re.Match[str]:
    match = VERSION.fullmatch(tag)
    if not match or len(tag) > 128:
        raise ValueError("Release tags must use vMAJOR.MINOR.PATCH[-prerelease]")
    prerelease = match.group(4)
    if prerelease and any(part.isdigit() and len(part) > 1 and part.startswith("0") for part in prerelease.split(".")):
        raise ValueError("Numeric prerelease identifiers must not have leading zeroes")
    return match


def source_version() -> str:
    value = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
    validate_release_tag("v" + value)
    return value


def stable_tag(release: dict) -> str:
    """Only a published final version can become the default Compose image."""
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or validate_release_tag(tag).group(4):
        raise ValueError("Expected a published stable release")
    return tag


def image_metadata(event: str, ref: str, sha: str, repository: str) -> dict[str, object]:
    """Builds publish development or version tags. Release promotion owns latest."""
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Expected a full commit SHA")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
        raise ValueError("Invalid repository name")
    image = "ghcr.io/neanc/scrcpygate"
    source = source_version()
    publish = repository.lower() == "neanc/scrcpygate" and event in {"push", "workflow_dispatch"}
    channel = "pr" if event == "pull_request" else "master"
    build_version = f"{source}-dev.{channel}.g{sha[:12]}"
    tags = []
    if ref == "refs/heads/master":
        tags = [f"{image}:sha-{sha}", f"{image}:edge"]
    elif ref.startswith("refs/tags/"):
        version = ref.removeprefix("refs/tags/")
        if version != "v" + source:
            raise ValueError("Release tag must match the version recorded in VERSION")
        build_version = source
        tags = [f"{image}:{version}"]
    else:
        publish = False
    validate_release_tag("v" + build_version)
    return {"image": image, "version": build_version, "publish": str(publish).lower(), "tags": tags if publish else []}


def check_files() -> None:
    root = ROOT.resolve()
    names = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode("utf-8").split("\0")
    failures = []
    missing = []
    checked = 0
    for name in filter(None, names):
        path = Path(name)
        # Keep developer test output private while allowing checked-in Vue test sources.
        parts = path.parts[2:] if path.parts[:2] == ("frontend", "tests") and path.suffix == ".ts" else path.parts
        forbidden = (
            bool(set(parts) & LOCAL_DIRECTORIES)
            or name.startswith("docs/organized/")
            or name.endswith("/AGENTS.md")
            or path.name in {"CLAUDE.md", "initial_admin_password.txt"}
            or (path.name.startswith(".env") and path.name != ".env.example")
            or path.suffix.lower() in {".db", ".sqlite", ".sqlite3", ".log", ".har", ".pyc", ".pyo", ".pem", ".p12", ".pfx"}
        )
        if forbidden:
            failures.append(name)
            continue
        source = root / path
        # Detect incomplete checkouts independently of the file extension.
        # All shipped project files are ordinary files; do not follow a link
        # from the checkout into runtime data while checking source syntax.
        if source.is_symlink() or not source.is_file() or source.resolve() != source:
            missing.append(name)
            continue
        if path.suffix == ".py":
            ast.parse(source.read_text(encoding="utf-8"), filename=name)
        elif path.suffix == ".json":
            json.loads(source.read_text(encoding="utf-8"))
        elif path.suffix == ".svg":
            ET.parse(source)
        checked += 1
    if failures:
        raise ValueError("Workspace-only files are tracked: " + ", ".join(failures))
    if missing:
        raise ValueError("Tracked paths missing or not regular files: " + ", ".join(missing))
    source_version()
    print(f"Checked {checked} tracked files; Python/JSON/SVG syntax and repository boundaries passed")


def main() -> None:
    """Run the source, build metadata or release eligibility check requested by CI."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check-files", "metadata", "stable-tag"))
    args = parser.parse_args()
    if args.command == "stable-tag":
        print(stable_tag(json.load(sys.stdin)))
        return
    if args.command == "check-files":
        check_files()
        return
    metadata = image_metadata(
        os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"],
        os.environ["GITHUB_SHA"], os.environ["GITHUB_REPOSITORY"],
    )
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with Path(output).open("a", encoding="utf-8") as handle:
            handle.write(f"image={metadata['image']}\nversion={metadata['version']}\npublish={metadata['publish']}\n")
            handle.write("tags<<SCRCPYGATE_IMAGE_TAGS\n")
            handle.write("\n".join(metadata["tags"]) + "\nSCRCPYGATE_IMAGE_TAGS\n")
    print(json.dumps(metadata))


if __name__ == "__main__":
    main()

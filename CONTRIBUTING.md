# Contributing to ScrcpyGate

For installation and a local development server, follow the
[deployment guide](docs/deployment/guide.md#development). For security reports, use
[SECURITY.md](SECURITY.md) instead of a public issue.

## Development environment

- Go 1.27 for the gateway and RTC helpers.
- Python 3.12 for the OnePush notification worker and the dependencies in
  `requirements-dev.txt`.
- Node.js 24 for the Vue 3 and TypeScript frontend build.
- A POSIX shell for verification helpers. On Windows, use Git Bash or WSL for
  the shell commands below.
- Docker Engine and Docker Compose for image and deployment validation.
  Use Compose 2.24 or newer. Host networking checks require a Linux Docker host.

Compose passes `.env` to the gateway. Native development uses the process environment.
Keep development data in a local ignored directory and use synthetic accounts
and device examples when preparing a reproduction.

## Making a change

1. Create a focused branch from the current `master`, for example
   `git switch -c fix/describe-the-change`.
2. Keep changes limited to one problem and update affected documentation.
   Keep the English and Chinese README/deployment guides consistent.
3. Run the relevant checks below and explain the result in a pull request.
4. Use English Conventional Commits, such as `fix: handle disconnected devices`
   or `docs: clarify host-network deployment`. Explain the behavior and reason
   in the commit body when the title is insufficient.

Keep private configurations, runtime databases, device addresses, browser
profiles, internal audit material, and generated verification output out of
commits. Do not submit private test fixtures. The public repository keeps its
verification helpers in `tools/`; no internal `tests/` directory is published.
Use `.editorconfig` for new edits and avoid unrelated formatting changes.

## Checks before a pull request

Run from the repository root after installing `requirements-dev.txt`:

```sh
python tools/ci.py check-files
python -m ruff check --no-cache app/version.py tools workers/onepush rtc/check_lab.py
git diff --check
npm --prefix frontend ci
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run build
mkdir -p build
go -C server build -o ../build/scrcpygate ./cmd/scrcpygate
go -C server test ./...
go -C server vet ./...
go -C rtc test ./...
go -C rtc vet ./...
python -m unittest discover -s tools -p 'check_*.py'
python -m tools.smoke_go --binary build/scrcpygate
python -m tools.check_watch_lifecycle --binary build/scrcpygate
for file in tools/*.sh; do
  sh -n "$file" || exit
done

docker compose config --quiet
docker compose -f compose.full.yaml config --quiet
pip-audit -r requirements.txt --progress-spinner off
```

The watcher lifecycle check requires Chrome, ffmpeg, and the packages in
`requirements-dev.txt`. `check-files` inspects tracked files: stage new source
files explicitly before running it so they are included. For workflow
changes, also run `actionlint -shellcheck= -pyflakes=`. CI verifies scanner
downloads and scans reachable history with redacted Gitleaks output.

For changes that affect the image, on a Linux Docker host run:

```sh
docker build -t scrcpygate-ci:local .
sh tools/ci_smoke.sh scrcpygate-ci:local
```

The smoke helper uses the container name `scrcpygate-ci-smoke` and loopback
ports 15077/15078. Use an isolated development Docker host with those resources
available. It checks both network modes, health/login endpoints, non-root
execution, ADB, and bundled license notices.

CI repeats these checks on native amd64 and arm64 runners. It does not replace
functional regression checks for authentication, device permissions, mirroring,
or real ALAS services. Describe the focused synthetic or device validation you
performed and any gaps; do not attach sensitive logs as evidence.

## Review and publication

Use the [PR and release writing guide](docs/contributing/pull-requests-and-releases.md)
for English titles, concise before/after descriptions, validation results,
upgrade notes and release category labels. New PRs use the repository template;
GitHub's generated release notes group merged PRs by label.

Target `NEANC/ScrcpyGate:master` when opening a pull request. Check
`Source and workflow checks`, `Verify image (amd64)`, and `Verify image (arm64)`.
Keep your branch current with `master` and resolve review conversations before merging.

PRs only run checks. Verified `master` builds publish `edge` and a full commit
SHA tag to `ghcr.io/neanc/scrcpygate`. A Git tag matching `v` plus `VERSION`
publishes the fixed version. Publishing a stable GitHub Release promotes the
current Latest release to `latest`. See the [release guide](docs/deployment/ci-cd.md) for digest deployment,
prereleases, and publication recovery.

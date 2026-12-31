# Continuous integration and releases

[Deployment guide](guide.md) · [简体中文](ci-cd.zh.md) · [Workflow](../../.github/workflows/Builds.yml)

## Triggers and checks

[Builds](https://github.com/NEANC/ScrcpyGate/actions/workflows/Builds.yml) publishes from `NEANC/ScrcpyGate` to `ghcr.io/neanc/scrcpygate`. It needs no access to deployment servers.

| Event | Result |
| --- | --- |
| PR targeting `master` | Validation only |
| Push to `master` | Publish `edge` and `sha-<full-commit>` |
| Git tag matching `VERSION` | Publish only the fixed version, such as `v1.2.0` or `v1.3.0-rc.1` |
| Manual **Builds** run | Apply the same rules to `master` or a matching version tag |
| Publish a stable GitHub Release | [Stable image](../../.github/workflows/Stable.yml) points `latest` at the verified image for GitHub's current Latest release |
| Draft or prerelease | Leave `latest` unchanged |

The workflow checks Go, OnePush Python files, frontend code, both Compose configurations, dependencies and secrets. Native amd64 and arm64 jobs build the gateway and check first login, password rotation, persistence and the default ALAS binding. After both images pass scanning, the publishing job verifies the files, assembles the multi-platform image, attests provenance and software bills of materials (SBOMs), then updates the tags.

ScrcpyGate publishes only the gateway. The [ALAS runtime](https://github.com/NEANC/Linux-X86-Conda-or-Pixi-ALAS/tree/master/Docker), ALAS source and ReDroid have their own release processes.

Test privileged ReDroid and real devices separately. Run `Upstream Canary` manually to try newer [scrcpy](https://github.com/Genymobile/scrcpy) versions.

## Publish a release

1. Enable Actions on this repository. The publishing job uses `GITHUB_TOKEN` with write access to Packages, OIDC and attestations.
2. For `permission_denied: write_package`, check that `NEANC/ScrcpyGate` has **Write** under **Manage Actions access** in the [package settings](https://github.com/users/NEANC/packages/container/package/scrcpygate). Anonymous pulls require a public package. See [GitHub package permissions](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).
3. Follow the [versioning guide](../contributing/versioning.md) and create the matching `vMAJOR.MINOR.PATCH` or prerelease tag on the verified commit. Check platforms, digest and tags in the run summary. If interrupted, check the candidate and attestations before rerunning failed jobs on the same ref.
4. Publish the GitHub Release after the version image is available. For a stable release marked Latest, verify that **Stable image** reports the same digest. It checks the tag's source commit and build provenance before reusing the multi-platform index.

To retry or sync after changing Latest, run **Stable image** on `master`. It resolves the current release again. Avoid rerunning historical tag builds with older publication rules.

## Deploy manually

For a fresh installation see [Quick start](../../README.md#quick-start). Before upgrading, [back up the project](guide.md#backups-and-recovery) and keep the previous image reference. Use matching Compose files. The default tracks `latest`. To pin a verified digest set `SCRCPYGATE_IMAGE=ghcr.io/neanc/scrcpygate@sha256:<verified-digest>` in `.env`.

Update a standalone gateway with these commands.

```sh
docker compose pull scrcpygate
docker compose up -d --wait
```

In a full deployment, select one service at a time. Set `service` to `scrcpygate`, `alas` or `redroid`. Check Android data compatibility before changing Android versions.

```sh
service=scrcpygate
docker compose -f compose.full.yaml pull "$service"
docker compose -f compose.full.yaml up -d --no-deps --wait "$service"
```

Pulling `alas` updates only its runtime. ALAS manages its own source updates. To update manually, stop ALAS, run `git pull --ff-only` in its checkout and start ALAS again. [Migrate old profiles](guide.md#upgrade-from-earlier-versions) before switching from the original volume layout.

### Import an Actions artifact

Download `ScrcpyGate-linux-amd64` or `ScrcpyGate-linux-arm64` from the publishing run's Artifacts within seven days. Extract it on the target host and run the following commands.

```sh
sha256sum -c SHA256SUMS
docker load -i image.tar
```

In `.env` next to `compose.yaml`, set `SCRCPYGATE_IMAGE=scrcpygate-ci:amd64` or `SCRCPYGATE_IMAGE=scrcpygate-ci:arm64` and run the startup command without the pull step. The full project still needs to download ALAS and ReDroid. For a local source build run `docker build -t scrcpygate:local .` in the source root and select `SCRCPYGATE_IMAGE=scrcpygate:local`.

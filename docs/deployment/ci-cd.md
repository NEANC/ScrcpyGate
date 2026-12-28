# Continuous integration and releases

[Deployment guide](guide.md) · [简体中文](ci-cd.zh.md) · [Workflow](../../.github/workflows/Builds.yml)

## Triggers and checks

[Builds](https://github.com/NEANC/ScrcpyGate/actions/workflows/Builds.yml) publishes from `NEANC/ScrcpyGate` to `ghcr.io/neanc/scrcpygate`. It needs no access to deployment servers.

| Event | Result |
| --- | --- |
| PR targeting `master` | Validation only |
| Push to `master` | Publish `latest`, `edge` and `sha-<full-commit>` |
| Git tag matching `VERSION` | Publish only that tag, e.g. `v1.1.0`, leaving `latest` unchanged |
| Manual run | Publish only from `master` or a matching version tag |

The workflow checks Go, OnePush Python files, frontend code, both Compose configurations, dependencies and secrets. Native amd64 and arm64 jobs build the gateway and check first login, password rotation, persistence and the default ALAS binding. After both images pass scanning, the publishing job verifies the files, assembles the multi-platform image, attests provenance and software bills of materials (SBOMs), then updates the tags.

[Bundled ALAS](../../.github/workflows/ALAS.yml) builds the amd64 companion image on changes to the image or workflow and tests cold starts and persisted profiles offline. Pull requests only verify the image. A matching push to `master` or manual run on `master` publishes `ghcr.io/neanc/scrcpygate:alas`. Check that tag before the first full deployment.

Test privileged ReDroid and real devices separately. Run `Upstream Canary` manually to try newer [scrcpy](https://github.com/Genymobile/scrcpy) versions.

## Publish a release

1. Enable Actions on this repository. The publishing job uses `GITHUB_TOKEN` with write access to Packages, OIDC and attestations.
2. For `permission_denied: write_package`, check that `NEANC/ScrcpyGate` has **Write** under **Manage Actions access** in the [package settings](https://github.com/users/NEANC/packages/container/package/scrcpygate). Anonymous pulls require a public package. See [GitHub package permissions](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).
3. Follow the [versioning guide](../contributing/versioning.md) and create the matching `vMAJOR.MINOR.PATCH` or prerelease tag on the verified commit. Check platforms, digest and tags in the run summary. If interrupted, check the candidate and attestations before rerunning failed jobs on the same ref.

## Deploy manually

For a fresh installation see [Quick start](../../README.md#quick-start). Before upgrading, [back up the project](guide.md#backups-and-recovery) and keep the previous image reference. Use matching Compose files. The default tracks `latest`. To pin a verified digest set `SCRCPYGATE_IMAGE=ghcr.io/neanc/scrcpygate@sha256:<verified-digest>` in `.env`.

Update a standalone gateway with these commands.

```sh
docker compose pull scrcpygate
docker compose up -d --wait
```

Update the gateway and ALAS together in a full deployment. The image supplies ALAS code. Profiles, logs and screenshots stay on the volume.

```sh
docker compose -f compose.full.yaml pull scrcpygate alas
docker compose -f compose.full.yaml up -d --wait
```

### Import an Actions artifact

Download `ScrcpyGate-linux-amd64` or `ScrcpyGate-linux-arm64` from the publishing run's Artifacts within seven days. Extract it on the target host and run the following commands.

```sh
sha256sum -c SHA256SUMS
docker load -i image.tar
```

In `.env` next to `compose.yaml`, set `SCRCPYGATE_IMAGE=scrcpygate-ci:amd64` or `SCRCPYGATE_IMAGE=scrcpygate-ci:arm64` and run the startup command without the pull step. The full project still needs to download ALAS and ReDroid. For a local source build run `docker build -t scrcpygate:local .` in the source root and select `SCRCPYGATE_IMAGE=scrcpygate:local`.

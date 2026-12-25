ARG PYTHON_IMAGE=python:3.12-alpine
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS rtc-build
ARG TARGETARCH
WORKDIR /src/rtc
COPY rtc/go.mod rtc/go.sum ./
RUN go mod download
COPY rtc/*.go rtc/build.sh ./
RUN sh build.sh "$TARGETARCH"
RUN set -eu; \
    mkdir /licenses; \
    cp "$(go env GOROOT)/LICENSE" /licenses/Go; \
    CGO_ENABLED=0 GOOS=linux GOARCH="$TARGETARCH" go list -mod=readonly -deps \
      -f '{{with .Module}}{{if not .Main}}{{.Dir}}{{end}}{{end}}' . > /tmp/modules; \
    modcache=$(go env GOMODCACHE); \
    sort -u /tmp/modules | while read -r dir; do \
      [ -n "$dir" ] || continue; \
      name=$(echo "${dir#"$modcache"/}" | tr / _); \
      cp "$dir/LICENSE" "/licenses/$name"; \
    done

# Generate the public companion on the build host. This command imports only the Go standard library.
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
COPY server/cmd/alas-package/ cmd/alas-package/
COPY server/internal/alas/package.go internal/alas/
COPY server/internal/alas/bundle/ internal/alas/bundle/
RUN GOPROXY=off go run ./cmd/alas-package > /src/alas-runtime.zip

FROM rtc-build AS go-build
RUN go mod download && go mod verify
COPY server/cmd/scrcpygate/ cmd/scrcpygate/
COPY server/internal/ internal/
RUN set -eu; \
    export CGO_ENABLED=0 GOOS=linux GOARCH="$TARGETARCH"; \
    go build -mod=readonly -trimpath -ldflags="-s -w" -o /src/scrcpygate ./cmd/scrcpygate; \
    go list -mod=readonly -deps -f '{{with .Module}}{{if not .Main}}{{.Dir}}{{end}}{{end}}' ./cmd/scrcpygate > /tmp/go-modules; \
    modcache=$(go env GOMODCACHE); \
    mkdir /go-licenses; \
    sort -u /tmp/go-modules | while read -r dir; do \
      [ -n "$dir" ] || continue; \
      name=$(echo "${dir#"$modcache"/}" | tr / _); \
      mkdir "/go-licenses/$name"; \
      cp "$dir"/LICENSE* "/go-licenses/$name/"; \
    done

FROM ${PYTHON_IMAGE} AS go-preview
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    WEB_SCRCPY_INTERNAL_BIND=0.0.0.0 \
    WEB_SCRCPY_DATA_DIR=/app/data \
    HOME=/app/data
RUN apk add --no-cache android-tools libstdc++ curl && \
    addgroup -S app && adduser -S -G app app && mkdir /app/data && chown app:app /app/data
COPY workers/onepush/requirements.txt workers/onepush/
RUN python -m pip install --no-cache-dir -r workers/onepush/requirements.txt
COPY --from=go-build /src/scrcpygate /app/bin/scrcpygate
COPY --from=go-build /go-licenses/ /app/licenses/server/
COPY --from=rtc-build /src/build/rtc/ /app/bin/
COPY --from=rtc-build /licenses/ /app/licenses/rtc/
COPY --from=rtc-build /src/alas-runtime.zip /app/build/alas-runtime.zip
COPY app/__init__.py app/alas_network.py app/alas_response.py app/
COPY app/codec/codec-probe.jar app/codec/
COPY server/cmd/scrcpygate/cli.py app/cli.py
COPY workers/onepush/ workers/onepush/
COPY static/ static/
COPY LICENSE THIRD_PARTY.md VERSION scrcpy-server scrcpy-server-v5.1 scrcpy-server-auto-3.1 scrcpy-server-auto-5.1 ./
USER app
EXPOSE 5000/tcp 5001/udp
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/app/bin/scrcpygate", "healthcheck"]
ENTRYPOINT ["/app/bin/scrcpygate"]
CMD ["serve"]

FROM ${PYTHON_IMAGE}

# Local builds use VERSION; CI supplies a validated release/development version.
ARG SCRCPYGATE_VERSION

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    APP_ENV=production \
    WEB_SCRCPY_DATA_DIR=/app/data \
    PATH="/app/venv/bin:$PATH" \
    HOME=/app/data

RUN apk add --no-cache android-tools libstdc++ libffi curl && \
    addgroup -S app && \
    adduser -S -G app app

COPY requirements.txt .
ARG PIP_INDEX_URL=
RUN python -m venv /app/venv && \
    . /app/venv/bin/activate && \
    pip install --no-cache-dir --upgrade pip && \
    if [ -n "$PIP_INDEX_URL" ]; then \
      pip install --no-cache-dir -i "$PIP_INDEX_URL" -r requirements.txt; \
    else \
      pip install --no-cache-dir -r requirements.txt; \
    fi

COPY --from=rtc-build /src/build/rtc/ /app/bin/
COPY --from=rtc-build /src/alas-runtime.zip /app/build/alas-runtime.zip
COPY --from=rtc-build /licenses/ /app/licenses/rtc/
COPY app/ app/
COPY workers/onepush/ workers/onepush/
COPY static/ static/
COPY LICENSE THIRD_PARTY.md VERSION ./
COPY adb_manager.py scrcpy.py scrcpy-server scrcpy-server-v5.1 scrcpy-server-auto-3.1 scrcpy-server-auto-5.1 docker-entrypoint.sh ./
COPY adb/linux/ adb/linux/

RUN python -c 'import os; from pathlib import Path; from app.version import validate_version; p = Path("/app/VERSION"); value = os.environ.get("SCRCPYGATE_VERSION") or p.read_text().strip(); p.write_text(validate_version(value) + "\n", encoding="utf-8")'

RUN mkdir -p /app/data /tmp && \
    chmod +x /app/adb/linux/adb || true && \
    chmod +x /app/docker-entrypoint.sh && \
    chown -R app:app /app /tmp

USER app
# Scope opt-in dangling-image cleanup to this product. Keep rollback tags intact.
LABEL io.scrcpygate.managed="true"
EXPOSE 5000/tcp 5001/udp
# 端口跟随 WEB_SCRCPY_PORT（宿主网络模式下容器直接绑宿主端口，默认 5000 不变）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -m app.container_health || exit 1

CMD ["/app/docker-entrypoint.sh"]

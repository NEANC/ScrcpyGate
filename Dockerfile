ARG PYTHON_IMAGE=python:3.12-alpine
FROM --platform=$BUILDPLATFORM node:24-alpine AS web-build
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/tsconfig.json frontend/vite.config.ts ./
COPY frontend/src/ src/
RUN npm run build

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

FROM rtc-build AS go-build
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download && go mod verify
COPY server/cmd/scrcpygate/ cmd/scrcpygate/
COPY server/internal/ internal/
COPY --from=web-build /src/server/internal/web/dist/ internal/web/dist/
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

FROM ${PYTHON_IMAGE} AS gateway
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    WEB_SCRCPY_INTERNAL_BIND=0.0.0.0 \
    WEB_SCRCPY_DATA_DIR=/app/data \
    HOME=/app/data
RUN addgroup -S app && adduser -S -G app app && mkdir /app/data && chown app:app /app/data
RUN apk add --no-cache android-tools-adb
COPY workers/onepush/requirements.txt workers/onepush/
RUN python -m pip install --no-cache-dir -r workers/onepush/requirements.txt
COPY --from=go-build /src/scrcpygate /app/bin/scrcpygate
COPY --from=go-build /go-licenses/ /app/licenses/server/
COPY --from=rtc-build /src/build/rtc/ /app/bin/
COPY --from=rtc-build /licenses/ /app/licenses/rtc/
COPY app/version.py app/__init__.py app/
COPY app/codec/codec-probe.jar app/codec/
COPY workers/onepush/ workers/onepush/
COPY --from=web-build /src/server/internal/web/dist/licenses.txt /app/licenses/frontend.txt
COPY LICENSE THIRD_PARTY.md VERSION scrcpy-server scrcpy-server-auto-5.1 ./
ARG SCRCPYGATE_VERSION
RUN python -c 'import os; from pathlib import Path; from app.version import validate_version; p = Path("VERSION"); p.write_text(validate_version(os.environ.get("SCRCPYGATE_VERSION") or p.read_text().strip()) + "\n")'
USER app
EXPOSE 5000/tcp 5001/udp
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/app/bin/scrcpygate", "healthcheck"]
ENTRYPOINT ["/app/bin/scrcpygate"]
CMD ["serve"]

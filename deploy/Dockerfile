# Builds one image that serves the API, the WebSocket endpoint and the built web dashboard.
# Not built or run in the development environment used for this project (no Docker available);
# see docs/deployment.md.

FROM node:24.18.0-bookworm-slim AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --ignore-scripts
COPY web/ ./
RUN npm run build

FROM golang:1.27.5-bookworm AS api
WORKDIR /src/api
COPY api/go.mod api/go.sum ./
RUN go mod download
COPY api/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/dispatch-api ./cmd/dispatch-api

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=api /out/dispatch-api /app/dispatch-api
COPY --from=web /src/web/dist /app/web
ENV DISPATCH_ADDR=0.0.0.0:8088 \
    WEB_DIST_DIR=/app/web \
    STORAGE_DIR=/data/objects
USER nonroot:nonroot
EXPOSE 8088
ENTRYPOINT ["/app/dispatch-api"]
CMD ["serve"]

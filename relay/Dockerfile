# syntax=docker/dockerfile:1
#
# Build context is the REPO ROOT (the Flutter app lives outside relay/):
#   docker build -f relay/Dockerfile -t pitether-relay .

# ── Web stage: Flutter web dist, served same-origin by the relay ───────────
FROM ghcr.io/cirruslabs/flutter:stable AS webbuilder
WORKDIR /app
COPY app/pubspec.yaml app/pubspec.lock ./
COPY app/packages ./packages
RUN flutter pub get
COPY app/lib ./lib
COPY app/web ./web
RUN flutter build web --release --no-wasm-dry-run

# ── Build stage ────────────────────────────────────────────────────────────
FROM rust:1-slim-bookworm AS builder

WORKDIR /app

COPY relay/Cargo.toml relay/Cargo.lock ./
COPY relay/src ./src
# Migrations are baked into the binary at compile time via `include_str!`
# (see src/mesh/store.rs). Without this COPY, `cargo build` fails inside
# the container with "couldn't read .../migrations/001_mesh_versions.sql".
COPY relay/migrations ./migrations

RUN cargo build --release

# ── Runtime stage ──────────────────────────────────────────────────────────
FROM debian:bookworm-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl && \
    rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/target/release/relay /usr/local/bin/relay
COPY --from=webbuilder /app/build/web /web

# Persistent state — mesh_versions SQLite lives here.
# Mount a host directory or a named volume at /data to keep it across container
# restarts (e.g. `-v pi-tether-data:/data`). Without a mount, /data is ephemeral.
RUN mkdir -p /data
VOLUME ["/data"]

ENV PITETHER_RELAY_PORT=3000
ENV PITETHER_MESH_DB_PATH=/data/mesh.db
# The image ships the web dist; override to point at another dir or unset
# (PITETHER_WEB_DIR=) to run the relay without serving the app.
ENV PITETHER_WEB_DIR=/web

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -sf http://localhost:${PITETHER_RELAY_PORT}/health

CMD ["relay"]
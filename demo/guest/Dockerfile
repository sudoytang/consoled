# syntax=docker/dockerfile:1
ARG DEBIAN_SNAPSHOT=20261201T000000Z

FROM rust:1.83-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && printf 'fn main() {}\n' > src/main.rs \
    && cargo build --locked --release --features browser-demo \
    && rm -rf src target/release/.fingerprint/consoled-*
COPY src ./src
COPY frontend ./frontend
RUN cargo build --locked --release --features browser-demo \
    && strip target/release/consoled

FROM debian:12-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f AS guest
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ARG DEBIAN_SNAPSHOT
RUN rm -f /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list \
    && printf 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/%s/ bookworm main\n' \
        "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list
COPY demo/guest/demo-shadow /tmp/demo-shadow
RUN apt-get update && apt-get install -y --no-install-recommends \
        login passwd procps python3 tmux vim-tiny \
    && apt-get clean && rm -rf /var/lib/apt/lists/* \
    && useradd --system --no-create-home --shell /usr/sbin/nologin consoled \
    && useradd --create-home --shell /bin/bash demo \
    && chpasswd --encrypted < /tmp/demo-shadow \
    && chage -d 20000 demo && chage -d 20000 consoled \
    && install -d -m 0755 /var/empty /usr/local/lib/consoled \
    && rm -f /etc/nologin /tmp/demo-shadow
COPY --from=build /src/target/release/consoled /usr/local/sbin/consoled
COPY --chmod=755 demo/guest/init /init
COPY demo/guest/bridge.py /usr/local/lib/consoled/bridge.py

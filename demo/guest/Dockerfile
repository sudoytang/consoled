# syntax=docker/dockerfile:1
ARG DEBIAN_SNAPSHOT=20261201T000000Z

FROM --platform=linux/amd64 rust:1.83-bookworm AS build
ARG DEBIAN_SNAPSHOT
RUN rm -f /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list \
    && printf 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/%s/ bookworm main\n' \
        "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list
RUN apt-get update && apt-get install -y --no-install-recommends gcc-multilib \
    && rustup target add i686-unknown-linux-gnu
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && printf 'fn main() {}\n' > src/main.rs \
    && cargo build --locked --release --features browser-demo --target i686-unknown-linux-gnu \
    && rm -rf src target/i686-unknown-linux-gnu/release/.fingerprint/consoled-*
COPY src ./src
COPY frontend ./frontend
RUN cargo build --locked --release --features browser-demo --target i686-unknown-linux-gnu \
    && strip target/i686-unknown-linux-gnu/release/consoled

FROM debian:12-slim@sha256:51fba894e57b9f1da8bd868f38c8bb3fd340a04cd0b3f8fefcbcefc9268f651e AS guest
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
    && install -d -m 0755 /var/empty /usr/local/lib/consoled /proc /sys /dev \
    && rm -f /etc/nologin /tmp/demo-shadow
COPY --from=build /src/target/i686-unknown-linux-gnu/release/consoled /usr/local/sbin/consoled
COPY --chmod=755 demo/guest/init /init
COPY demo/guest/bridge.py /usr/local/lib/consoled/bridge.py

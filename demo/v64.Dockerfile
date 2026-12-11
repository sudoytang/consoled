# syntax=docker/dockerfile:1
FROM node:24-trixie AS node
FROM rust:1-trixie AS build

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates clang default-jre-headless git make wget \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN rustup target add wasm32-unknown-unknown

WORKDIR /v64
ARG V64_REVISION=0937c5bde65f49e890de740040a76f2d5d80faea
RUN git init -q \
    && git fetch --quiet --depth 1 https://github.com/speedyHKjournalist/v64.git "$V64_REVISION" \
    && git checkout --quiet --detach FETCH_HEAD

RUN make -j2 build/v86.wasm \
    && make -j2 build/v86-fallback.wasm

COPY demo/v64-initrd.patch /tmp/v64-initrd.patch
RUN git apply --unidiff-zero /tmp/v64-initrd.patch \
    && make -j2 DEVICE_PLUGINS=build/v86-bochs-vga.js build/libv86.mjs

FROM scratch
COPY --from=build /v64/build/libv86.mjs /v64/build/v86.wasm /v64/build/v86-fallback.wasm /v64/build/v86-bochs-vga.js /
COPY --from=build /v64/bios/seabios.bin /v64/bios/vgabios.bin /
COPY --from=build /v64/LICENSE /LICENSE.v64

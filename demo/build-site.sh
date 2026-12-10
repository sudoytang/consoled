#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
output=${1:-"$PWD/dist"}
mkdir -p "$output"
output=$(realpath "$output")
work=$(mktemp -d)
container=
cleanup() {
    if [[ -n "$container" ]]; then docker rm "$container" >/dev/null; fi
    rm -rf "$work"
}
trap cleanup EXIT

fetch() {
    local url=$1 digest=$2 file=$3
    curl --fail --silent --show-error --location --retry 3 "$url" -o "$file"
    printf '%s  %s\n' "$digest" "$file" | sha256sum --check --status
}

mkdir -p "$output/vm" "$output/demo"
cp website/{index.html,site.css,site.js,serial.js} frontend/{app.js,app.css} "$output/"
cp website/demo/{index.html,demo.css} "$output/demo/"
cp frontend/vendor/{xterm.js,xterm-addon-fit.js,xterm.css,LICENSE.xterm,LICENSE.addon-fit} "$output/"
touch "$output/.nojekyll"

v64_revision=0937c5bde65f49e890de740040a76f2d5d80faea
v64_assets=${CONSOLED_V64_ASSETS:-"$work/v64-assets"}/"$v64_revision"
v64_patch="$PWD/demo/v64-initrd.patch"
v64_patch_digest=$(sha256sum "$v64_patch" | cut -d ' ' -f 1)
v64_bundle="$v64_assets/libv86-$v64_patch_digest.mjs"
if [[ ! -f "$v64_bundle" ]]; then
    git init -q "$work/v64"
    git -C "$work/v64" fetch --quiet --depth 1 https://github.com/speedyHKjournalist/v64.git "$v64_revision"
    git -C "$work/v64" checkout --quiet --detach FETCH_HEAD
    git -C "$work/v64" apply --unidiff-zero "$v64_patch"
    mkdir -p "$v64_assets"
    if [[ ! -f "$v64_assets/v86.wasm" || ! -f "$v64_assets/v86-fallback.wasm" ]]; then
        make -C "$work/v64" -j2 build/v86.wasm build/v86-fallback.wasm
        cp "$work/v64/build/"{v86.wasm,v86-fallback.wasm} "$v64_assets/"
    fi
    make -C "$work/v64" DEVICE_PLUGINS=build/v86-bochs-vga.js build/libv86.mjs
    cp "$work/v64/build/v86-bochs-vga.js" "$v64_assets/"
    cp "$work/v64/bios/"{seabios.bin,vgabios.bin} "$v64_assets/"
    cp "$work/v64/LICENSE" "$v64_assets/LICENSE.v64"
    cp "$work/v64/build/libv86.mjs" "$v64_bundle"
fi
cp "$v64_assets/"{v86.wasm,v86-fallback.wasm,v86-bochs-vga.js,seabios.bin,vgabios.bin,LICENSE.v64} "$output/vm/"
cp "$v64_bundle" "$output/vm/libv86.mjs"
kernel=pool/main/l/linux-signed-amd64/linux-image-6.1.0-50-amd64_6.1.176-1_amd64.deb
kernel_digest=7b5597492a0a65aee61985a492e6bcc3f2cde830072a0e3b3d8c7e1b90279bd3
fetch "https://deb.debian.org/debian/$kernel" "$kernel_digest" "$work/kernel.deb" ||
    fetch "https://snapshot.debian.org/archive/debian/20261201T000000Z/$kernel" "$kernel_digest" "$work/kernel.deb"
dpkg-deb -x "$work/kernel.deb" "$work/kernel"
cp "$work/kernel/boot/vmlinuz-6.1.0-50-amd64" "$output/vm/linux.bin"
cp docs/DEMO.md "$output/vm/SOURCES.md"

image=${CONSOLED_GUEST_IMAGE:-consoled-demo-guest}
if [[ -z "${CONSOLED_GUEST_IMAGE:-}" ]]; then
    docker buildx build --platform linux/amd64 --load -t "$image" -f demo/guest/Dockerfile .
fi
container=$(docker create --platform linux/amd64 "$image")
docker export "$container" -o "$work/rootfs.tar"
python3 demo/guest/pack.py "$work/rootfs.tar" "$output/vm/guest.cpio.gz"
du -h "$output"/vm/*

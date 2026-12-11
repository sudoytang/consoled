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

site="$work/site"
mkdir -p "$site/vm"
cp website/{index.html,site.css,site.js,serial.js} frontend/app.js "$site/"
cp frontend/vendor/{xterm.js,xterm-addon-fit.js,xterm.css,LICENSE.xterm,LICENSE.addon-fit} "$site/"
touch "$site/.nojekyll"

v64_assets=${CONSOLED_V64_ASSETS:-"$work/v64-assets"}
if [[ -z "${CONSOLED_V64_ASSETS:-}" ]]; then
    docker buildx build --platform linux/amd64 --output "type=local,dest=$v64_assets" -f demo/v64.Dockerfile .
fi
cp "$v64_assets/"{libv86.mjs,v86.wasm,v86-fallback.wasm,v86-bochs-vga.js,seabios.bin,vgabios.bin,LICENSE.v64} "$site/vm/"
kernel=pool/main/l/linux-signed-amd64/linux-image-6.1.0-50-amd64_6.1.176-1_amd64.deb
kernel_digest=7b5597492a0a65aee61985a492e6bcc3f2cde830072a0e3b3d8c7e1b90279bd3
fetch "https://deb.debian.org/debian/$kernel" "$kernel_digest" "$work/kernel.deb" ||
    fetch "https://snapshot.debian.org/archive/debian/20261201T000000Z/$kernel" "$kernel_digest" "$work/kernel.deb"
dpkg-deb -x "$work/kernel.deb" "$work/kernel"
cp "$work/kernel/boot/vmlinuz-6.1.0-50-amd64" "$site/vm/linux.bin"
cp docs/DEMO.md "$site/vm/SOURCES.md"

image=${CONSOLED_GUEST_IMAGE:-consoled-demo-guest}
if [[ -z "${CONSOLED_GUEST_IMAGE:-}" ]]; then
    docker buildx build --platform linux/amd64 --load -t "$image" -f demo/guest/Dockerfile .
fi
container=$(docker create --platform linux/amd64 "$image")
docker export "$container" -o "$work/rootfs.tar"
python3 demo/guest/pack.py "$work/rootfs.tar" "$site/vm/guest.cpio.gz"
cp -a "$site/." "$output/"
if [[ -f "$output/demo/index.html" && ! -L "$output/demo" ]] &&
    grep -Fq '<title>consoled demo</title>' "$output/demo/index.html"; then
    rm -f "$output/demo/index.html" "$output/demo/demo.css"
    rmdir "$output/demo" 2>/dev/null || true
fi
du -h "$output"/vm/*

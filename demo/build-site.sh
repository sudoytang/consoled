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

v86_revision=3d290f2fcdde31e41a70374fc87fc6ba19bc6849
fetch https://registry.npmjs.org/v86/-/v86-0.5.494.tgz \
      dca62ce13eed80cb3733251103c3770d3ef6e778bdff73cde429b885efef95d4 "$work/v86.tgz"
tar -xf "$work/v86.tgz" -C "$work" package/build/libv86.js package/build/v86.wasm package/build/v86-fallback.wasm package/LICENSE
cp "$work/package/build/"{libv86.js,v86.wasm,v86-fallback.wasm} "$output/vm/"
cp "$work/package/LICENSE" "$output/vm/LICENSE.v86"
fetch "https://raw.githubusercontent.com/copy/v86/$v86_revision/bios/seabios.bin" \
      73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98 "$output/vm/seabios.bin"
fetch "https://raw.githubusercontent.com/copy/v86/$v86_revision/bios/vgabios.bin" \
      a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880 "$output/vm/vgabios.bin"
kernel=pool/main/l/linux-signed-i386/linux-image-6.1.0-50-686-pae_6.1.176-1_i386.deb
kernel_digest=0d6241268f9344a998c3339c11e527ea8048d409d6c770f67c573707606a3f2e
fetch "https://deb.debian.org/debian/$kernel" "$kernel_digest" "$work/kernel.deb" ||
    fetch "https://snapshot.debian.org/archive/debian/20261201T000000Z/$kernel" "$kernel_digest" "$work/kernel.deb"
dpkg-deb -x "$work/kernel.deb" "$work/kernel"
cp "$work/kernel/boot/vmlinuz-6.1.0-50-686-pae" "$output/vm/linux.bin"
cp docs/DEMO.md "$output/vm/SOURCES.md"

image=${CONSOLED_GUEST_IMAGE:-consoled-demo-guest}
if [[ -z "${CONSOLED_GUEST_IMAGE:-}" ]]; then
    docker buildx build --platform linux/386 --load -t "$image" -f demo/guest/Dockerfile .
fi
container=$(docker create --platform linux/386 "$image")
docker export "$container" -o "$work/rootfs.tar"
python3 demo/guest/pack.py "$work/rootfs.tar" "$output/vm/guest.cpio.gz"
du -h "$output"/vm/*

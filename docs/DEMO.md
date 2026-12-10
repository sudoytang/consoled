# Browser-local Linux demo

The project site boots the i686 Debian guest in v86. Chromium downloads the
emulator, BIOS, Linux kernel and initramfs when you open the terminal at `demo/`. The VM keeps its
filesystem in memory and has no network device. Reset VM destroys the emulator
instance and boots the original image. Each VM supports one active terminal
session. After logout, use Reconnect to start a new login on the same VM.

The controls appear during startup and after disconnect. Press
**Ctrl+Alt+Shift+D** to open them during a session.

Log in as `demo` with password `demo`. This account is created only in the demo
image and has no administrative access.

## Build and serve

On an x86-64 Linux host with Docker Buildx, curl, dpkg-deb and Python 3:

```sh
demo/build-site.sh
python3 -m http.server 8000 --directory dist
```

Open http://localhost:8000 and follow **Open demo terminal**, or open http://localhost:8000/demo/ directly. All URLs within the site are
relative, so the directory also works at a GitHub Pages repository path. Serve
`v86.wasm` as `application/wasm`. The emulator uses WebAssembly in a single
browser context and does not need cross-origin isolation.

Set the repository's **Settings → Pages → Build and deployment → Source** to
**GitHub Actions**. The Browser demo workflow builds the site on pull requests
and deploys a Pages artifact from main. Kernel and emulator binary downloads
are verified by checksum. The guest image build uses the pinned Debian base,
the Rust 1.83 toolchain and the repository's Cargo.lock.

## Transport

Both transports feed the same session logic: initial resize, monitor IPC and
PTY relay. The guest bridge passes an inherited AF_UNIX socketpair to a local
monitor, which reexecs an unprivileged local child. The monitor runs the same
`/bin/login` path, passes the PTY with SCM_RIGHTS and uses the normal cleanup
code. The local mode keeps the child chroot, credential drop and
no-new-privileges. It uses an explicit `--no-seccomp` inside the 32-bit guest
because seccompiler 0.4 supports the production x86-64 and AArch64 targets.
The i686 demo build accepts only local monitor and child roles. Default
production builds exclude these roles and retain their TLS, Origin, network
limits and seccomp setup.

COM1 is for boot diagnostics. COM2 carries binary frames with a one-byte kind,
a four-byte unsigned big-endian length and the payload. Binary (1) and UTF-8
JSON control (2) carry the usual session messages. Close (3) carries a
two-byte code and optional UTF-8 reason from the server, or an empty payload
from the client. The serial bridge uses empty Ready (4), Open (5) and Ack (6)
frames for connection setup and flow control. Each direction may have one
unacknowledged data frame. The bridge acknowledges input after forwarding it
to the daemon socket. The browser acknowledges output after xterm consumes
it. Browser input is chunked to at most 1 KiB per frame for the guest serial
line buffer. The daemon sends at most 64 KiB per frame and the browser caps
its pending input queue at 256 KiB.

## Runtime and source references

[unkernel](https://github.com/pithings/unkernel) is an alternative with a
Linux kernel compiled to WebAssembly and an AArch64 userspace. This
implementation uses v86 because its separate serial channel can carry the
consoled protocol directly. The unkernel guest and its PAM and sandbox
behavior have not been exercised.

v86 runs a full Linux kernel and exposes a second UART. This supports the
Linux PTYs, process lifecycle, chroot, UNIX sockets and file descriptor
passing consoled needs. v86 does not support a 64-bit Linux guest. The guest
therefore uses Debian 12 i386. The demo uses one virtual serial link and
needs no guest Ethernet device.

- [v86 source and licensing](https://github.com/copy/v86)
- [SeaBIOS and VGA BIOS build inputs](https://github.com/copy/v86/tree/3d290f2fcdde31e41a70374fc87fc6ba19bc6849/bios)
- [SeaBIOS source](https://github.com/coreboot/seabios)
- [Debian Linux kernel source and packaging](https://sources.debian.org/src/linux/6.1.176-1/)
- Debian guest package copyright files are in `/usr/share/doc` in the image.
  Source packages are available from [Debian Sources](https://sources.debian.org/).

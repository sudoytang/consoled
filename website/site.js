import { SerialTransport } from "./serial.js";

const start = document.getElementById("start");
const reset = document.getElementById("reset");
const status = document.getElementById("status");
const fullscreen = document.getElementById("fullscreen");
const panel = document.documentElement;
let vm;
let serial;
let terminal;
let bootTimer;
let generation = 0;
let hadSession = false;

function loadEmulator() {
  if (window.V86) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("./vm/libv86.js", import.meta.url);
    script.onload = resolve;
    script.onerror = () => {
      script.remove();
      reject(new Error("Could not load the emulator"));
    };
    document.head.append(script);
  });
}

function asset(name) {
  return new URL("./vm/" + name, import.meta.url).href;
}

async function boot() {
  const attempt = ++generation;
  clearTimeout(bootTimer);
  start.disabled = true;
  reset.disabled = true;
  hadSession = false;
  start.hidden = true;
  status.textContent = "Loading emulator…";
  serial?.destroy();
  terminal ??= window.Consoled.attachConsole(document.getElementById("terminal"),
    value => { status.textContent = value; });
  terminal.reset();
  const previous = vm;
  vm = undefined;
  serial = undefined;
  try {
    await previous?.destroy();
    await loadEmulator();
    if (attempt !== generation) return;
    vm = new window.V86({
      wasm_path: asset("v86.wasm"),
      bios: { url: asset("seabios.bin") },
      vga_bios: { url: asset("vgabios.bin") },
      bzimage: { url: asset("linux.bin") },
      initrd: { url: asset("guest.cpio.gz") },
      cmdline: "console=ttyS0,115200 rdinit=/init pnpbios=off panic=-1 quiet",
      memory_size: 384 * 1024 * 1024,
      uart1: true,
      net_device: { type: "none" },
      disable_audio: true,
      autostart: true,
    });
    reset.disabled = false;
    bootTimer = setTimeout(() => fail("Linux did not finish booting. Reset the VM to retry."), 180000);
    vm.add_listener("download-progress", progress => {
      if (attempt !== generation) return;
      const percent = progress.total ? " " + Math.round(progress.loaded / progress.total * 100) + "%" : "";
      status.textContent = "Downloading VM assets…" + percent;
    });
    vm.add_listener("download-error", () => fail("Could not download the VM assets. Reset the VM to retry."));
    vm.add_listener("emulator-ready", () => {
      if (attempt === generation) status.textContent = "Booting Linux…";
    });
    serial = new SerialTransport(vm, () => {
      clearTimeout(bootTimer);
      if (attempt !== generation) return;
      if (!hadSession) {
        hadSession = true;
        terminal.attach(serial);
      } else {
        status.textContent = "Ready to reconnect";
        start.textContent = "Reconnect";
        start.disabled = false;
        start.hidden = false;
      }
    });
  } catch (error) {
    fail(error.message + ". Try again.");
  }

  function fail(message) {
    if (attempt !== generation) return;
    clearTimeout(bootTimer);
    status.textContent = message;
    start.textContent = "Retry";
    start.disabled = false;
    start.hidden = false;
    hadSession = false;
  }
}

start.addEventListener("click", () => {
  if (hadSession && serial) {
    start.disabled = true;
    start.hidden = true;
    terminal.attach(serial);
  } else {
    boot();
  }
});
reset.addEventListener("click", boot);
if (panel.requestFullscreen) {
  fullscreen.hidden = false;
  fullscreen.addEventListener("click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await panel.requestFullscreen();
    } catch {
      status.textContent = "Fullscreen is unavailable";
    }
  });
}

boot();

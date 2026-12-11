import { SerialTransport } from "./serial.js";

const start = document.getElementById("start");
const reset = document.getElementById("reset");
const status = document.getElementById("status");
const fullscreen = document.getElementById("fullscreen");
const controls = document.getElementById("demo-controls");
const dismiss = document.getElementById("dismiss");
const panel = document.documentElement;
let vm;
let serial;
let terminal;
let bootTimer;
let generation = 0;
let hadSession = false;

function asset(name) {
  return new URL("./vm/" + name, import.meta.url).href;
}

function showStatus(value) {
  status.textContent = value;
  controls.hidden = value === "Connected";
  dismiss.hidden = controls.hidden || !serial?.open;
}

function connect() {
  terminal.writeln("Demo login: demo / demo  |  Ctrl+Alt+Shift+D: demo controls");
  terminal.attach(serial);
}

function hideControls() {
  controls.hidden = true;
  terminal.focus();
}

async function boot() {
  const attempt = ++generation;
  clearTimeout(bootTimer);
  start.disabled = true;
  reset.disabled = true;
  hadSession = false;
  start.hidden = true;
  serial?.destroy();
  showStatus("Loading emulator…");
  terminal ??= window.Consoled.attachConsole(document.getElementById("terminal"),
    showStatus);
  terminal.reset();
  const previous = vm;
  vm = undefined;
  serial = undefined;
  try {
    await previous?.destroy();
    const { V86 } = await import("./vm/libv86.mjs");
    if (attempt !== generation) return;
    vm = new V86({
      cpu_type: "x86_64",
      acpi: true,
      graphics_adapter: "bochs_vga",
      wasm_path: asset("v86.wasm"),
      bios: { url: asset("seabios.bin") },
      vga_bios: { url: asset("vgabios.bin") },
      bzimage: { url: asset("linux.bin") },
      initrd: { url: asset("guest.cpio.gz") },
      cmdline: "console=ttyS0,115200 rdinit=/init pnpbios=off panic=-1",
      memory_size: 512 * 1024 * 1024,
      uart1: true,
      net_device: { type: "none" },
      audio_device: "none",
      disable_keyboard: true,
      disable_mouse: true,
      disable_speaker: true,
      autostart: true,
    });
    reset.hidden = false;
    reset.disabled = false;
    let bootLine = "";
    vm.add_listener("serial0-output-byte", byte => {
      if (attempt !== generation) return;
      if (byte === 10 || bootLine.length === 1024) {
        console.debug("[guest boot]", bootLine.trimEnd());
        bootLine = "";
      }
      if (byte !== 10) bootLine += String.fromCharCode(byte);
    });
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
        connect();
      } else {
        showStatus("Ready to reconnect");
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
    showStatus(message);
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
    connect();
  } else {
    boot();
  }
});
reset.addEventListener("click", boot);
dismiss.addEventListener("click", hideControls);
window.addEventListener("keydown", event => {
  if (!serial?.open || event.repeat || event.code !== "KeyD" ||
      !event.ctrlKey || !event.altKey || !event.shiftKey || event.metaKey) return;
  event.preventDefault();
  event.stopPropagation();
  if (controls.hidden) {
    controls.hidden = false;
    dismiss.hidden = false;
    dismiss.focus();
  } else {
    hideControls();
  }
}, { capture: true });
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

if (!new URLSearchParams(location.search).has("embed")) boot();

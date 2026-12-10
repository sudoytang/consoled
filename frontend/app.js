(function () {
  function attachConsole(container, onStatus) {
    const fit = new window.FitAddon.FitAddon();
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      theme: { background: "#000000", foreground: "#e6e6e6" },
    });
    const encoder = new TextEncoder();
    let transport;
    term.loadAddon(fit);
    term.open(container);

    function sendResize() {
      fit.fit();
      if (transport?.open) {
        transport.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    }

    term.onData(data => {
      if (transport?.open) transport.send(encoder.encode(data));
    });
    new ResizeObserver(sendResize).observe(container);

    return {
      attach(next) {
        transport = next;
        next.onopen = () => {
          sendResize();
          onStatus?.("Connected");
          term.focus();
        };
        next.onmessage = (bytes, consumed) => term.write(bytes, consumed);
        next.onclose = reason => {
          term.writeln("");
          term.writeln("[disconnected]");
          onStatus?.(reason || "Disconnected");
        };
        next.onerror = reason => {
          term.writeln("");
          term.writeln("[connection error]");
          onStatus?.(reason || "Connection error");
        };
        next.connect();
      },
      writeln(line) {
        term.writeln(line);
      },
      focus() {
        term.focus();
      },
      reset() {
        transport = undefined;
        term.reset();
      },
    };
  }

  class WebSocketTransport {
    get open() {
      return this.socket?.readyState === WebSocket.OPEN;
    }

    connect() {
      const url = new URL("/console", window.location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      this.socket = socket;
      socket.binaryType = "arraybuffer";
      socket.onopen = () => this.onopen();
      socket.onmessage = ({ data }) => {
        if (data instanceof ArrayBuffer) this.onmessage(new Uint8Array(data));
      };
      socket.onclose = () => this.onclose();
      socket.onerror = () => this.onerror();
    }

    send(data) {
      this.socket.send(data);
    }
  }

  window.Consoled = { attachConsole };
  const production = document.querySelector("[data-consoled-websocket]");
  if (production) attachConsole(production).attach(new WebSocketTransport());
})();

const BINARY = 1;
const TEXT = 2;
const CLOSE = 3;
const READY = 4;
const OPEN = 5;
const ACK = 6;
const HEADER_SIZE = 5;
const MAX_HOST_PAYLOAD = 1024;
const MAX_GUEST_PAYLOAD = 65536;
const MAX_QUEUED_BYTES = 256 * 1024;
const ACK_TIMEOUT_MS = 15000;

function frame(kind, payload = new Uint8Array()) {
  const bytes = new Uint8Array(HEADER_SIZE + payload.length);
  bytes[0] = kind;
  new DataView(bytes.buffer).setUint32(1, payload.length);
  bytes.set(payload, HEADER_SIZE);
  return bytes;
}

export class SerialTransport {
  constructor(vm, ready) {
    this.vm = vm;
    this.ready = ready;
    this.header = new Uint8Array(HEADER_SIZE);
    this.headerLength = 0;
    this.queue = [];
    this.queuedBytes = 0;
    this.open = false;
    this.receiveByte = byte => this.receive(byte);
    vm.add_listener("serial1-output-byte", this.receiveByte);
  }

  connect() {
    this.write(frame(OPEN));
    this.open = true;
    this.onopen();
  }

  send(data) {
    const text = typeof data === "string";
    const bytes = text ? new TextEncoder().encode(data) : data;
    if (this.queuedBytes + bytes.length > MAX_QUEUED_BYTES ||
        (text && bytes.length > MAX_HOST_PAYLOAD)) {
      this.fail("Input buffer is full. Reset the VM to retry.");
      return;
    }
    for (let offset = 0; offset < bytes.length; offset += MAX_HOST_PAYLOAD) {
      const chunk = bytes.subarray(offset, offset + MAX_HOST_PAYLOAD);
      this.queue.push(frame(text ? TEXT : BINARY, chunk));
      this.queuedBytes += chunk.length;
    }
    this.flush();
  }

  write(bytes) {
    this.vm.serial_send_bytes(1, bytes);
  }

  flush() {
    if (!this.open || this.ackTimer || this.queue.length === 0) return;
    this.ackTimer = setTimeout(() => this.fail("Guest stopped reading input. Reset the VM to retry."),
      ACK_TIMEOUT_MS);
    this.write(this.queue[0]);
  }

  clearInput() {
    clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    this.queue = [];
    this.queuedBytes = 0;
  }

  fail(reason) {
    this.open = false;
    this.clearInput();
    this.onerror?.(reason);
  }

  receive(byte) {
    if (this.headerLength < HEADER_SIZE) {
      this.header[this.headerLength++] = byte;
      if (this.headerLength < HEADER_SIZE) return;
      const length = new DataView(this.header.buffer).getUint32(1);
      if (length > MAX_GUEST_PAYLOAD) {
        this.destroy();
        this.fail("Invalid guest frame. Reset the VM to retry.");
        return;
      }
      this.payload = new Uint8Array(length);
      this.payloadLength = 0;
    } else {
      this.payload[this.payloadLength++] = byte;
    }

    if (this.payloadLength === this.payload.length) {
      this.headerLength = 0;
      this.message(this.header[0], this.payload);
    }
  }

  message(kind, payload) {
    if (kind === READY && payload.length === 0) {
      if (this.open) this.onclose("Session ended");
      this.open = false;
      this.clearInput();
      this.ready();
    } else if (kind === ACK && payload.length === 0 && this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
      this.queuedBytes -= this.queue.shift().length - HEADER_SIZE;
      this.flush();
    } else if (kind === BINARY) {
      const ack = () => {
        if (this.open) this.write(frame(ACK));
      };
      if (this.open) this.onmessage(payload, ack);
    } else if (kind === CLOSE && this.open) {
      const reason = new TextDecoder().decode(payload.subarray(2));
      this.open = false;
      this.clearInput();
      this.onclose(reason);
    }
  }

  destroy() {
    this.open = false;
    this.clearInput();
    this.vm.remove_listener("serial1-output-byte", this.receiveByte);
  }
}

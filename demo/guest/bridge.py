#!/usr/bin/python3
"""Relay binary messages on COM2 to one isolated consoled session at a time."""

import os
import selectors
import socket
import struct
import subprocess
import tty

BINARY, TEXT, CLOSE, READY, OPEN, ACK = range(1, 7)
HEADER = struct.Struct(">BI")
HOST_LIMIT = 1024
GUEST_LIMIT = 65536


def frame(kind, payload=b""):
    return HEADER.pack(kind, len(payload)) + payload


class Decoder:
    def __init__(self, limit):
        self.buffer = bytearray()
        self.limit = limit

    def read(self, fd):
        # Read only what is missing so the bridge can stop reading one
        # direction as soon as a frame is awaiting acknowledgment.
        missing = HEADER.size - len(self.buffer)
        if missing <= 0:
            _, size = HEADER.unpack_from(self.buffer)
            if size > self.limit:
                raise ValueError("oversized bridge frame")
            missing = HEADER.size + size - len(self.buffer)
        if missing:
            chunk = os.read(fd, missing)
            if not chunk:
                raise EOFError
            self.buffer.extend(chunk)
        if len(self.buffer) < HEADER.size:
            return None
        kind, size = HEADER.unpack_from(self.buffer)
        if size > self.limit:
            raise ValueError("oversized bridge frame")
        if len(self.buffer) == HEADER.size + size:
            payload = bytes(self.buffer[HEADER.size:])
            self.buffer.clear()
            return kind, payload
        return None


def write_all(fd, data):
    remaining = memoryview(data)
    while remaining:
        remaining = remaining[os.write(fd, remaining):]


def spawn_session():
    bridge, monitor = socket.socketpair()
    try:
        process = subprocess.Popen([
            "/usr/local/sbin/consoled", "--internal-role", "local-monitor",
            "--client-fd", str(monitor.fileno()), "--cert", "/unused", "--key", "/unused",
            "--no-seccomp",
        ], pass_fds=(monitor.fileno(),))
    except BaseException:
        bridge.close()
        raise
    finally:
        monitor.close()
    bridge.setblocking(False)
    return bridge, process


def session(serial, host):
    peer, process = spawn_session()
    try:
        exchange(serial, host, peer)
    except (BrokenPipeError, ConnectionResetError):
        write_all(serial, frame(CLOSE))
    finally:
        peer.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait()


def exchange(serial, host, peer):
    guest = Decoder(GUEST_LIMIT)
    pending = memoryview(b"")
    waiting_for_output_ack = False
    with selectors.DefaultSelector() as selector:
        selector.register(serial, selectors.EVENT_READ, "host")
        while True:
            events = 0 if waiting_for_output_ack else selectors.EVENT_READ
            if pending:
                events |= selectors.EVENT_WRITE
            if events:
                selector.register(peer, events, "guest")
            ready = selector.select()
            if events:
                selector.unregister(peer)

            for key, mask in ready:
                if key.data == "host":
                    message = host.read(serial)
                    if message is None:
                        continue
                    kind, payload = message
                    if kind == ACK and not payload and waiting_for_output_ack:
                        waiting_for_output_ack = False
                    elif kind in (TEXT, BINARY, CLOSE) and not pending:
                        pending = memoryview(frame(kind, payload))
                    else:
                        raise ValueError("unexpected host frame")
                else:
                    if mask & selectors.EVENT_WRITE:
                        pending = pending[peer.send(pending):]
                        if not pending:
                            write_all(serial, frame(ACK))
                    if mask & selectors.EVENT_READ:
                        try:
                            message = guest.read(peer.fileno())
                        except EOFError:
                            write_all(serial, frame(CLOSE))
                            return
                        if message is None:
                            continue
                        kind, payload = message
                        write_all(serial, frame(kind, payload))
                        if kind == CLOSE:
                            return
                        waiting_for_output_ack = True


def main():
    with open("/dev/ttyS1", "rb+", buffering=0) as serial:
        fd = serial.fileno()
        tty.setraw(fd)
        host = Decoder(HOST_LIMIT)
        while True:
            write_all(fd, frame(READY))
            while True:
                message = host.read(fd)
                if message == (OPEN, b""):
                    break
            session(fd, host)


if __name__ == "__main__":
    main()

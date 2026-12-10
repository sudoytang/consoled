#!/usr/bin/env python3
"""Convert a guest root filesystem tar to a gzip-compressed Linux initramfs."""

import gzip
import shutil
import stat
import sys
import tarfile

OMIT = ("dev/", "proc/", "sys/", "run/", "var/lib/apt/", "var/cache/apt/", "var/log/")


def pad(stream, size):
    stream.write(b"\0" * (-size % 4))


def header(stream, name, ino, mode=0, uid=0, gid=0, size=0):
    name = name.encode() + b"\0"
    fields = (ino, mode, uid, gid, 1, 0, size, 0, 0, 0, 0, len(name), 0)
    data = b"070701" + "".join(f"{value:08x}" for value in fields).encode() + name
    stream.write(data)
    pad(stream, len(data))


def pack(archive, stream):
    members = {}
    for member in archive:
        name = member.name.removeprefix("./").lstrip("/")
        if name and not name.startswith(OMIT):
            members[name] = member
    for ino, name in enumerate(sorted(members), 1):
        member = members[name]
        if member.isdir():
            kind, size = stat.S_IFDIR, 0
        elif member.issym():
            kind, size = stat.S_IFLNK, len(member.linkname.encode())
        elif member.isreg() or member.islnk():
            kind = stat.S_IFREG
            data = archive.extractfile(member)
            size = data.seek(0, 2)
            data.seek(0)
        else:
            continue
        header(stream, name, ino, kind | member.mode, member.uid, member.gid, size)
        if kind == stat.S_IFREG:
            with data:
                shutil.copyfileobj(data, stream)
        elif kind == stat.S_IFLNK:
            stream.write(member.linkname.encode())
        pad(stream, size)
    header(stream, "TRAILER!!!", 0)


if __name__ == "__main__":
    with tarfile.open(sys.argv[1]) as archive, open(sys.argv[2], "wb") as output:
        with gzip.GzipFile(fileobj=output, filename="", mode="wb", mtime=0) as stream:
            pack(archive, stream)

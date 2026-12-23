"""Isolated QA-process boundary used by the bootstrap compatibility tests only."""
from contextlib import ExitStack
import errno
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys


def peer(path, request, report):
    req = json.loads(request)
    req["pid"] = os.getpid()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(8)
        conn.connect(path)
        conn.sendall(json.dumps(req).encode() + b"\n")
        try:
            reply = conn.recv(8192)
        except ConnectionResetError:
            reply = b""
    Path(report).write_text(json.dumps({"peer": os.getpid(), "replyBytes": len(reply)}))


def paired_peer(path, request, report):
    base = json.loads(request)
    rows, streams = [], []
    with ExitStack() as stack:
        for challenge in (base["challenge"], "b" * 32):
            req = dict(base, challenge=challenge, pid=os.getpid())
            wire = json.dumps(req).encode() + b"\n"
            row = {"path": path, "pid": req["pid"], "challenge": challenge,
                   "requestSha256": hashlib.sha256(wire).hexdigest(), "connected": False,
                   "sentBytes": None, "error": None}
            rows.append(row)
            conn = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
            conn.settimeout(2)
            try:
                conn.connect(path)
                row["connected"] = True
                conn.sendall(wire)
                row["sentBytes"] = len(wire)
            except OSError as exc:
                row["error"] = {"at": "send" if row["connected"] else "connect",
                                "type": type(exc).__name__, "errno": errno.errorcode.get(exc.errno)}
            streams.append(conn)
        # The owner reads these completed client attempts before calling its real accept_request.
        Path(report + ".attempts").write_text(json.dumps(rows))
        os.write(1, b"!")
        for row, conn in zip(rows, streams, strict=True):
            if row["sentBytes"] is None:
                continue
            conn.settimeout(6)
            data = bytearray()
            try:
                while not data.endswith(b"\n") and len(data) < 8193:
                    part = conn.recv(8193 - len(data))
                    if not part:
                        row["readEnd"] = "eof"
                        break
                    data.extend(part)
                else:
                    row["readEnd"] = "line" if data.endswith(b"\n") else "oversize"
            except OSError as exc:
                row["readEnd"] = type(exc).__name__
            row["replyHex"] = data.hex()
        Path(report).write_text(json.dumps(rows))


if __name__ == "__main__":
    mode, *args = sys.argv[1:]
    if mode == "peer":
        peer(*args)
    elif mode == "paired":
        paired_peer(*args)
    elif mode in ("parent", "paired-parent"):
        paired = mode == "paired-parent"
        child = subprocess.run([sys.executable, "-ISB", __file__, "paired" if paired else "peer", *args],
                               timeout=20 if paired else 10, check=False)
        sys.exit(child.returncode)
    elif mode == "node-parent":
        root, output, report = args
        p = subprocess.run(["/usr/bin/node", "--import", "tsx", str(Path(__file__).with_name("producer_observer.mjs")),
                            root, output], cwd=root, stdout=subprocess.PIPE, timeout=25, check=False)
        observation=json.loads(p.stdout)
        observation["nodeWait"]=p.returncode
        Path(report).write_text(json.dumps(observation))
        # pnpm/QA presents a general nonzero; never use this as the adapter wait.
        sys.exit(0 if p.returncode == 0 else 1)
    else:
        sys.exit(2)

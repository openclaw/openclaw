import assert from "node:assert/strict";
import fs from "node:fs";

// Linux may hide a live worker's descriptors while its children remain visible.
function readDescriptor(read) {
  try {
    return read();
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) {
      return undefined;
    }
    throw error;
  }
}

// The socket owner is authoritative even if a launcher or CLI respawn adds a wrapper.
export function gatewayListenerPid(supervisorPid, port = 18789) {
  const listeningSockets = new Set(
    ["tcp", "tcp6"].flatMap((name) =>
      fs
        .readFileSync(`/proc/net/${name}`, "utf8")
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.trim().split(/\s+/u))
        .filter(
          (fields) => fields[3] === "0A" && Number.parseInt(fields[1].split(":")[1], 16) === port,
        )
        .map((fields) => `socket:[${fields[9]}]`),
    ),
  );
  assert(listeningSockets.size > 0, "the Gateway port must have a listening socket");
  const descendants = [supervisorPid];
  const listeners = [];
  for (const pid of descendants) {
    try {
      const children = fs
        .readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
        .trim()
        .split(/\s+/u)
        .filter(Boolean)
        .map(Number);
      descendants.push(...children);
      const fdDir = `/proc/${pid}/fd`;
      const fds = readDescriptor(() => fs.readdirSync(fdDir)) ?? [];
      const ownsListener = fds.some((fd) =>
        listeningSockets.has(readDescriptor(() => fs.readlinkSync(`${fdDir}/${fd}`))),
      );
      if (ownsListener) {
        listeners.push(pid);
      }
    } catch (error) {
      // Startup workers can exit while their parent's children list is being inspected.
      if (error.code !== "ENOENT" && error.code !== "ESRCH") {
        throw error;
      }
    }
  }
  assert.equal(listeners.length, 1, "one supervised Gateway must own the listening port");
  return listeners[0];
}

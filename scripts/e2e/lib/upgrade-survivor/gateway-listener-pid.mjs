import assert from "node:assert/strict";
import fs from "node:fs";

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
      const ownsListener = fs.readdirSync(`/proc/${pid}/fd`).some((fd) => {
        try {
          return listeningSockets.has(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        } catch (error) {
          if (error.code === "ENOENT" || error.code === "ESRCH") {
            return false;
          }
          throw error;
        }
      });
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

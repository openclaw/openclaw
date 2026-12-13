import assert from "node:assert/strict";
import fs from "node:fs";

// Workers under the same launcher can have private fd tables. Verify the reported
// Gateway PID against the process tree and the kernel's listeners on the fixture port.
export function gatewayListenerPid(supervisorPid, port, pid, previousPid) {
  assert(Number.isSafeInteger(pid) && pid > 1, "the serving Gateway must report its PID");
  let ancestor = pid;
  while (ancestor !== supervisorPid) {
    assert(ancestor > 1, "the serving Gateway must belong to the managed service");
    const status = fs.readFileSync(`/proc/${ancestor}/status`, "utf8");
    ancestor = Number(/^PPid:\s+(\d+)$/mu.exec(status)?.[1]);
  }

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
  const ownedListeners = (ownerPid) => {
    const sockets = new Set();
    for (const fd of fs.readdirSync(`/proc/${ownerPid}/fd`)) {
      try {
        const socket = fs.readlinkSync(`/proc/${ownerPid}/fd/${fd}`);
        if (listeningSockets.has(socket)) {
          sockets.add(socket);
        }
      } catch (error) {
        // A descriptor can close between listing it and reading its link.
        if (error.code !== "ENOENT") {
          throw error;
        }
      }
    }
    return sockets;
  };
  assert.deepEqual(
    ownedListeners(pid),
    listeningSockets,
    "the serving Gateway must own every socket listening on its port",
  );
  if (previousPid !== undefined && previousPid !== pid) {
    try {
      const status = fs.readFileSync(`/proc/${previousPid}/status`, "utf8");
      if (!/^State:\s+Z\b/mu.test(status)) {
        assert.equal(
          ownedListeners(previousPid).size,
          0,
          "the previous Gateway still owns a listener",
        );
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ESRCH") {
        throw error;
      }
    }
  }
  return pid;
}

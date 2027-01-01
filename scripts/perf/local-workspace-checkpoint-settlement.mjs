#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, chownSync, closeSync, constants, fstatSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { parseArgs } from "node:util";

const name = "local-workspace-checkpoint-settlement";

function main() {
  const {
    values: { root, socket, help },
  } = parseArgs({
    options: {
      root: { type: "string" },
      socket: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const usage = "Usage: node " + name + ".mjs --root DIR --socket PATH";
  if (help) {
    console.log(usage);
    return;
  }
  assert(root && socket, usage);
  assert(
    process.platform === "linux" && process.geteuid() === 0,
    "Run this observer as root in the private Linux rig",
  );
  assert(Buffer.byteLength(socket) < 108, "Socket path exceeds the Linux filesystem socket limit");
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  const owner = fstatSync(fd);
  const tools = { stdio: ["ignore", "ignore", "pipe", fd] };
  const mount = "/proc/self/fd/3";
  const clients = new Set();
  const request = Buffer.from("settle\n");
  const server = createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    client.on("error", () => client.destroy());
    const finish = (response) => {
      client.end(response);
      client.destroySoon();
    };
    client.setTimeout(10_000, () => finish("error: settlement request timed out\n"));
    let received = 0;
    client.on("data", (data) => {
      if (
        !client.writableEnded &&
        !data.equals(request.subarray(received, received + data.length))
      ) {
        finish("error: Invalid settlement request\n");
      }
      received += data.length;
    });
    client.once("end", () => {
      if (client.writableEnded) {
        return;
      }
      try {
        assert(received === request.length, "Invalid settlement request");
        execFileSync("sync", ["-f", mount], tools);
        execFileSync("btrfs", ["subvolume", "sync", mount], tools);
        finish("settled\n");
      } catch (error) {
        finish("error: " + error.message + "\n");
      }
    });
  });
  function stop(error) {
    if (error) {
      fail(error);
    }
    server.close();
    for (const client of clients) {
      client.destroy();
    }
  }
  server.once("close", () => closeSync(fd));
  server.once("error", stop);
  process.once("SIGTERM", () => stop());
  process.once("SIGINT", () => stop());
  process.umask(0o177);
  server.listen({ path: socket, backlog: 1 }, () => {
    try {
      chmodSync(socket, 0o600);
      chownSync(socket, owner.uid, owner.gid);
    } catch (error) {
      stop(error);
    }
  });
}

function fail(error) {
  console.error(error.message);
  console.error("[" + name + "] FAILED (exit 1)");
  process.exitCode = 1;
}

try {
  main();
} catch (error) {
  fail(error);
}

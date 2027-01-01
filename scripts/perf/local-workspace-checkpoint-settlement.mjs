#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, chownSync, closeSync, constants, fstatSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { getSystemErrorName, getSystemErrorMessage, parseArgs } from "node:util";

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
  const syncfs = fileURLToPath(new URL("./local-workspace-syncfs.mjs", import.meta.url));
  let active;
  let stopping = false;
  let pending = Promise.resolve();
  async function run(tool, ...args) {
    if (stopping) {
      return;
    }
    const child = spawn(tool, args, {
      stdio: ["ignore", tool === "bun" ? "pipe" : "ignore", "inherit", fd],
    });
    let result = "";
    child.stdout?.on("data", (chunk) => {
      if (result.length < 6) {
        result += chunk.toString("ascii", 0, 6);
      }
    });
    active = child;
    try {
      const [code, signal] = await once(child, "close");
      if (code === 1 && /^[1-9]\d{0,3}\n$/.test(result)) {
        const errno = Number(result);
        throw new Error(
          "syncfs failed: " +
            getSystemErrorName(-errno) +
            " (errno " +
            errno +
            ") " +
            getSystemErrorMessage(-errno),
        );
      }
      assert(code === 0, tool + " failed: " + (signal ?? code));
    } finally {
      active = undefined;
    }
  }
  const clients = new Set();
  const request = Buffer.from("settle\n");
  const server = createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    client.on("error", () => client.destroy());
    const finish = (response) => {
      if (!client.destroyed && !client.writableEnded) {
        client.end(response);
        client.destroySoon();
      }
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
      client.setTimeout(0);
      if (received !== request.length) {
        finish("error: Invalid settlement request\n");
        return;
      }
      pending = pending.then(async () => {
        if (client.destroyed) {
          return;
        }
        try {
          await run("bun", "--no-env-file", "--no-install", syncfs);
          await run("btrfs", "subvolume", "sync", "/proc/self/fd/3");
          finish("settled\n");
        } catch (error) {
          finish("error: " + error.message + "\n");
        }
      });
    });
  });
  function stop(error) {
    if (error) {
      fail(error);
    }
    if (stopping) {
      return;
    }
    stopping = true;
    active?.kill();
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

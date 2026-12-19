import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HOST_LOCALITY_SOCKET_PATH } from "./gateway/host-locality.js";
import { resolveLocalInterfaceAddressMatch } from "./gateway/net.js";
import { isMainModule } from "./infra/is-main.js";

export function createDockerHostLocalityServer(): net.Server {
  return net.createServer({ allowHalfOpen: true }, (socket) => {
    let done = false;
    let buffered = Buffer.alloc(0);
    const deadline = setTimeout(() => finish(false), 500);
    function finish(answer: boolean) {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(deadline);
      socket.end(JSON.stringify(answer) + "\n", () => socket.destroy());
    }
    socket.on("error", () => {
      done = true;
      clearTimeout(deadline);
    });
    socket.on("close", () => clearTimeout(deadline));
    socket.on("end", () => finish(false));
    socket.on("data", (chunk: Buffer) => {
      if (done) {
        return;
      }
      const newline = chunk.indexOf(10);
      const part = newline === -1 ? chunk : chunk.subarray(0, newline);
      if (buffered.byteLength + part.byteLength > 128) {
        finish(false);
        return;
      }
      buffered = Buffer.concat([buffered, part]);
      if (newline === -1) {
        return;
      }
      try {
        const ip: unknown = JSON.parse(buffered.toString("utf8"));
        finish(
          typeof ip === "string" &&
            net.isIP(ip) !== 0 &&
            resolveLocalInterfaceAddressMatch(ip) === true,
        );
      } catch {
        finish(false);
      }
    });
  });
}

if (isMainModule({ currentFile: fileURLToPath(import.meta.url) })) {
  const directory = path.dirname(HOST_LOCALITY_SOCKET_PATH);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  try {
    unlinkSync(HOST_LOCALITY_SOCKET_PATH);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  const server = createDockerHostLocalityServer();
  server.listen(HOST_LOCALITY_SOCKET_PATH, () => chmodSync(HOST_LOCALITY_SOCKET_PATH, 0o600));
  const stop = () => server.close();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

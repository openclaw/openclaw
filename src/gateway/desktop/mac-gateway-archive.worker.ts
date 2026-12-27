import fs from "node:fs/promises";
import { verifyEd25519SignatureBytes } from "../../infra/ed25519-signature.js";
import { serveWorkerTasks } from "../../infra/worker-task-server.js";
import type { MacArchiveVerification } from "./mac-gateway-archive.js";

declare const Bun: { mmap(path: string, options: { shared: false }): Uint8Array };

serveWorkerTasks<boolean, MacArchiveVerification>(
  async ({ path, size, publicKey, signatureBase64Url }) => {
    const bytes =
      process.versions.bun && typeof Bun.mmap === "function"
        ? Bun.mmap(path, { shared: false })
        : await fs.readFile(path);
    return (
      bytes.byteLength === size &&
      verifyEd25519SignatureBytes({
        publicKey,
        payload: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        signatureBase64Url,
      })
    );
  },
);

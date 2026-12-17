import { fileURLToPath } from "node:url";
// Fixed --import for the explicit direct Linux mock Gateway only. Inherited execArgv is inert
// in Node Workers, loader threads, helper CLIs and exec descendants. No process-wide TS loader.
import { isMainThread } from "node:worker_threads";
const owner = process.env.OPENCLAW_QA_STORAGE_OWNER;
if (
  isMainThread &&
  owner &&
  owner === String(process.ppid) &&
  process.platform === "linux" &&
  process.argv[1] === fileURLToPath(new URL("../../../dist/index.js", import.meta.url)) &&
  process.argv[2] === "gateway" &&
  process.argv[3] === "run" &&
  process.env.OPENCLAW_BUILD_PRIVATE_QA === "1" &&
  process.env.OPENCLAW_NO_RESPAWN === "1" &&
  process.env.OPENCLAW_QA_ORIGINAL_POST
) {
  delete process.env.OPENCLAW_QA_STORAGE_OWNER;
  const key = Symbol.for("openclaw.qa.sr01.gateway.control.preload");
  if (!Object.hasOwn(globalThis, key)) {
    Object.defineProperty(globalThis, key, { value: true });
    const { tsImport } = await import("tsx/esm/api");
    const { attachStoragePeer } = await tsImport("./storage-gateway-peer.ts", {
      parentURL: import.meta.url,
      tsconfig: fileURLToPath(new URL("../../../tsconfig.json", import.meta.url)),
    });
    // Does not wait for HELLO/ARM or depend on sessions.create during Gateway startup.
    attachStoragePeer(JSON.parse(process.env.OPENCLAW_QA_ORIGINAL_POST));
  }
}

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { startWebLoginWithQr, waitForWebLogin } from "./login-qr.js";

const events = new EventEmitter();
vi.mock("./session.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session.runtime.js")>()),
  fetchLatestWaWebVersion: async () => ({ isLatest: true, version: [2, 3000, 1] }),
  makeWASocket: () => {
    setImmediate(() => events.emit("connection.update", { qr: "fresh-qr" }));
    return { ev: events, ws: { close: () => events.removeAllListeners() } };
  },
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => clearRuntimeConfigSnapshot());

async function configureCorruptCredentials() {
  const authDir = tempDirs.make("openclaw-wa-custom-");
  const credsPath = path.join(authDir, "creds.json");
  await fs.writeFile(credsPath, "{x");
  setRuntimeConfigSnapshot({ channels: { whatsapp: { accounts: { work: { authDir } } } } });
  return credsPath;
}

it("offers a fresh QR when custom credentials are corrupt and no backup exists", async () => {
  const credsPath = await configureCorruptCredentials();
  const result = await startWebLoginWithQr({ accountId: "work", force: true });
  expect(result).toMatchObject({ qrDataUrl: expect.stringMatching(/^data:image\/png;base64,/) });
  expect(await fs.readFile(credsPath, "utf8")).toBe("{x");
  events.emit("connection.update", { connection: "close" });
  await waitForWebLogin({ accountId: "work" });
});

it("refuses forced relinking when a linked backup remains in a custom directory", async () => {
  const credsPath = await configureCorruptCredentials();
  const backup = JSON.stringify({ me: { id: "15551234567@s.whatsapp.net" } });
  await fs.writeFile(`${credsPath}.bak`, backup);

  const result = await startWebLoginWithQr({ accountId: "work", force: true });
  expect(result.message).toContain("existing auth could not be cleared");
  expect(await fs.readFile(credsPath, "utf8")).toBe("{x");
  expect(await fs.readFile(`${credsPath}.bak`, "utf8")).toBe(backup);
});

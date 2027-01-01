import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeBrowserNativeResponse } from "./src/browser/extension-native-protocol.js";
import { ensureExtensionRelayToken } from "./src/browser/extension-relay/relay-auth.js";
import { getFreePort } from "./src/browser/test-port.js";

async function releaseEntry(name: string, { deselected = false } = {}) {
  const prefix = await fs.mkdtemp(path.join(os.tmpdir(), "native-host-release-"));
  onTestFinished(() => fs.rm(prefix, { recursive: true, force: true }));
  const root = path.join(prefix, "releases", "selected", "openclaw");
  const browser = path.join(root, "dist", "extensions", "browser");
  const entry = path.join(browser, name);
  await fs.mkdir(browser, { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), '{"name":"openclaw","type":"module"}');
  const current = path.join(prefix, "releases", "current", "openclaw");
  await fs.mkdir(current, { recursive: true });
  await fs.writeFile(path.join(current, "package.json"), '{"name":"openclaw","type":"module"}');
  await fs.symlink(deselected ? current : root, path.join(prefix, "openclaw"));
  await fs.copyFile(new URL(name, import.meta.url), entry);
  await fs.symlink(new URL("./src", import.meta.url), path.join(browser, "src"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: prefix, OPENCLAW_OAUTH_DIR: prefix };
  const leases = path.join(prefix, "releases", ".leases", "selected");
  const launch = (...args: string[]) =>
    spawn(
      process.execPath,
      ["--import", new URL("../../scripts/tsx.mjs", import.meta.url).href, entry, ...args],
      { env, stdio: ["pipe", "pipe", "inherit"], timeout: 90_000 },
    );
  return { env, leases, launch };
}

it.skipIf(process.platform === "win32").each([false, true])(
  "leases the relay daemon release until SIGTERM shutdown (deselected: %s)",
  async (deselected) => {
    const { env, leases, launch } = await releaseEntry("relay-daemon-entry.ts", { deselected });
    await ensureExtensionRelayToken(env);
    const port = await getFreePort();
    const child = launch("--port", String(port));
    const closed = once(child, "close");
    try {
      await vi.waitFor(
        async () => {
          const response = await fetch(`http://127.0.0.1:${port}/`);
          await response.text();
        },
        { timeout: 60_000 },
      );
      expect(await fs.readdir(leases)).toEqual([expect.stringMatching(`^${child.pid}-`)]);
    } finally {
      child.kill("SIGTERM");
      await closed;
    }
    expect(child.exitCode).toBe(0);
    expect(await fs.readdir(leases)).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "leases a directly launched native host until its single response drains",
  async () => {
    const { leases, launch } = await releaseEntry("native-host-entry.ts");
    const origin = "chrome-extension://kcdjddhmeafeomebliikmbpblkmkfoig/";
    const child = launch(
      "--manifest",
      "manifest",
      "--launcher",
      "launcher",
      "--expected-origin",
      origin,
      origin,
    );
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    const closed = once(child, "close");
    try {
      await vi.waitFor(
        async () => {
          expect(await fs.readdir(leases)).toEqual([expect.stringMatching(`^${child.pid}-`)]);
        },
        { timeout: 10000 },
      );
    } finally {
      child.stdin.end();
      await closed;
    }
    expect(child.exitCode).toBe(0);
    expect(await fs.readdir(leases)).toEqual([]);
    expect(Buffer.concat(output)).toEqual(
      encodeBrowserNativeResponse({ v: 1, ok: false, code: "invalid_frame" }),
    );
  },
);

import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { encodeBrowserNativeResponse } from "./src/browser/extension-native-protocol.js";

it.skipIf(process.platform === "win32")(
  "leases a directly launched native host until its single response drains",
  async ({ onTestFinished }) => {
    const prefix = await fs.mkdtemp(path.join(os.tmpdir(), "native-host-release-"));
    onTestFinished(() => fs.rm(prefix, { recursive: true, force: true }));
    const root = path.join(prefix, "releases", "selected", "openclaw");
    const browser = path.join(root, "dist", "extensions", "browser");
    const entry = path.join(browser, "native-host-entry.ts");
    await fs.mkdir(browser, { recursive: true });
    await fs.writeFile(path.join(root, "package.json"), '{"name":"openclaw","type":"module"}');
    await fs.symlink(root, path.join(prefix, "openclaw"));
    await fs.copyFile(new URL("./native-host-entry.ts", import.meta.url), entry);
    await fs.symlink(new URL("./src", import.meta.url), path.join(browser, "src"));
    const origin = "chrome-extension://kcdjddhmeafeomebliikmbpblkmkfoig/";
    const child = spawn(
      process.execPath,
      [
        "--import",
        new URL("../../scripts/tsx.mjs", import.meta.url).href,
        entry,
        "--manifest",
        "manifest",
        "--launcher",
        "launcher",
        "--expected-origin",
        origin,
        origin,
      ],
      { stdio: ["pipe", "pipe", "inherit"], timeout: 15000 },
    );
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    const closed = once(child, "close");
    const leases = path.join(prefix, "releases", ".leases", "selected");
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

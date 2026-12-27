import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import {
  conptyCaseTimeoutMs,
  exerciseSandboxInterrupt,
} from "./agent-exec-sandbox-interrupt.windows.test-support.js";

it.runIf(parsePermissiveBooleanToken(process.env.OPENCLAW_LIVE_WINDOWS_RELEASE_CLI) === true)(
  "waits for slow sandbox disposal after attached Ctrl+C with the public Windows release CLI",
  async (ctx) => {
    expect(process.platform).toBe("win32");
    expect(process.arch).toBe("arm64");
    const windowsBuild = Number(os.release().split(".")[2]);
    expect(windowsBuild).toBeGreaterThanOrEqual(22000);
    const { stdout } = await promisify(execFile)("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_OperatingSystem).ProductType",
    ]);
    expect(stdout.trim(), "Windows client edition").toBe("1");

    const cli = process.env.OPENCLAW_TEST_RELEASE_CLI_PATH ?? "";
    const commit = process.env.OPENCLAW_TEST_RELEASE_COMMIT ?? "";
    expect(path.isAbsolute(cli), "absolute public launcher path").toBe(true);
    expect(path.basename(cli)).toBe("openclaw.mjs");
    expect(commit, "screened candidate revision").toMatch(/^[0-9a-f]{40}$/u);
    const packageRoot = path.dirname(cli);
    const files = [
      "openclaw.mjs",
      "package.json",
      "dist/entry.js",
      "dist/build-info.json",
      "dist/plugin-sdk/sandbox.js",
    ];
    // A linked dist or launcher could execute a different checkout from the
    // screened candidate. Bind every consumed artifact to its physical location.
    for (const file of files) {
      const absolute = path.join(packageRoot, file);
      expect((await fs.lstat(absolute)).isFile(), file).toBe(true);
      expect(path.relative(absolute, await fs.realpath(absolute)), file).toBe("");
    }
    const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8"));
    const info = JSON.parse(
      await fs.readFile(path.join(packageRoot, "dist/build-info.json"), "utf8"),
    );
    expect(manifest.name).toBe("openclaw");
    expect(manifest.bin.openclaw).toBe("openclaw.mjs");
    expect(manifest.exports["./plugin-sdk/sandbox"].default).toBe("./dist/plugin-sdk/sandbox.js");
    expect(manifest.version).toMatch(/\S/u);
    expect(info.version).toBe(manifest.version);
    expect(info.commit).toBe(commit);

    await exerciseSandboxInterrupt(ctx, cli);
    console.info(
      "windows-release-cli " +
        JSON.stringify({
          commit,
          version: info.version,
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          windowsBuild,
          files,
        }),
    );
  },
  conptyCaseTimeoutMs,
);

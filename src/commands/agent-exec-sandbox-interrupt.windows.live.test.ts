import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { getWindowsPowerShellExePath } from "../infra/windows-install-roots.js";
import {
  conptyCaseTimeoutMs,
  exerciseSandboxInterrupt,
} from "./agent-exec-sandbox-interrupt.windows.test-support.js";
import { verifyReleaseCli } from "./agent-exec-sandbox-release-layout.test-support.js";

it.runIf(parsePermissiveBooleanToken(process.env.OPENCLAW_LIVE_WINDOWS_RELEASE_CLI) === true)(
  "waits for slow sandbox disposal after attached Ctrl+C with the public Windows release CLI",
  async (ctx) => {
    expect(process.platform).toBe("win32");
    expect(process.arch).toBe("arm64");
    const windowsBuild = Number(os.release().split(".")[2]);
    expect(windowsBuild).toBeGreaterThanOrEqual(22000);
    const { stdout } = await promisify(execFile)(
      getWindowsPowerShellExePath(),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-CimInstance Win32_OperatingSystem).ProductType",
      ],
      { timeout: 10_000, maxBuffer: 4096, windowsHide: true },
    );
    expect(stdout.trim(), "Windows client edition").toBe("1");

    const { cli, commit, version, layout, files } = await verifyReleaseCli(
      process.env.OPENCLAW_TEST_RELEASE_CLI_PATH ?? "",
      process.env.OPENCLAW_TEST_RELEASE_COMMIT ?? "",
    );
    await exerciseSandboxInterrupt(ctx, cli);
    console.info(
      "windows-release-cli " +
        JSON.stringify({
          commit,
          version,
          layout,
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

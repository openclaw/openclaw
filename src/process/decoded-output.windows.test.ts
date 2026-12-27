import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getWindowsCmdExePath } from "../infra/windows-install-roots.js";
import { onDecodedOutput } from "./decoded-output.js";
import { runCommandWithTimeout } from "./exec.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// GitHub's Windows hosts use OEM code page 437, which has no TextDecoder label.
it.runIf(process.platform === "win32")(
  "keeps accented names from cmd.exe in captured and streamed output",
  async () => {
    const cwd = tempDirs.make("openclaw-oem-output-");
    await fs.writeFile(path.join(cwd, "résumé.txt"), "");
    const args = ["/d", "/c", "dir", "/b"];

    const captured = await runCommandWithTimeout([getWindowsCmdExePath(), ...args], {
      cwd,
      timeoutMs: 30_000,
    });
    expect(captured.stdout.trim()).toBe("résumé.txt");

    const child = spawn(getWindowsCmdExePath(), args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let streamed = "";
    onDecodedOutput(child.stdout, (chunk) => (streamed += chunk));
    await once(child, "close");
    expect(streamed.trim()).toBe("résumé.txt");
  },
);

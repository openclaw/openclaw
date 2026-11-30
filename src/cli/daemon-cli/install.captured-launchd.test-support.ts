import fs from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";
import {
  captureTestLaunchAgentDefinition,
  createTestLaunchAgentPlist,
} from "../../daemon/launchd-install.test-support.js";
import { decodeLaunchAgentPlistFixture } from "../../daemon/launchd-plist.test-support.js";
import { resolveLaunchAgentPlistPath } from "../../daemon/launchd-service-files.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import * as temporaryState from "../../infra/tmp-openclaw-dir.js";
import * as exec from "../../process/exec.js";
import { runtimeFixture } from "../update-cli/update-command-fixtures.test-support.js";
import { nativeResult } from "../update-cli/update-command-service-fixtures.test-support.js";

export async function writeFixture(file: string, contents: string, mode?: number) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, contents, { mode });
}
export const writeJson = (file: string, data: unknown) => writeFixture(file, JSON.stringify(data));

export function mockLaunchAgentExec(stableBun?: string) {
  vi.spyOn(exec, "runExec").mockImplementation(async (file, args, options) => {
    if (file === stableBun && args.includes("bun")) {
      const { version: bunVersion, sqliteVersion, sqliteProbe } = runtimeFixture("1.4.4", "3.53.4");
      return { stdout: JSON.stringify({ bunVersion, sqliteVersion, sqliteProbe }), stderr: "" };
    }
    if (file === "/usr/bin/plutil" && typeof options === "object" && options.input) {
      return decodeLaunchAgentPlistFixture(options.input, args[1]);
    }
    throw new Error(`Unexpected fixture subprocess: ${file}`);
  });
}

export function launchAgentFixture(home: string, label: string, env: NodeJS.ProcessEnv) {
  process.env = { HOME: home, NODE_ENV: "test", ...env };
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  mockSystemAccountHome();
  vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(home);
  return capturedLaunchAgentTarget(label);
}

export function capturedLaunchAgentTarget(label: string) {
  const uid = process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;
  const plist = resolveLaunchAgentPlistPath(process.env);
  const print = ["print", `${domain}/${label}`];
  const bootstrap = ["bootstrap", domain, plist];
  const message = `Could not find service "${label}" in domain for user gui: ${uid}`;
  return { plist, print, bootstrap, absent: nativeResult("", 113, message) };
}

export async function writeCapturedBunInstallation(state: string, label: string, plist: string) {
  const runtimeDir = path.join(state, "runtime");
  const candidate = path.join(runtimeDir, "new-build");
  const root = path.join(candidate, "lib/node_modules/openclaw");
  const cli = path.join(root, "openclaw.mjs");
  const entry = path.join(root, "dist/index.js");
  const bun = path.join(candidate, "bin/bun");
  const stable = path.join(runtimeDir, "service/bun");
  await writeFixture(bun, "synthetic Bun; never execute", 0o700);
  await writeFixture(cli, "// synthetic CLI\n");
  await writeFixture(entry, "// synthetic Gateway\n");
  await writeJson(path.join(root, "package.json"), { name: "openclaw", version: "1.0.0" });
  await fs.mkdir(path.dirname(stable), { recursive: true });
  await fs.copyFile(bun, stable);
  process.argv = [bun, cli];
  mockLaunchAgentExec(stable);
  const oldEntry = entry.replace("new-build", "old-build");
  const original = createTestLaunchAgentPlist({
    label,
    programArguments: [stable, "--no-install", oldEntry, "gateway"],
  });
  await writeFixture(plist, original, 0o600);
  const { replacementDigest } = await captureTestLaunchAgentDefinition(plist);
  return { root, stable, bun, entry, replacementDigest };
}

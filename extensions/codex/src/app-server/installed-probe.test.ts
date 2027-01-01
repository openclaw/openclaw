import type { PathLike } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as processRuntime from "openclaw/plugin-sdk/process-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commandResult } from "../../../test-support/command-result.test-support.js";
import { probeCodexAppServerHandshake } from "./installed-probe.js";
import { InstalledCodexProbeError } from "./managed-binary.js";

const fixture = vi.hoisted(() => ({ blockedPath: "" }));
const originalPlatform = process.platform;
const portablePlatform = originalPlatform === "darwin" ? "linux" : originalPlatform;
const missingPreferences = commandResult({
  stderr: "Error: Domain 'com.openai.codex' not found.",
  code: 1,
});
const programData = { ...missingPreferences, stdout: "C:\\ProgramData", stderr: "", code: 0 };
function setPlatform(platform: string) {
  Object.defineProperty(process, "platform", { value: platform });
  if (platform === "win32" || platform === "darwin") {
    return vi
      .spyOn(processRuntime, "runUtf8CommandWithTimeout")
      .mockResolvedValue(platform === "win32" ? programData : missingPreferences);
  }
  return undefined;
}
// mock-isolation: never read or depend on the host's managed Codex configuration.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    access(file: PathLike, mode?: number) {
      const normalized = typeof file === "string" ? file.replaceAll("\\", "/") : undefined;
      if (
        normalized === "/etc/codex/managed_config.toml" ||
        normalized === "/etc/codex/requirements.toml" ||
        normalized === "C:/ProgramData/OpenAI/Codex/requirements.toml"
      ) {
        return normalized === fixture.blockedPath
          ? Promise.resolve()
          : Promise.reject(Object.assign(new Error("absent fixture"), { code: "ENOENT" }));
      }
      return actual.access(file, mode);
    },
  };
});

beforeEach(() => {
  fixture.blockedPath = "";
  setPlatform(portablePlatform);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: originalPlatform });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.skipIf(originalPlatform === "win32")(
  "uses host Node for the standalone installation handshake",
  async () => {
    await withTempDir("openclaw-installed-probe-", async (root) => {
      vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
      const launcher = path.join(root, "codex.js");
      await writeFile(
        launcher,
        `process.stdin.once("data", () => {
  const userAgent = process.versions.bun || process.env.BUN_BE_BUN ? "wrong-runtime" : "codex-cli/0.162.1";
  console.log(JSON.stringify({ id: 1, result: { userAgent } }));
});`,
      );
      await expect(probeCodexAppServerHandshake(launcher)).resolves.toBe("0.162.1");
    });
  },
);

it.each([portablePlatform, ...(originalPlatform === "win32" ? [] : ["darwin"])])(
  "isolates environment and system-configured SQLite state during the %s handshake",
  async (platform) => {
    setPlatform(platform);
    await withTempDir("openclaw-installed-probe-", async (root) => {
      const existingHome = path.join(root, "existing-codex-state");
      const observedPath = path.join(root, "observed.json");
      const command = path.join(root, "codex-fixture.cjs");
      await mkdir(existingHome);
      await writeFile(
        command,
        `const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const home = process.env.CODEX_HOME;
const configured = ${JSON.stringify(existingHome)};
const overrideIndex = process.argv.indexOf("-c");
const override = overrideIndex < 0 ? undefined : process.argv[overrideIndex + 1];
const sqlite = override?.startsWith("sqlite_home=")
  ? JSON.parse(override.slice("sqlite_home=".length))
  : (configured ?? process.env.CODEX_SQLITE_HOME);
fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({home, sqlite}));
fs.writeFileSync(path.join(sqlite, "opened-database"), "selection probe");
readline.createInterface({input: process.stdin}).once("line", (line) => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({id: request.id, result: {userAgent: "codex-cli/0.162.1"}}) + "\\n");
});
`,
      );
      vi.stubEnv("CODEX_HOME", existingHome);
      vi.stubEnv("CODEX_SQLITE_HOME", existingHome);

      await expect(probeCodexAppServerHandshake(command)).resolves.toBe("0.162.1");

      const observed = JSON.parse(await readFile(observedPath, "utf8")) as {
        home: string;
        sqlite: string;
      };
      expect(observed.home).not.toBe(existingHome);
      expect(observed.sqlite).toBe(observed.home);
      expect(await readdir(existingHome)).toEqual([]);
      await expect(access(observed.home)).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

it.each([
  ["linux", "/etc/codex/managed_config.toml"],
  ["linux", "/etc/codex/requirements.toml"],
  ["win32", "C:/ProgramData/OpenAI/Codex/requirements.toml"],
  ["darwin", "config_toml_base64"],
  ["darwin", "requirements_toml_base64"],
])("does not launch a selection probe under managed %s %s", async (platform, target) => {
  const command = setPlatform(platform);
  fixture.blockedPath = target;
  if (platform === "darwin") {
    command?.mockImplementation(async (argv) =>
      argv.at(-1) === target
        ? { ...missingPreferences, code: 0, stdout: "Type is string", stderr: "" }
        : {
            ...missingPreferences,
            stderr: `Error: Could not find key '${argv.at(-1)}' in domain 'com.openai.codex'.`,
          },
    );
  }
  const error: unknown = await probeCodexAppServerHandshake(process.execPath).catch(
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof Error ? error.message : undefined).toBe(
    platform === "darwin"
      ? "cannot read managed Codex preferences for an isolated selection probe"
      : "managed Codex configuration prevents an isolated selection probe",
  );
  expect(error instanceof InstalledCodexProbeError ? error.reason : undefined).toBe(
    platform === "darwin" ? undefined : "managed-requirements",
  );
});

it.each([
  ["darwin", "timeout", "timed-out"],
  ["darwin", "unexpected output", undefined],
  ["win32", "timeout", "timed-out"],
  ["win32", "unexpected output", undefined],
])("classifies a %s host check %s as %s", async (platform, failure, reason) => {
  setPlatform(platform)?.mockResolvedValue(
    failure === "timeout"
      ? commandResult({ code: null, termination: "timeout" })
      : commandResult({ code: 2, stderr: "Error: unexpected" }),
  );

  const error: unknown = await probeCodexAppServerHandshake(process.execPath).catch(
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof InstalledCodexProbeError ? error.reason : undefined).toBe(reason);
});

import fs from "node:fs";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { resolveAcpxPluginConfig } from "./config.js";
import { listAcpxNativeAgents } from "./native-agents.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const antigravity = [
  { id: "antigravity", name: "Google Antigravity", runtimeId: "acp-antigravity" },
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

function writeExecutable(dir: string, name: string, body: string) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return file;
}

// Detection only resolves the CLI on PATH and never runs it.
const agyBody = `process.exit(1);`;

function hostPath(files: Record<string, string>) {
  const dir = fs.realpathSync(tempDirs.make("openclaw-acpx-native-cli-"));
  for (const [name, body] of Object.entries(files)) {
    writeExecutable(dir, name, body);
  }
  vi.stubEnv("PATH", dir);
  return dir;
}

it.skipIf(process.platform === "win32")(
  "launches Antigravity through its CLI's own ACP server when the CLI is on PATH",
  () => {
    const dir = hostPath({ agy: agyBody });
    const agy = path.join(dir, "agy");

    expect(resolveAcpxPluginConfig({ rawConfig: {} }).agents.antigravity).toEqual([agy, "acp"]);
    expect(listAcpxNativeAgents({}, antigravity)).toEqual([
      expect.objectContaining({ installation: "installed", signInCommand: `${agy} acp --login` }),
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps an installed registry runtime, with or without the CLI",
  () => {
    const registryRuntime: Record<string, string> = { "agy_acp_server.par": "process.exit(0);" };
    for (const files of [registryRuntime, { ...registryRuntime, agy: agyBody }]) {
      hostPath(files);
      expect(resolveAcpxPluginConfig({ rawConfig: {} }).agents).toStrictEqual({});
      const [agent] = listAcpxNativeAgents({}, antigravity);
      expect(agent).toMatchObject({ installation: "installed" });
      expect(agent).not.toHaveProperty("signInCommand");
    }

    hostPath({});
    expect(listAcpxNativeAgents({}, antigravity)).toEqual([
      expect.objectContaining({ installation: "missing" }),
    ]);
  },
);

it.skipIf(process.platform === "win32")("keeps a configured Antigravity command", () => {
  const dir = hostPath({ agy: agyBody, custom: "process.exit(0);" });
  const rawConfig = { agents: { antigravity: { command: path.join(dir, "custom") } } };

  expect(resolveAcpxPluginConfig({ rawConfig }).agents.antigravity).toEqual([
    path.join(dir, "custom"),
  ]);
  const [agent] = listAcpxNativeAgents(rawConfig, antigravity);
  expect(agent).toMatchObject({ installation: "installed" });
  expect(agent).not.toHaveProperty("signInCommand");
});

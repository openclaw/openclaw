import fs from "node:fs";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { createAcpxAgentRegistry, listAcpxNativeAgents } from "./native-agents.js";
import { withNativeCliLaunches } from "./native-cli-launch.js";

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

const launchOf = (rawConfig: unknown) =>
  createAcpxAgentRegistry(rawConfig).inspect("antigravity")?.launch;
const registryRuntime: Record<string, string> = { "agy_acp_server.par": "process.exit(0);" };

it.skipIf(process.platform === "win32")(
  "launches Antigravity through its CLI's own ACP server first when the CLI is on PATH",
  () => {
    for (const files of [{ agy: agyBody }, { ...registryRuntime, agy: agyBody }]) {
      const agy = path.join(hostPath(files), "agy");

      expect(launchOf({})).toEqual({ kind: "installed", argv: [agy, "acp"] });
      expect(listAcpxNativeAgents({}, antigravity)).toEqual([
        expect.objectContaining({
          installation: "installed",
          signInCommand: `${agy} acp --login`,
          updateCommand: `${agy} update`,
        }),
      ]);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "falls back to the registry runtime without the CLI",
  () => {
    const par = path.join(hostPath(registryRuntime), "agy_acp_server.par");
    // The registry launch adds platform arguments (Linux: `--uid=`); only the executable matters.
    const launch = launchOf({});
    expect(launch?.kind === "installed" ? launch.argv[0] : launch).toBe(par);
    const [agent] = listAcpxNativeAgents({}, antigravity);
    expect(agent).toMatchObject({ installation: "installed" });
    expect(agent).not.toHaveProperty("signInCommand");

    hostPath({});
    expect(listAcpxNativeAgents({}, antigravity)).toEqual([
      expect.objectContaining({ installation: "missing" }),
    ]);
  },
);

it.skipIf(process.platform === "win32")("keeps a configured Antigravity command", () => {
  const dir = hostPath({ agy: agyBody, custom: "process.exit(0);" });
  const rawConfig = { agents: { antigravity: { command: path.join(dir, "custom") } } };

  expect(launchOf(rawConfig)).toEqual({ kind: "installed", argv: [path.join(dir, "custom")] });
  const [agent] = listAcpxNativeAgents(rawConfig, antigravity);
  expect(agent).toMatchObject({ installation: "installed" });
  expect(agent).not.toHaveProperty("signInCommand");
});

it.skipIf(process.platform === "win32")("uses vibe-acp unless the operator replaces it", () => {
  const dir = hostPath({ "vibe-acp": agyBody, custom: agyBody });
  expect(createAcpxAgentRegistry({}).inspect("vibe")?.launch).toEqual({
    kind: "installed",
    argv: [path.join(dir, "vibe-acp")],
  });
  const config = { agents: { vibe: { command: "custom", args: ["--acp"] } } };
  expect(createAcpxAgentRegistry(config).inspect("vibe")?.launch).toEqual({
    kind: "installed",
    argv: [path.join(dir, "custom"), "--acp"],
  });
});

it("leaves the classic vibe command alone unless configured", () => {
  expect(withNativeCliLaunches({})).not.toHaveProperty("vibe");
  expect(withNativeCliLaunches({ vibe: ["custom", "--acp"] }).vibe).toEqual(["custom", "--acp"]);
});

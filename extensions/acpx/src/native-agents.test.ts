import fs from "node:fs";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { createAcpxAgentRegistry, listAcpxNativeAgents } from "./native-agents.js";
import {
  isInstalledAgyCommand,
  isInstalledAntigravityStandaloneCommand,
} from "./native-cli-launch.js";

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

it("validates a saved CLI in a later PATH directory", () => {
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const saved = tempDirs.make("openclaw-acpx-saved-cli-");
  const savedDir = process.platform === "win32" ? saved : path.join(saved, "with space ");
  fs.mkdirSync(savedDir, { recursive: true });
  const savedPath = fs.realpathSync(savedDir);
  const original = writeExecutable(savedPath, name, agyBody);
  const preferred = hostPath({ [name]: agyBody });
  vi.stubEnv("PATH", [preferred, savedPath].join(path.delimiter));
  if (process.platform === "win32") {
    vi.stubEnv("PATHEXT", ".EXE");
  }
  expect(launchOf({})).toMatchObject({
    kind: "installed",
    argv: [path.join(preferred, name), "acp"],
  });
  expect(isInstalledAgyCommand([original, "acp"])).toBe(true);
  expect(isInstalledAgyCommand([original, "acp", "--login"])).toBe(false);
  vi.stubEnv("PATH", preferred);
  expect(isInstalledAgyCommand([original, "acp"])).toBe(false);
});

it("validates a saved standalone launcher with its stock arguments", () => {
  const name = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
  const earlier = hostPath({ [name]: agyBody });
  const saved = hostPath({ [name]: agyBody });
  vi.stubEnv("PATH", [earlier, saved].join(path.delimiter));
  const command = [path.join(saved, name), ...(process.platform === "linux" ? ["--uid="] : [])];
  expect(launchOf({})).toMatchObject({
    kind: "installed",
    argv: [path.join(earlier, name), ...command.slice(1)],
  });
  expect(isInstalledAntigravityStandaloneCommand(command)).toBe(true);
  expect(isInstalledAntigravityStandaloneCommand([...command, "--custom"])).toBe(false);
});

it.skipIf(process.platform === "win32")("resolves a saved agy through an empty PATH entry", () => {
  const saved = hostPath({ agy: agyBody });
  const earlier = hostPath({ agy: agyBody });
  vi.stubEnv("PATH", `${earlier}${path.delimiter}`);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(saved);
  try {
    expect(isInstalledAgyCommand([path.join(saved, "agy"), "acp"])).toBe(true);
  } finally {
    cwd.mockRestore();
  }
});

it.skipIf(process.platform !== "win32")("accepts a saved agy.cmd from PATHEXT", () => {
  const saved = hostPath({ "agy.cmd": "exit /b 0" });
  const earlier = hostPath({ "agy.exe": agyBody });
  vi.stubEnv("PATH", [earlier, saved].join(path.delimiter));
  vi.stubEnv("PATHEXT", ".EXE;.CMD");
  expect(isInstalledAgyCommand([path.join(saved, "agy.cmd"), "acp"])).toBe(true);
});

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

it("disables only the native agents explicitly turned off", () => {
  const agents = [
    { id: "vibe", name: "Mistral Vibe", runtimeId: "acp-vibe" },
    { id: "opencode", name: "OpenCode", runtimeId: "acp-opencode" },
  ] as const;
  expect(listAcpxNativeAgents(undefined, agents).map(({ enabled }) => enabled)).toEqual([
    true,
    true,
  ]);
  expect(
    listAcpxNativeAgents({ nativeAgents: { vibe: false } }, agents).map(({ enabled }) => enabled),
  ).toEqual([false, true]);
});

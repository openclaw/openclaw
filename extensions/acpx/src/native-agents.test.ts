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

// `agy acp` answers ACP initialize on stdin like the real CLI; an old CLI has no `acp` command.
const answeringAgy = String.raw`
if (process.argv[2] !== "acp") process.exit(2);
process.stdin.once("data", () => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }) + "\n");
  process.exit(0);
});`;
const oldAgy = `process.stderr.write("unknown command acp\\n"); process.exit(1);`;

function hostPath(files: Record<string, string>) {
  const dir = fs.realpathSync(tempDirs.make("openclaw-acpx-native-cli-"));
  for (const [name, body] of Object.entries(files)) {
    writeExecutable(dir, name, body);
  }
  vi.stubEnv("PATH", dir);
  return dir;
}

it.skipIf(process.platform === "win32")(
  "launches Antigravity through its CLI's own ACP server when the CLI answers",
  () => {
    const dir = hostPath({ agy: answeringAgy });
    const agy = path.join(dir, "agy");

    expect(resolveAcpxPluginConfig({ rawConfig: {} }).agents.antigravity).toEqual([agy, "acp"]);
    expect(listAcpxNativeAgents({}, antigravity)).toEqual([
      expect.objectContaining({ installation: "installed", signInCommand: `${agy} acp --login` }),
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the registry runtime detection when the CLI cannot serve ACP",
  () => {
    hostPath({ agy: oldAgy, "agy_acp_server.par": "process.exit(0);" });

    expect(resolveAcpxPluginConfig({ rawConfig: {} }).agents).toStrictEqual({});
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
  const dir = hostPath({ agy: answeringAgy, custom: "process.exit(0);" });
  const rawConfig = { agents: { antigravity: { command: path.join(dir, "custom") } } };

  expect(resolveAcpxPluginConfig({ rawConfig }).agents.antigravity).toEqual([
    path.join(dir, "custom"),
  ]);
  const [agent] = listAcpxNativeAgents(rawConfig, antigravity);
  expect(agent).toMatchObject({ installation: "installed" });
  expect(agent).not.toHaveProperty("signInCommand");
});

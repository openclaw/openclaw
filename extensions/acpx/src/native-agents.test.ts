import fs from "node:fs";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { isModelNotFoundErrorMessage } from "openclaw/plugin-sdk/test-live";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createAcpxAgentRegistry, listAcpxNativeAgents } from "./native-agents.js";
import { runPrompt, withProcessRuntime } from "./runtime-process.test-support.js";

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

it.skipIf(process.platform === "win32")(
  "keeps configured Pi commands and requires the Pi CLI",
  () => {
    const dir = hostPath({ pi: agyBody, "pi-acp": agyBody });
    const previous = path.join(dir, "pi-acp");
    expect(
      createAcpxAgentRegistry({ agents: { PI: { command: previous } } }).inspect("pi")?.launch,
    ).toEqual({ kind: "installed", argv: [previous] });
    hostPath({ "pi-acp": agyBody });
    expect(createAcpxAgentRegistry({}).inspect("pi")?.launch).toMatchObject({
      kind: "missing",
      requirements: expect.arrayContaining([{ kind: "command", name: "pi" }]),
    });
  },
);

it.skipIf(process.platform === "win32")(
  "reports packaged Pi provider errors and accepts a healthy follow-up",
  async () => {
    const providerError = JSON.stringify({
      error: {
        code: 404,
        message: "This model is no longer available to new users.",
        status: "NOT_FOUND",
      },
    });
    const home = hostPath({
      pi: String.raw`if (process.argv.includes("--version")) {
  console.log("0.80.10");
  process.exit(0);
}
const model = { provider: "example", id: "test-model", name: "Test model", reasoning: false };
const state = {
  sessionId: "pi-provider-errors", sessionFile: process.cwd() + "/session.jsonl",
  model, thinkingLevel: "off", isStreaming: false, isCompacting: false
};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
import("node:readline").then(({ createInterface }) => {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    const data = {
      get_state: state, get_available_models: { models: [model] }, get_commands: { commands: [] }
    };
    if (!(request.type in data) && request.type !== "prompt" && request.type !== "abort") {
      send({ type: "response", id: request.id, command: request.type, success: false,
        error: "Unknown command: " + request.type });
      return;
    }
    send({ type: "response", id: request.id, command: request.type, success: true, data: data[request.type] });
    if (request.type !== "prompt") return;
    const failed = request.message === "fail";
    send({ type: "agent_start" });
    if (!failed) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK" } });
    send({ type: "message_end", message: { role: "assistant", stopReason: failed ? "error" : "stop",
      ...(failed ? { errorMessage: ${JSON.stringify(providerError)} } : {}) } });
    send({ type: "agent_end" });
    send({ type: "agent_settled" });
  });
});`,
      "pi-acp": agyBody,
    });
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, "agent"));
    vi.stubEnv("PI_ACP_PI_COMMAND", undefined);
    const registry = createAcpxAgentRegistry({});
    const launch = registry.inspect("pi")?.launch;
    assert(launch?.kind === "installed");
    await withProcessRuntime(
      "packaged-pi-errors",
      async ({ runtime }) => {
        const handle = await runtime.ensureSession({
          agentId: "main",
          sessionKey: "pi-provider-errors",
          agent: "pi",
          agentCommand: launch.argv,
          mode: "persistent",
        });
        const failed = await runPrompt(runtime, {
          handle,
          text: "fail",
          mode: "prompt",
          requestId: "failed",
        });
        assert(failed.result.status === "failed");
        expect(failed.result.error.message).toContain(providerError);
        expect(isModelNotFoundErrorMessage(failed.result.error.message)).toBe(true);
        const recovered = await runPrompt(runtime, {
          handle,
          text: "recover",
          mode: "prompt",
          requestId: "recovered",
        });
        expect(recovered).toMatchObject({
          text: expect.stringContaining("OK"),
          result: { status: "completed" },
        });
      },
      { agent: "pi", agentRegistry: registry },
    );
  },
);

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

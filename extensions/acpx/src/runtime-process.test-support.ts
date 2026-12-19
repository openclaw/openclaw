import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentRegistry, createFileSessionStore } from "acpx/runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import type { resolveAcpxPluginConfig } from "./config.js";
import { AcpxRuntime } from "./runtime.js";

export type RuntimeHandle = Awaited<ReturnType<AcpxRuntime["ensureSession"]>>;
export type RuntimeOptions = ConstructorParameters<typeof AcpxRuntime>[0];
export type OwnerRuntimeOptions = Partial<
  RuntimeOptions & { agent: string; args: string[]; script: string }
>;
type TurnInput = Parameters<AcpxRuntime["startTurn"]>[0];

export async function prepareTestWrappers(
  root: string,
  pluginConfig: ReturnType<typeof resolveAcpxPluginConfig>,
) {
  const { vi } = await import("vitest");
  const { prepareAcpxCodexAuthConfig } = await import("./codex-auth-bridge.js");
  const codexHome = path.join(root, "empty-codex-home");
  await fs.mkdir(codexHome);
  vi.stubEnv("CODEX_HOME", codexHome);
  return prepareAcpxCodexAuthConfig({ pluginConfig, stateDir: root });
}

export async function testProcessLeases(state: OpenClawTestState) {
  const { createAcpxProcessLeaseStore, openAcpxProcessLeaseStateStore } =
    await import("./process-lease.js");
  const { createPluginStateKeyedStoreForTests } =
    await import("openclaw/plugin-sdk/plugin-state-test-runtime");
  return createAcpxProcessLeaseStore({
    store: openAcpxProcessLeaseStateStore((options) =>
      createPluginStateKeyedStoreForTests("acpx", { ...options, env: state.env }),
    ),
  });
}

export function createTestGate() {
  const entered = createDeferred<void>();
  const released = createDeferred<void>();
  return {
    entered: entered.promise,
    release: released.resolve,
    settle: async (...pending: (Promise<unknown> | undefined)[]) => {
      released.resolve();
      await Promise.allSettled(pending.filter((operation) => operation !== undefined));
    },
    hold: async () => {
      entered.resolve();
      await released.promise;
    },
  };
}

export function createHeldCall<Args extends unknown[], Result>(
  call: (...args: Args) => Promise<Result>,
) {
  const gate = createTestGate();
  return {
    ...gate,
    call: (...args: Args) => gate.hold().then(() => call(...args)),
  };
}

export function fixtureSession(sessionKey: string, mode: "persistent" | "oneshot" = "persistent") {
  return { sessionKey, agent: "fixture", mode };
}

export function mcpServers(agentId?: string, sessionKey = "shared") {
  return ["openclaw-plugin-tools", "openclaw-tools", "user-server"].map((name) => {
    const scoped = agentId !== undefined && name !== "user-server";
    return {
      name,
      command: process.execPath,
      args: scoped ? ["server.mjs", "--openclaw-agent-id", agentId] : ["server.mjs"],
      env: scoped ? [{ name: "OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY", value: sessionKey }] : [],
    };
  });
}

export async function withProcessRuntime(
  label: string,
  run: (fixture: {
    runtime: AcpxRuntime;
    state: OpenClawTestState;
    store: RuntimeOptions["sessionStore"];
    directory: string;
    create: (overrides?: Partial<RuntimeOptions>) => AcpxRuntime;
  }) => Promise<void>,
  options: OwnerRuntimeOptions | ((state: OpenClawTestState) => Promise<OwnerRuntimeOptions>) = {},
) {
  await withOpenClawTestState({ label }, async (state) => {
    const directory = path.join(state.root, "peer");
    await fs.mkdir(directory);
    const resolved = typeof options === "function" ? await options(state) : options;
    const base = ownerRuntimeOptions(state.root, resolved);
    const runtimes: AcpxRuntime[] = [];
    const create = (overrides: Partial<RuntimeOptions> = {}) => {
      const runtime = new AcpxRuntime({ ...base, ...overrides });
      runtimes.push(runtime);
      return runtime;
    };
    try {
      await run({ runtime: create(), state, store: base.sessionStore, directory, create });
    } finally {
      for (const runtime of runtimes) {
        await runtime.shutdown();
      }
    }
  });
}
export const ownerAgentScript = fileURLToPath(
  new URL("../../../test/fixtures/acp/owner-agent.mjs", import.meta.url),
);

export function ownerRuntimeOptions(
  root: string,
  options: OwnerRuntimeOptions = {},
): RuntimeOptions {
  const { agent = "fixture", args = [], script = ownerAgentScript, ...overrides } = options;
  const agentRegistry =
    overrides.agentRegistry ??
    createAgentRegistry({
      overrides: { [agent]: [process.execPath, script, path.join(root, "peer"), ...args] },
    });
  return {
    cwd: root,
    sessionStore: overrides.sessionStore ?? createFileSessionStore({ stateDir: root }),
    agentRegistry,
    permissionMode: "deny-all",
    timeoutMs: 5000,
    ...overrides,
  };
}

export async function copyNodeExecutable(root: string, name: string) {
  const destination = path.join(root, process.platform === "win32" ? `${name}.exe` : name);
  await (process.platform === "win32" ? fs.copyFile : fs.symlink)(process.execPath, destination);
  return destination;
}

export async function runPrompt(runtime: AcpxRuntime, input: TurnInput) {
  const turn = runtime.startTurn(input);
  let text = "";
  for await (const event of turn.events) {
    if (event.type === "text_delta") {
      text += event.text;
    }
  }
  return { text, result: await turn.result };
}

export async function promptJson(
  runtime: AcpxRuntime,
  handle: RuntimeHandle,
  text: string,
  requestId = text,
) {
  const turn = await runPrompt(runtime, { handle, text, mode: "prompt", requestId });
  assert.equal(turn.result.status, "completed");
  return JSON.parse(turn.text);
}

export function packagedPiCli(providerError: string) {
  return String.raw`if (process.argv.includes("--version")) {
  console.log("0.80.10");
  process.exit(0);
}
Promise.all([import("node:fs"), import("node:path"), import("node:crypto"), import("node:readline"), import("node:os")])
  .then(([fs, path, { randomUUID }, { createInterface }, { homedir }]) => {
    const model = { provider: "example", id: "test-model", name: "Test model", reasoning: false };
    const sessionId = randomUUID();
    const directory = path.join(
      process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent"),
      "sessions"
    );
    const state = {
      sessionId, sessionFile: path.join(directory, sessionId + ".jsonl"),
      model, thinkingLevel: "off", isStreaming: false, isCompacting: false
    };
    const messages = [];
    const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const request = JSON.parse(line);
      if (request.type === "set_model") {
        if (request.provider !== model.provider || request.modelId !== model.id) {
          send({ type: "response", id: request.id, command: request.type, success: false,
            error: "Unknown model: " + request.provider + "/" + request.modelId });
          return;
        }
        state.model = model;
        send({ type: "response", id: request.id, command: request.type, success: true, data: model });
        return;
      }
      const data = {
        get_state: state, get_available_models: { models: [model] },
        get_commands: { commands: [] }, get_messages: { messages }
      };
      if (!(request.type in data) && request.type !== "prompt" && request.type !== "abort") {
        send({ type: "response", id: request.id, command: request.type, success: false,
          error: "Unknown command: " + request.type });
        return;
      }
      send({ type: "response", id: request.id, command: request.type, success: true, data: data[request.type] });
      if (request.type !== "prompt") return;
      const failed = request.message === "fail";
      const answer = { role: "assistant", stopReason: failed ? "error" : "stop",
        ...(failed ? { errorMessage: ${JSON.stringify(providerError)} } : { content: [{ type: "text", text: "OK" }] }) };
      messages.push({ role: "user", content: request.message }, answer);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(state.sessionFile, [
        { type: "session", version: 3, id: sessionId, cwd: process.cwd() },
        ...messages.map((message, index) => ({ type: "message", id: "entry-" + index, message }))
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      send({ type: "agent_start" });
      if (!failed) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK" } });
      send({ type: "message_end", message: answer });
      send({ type: "agent_end" });
      send({ type: "agent_settled" });
    });
  });`;
}

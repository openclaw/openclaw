import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AcpxRuntime as BaseAcpxRuntime,
  type AcpRuntimeOptions,
  createAgentRegistry,
  createFileSessionStore,
} from "acpx/runtime";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, vi } from "vitest";
import { prepareAcpxCodexAuthConfig } from "./codex-auth-bridge.js";
import { splitCommandParts } from "./command-line.js";
import { resolveAcpxPluginConfig } from "./config.js";
import { harnessSessionKey } from "./harness-session-key.js";
import { createAcpNativeSessionControls } from "./harness.js";
import {
  createAcpxProcessLeaseStore,
  openAcpxProcessLeaseStateStore,
  readAcpxProcessLeaseIdentity,
} from "./process-lease.js";
import {
  copyNodeExecutable,
  ownerAgentScript as script,
  ownerRuntimeOptions,
  promptJson as prompt,
  fixtureSession,
  withProcessRuntime,
} from "./runtime-process.test-support.js";
import { AcpxRuntime } from "./runtime.js";
const sessionKey = "agent:main:acp:argv";
const samples = ["", "space value", `owner's "choice"`, String.raw`C:\tools\adapter`];
type Agents = Record<string, { command: string; args: string[] }>;
const agentConfig = (workspaceDir: string, agents: Agents) =>
  resolveAcpxPluginConfig({ workspaceDir, rawConfig: { agents } });

async function prepareWrappers(
  root: string,
  pluginConfig: ReturnType<typeof resolveAcpxPluginConfig>,
) {
  const codexHome = path.join(root, "empty-codex-home");
  await fs.mkdir(codexHome);
  vi.stubEnv("CODEX_HOME", codexHome);
  return prepareAcpxCodexAuthConfig({
    pluginConfig,
    stateDir: root,
  });
}

it("does not reinterpret a legacy command when a workspace file has the same name", async () => {
  await withOpenClawTestState({ label: "acpx-command-source" }, async (state) => {
    await fs.writeFile(path.join(state.root, "node --version"), "workspace content");
    const config = agentConfig(state.root, {
      fixture: { command: "node --version", args: ["suffix"] },
    });
    expect(config.agents.fixture).toEqual(["node", "--version", "suffix"]);
  });
});

afterEach(() => vi.unstubAllEnvs());

it("continues an explicitly resumed native session after the chat directory changes", async () => {
  await withProcessRuntime(
    "acpx-native-resume-cwd",
    async ({ runtime, state, directory }) => {
      const cwd = path.join(state.root, "before");
      const nextCwd = path.join(state.root, "after");
      await fs.mkdir(cwd);
      await fs.mkdir(nextCwd);
      const chat = {
        agentId: "main",
        sessionId: "native-chat",
        sessionKey: "agent:main:native-chat",
        workspaceDir: state.root,
        cwd,
      };
      const target = {
        agentId: chat.agentId,
        sessionKey: harnessSessionKey(chat.agentId, "acp-opencode", chat.sessionId),
        agent: "opencode",
        mode: "persistent" as const,
        bridgeSession: { agentId: chat.agentId, sessionKey: chat.sessionKey, native: true },
        cwd,
      };
      const original = await runtime.ensureSession(target);
      expect(await prompt(runtime, original, "before")).toMatchObject({ history: ["before"] });
      const saved = await runtime.ensureSession({
        ...target,
        sessionKey: harnessSessionKey(chat.agentId, "acp-opencode", "saved-chat"),
        bridgeSession: { agentId: chat.agentId, sessionKey: "agent:main:saved-chat", native: true },
      });
      expect(await prompt(runtime, saved, "saved")).toMatchObject({ history: ["saved"] });
      const controls = createAcpNativeSessionControls({
        agent: "opencode",
        label: "OpenCode",
        api: createTestPluginApi({
          id: "acpx",
          pluginConfig: {
            agents: { opencode: { command: process.execPath, args: [script, directory] } },
          },
          runtime: createPluginRuntimeMock(),
        }),
        getRuntime: async () => runtime,
      });
      await controls.bind({ ...chat, cwd: nextCwd }, saved.backendSessionId!);
      const resumed = await runtime.ensureSession({ ...target, cwd: nextCwd });
      expect(resumed.backendSessionId).toBe(saved.backendSessionId);
      expect(resumed.cwd).toBe(nextCwd);
      expect(await prompt(runtime, resumed, "after")).toMatchObject({
        history: ["saved", "after"],
      });
      const previous = await runtime.ensureSession({
        ...target,
        sessionKey: harnessSessionKey(chat.agentId, "acp-opencode", "previous-chat"),
        bridgeSession: {
          agentId: chat.agentId,
          sessionKey: "agent:main:previous-chat",
          native: true,
        },
        resumeSessionId: original.backendSessionId,
      });
      expect(await prompt(runtime, previous, "check")).toMatchObject({
        history: ["before", "check"],
      });
    },
    { agent: "opencode" },
  );
});

it("passes child-only environment through the ACPX process factory", async () => {
  await withProcessRuntime(
    "acpx-agent-env",
    async ({ runtime }) => {
      const handle = await runtime.ensureSession(fixtureSession(sessionKey));
      expect(await prompt(runtime, handle, "inspect")).toMatchObject({ workerThreads: "7" });
    },
    async ({ root }) => ({
      agentProcessEnv: { TOKIO_WORKER_THREADS: "7" },
      sessionStore: createFileSessionStore({ stateDir: path.join(root, "state") }),
      args: ["--capture-worker-env"],
      timeoutMs: undefined,
    }),
  );
});

it.each([
  { wrapped: true, form: "path" },
  { wrapped: false, form: "relative" },
  { wrapped: false, form: "combined" },
])(
  "preserves ACP argv through real processes and reconnect (leased=$wrapped, command=$form)",
  async ({ wrapped, form }) => {
    await withOpenClawTestState({ label: "acpx-argv-process" }, async (state) => {
      const peerDirectory = path.join(state.root, "peer");
      await fs.mkdir(peerDirectory);
      const executable = await copyNodeExecutable(state.root, "node program");
      const args = [script, peerDirectory, ...samples];
      const agent = wrapped ? "codex" : "fixture";
      const spawnExecutable =
        form === "relative" ? `.${path.sep}${path.basename(executable)}` : executable;
      const configuredCommand =
        form === "path"
          ? executable
          : `"${spawnExecutable}"${form === "combined" ? ` "${script}" "${peerDirectory}"` : ""}`;
      let config = agentConfig(state.root, {
        [agent]: { command: configuredCommand, args: form === "combined" ? samples : args },
      });
      if (wrapped) {
        config = await prepareWrappers(state.root, config);
      }
      const store = createFileSessionStore({ stateDir: config.stateDir });
      const leases = createAcpxProcessLeaseStore({
        store: openAcpxProcessLeaseStateStore((options) =>
          createPluginStateKeyedStoreForTests("acpx", {
            ...options,
            env: state.env,
          }),
        ),
      });
      const createRuntime = () =>
        new AcpxRuntime(
          ownerRuntimeOptions(state.root, {
            sessionStore: store,
            agentRegistry: createAgentRegistry({ overrides: config.agents }),
            timeoutMs: 15_000,
            openclawWrapperRoot: wrapped ? path.join(state.root, "acpx") : undefined,
            openclawGatewayInstanceId: wrapped ? "argv-test" : undefined,
            openclawProcessLeaseStore: wrapped ? leases : undefined,
          }),
        );
      let runtime = createRuntime();
      let handle: Awaited<ReturnType<AcpxRuntime["ensureSession"]>> | undefined;
      try {
        handle = await runtime.ensureSession({ ...fixtureSession(sessionKey), agent });
        const expected = { argv: samples, history: ["first"] };
        expect(await prompt(runtime, handle, "first")).toMatchObject(expected);
        const record = await store.load(handle.acpxRecordId!);
        const command = splitCommandParts(config.agents[agent]!);
        expect(record?.agentArgv?.slice(0, command.length)).toEqual(command);
        const identity = readAcpxProcessLeaseIdentity(record?.agentArgv);
        if (wrapped) {
          expect(identity?.gatewayInstanceId).toBe("argv-test");
          expect(await leases.load(identity!.leaseId)).toMatchObject({
            rootPid: record!.pid,
            sessionKey,
            state: "open",
          });
        } else {
          expect(record?.agentArgv).toEqual([spawnExecutable, ...args]);
        }
        await runtime.close({ handle, reason: "restart" });
        runtime = createRuntime();
        const resumed = await runtime.ensureSession({ ...fixtureSession(sessionKey), agent });
        expect(resumed.backendSessionId).toBe(handle.backendSessionId);
        handle = resumed;
        expected.history.push("second");
        expect(await prompt(runtime, handle, "second")).toMatchObject(expected);
        const restored = await store.load(handle.acpxRecordId!);
        expect(readAcpxProcessLeaseIdentity(restored?.agentArgv)).toEqual(identity);
      } finally {
        const closing = handle ? runtime.close({ handle, reason: "done" }) : Promise.resolve();
        await closing.finally(resetPluginStateStoreForTests);
      }
    });
  },
);

it.skipIf(process.platform === "win32")(
  "reuses an unchanged persisted POSIX scalar ACP command",
  async () => {
    await withOpenClawTestState({ label: "acpx-scalar-reuse" }, async (state) => {
      const peerDirectory = path.join(state.root, "peer");
      await fs.mkdir(peerDirectory);
      const argv = [process.execPath, script, peerDirectory];
      const scalar = argv.map((arg) => JSON.stringify(arg)).join(" ");
      const store = createFileSessionStore({ stateDir: state.root });
      const options = (command: string | string[]) =>
        ownerRuntimeOptions(state.root, {
          sessionStore: store,
          agentRegistry: createAgentRegistry({ overrides: { fixture: command } }),
        });
      const previous = new BaseAcpxRuntime(options(scalar));
      const original = await previous.ensureSession(fixtureSession(sessionKey));
      await previous.close({ handle: original, reason: "upgrade" });
      const runtime = new AcpxRuntime(options(argv));
      const handle = await runtime.ensureSession(fixtureSession(sessionKey));
      try {
        expect(handle.backendSessionId).toBe(original.backendSessionId);
        expect((await store.load(handle.acpxRecordId!))?.agentCommand).toBe(scalar);
        expect(await prompt(runtime, handle, "resumed")).toMatchObject({ history: ["resumed"] });
      } finally {
        await runtime.close({ handle, reason: "test-complete" });
      }
    });
  },
);

it.each([
  ["persistent", "removed old executable"],
  ["persistent", "failed load"],
  ["persistent", "explicit override"],
  ["oneshot", "removed old executable"],
  ["oneshot", "failed load"],
] as const)(
  "preserves Pi's owned conversation across an adapter change: %s, %s",
  async (mode, scenario) => {
    await withProcessRuntime("acpx-pi-adoption", async ({ create, state, store, directory }) => {
      const source = `process.argv.splice(2, 0, ${JSON.stringify(directory)}); await import(${JSON.stringify(pathToFileURL(script).href)});`;
      const previousBin = path.join(state.root, "previous-pi.mjs");
      const nextBin = path.join(state.root, "next-pi.mjs");
      await fs.writeFile(previousBin, source);
      await fs.writeFile(nextBin, source);
      const previousCommand = [process.execPath, previousBin];
      const nextCommand = [process.execPath, nextBin];
      const previous = create({
        agentRegistry: createAgentRegistry({ overrides: { pi: previousCommand } }),
      });
      const target = {
        sessionKey: "agent:main:acp:pi-adoption",
        agent: "pi",
        mode,
        bridgeSession: { agentId: "main", sessionKey: "agent:main:main", native: true },
      };
      const original = await previous.ensureSession(target);
      expect(await prompt(previous, original, "before")).toMatchObject({ history: ["before"] });
      await previous.close({ handle: original, reason: "restart" });
      if (scenario === "removed old executable") {
        await fs.rename(previousBin, `${previousBin}.removed`);
      }
      if (scenario === "failed load") {
        const history = path.join(directory, `${original.backendSessionId}.json`);
        await fs.rename(history, `${history}.unavailable`);
      }

      const requests: string[] = [];
      const runtime = create({
        agentRegistry: createAgentRegistry({ overrides: { pi: nextCommand } }),
        openclawManagedPiCommand: scenario === "explicit override" ? undefined : nextCommand,
        onAcpMessage(direction, message) {
          if (
            direction === "outbound" &&
            "method" in message &&
            typeof message.method === "string"
          ) {
            requests.push(message.method);
          }
        },
      });
      const ensure = () =>
        runtime.ensureSession({
          ...target,
          agentCommand: nextCommand,
          ...(mode === "oneshot" ? { persistedHandle: original } : {}),
        });
      if (scenario === "failed load") {
        await expect(ensure()).rejects.toThrow();
        expect(requests).toContain("session/load");
        expect(requests).not.toContain("session/new");
        expect((await store.load(original.acpxRecordId!))?.acpSessionId).toBe(
          original.backendSessionId,
        );
        return;
      }

      const handle = await ensure();
      if (scenario === "explicit override") {
        expect(handle.backendSessionId).not.toBe(original.backendSessionId);
        expect(requests).toContain("session/new");
        expect(await prompt(runtime, handle, "after")).toMatchObject({ history: ["after"] });
      } else {
        expect(handle.backendSessionId).toBe(original.backendSessionId);
        expect(requests).toContain("session/load");
        expect(requests).not.toContain("session/new");
        expect(await prompt(runtime, handle, "after")).toMatchObject({
          history: ["before", "after"],
        });
      }
    });
  },
);

it("keeps generated Codex and Claude wrapper commands as portable argv", async () => {
  await withOpenClawTestState({ label: "acpx-wrapper-argv" }, async (state) => {
    const prepared = await prepareWrappers(
      state.root,
      agentConfig(state.root, {
        codex: { command: "codex-acp", args: samples },
        claude: { command: "claude-agent-acp", args: samples },
      }),
    );
    const wrapper = (agent: string) => [
      process.execPath,
      path.join(state.root, "acpx", `${agent}-acp-wrapper.mjs`),
      ...samples,
    ];
    expect(prepared.agents.codex).toEqual(wrapper("codex"));
    expect(prepared.agents.claude).toEqual(wrapper("claude-agent"));
  });
});

it("binds the prepared launch command to its selected ACP agent", async () => {
  const codex = [process.execPath, "/fixture/codex.mjs"];
  const claude = [process.execPath, "/fixture/claude.mjs"];
  const runtime = new AcpxRuntime(
    {
      cwd: process.cwd(),
      sessionStore: { load: async () => undefined, save: async () => {} },
      agentRegistry: createAgentRegistry({ overrides: { codex, claude } }),
      probeAgent: "codex",
      permissionMode: "deny-all",
    },
    {
      probeRunner: async (options: AcpRuntimeOptions) => {
        expect(options.agentRegistry.resolve("codex")).toEqual(codex);
        expect(options.agentRegistry.resolve("claude")).toEqual(claude);
        return { ok: true, message: "ready" };
      },
    },
  );
  expect(await runtime.doctor()).toMatchObject({ ok: true });
});

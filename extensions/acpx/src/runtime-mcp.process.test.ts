import fs from "node:fs/promises";
import path from "node:path";
import {
  AcpxRuntime as BaseAcpxRuntime,
  createAgentRegistry,
  createFileSessionStore,
  type AcpSessionStore,
} from "acpx/runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import {
  copyNodeExecutable,
  ownerAgentScript as peer,
  ownerRuntimeOptions,
  promptJson,
  runPrompt,
  createTestGate,
  createHeldCall,
  fixtureSession,
  mcpServers,
  withProcessRuntime,
  type RuntimeHandle,
} from "./runtime-process.test-support.js";
import { AcpxRuntime } from "./runtime.js";

function holdCheckpoint(
  runtime: AcpxRuntime,
  store: AcpSessionStore,
  handle: RuntimeHandle,
  requestId: string,
) {
  const gate = createTestGate();
  const save = store.save.bind(store);
  let held = false;
  let promptAdmitted = false;
  const saveSpy = vi.spyOn(store, "save").mockImplementation(async (record) => {
    if (
      promptAdmitted &&
      !held &&
      record.acpxRecordId === handle.acpxRecordId &&
      record.messages.length > 0
    ) {
      held = true;
      await gate.hold();
    }
    await save(record);
  });
  const turn = runtime.startTurn({ handle, text: `${requestId} turn`, mode: "prompt", requestId });
  const events = (async () => {
    for await (const event of turn.events) {
      void event;
    }
  })();
  void events.catch(() => {});
  const admit = async () => {
    await turn.promptStarted;
    promptAdmitted = true;
  };
  return { turn, events, gate, saveSpy, admit };
}

async function expectSessionStatus(runtime: AcpxRuntime, handle: RuntimeHandle) {
  expect((await runtime.getStatus({ handle })).backendSessionId).toBe(handle.backendSessionId);
}

it.each([process.platform === "win32" ? "bridge" : "env-bridge", "catalog", "openclaw-direct"])(
  "scopes MCP at the real ACP boundary across reconnect (%s)",
  async (scenario) => {
    const bridge = scenario === "bridge" || scenario === "env-bridge";
    const catalog = scenario === "catalog";
    const agent = scenario === "openclaw-direct" ? "openclaw" : "fixture";
    await withOpenClawTestState({ label: "acpx-mcp-process" }, async (state) => {
      const directory = path.join(state.root, "peer");
      await fs.mkdir(directory);
      const wrapper = path.join(state.root, "openclaw.mjs");
      await fs.writeFile(
        wrapper,
        `process.argv.splice(2, 1); await import(${JSON.stringify(new URL("../../../test/fixtures/acp/owner-agent.mjs", import.meta.url).href)});`,
      );
      const directCommand = [process.execPath, peer, directory];
      const bridgeCommand = [process.execPath, wrapper, "acp", directory];
      const command =
        scenario === "env-bridge"
          ? ["env", "OPENCLAW_HIDE_BANNER=1", ...bridgeCommand]
          : bridge
            ? bridgeCommand
            : directCommand;
      const store = createFileSessionStore({ stateDir: state.root });
      const createRuntime = (configuredCommand = command) =>
        new AcpxRuntime(
          ownerRuntimeOptions(state.root, {
            sessionStore: store,
            agentRegistry: createAgentRegistry({ overrides: { [agent]: configuredCommand } }),
            pluginToolsMcpBridgeEnabled: true,
            openclawToolsMcpBridgeEnabled: true,
            mcpServers: mcpServers(),
          }),
        );
      let runtime = createRuntime();
      const handles: RuntimeHandle[] = [];
      try {
        for (const agentId of ["main", "work"]) {
          const handle = await runtime.ensureSession({
            sessionKey: "shared",
            agentId,
            agent,
            mode: catalog ? "oneshot" : "persistent",
            bridgeSession: catalog ? null : undefined,
          });
          handles.push(handle);
        }
        const verify = async (reconnected = false) => {
          const results = await Promise.all(
            handles.map((handle) => promptJson(runtime, handle, "show context", handle.agentId!)),
          );
          for (const result of results) {
            // Classic sessions get OpenClaw tool servers only from a turn's own grant.
            expect(reconnected ? result.loadedMcpServers : result.mcpServers).toEqual(
              bridge || catalog ? [] : mcpServers().filter(({ name }) => name === "user-server"),
            );
          }
        };
        await verify();
        for (const handle of handles) {
          await runtime.close({ handle, reason: "restart" });
        }
        runtime = createRuntime(bridge ? directCommand : bridgeCommand);
        for (const handle of handles) {
          await runtime.setMode({ handle, mode: "review" });
          await runtime.setConfigOption({ handle, key: "tone", value: "brief" });
        }
        await verify(true);
      } finally {
        for (const handle of handles) {
          await runtime.close({ handle, reason: "test-complete", discardPersistentState: true });
        }
      }
    });
  },
);

it.each([
  ["stdio", []],
  ["http", ["--http-mcp"]],
  ["claude", ["--persist-on-prompt", "@agentclientprotocol/claude-agent-acp"]],
  ["claude bun wrapper", ["--persist-on-prompt"]],
  ["no reload", ["--no-session-load"]],
  ["openclaw bridge", []],
] as const)(
  "attaches each classic turn's own OpenClaw tool servers (%s)",
  async (transport, args) => {
    await withProcessRuntime(
      "acpx-turn-tools",
      async ({ create, state, directory }) => {
        const runtime = create({
          pluginToolsMcpBridgeEnabled: true,
          openclawToolsMcpBridgeEnabled: true,
          mcpServers: mcpServers(),
        });
        const wrapper = path.join(state.root, "openclaw.mjs");
        await fs.writeFile(
          wrapper,
          `process.argv.splice(2, process.argv.indexOf("acp") - 1); await import(${JSON.stringify(new URL("../../../test/fixtures/acp/owner-agent.mjs", import.meta.url).href)});`,
        );
        const claude = transport === "claude" || transport === "claude bun wrapper";
        let executable = process.execPath;
        let script = peer;
        if (transport === "claude bun wrapper") {
          // The generated argv contains no npm package spec to identify the adapter.
          executable = await copyNodeExecutable(state.root, "bun");
          script = path.join(state.root, "claude-agent-acp-wrapper.mjs");
          await fs.writeFile(
            script,
            `await import(${JSON.stringify(new URL("../../../test/fixtures/acp/owner-agent.mjs", import.meta.url).href)});`,
          );
        }
        // A launch-time override (such as a Codex model) lives only in the recorded command.
        const agentCommand =
          transport === "openclaw bridge"
            ? [
                process.execPath,
                wrapper,
                "--profile",
                "work",
                "acp",
                directory,
                "--launch-override",
              ]
            : [executable, script, directory, ...args, "--launch-override"];
        const handle = await runtime.ensureSession({
          ...fixtureSession("turn-tools"),
          agentId: "main",
          agentCommand,
        });
        const requested: string[] = [];
        const grant = (tools: string, turn: number) => `Bearer ${tools}-${turn}`;
        const turn = async (text: string, index: number) => {
          const { text: reply, result } = await runPrompt(runtime, {
            handle,
            text,
            mode: "prompt",
            requestId: text,
            host: {
              openToolLoopback: async ({ tools }) => {
                requested.push(tools);
                if (index === 3) {
                  return undefined;
                }
                return {
                  url: "http://127.0.0.1:9/mcp",
                  headers: { Authorization: grant(tools, index) },
                  stdio: {
                    command: process.execPath,
                    args: ["loopback-stdio-bridge.js"],
                    env: { OPENCLAW_MCP_TOKEN: grant(tools, index) },
                  },
                  toolNames: [],
                };
              },
            },
          });
          expect(result.status).toBe("completed");
          return JSON.parse(reply);
        };
        const servers = (index: number) =>
          [
            ["openclaw-plugin-tools", "plugin"],
            ["openclaw-tools", "openclaw"],
          ].map(([name, tools]) =>
            transport === "http"
              ? {
                  type: "http",
                  name,
                  url: "http://127.0.0.1:9/mcp",
                  headers: [{ name: "Authorization", value: grant(tools!, index) }],
                }
              : {
                  name,
                  command: process.execPath,
                  args: ["loopback-stdio-bridge.js"],
                  env: [{ name: "OPENCLAW_MCP_TOKEN", value: grant(tools!, index) }],
                },
          );
        const userServer = mcpServers().filter(({ name }) => name === "user-server");
        try {
          const first = await turn("one", 1);
          const second = await turn("two", 2);
          expect(first.mcpServers).toEqual(
            transport === "openclaw bridge"
              ? []
              : claude
                ? [...userServer, ...servers(1)]
                : userServer,
          );
          expect(second.history).toEqual(["one", "two"]);
          expect(second.argv).toContain("--launch-override");
          if (transport === "no reload" || transport === "openclaw bridge") {
            expect(requested).toEqual([]);
            expect(second.loadedMcpServers).toBeUndefined();
            return;
          }
          expect(requested).toEqual(["plugin", "openclaw", "plugin", "openclaw"]);
          if (claude) {
            expect(first.loadedMcpServers).toBeUndefined();
          } else {
            expect(first.loadedMcpServers).toEqual([...userServer, ...servers(1)]);
          }
          expect(second.loadedMcpServers).toEqual([...userServer, ...servers(2)]);
          // A turn with no eligible tools drops the previous turn's servers and keeps user servers.
          const third = await turn("three", 3);
          expect(third.history).toEqual(["one", "two", "three"]);
          expect(third.loadedMcpServers).toEqual(userServer);
        } finally {
          await runtime.close({ handle, reason: "test-complete", discardPersistentState: true });
        }
      },
      { args: [...args] },
    );
  },
);

it("does not replace an exact Claude resume target before its first prompt", async () => {
  await withProcessRuntime(
    "acpx-turn-tools-exact",
    async ({ create }) => {
      const runtime = create({ openclawToolsMcpBridgeEnabled: true });
      const target = { ...fixtureSession("turn-tools-exact"), agentId: "main" };
      const handle = await runtime.ensureSession(target);
      const originalId = handle.backendSessionId;
      expect(originalId).toBeTruthy();
      await runtime.ensureSession({ ...target, resumeSessionId: originalId });
      try {
        const { result } = await runPrompt(runtime, {
          handle,
          text: "one",
          mode: "prompt",
          requestId: "one",
          host: {
            openToolLoopback: async () => ({
              url: "http://127.0.0.1:9/mcp",
              headers: {},
              stdio: { command: process.execPath, args: [], env: {} },
              toolNames: [],
            }),
          },
        });
        expect(result).toMatchObject({
          status: "failed",
          error: { detailCode: "SESSION_RESUME_REQUIRED" },
        });
        expect(handle.backendSessionId).toBe(originalId);
      } finally {
        await runtime.close({ handle, reason: "test-complete", discardPersistentState: true });
      }
    },
    { args: ["--persist-on-prompt", "@agentclientprotocol/claude-agent-acp"] },
  );
});

it("keeps changed session settings after a turn reattaches its tools", async () => {
  await withProcessRuntime(
    "acpx-turn-tools-controls",
    async ({ create }) => {
      const runtime = create({ openclawToolsMcpBridgeEnabled: true });
      const handle = await runtime.ensureSession({
        ...fixtureSession("turn-tools-controls"),
        agentId: "main",
      });
      try {
        await runtime.setConfigOption({ handle, key: "tone", value: "brief" });
        await runtime.setModel({ handle, model: "selected" });
        const { text, result } = await runPrompt(runtime, {
          handle,
          text: "one",
          mode: "prompt",
          requestId: "one",
          host: {
            openToolLoopback: async () => ({
              url: "http://127.0.0.1:9/mcp",
              headers: { Authorization: "Bearer turn" },
              stdio: {
                command: process.execPath,
                args: ["loopback-stdio-bridge.js"],
                env: { OPENCLAW_MCP_TOKEN: "turn" },
              },
              toolNames: [],
            }),
          },
        });
        expect(result.status).toBe("completed");
        // The agent forgets model and config on load, so these values arrive only by replay.
        expect(JSON.parse(text)).toMatchObject({
          history: ["one"],
          tone: "brief",
          currentModelId: "selected",
          controlsAfterLoad: expect.arrayContaining(["tone:brief", "model:selected"]),
          loadedMcpServers: [expect.objectContaining({ name: "openclaw-tools" })],
        });
      } finally {
        await runtime.close({ handle, reason: "test-complete", discardPersistentState: true });
      }
    },
    { args: ["--forget-config-on-load", "--model-controls"] },
  );
});

it("keeps a chosen session mode when it reattaches turn tools", async () => {
  await withProcessRuntime(
    "acpx-turn-tools-mode",
    async ({ create }) => {
      const runtime = create({ openclawToolsMcpBridgeEnabled: true });
      const handle = await runtime.ensureSession({
        ...fixtureSession("turn-tools-mode"),
        agentId: "main",
      });
      const openToolLoopback = vi.fn(async () => ({
        url: "http://127.0.0.1:9/mcp",
        headers: { Authorization: "Bearer turn" },
        stdio: {
          command: process.execPath,
          args: ["loopback-stdio-bridge.js"],
          env: { OPENCLAW_MCP_TOKEN: "turn" },
        },
        toolNames: [],
      }));
      try {
        await runtime.setMode({ handle, mode: "review" });
        const { text, result } = await runPrompt(runtime, {
          handle,
          text: "one",
          mode: "prompt",
          requestId: "one",
          host: { openToolLoopback },
        });
        expect(result.status).toBe("completed");
        expect(JSON.parse(text)).toMatchObject({ history: ["one"], mode: "review" });
        expect(openToolLoopback).toHaveBeenCalledWith({ tools: "openclaw" });
      } finally {
        await runtime.close({ handle, reason: "test-complete", discardPersistentState: true });
      }
    },
    { args: ["--forget-config-on-load"] },
  );
});

it("forgets a oneshot record's turn tools once it closes", async () => {
  await withProcessRuntime("acpx-turn-tools-close", async ({ create }) => {
    const runtime = create({ openclawToolsMcpBridgeEnabled: true });
    const attachments: ReadonlySet<string> = Reflect.get(runtime, "turnToolAttachments");
    const handle = await runtime.ensureSession({
      ...fixtureSession("turn-tools-close", "oneshot"),
      agentId: "main",
    });
    const { result } = await runPrompt(runtime, {
      handle,
      text: "one",
      mode: "prompt",
      requestId: "one",
      host: {
        openToolLoopback: async () => ({
          url: "http://127.0.0.1:9/mcp",
          headers: { Authorization: "Bearer turn" },
          stdio: {
            command: process.execPath,
            args: ["loopback-stdio-bridge.js"],
            env: { OPENCLAW_MCP_TOKEN: "turn" },
          },
          toolNames: [],
        }),
      },
    });
    expect(result.status).toBe("completed");
    expect(attachments.size).toBe(1);
    // Each oneshot gets its own record, so a closed one must not leave its marker behind.
    await runtime.close({ handle, reason: "oneshot-complete", discardPersistentState: true });
    expect(attachments.size).toBe(0);
  });
});

it("finishes an admitted discard after reset retires its pending snapshot", async () => {
  await withProcessRuntime("acpx-discard-snapshot", async ({ runtime, store }) => {
    const target = { sessionKey: "discard-snapshot", agentId: "main" };
    await runtime.prepareFreshSession(target);
    const handle = await runtime.ensureSession({ ...target, agent: "fixture", mode: "persistent" });
    const shutdown = vi.spyOn(BaseAcpxRuntime.prototype, "shutdown");
    const load = store.load.bind(store);
    const snapshot = createHeldCall(load);
    const loadSpy = vi.spyOn(store, "load").mockImplementationOnce(snapshot.call);
    const closing = runtime.close({ handle, reason: "discard", discardPersistentState: true });
    void closing.catch(() => {});
    try {
      await snapshot.entered;
      await runtime.prepareFreshSession(target);
      expect(shutdown).not.toHaveBeenCalled();
      snapshot.release();
      await closing;
      const persisted = await load(handle.acpxRecordId!);
      expect(persisted).toMatchObject({ closed: true, acpx: { reset_on_next_ensure: true } });
      expect(shutdown).toHaveBeenCalledOnce();
    } finally {
      await snapshot.settle(closing);
      loadSpy.mockRestore();
      shutdown.mockRestore();
    }
  });
});

it("cleans up real initialization that completes after reset", async () => {
  let exited = false;
  await withProcessRuntime(
    "acpx-superseded-initialization",
    async ({ runtime, store, directory }) => {
      const saveGate = createHeldCall(store.save.bind(store));
      const saveSpy = vi.spyOn(store, "save").mockImplementationOnce(saveGate.call);
      const target = { ...fixtureSession("superseded-initialization"), agentId: "main" };
      const initializing = runtime.ensureSession(target);
      void initializing.catch(() => {});
      try {
        await saveGate.entered;
        expect(exited).toBe(false);
        await runtime.prepareFreshSession(target);
        saveGate.release();
        await expect(initializing).rejects.toThrow("superseded by reset");
        expect(exited).toBe(true);
        expect(await fs.readdir(directory)).toEqual([]);
      } finally {
        await saveGate.settle(initializing);
        saveSpy.mockRestore();
      }
    },
    {
      processLifecycle: {
        onExit: () => {
          exited = true;
        },
      },
    },
  );
});

it.each([false, true])(
  "keeps controls attached to distinct oneshot records (discard: %s)",
  async (discardPersistentState) => {
    const promptGate = createTestGate();
    await withServer(
      (_request, response) => {
        void promptGate.hold().then(() => response.end("released"));
      },
      async (promptGateUrl) => {
        await withProcessRuntime(
          "acpx-oneshot-custody",
          async ({ runtime, store }) => {
            const target = { ...fixtureSession("shared-oneshot", "oneshot"), agentId: "main" };
            await runtime.prepareFreshSession(target);
            const first = await runtime.ensureSession(target);
            const shutdown = vi.spyOn(BaseAcpxRuntime.prototype, "shutdown");
            const { turn, events, gate, saveSpy, admit } = holdCheckpoint(
              runtime,
              store,
              first,
              "first",
            );
            let turnFinished = false;
            const markFinished = () => {
              turnFinished = true;
            };
            void turn.result.then(markFinished, markFinished);
            let cancellation: Promise<void> | undefined;
            try {
              await admit();
              await Promise.all([promptGate.entered, gate.entered]);
              const second = await runtime.ensureSession(target);
              expect(second.acpxRecordId).not.toBe(first.acpxRecordId);
              await expectSessionStatus(runtime, first);
              cancellation = runtime.cancel({ handle: first, reason: "only first" });
              void cancellation.catch(() => {});
              await cancellation;
              await runtime.close({
                handle: first,
                reason: "first complete",
                discardPersistentState,
              });
              expect(turnFinished).toBe(false);
              expect(shutdown).not.toHaveBeenCalled();
              gate.release();
              promptGate.release();
              await Promise.all([events, turn.result]);
              await expectSessionStatus(runtime, second);
              await runtime.close({ handle: second, reason: "second complete" });
              expect(shutdown).toHaveBeenCalledOnce();
              await shutdown.mock.results[0]!.value;
            } finally {
              gate.release();
              await promptGate.settle(events, turn.result, cancellation);
              saveSpy.mockRestore();
              shutdown.mockRestore();
            }
          },
          { args: [`--prompt-gate-url=${promptGateUrl}`] },
        );
      },
    );
  },
);

it("creates a fresh oneshot while an old physical record write is still pending", async () => {
  await withProcessRuntime("acpx-oneshot-write-isolation", async ({ runtime, store }) => {
    const target = { ...fixtureSession("oneshot-write-isolation", "oneshot"), agentId: "main" };
    const first = await runtime.ensureSession(target);
    const { turn, events, gate, saveSpy, admit } = holdCheckpoint(runtime, store, first, "old");
    void turn.result.catch(() => {});
    let creating: Promise<typeof first> | undefined;
    let fresh: typeof first | undefined;
    try {
      await admit();
      await gate.entered;
      await runtime.prepareFreshSession(target);
      creating = runtime.ensureSession(target).then((handle) => {
        fresh = handle;
        return handle;
      });
      void creating.catch(() => {});
      await vi.waitFor(() => expect(fresh).toBeDefined(), { timeout: 5000 });
      expect(fresh?.acpxRecordId).not.toBe(first.acpxRecordId);
      gate.release();
      await Promise.all([events, turn.result]);
      const handle = await creating;
      await expectSessionStatus(runtime, handle);
      await runtime.close({ handle, reason: "fresh complete" });
    } finally {
      await gate.settle(events, turn.result, creating);
      saveSpy.mockRestore();
    }
  });
});

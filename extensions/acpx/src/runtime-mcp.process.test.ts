import fs from "node:fs/promises";
import path from "node:path";
import {
  AcpxRuntime as BaseAcpxRuntime,
  createAgentRegistry,
  createFileSessionStore,
} from "acpx/runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import {
  ownerAgentScript as peer,
  ownerRuntimeOptions,
  promptJson,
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
  store: ReturnType<typeof createFileSessionStore>,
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
          for (const [index, result] of results.entries()) {
            expect(reconnected ? result.loadedMcpServers : result.mcpServers).toEqual(
              bridge || catalog ? [] : mcpServers(["main", "work"][index]!),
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
              // Terminal persistence owns ACPX's record lock; these controls need a live prompt.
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

it("merges per-session input.mcpServers and skips legacy openclaw bridges when openclaw is injected", async () => {
  await withProcessRuntime(
    "acpx-session-mcp-merge",
    async ({ runtime }) => {
      const handle = await runtime.ensureSession({
        ...fixtureSession("session-mcp-merge", "oneshot"),
        agentId: "main",
        mcpServers: [
          {
            name: "openclaw",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            env: [{ name: "OPENCLAW_MCP_TOKEN", value: "tok-session" }],
          },
        ],
      });
      const result = await promptJson(runtime, handle, "show context", "main");
      expect(result.mcpServers).toEqual([
        {
          name: "openclaw",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          env: [{ name: "OPENCLAW_MCP_TOKEN", value: "tok-session" }],
        },
        {
          name: "user-server",
          command: process.execPath,
          args: ["server.mjs"],
          env: [],
        },
      ]);
      await runtime.close({ handle, reason: "merge complete" });
    },
    {
      pluginToolsMcpBridgeEnabled: true,
      openclawToolsMcpBridgeEnabled: true,
      mcpHttpBridgeEnabled: true,
      mcpServers: mcpServers(),
    },
  );
});

it("does not inject per-session input.mcpServers unless mcpHttpBridgeEnabled is enabled", async () => {
  await withProcessRuntime(
    "acpx-session-mcp-opt-in",
    async ({ runtime }) => {
      const handle = await runtime.ensureSession({
        ...fixtureSession("session-mcp-opt-in", "oneshot"),
        agentId: "main",
        mcpServers: [
          {
            name: "openclaw",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            env: [{ name: "OPENCLAW_MCP_TOKEN", value: "ignored-by-default" }],
          },
        ],
      });
      const result = await promptJson(runtime, handle, "show context", "main");
      expect(result.mcpServers).toEqual([
        {
          name: "user-server",
          command: process.execPath,
          args: ["server.mjs"],
          env: [],
        },
      ]);
      await runtime.close({ handle, reason: "opt-in default complete" });
    },
    {
      mcpServers: mcpServers(),
    },
  );
});

it("does not reuse a closed injected bridge on the next serverless turn", async () => {
  await withProcessRuntime(
    "acpx-session-mcp-serverless",
    async ({ runtime }) => {
      const target = {
        ...fixtureSession("session-mcp-serverless", "persistent"),
        agentId: "main",
        mcpServers: [
          {
            name: "openclaw",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            env: [{ name: "OPENCLAW_MCP_TOKEN", value: "turn-one-token" }],
          },
        ],
      };
      const first = await runtime.ensureSession(target);
      const firstResult = await promptJson(runtime, first, "first turn", "first-turn");
      expect(firstResult.mcpServers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            env: expect.arrayContaining([expect.objectContaining({ value: "turn-one-token" })]),
          }),
        ]),
      );
      await runtime.close({ handle: first, reason: "reconnect serverless" });

      const second = await runtime.ensureSession({ ...target, mcpServers: undefined });
      const result = await promptJson(runtime, second, "serverless turn", "serverless-turn");
      expect(result.loadedMcpServers).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            env: expect.arrayContaining([expect.objectContaining({ value: "turn-one-token" })]),
          }),
        ]),
      );
      expect(result.loadedMcpServers).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "user-server" })]),
      );
      await runtime.close({ handle: second, reason: "serverless complete" });
    },
    {
      pluginToolsMcpBridgeEnabled: true,
      openclawToolsMcpBridgeEnabled: true,
      mcpHttpBridgeEnabled: true,
      mcpServers: mcpServers(),
    },
  );
});

it("keeps a newer overlapping oneshot MCP registration when the older handle closes", async () => {
  await withProcessRuntime(
    "acpx-session-mcp-overlap",
    async ({ runtime }) => {
    const target = {
      ...fixtureSession("session-mcp-overlap", "oneshot"),
      agentId: "main",
      mcpServers: [
        {
          name: "user-server",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          env: [{ name: "OWNER", value: "older" }],
        },
      ],
    };
    const older = await runtime.ensureSession(target);
    await runtime.prepareFreshSession(target);
    const newer = await runtime.ensureSession({
      ...target,
      mcpServers: [{ ...target.mcpServers[0], env: [{ name: "OWNER", value: "newer" }] }],
    });
    await runtime.close({ handle: older, reason: "older overlapping handle" });
    const result = await promptJson(runtime, newer, "newer registration", "newer-registration");
    expect(result.mcpServers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          env: expect.arrayContaining([expect.objectContaining({ value: "newer" })]),
        }),
      ]),
    );
    await runtime.close({ handle: newer, reason: "newer handle complete" });
    },
    { mcpHttpBridgeEnabled: true },
  );
});

it("cleans up its MCP registration when ensureSession fails", async () => {
  await withProcessRuntime(
    "acpx-session-mcp-launch-failure",
    async ({ runtime }) => {
      const target = {
        ...fixtureSession("session-mcp-launch-failure"),
        agentId: "main",
        agentCommand: ["missing-acp-executable-openclaw-test"],
        mcpServers: mcpServers("main", "session-mcp-launch-failure"),
      };
      await expect(runtime.ensureSession(target)).rejects.toThrow();
      const registrations = Reflect.get(runtime, "sessionMcpServersByKey") as Map<string, unknown>;
      expect(registrations.has("session-mcp-launch-failure")).toBe(false);
    },
    { mcpHttpBridgeEnabled: true },
  );
});

it("keeps an older handle MCP registration when an overlapping ensureSession fails", async () => {
  await withProcessRuntime(
    "acpx-session-mcp-overlap-failure",
    async ({ runtime }) => {
    const live = await runtime.ensureSession({
      ...fixtureSession("session-mcp-overlap-failure", "oneshot"),
      agentId: "main",
      mcpServers: [
        {
          name: "user-server",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          env: [{ name: "OWNER", value: "live" }],
        },
      ],
    });
    await expect(
      runtime.ensureSession({
        ...fixtureSession("session-mcp-overlap-failure", "oneshot"),
        agentId: "main",
        agentCommand: ["missing-acp-executable-openclaw-test"],
        mcpServers: [
          {
            name: "user-server",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            env: [{ name: "OWNER", value: "failed-overlap" }],
          },
        ],
      }),
    ).rejects.toThrow();
    const result = await promptJson(runtime, live, "live after failed overlap", "live-overlap");
    expect(result.mcpServers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "user-server",
          env: expect.arrayContaining([expect.objectContaining({ name: "OWNER", value: "live" })]),
        }),
      ]),
    );
    await runtime.close({ handle: live, reason: "live handle complete" });
    },
    { mcpHttpBridgeEnabled: true },
  );
});

it("replaces a persistent live session client on per-session mcpServers drift while preserving acpSessionId", async () => {
  await withProcessRuntime(
    "acpx-session-mcp-drift",
    async ({ runtime }) => {
      const target = {
        ...fixtureSession("session-mcp-drift", "persistent"),
        agentId: "main",
      };
      const first = await runtime.ensureSession({
        ...target,
        mcpServers: [
          {
            name: "openclaw",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            env: [{ name: "OPENCLAW_MCP_TOKEN", value: "tok-drift-a" }],
          },
        ],
      });
      const firstResult = await promptJson(runtime, first, "drift turn 1", "drift-1");
      expect(firstResult.mcpServers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "openclaw",
            env: expect.arrayContaining([expect.objectContaining({ value: "tok-drift-a" })]),
          }),
        ]),
      );

      // Re-ensuring the same persistent session with rotated MCP token without explicit close
      // replaces the retained acpx client cleanly and preserves the underlying ACP session id.
      const second = await runtime.ensureSession({
        ...target,
        mcpServers: [
          {
            name: "openclaw",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            env: [{ name: "OPENCLAW_MCP_TOKEN", value: "tok-drift-b" }],
          },
        ],
      });
      expect(second.backendSessionId).toBe(first.backendSessionId);
      const secondResult = await promptJson(runtime, second, "drift turn 2", "drift-2");
      expect(secondResult.loadedMcpServers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "openclaw",
            env: expect.arrayContaining([expect.objectContaining({ value: "tok-drift-b" })]),
          }),
        ]),
      );
      expect(secondResult.loadedMcpServers).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            env: expect.arrayContaining([expect.objectContaining({ value: "tok-drift-a" })]),
          }),
        ]),
      );
      await runtime.close({ handle: second, reason: "drift complete" });
    },
    {
      mcpHttpBridgeEnabled: true,
      mcpServers: mcpServers(),
    },
  );
});

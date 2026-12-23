import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import {
  fixtureSession,
  ownerAgentScript,
  promptJson,
  withProcessRuntime,
} from "../extensions/acpx/test-api.js";
import { runWithSpawnBroker } from "../src/process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../src/process/spawn-broker/host.js";
import * as protocol from "../src/process/spawn-broker/protocol.js";

it.skipIf(process.platform !== "linux" || Boolean(process.versions.bun))(
  "allows a session after capacity returns without repeating the startup probe",
  async () => {
    const broker = createSpawnBrokerHost();
    try {
      await broker.ready();
      await withProcessRuntime(
        "acpx-capacity",
        ({ runtime }) =>
          runWithSpawnBroker(broker, async () => {
            const capacity = vi.spyOn(protocol, "childCapacityError").mockReturnValueOnce("full");
            expect((await runtime.doctor()).ok).toBe(false);
            capacity.mockRestore();
            expect(runtime.isHealthy()).toBe(true);
            await runtime.ensureSession({ ...fixtureSession("recovered"), agentId: "main" });
          }),
        { probeAgent: "fixture" },
      );
    } finally {
      await broker.close();
    }
  },
);

it.skipIf(process.platform !== "linux" || Boolean(process.versions.bun))(
  "releases the agent and shuts down when the broker dies during an ACP terminal wait",
  async () => {
    const broker = createSpawnBrokerHost();
    const onExit = vi.fn();
    try {
      await broker.ready();
      await withProcessRuntime(
        "acpx-broker-loss",
        ({ runtime, store }) =>
          runWithSpawnBroker(broker, async () => {
            const handle = await runtime.ensureSession({
              ...fixtureSession("loss"),
              agentId: "main",
            });
            const turn = runtime.startTurn({
              handle,
              mode: "prompt",
              text: "terminal-wait",
              requestId: "loss",
            });
            for await (const event of turn.events) {
              if (event.type === "text_delta" && event.text === "waiting") {
                const agent = await store.load(handle.acpxRecordId!);
                assert.ok(agent?.pid && broker.pid);
                process.kill(broker.pid, "SIGKILL");
                await turn.result;
                await runtime.shutdown();
                expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ pid: agent.pid }));
                return;
              }
            }
            assert.fail("Agent never reached terminal/wait_for_exit");
          }),
        { permissionMode: "approve-all", processLifecycle: { onExit } },
      );
    } finally {
      await broker.close();
    }
  },
  20_000,
);

it.skipIf(process.platform !== "linux" || Boolean(process.versions.bun))(
  "starts, probes, reaps and reconnects an ACP agent and terminal without a caller fork",
  async () => {
    const broker = createSpawnBrokerHost();
    try {
      await broker.ready();
      await withProcessRuntime(
        "acpx-broker",
        async ({ runtime, store }) => {
          const timer = vi.spyOn(globalThis, "setTimeout");
          const launches = vi.spyOn(broker, "spawn");
          const native = vi.fn();
          const spawns = channel("child_process");
          spawns.subscribe(native);
          try {
            await runWithSpawnBroker(broker, async () => {
              expect(await runtime.doctor()).toMatchObject({ ok: true });
              expect(launches.mock.calls.some(([, args]) => args.includes("--help"))).toBe(true);
              const handle = await runtime.ensureSession({
                ...fixtureSession("broker"),
                agentId: "main",
              });
              const first = await promptJson(runtime, handle, "terminal-parent");
              expect(first.parents).toEqual([broker.pid, broker.pid]);
              const initial = await store.load(handle.acpxRecordId!);
              assert.ok(initial?.pid);
              const expiry = () => {
                const callback = timer.mock.calls.findLast(([, ms]) => ms === 15 * 60_000)?.[0];
                assert.ok(typeof callback === "function");
                return callback;
              };
              const expire = expiry();
              const other = await runtime.ensureSession({
                ...fixtureSession("other"),
                agentId: "main",
              });
              await promptJson(runtime, other, "keep");
              const foreign = await store.load(other.acpxRecordId!);
              assert.ok(foreign?.pid && foreign.pid !== initial.pid);
              const read = vi.spyOn(store, "load").mockResolvedValueOnce({
                ...initial,
                pid: foreign.pid,
                agentStartedAt: foreign.agentStartedAt,
              });
              expire();
              await promptJson(runtime, handle, "same agent");
              expect(read).toHaveBeenCalledWith(handle.acpxRecordId);
              read.mockRestore();
              expect(process.kill(foreign.pid, 0)).toBe(true);
              expect((await store.load(handle.acpxRecordId!))?.pid).toBe(initial.pid);
              expiry()();
              const next = await promptJson(runtime, handle, "terminal-parent");
              expect(next).toMatchObject({
                sessionId: first.sessionId,
                parents: first.parents,
                history: ["terminal-parent", "same agent", "terminal-parent"],
              });
              const resumed = await store.load(handle.acpxRecordId!);
              expect(resumed?.pid).not.toBe(initial.pid);
              expect(() => process.kill(initial.pid!, 0)).toThrow();
            });
            expect(native).not.toHaveBeenCalled();
          } finally {
            spawns.unsubscribe(native);
            timer.mockRestore();
            launches.mockRestore();
          }
        },
        async (state) => {
          const copilot = path.join(state.root, "copilot");
          await fs.writeFile(
            copilot,
            `#!${process.execPath}
if (process.argv[2] === "--help") console.log("usage: copilot --acp"); else {
  process.argv.splice(2, Infinity, ${JSON.stringify(path.join(state.root, "peer"))});
  await import(${JSON.stringify(pathToFileURL(ownerAgentScript).href)});
}`,
            { mode: 0o755 },
          );
          return {
            permissionMode: "approve-all",
            probeAgent: "fixture",
            agentRegistry: {
              list: () => ["fixture"],
              resolve: () => [copilot, "--acp", "--stdio"],
            },
          };
        },
      );
    } finally {
      await broker.close();
    }
  },
  60_000,
);

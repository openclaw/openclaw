import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createAcpRuntime, createFileSessionStore } from "acpx/runtime";
import { expect, it, vi } from "vitest";
import {
  fixtureSession,
  ownerAgentScript,
  promptJson,
  withProcessRuntime,
} from "../extensions/acpx/test-api.js";
import { runWithSpawnBroker } from "../src/process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../src/process/spawn-broker/host.js";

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

it.skipIf(process.platform !== "linux" || Boolean(process.versions.bun))(
  "resumes a saved Mux session through the broker after the built-in command changes",
  async () => {
    const broker = createSpawnBrokerHost();
    try {
      await broker.ready();
      await withProcessRuntime(
        "acpx-mux-upgrade",
        async ({ runtime, store, state }) => {
          const input = { ...fixtureSession("agent:main:acp:upgrade"), agent: "mux" };
          const old = ["npx", "-y", "--package=mux@^0.28.0", "--", "mux", "acp"];
          const writer = createAcpRuntime({
            cwd: state.root,
            sessionStore: createFileSessionStore({ stateDir: state.root }),
            agentRegistry: { list: () => ["mux"], resolve: () => old },
            agentProcessEnv: { PATH: state.root },
            permissionMode: "deny-all",
          });
          let original;
          try {
            original = await writer.ensureSession(input);
            for await (const event of writer.runTurn({
              handle: original,
              requestId: "first",
              mode: "prompt",
              text: "before",
            })) {
              if (event.type === "error") {
                throw new Error(event.message);
              }
            }
          } finally {
            await writer.shutdown();
          }
          assert.ok(original.acpxRecordId && original.backendSessionId);
          const file = path.join(
            state.root,
            "sessions",
            encodeURIComponent(original.acpxRecordId) + ".json",
          );
          expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({
            agent_command: old.join(" "),
            agent_argv: old,
            acp_session_id: original.backendSessionId,
          });
          const current = ["npx", "-y", "--package=mux@^0.32.5", "--", "mux", "acp"];
          expect(await store.load(original.acpxRecordId)).toMatchObject({
            agentCommand: current.join(" "),
            agentArgv: current,
          });
          await runWithSpawnBroker(broker, async () => {
            const resumed = await runtime.ensureSession({ ...input, persistedHandle: original });
            expect(resumed.acpxRecordId).toBe(original.acpxRecordId);
            expect(resumed.backendSessionId).toBe(original.backendSessionId);
            expect(await promptJson(runtime, resumed, "terminal-parent")).toMatchObject({
              sessionId: original.backendSessionId,
              history: ["before", "terminal-parent"],
              parents: [broker.pid, broker.pid],
            });
          });
          expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({
            agent_command: current.join(" "),
            agent_argv: current,
            acp_session_id: original.backendSessionId,
          });
        },
        async ({ root }) => {
          await fs.writeFile(
            path.join(root, "npx"),
            `#!${process.execPath}
process.argv.splice(2, Infinity, ${JSON.stringify(path.join(root, "peer"))});
await import(${JSON.stringify(pathToFileURL(ownerAgentScript).href)});
`,
            { mode: 0o755 },
          );
          return { agentProcessEnv: { PATH: root }, permissionMode: "approve-all" };
        },
      );
    } finally {
      await broker.close();
    }
  },
  30_000,
);

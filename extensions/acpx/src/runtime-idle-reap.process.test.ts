import assert from "node:assert/strict";
import { createAgentRegistry, createFileSessionStore } from "acpx/runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { resolveAcpxPluginConfig } from "./config.js";
import {
  fixtureSession,
  ownerAgentScript as script,
  promptJson,
  prepareTestWrappers,
  testProcessLeases,
  withProcessRuntime,
} from "./runtime-process.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetPluginStateStoreForTests();
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it.skipIf(process.platform === "win32").each([
  { resumable: true, args: [] },
  { resumable: false, args: ["--no-session-load"] },
])(
  "stops an idle worker only when its agent can resume the session (resumable=$resumable)",
  async ({ resumable, args }) => {
    await withProcessRuntime(
      `acpx-idle-reap-${resumable}`,
      async ({ runtime, store }) => {
        const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
        const handle = await runtime.ensureSession({
          ...fixtureSession("idle-reap"),
          agentId: "main",
          agent: "codex",
        });
        const first = await promptJson(runtime, handle, "remember NEBULA");
        assert.ok(handle.acpxRecordId, "Physical record ID is missing");
        const workerPid = (await store.load(handle.acpxRecordId))?.pid;
        assert.ok(workerPid && isAlive(workerPid), "Live worker is missing");

        const idleTimers = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 15 * 60_000);
        const expire = idleTimers.at(-1)?.[0];
        assert.ok(typeof expire === "function", "Idle worker timer was not armed");
        expire();

        const next = await promptJson(runtime, handle, "what did I ask?");
        expect(isAlive(workerPid)).toBe(!resumable);
        expect(next).toMatchObject({
          sessionId: first.sessionId,
          history: ["remember NEBULA", "what did I ask?"],
        });
        const record = await store.load(handle.acpxRecordId);
        expect(record?.closed).toBe(false);
        if (resumable) {
          expect(record?.pid).not.toBe(workerPid);
        } else {
          expect(record?.pid).toBe(workerPid);
        }
      },
      async (state) => {
        const config = await prepareTestWrappers(
          state.root,
          resolveAcpxPluginConfig({
            rawConfig: {
              agents: {
                codex: { command: process.execPath, args: [script, state.path("peer"), ...args] },
              },
            },
            workspaceDir: state.root,
          }),
        );
        return {
          sessionStore: createFileSessionStore({ stateDir: config.stateDir }),
          agentRegistry: createAgentRegistry({ overrides: config.agents }),
          openclawWrapperRoot: state.path("acpx"),
          openclawGatewayInstanceId: "idle-reap",
          openclawProcessLeaseStore: await testProcessLeases(state),
        };
      },
    );
  },
);

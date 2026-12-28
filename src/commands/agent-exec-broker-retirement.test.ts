import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { registerAgentTurnCommand } from "../cli/program/register.agent-turn.js";
import { withCliPluginInvocation } from "../cli/run-main-plugin-cache.js";
import {
  getCliPluginInvocationResources,
  withCliProcessScope,
} from "../cli/runtime-cleanup-scope.js";
import { closeCliInvocationResources } from "../cli/runtime-cleanup.js";
import * as exitBarrier from "../cli/signal-exit-barrier.js";
import { settleWithCleanup } from "../infra/error-graph-internal.js";
import * as signalBridge from "../infra/process-signal-bridge.js";
import { captureRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import { createPluginCaptureOwner } from "../plugins/plugin-capture-native-resource.client.js";
import * as brokerCompletion from "../process/spawn-broker/child-completion.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";

const agent = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
// The provider is outside this test. The command, plugin capture, SQLite token
// and native broker all keep their normal allocation and release contracts.
vi.mock("./agent.js", () => ({ agentCommand: agent }));

it.each(["release", "failed-retirement", "replaced-root", "stalled", "stalled-interrupt"] as const)(
  "keeps the temporary agent state under CLI custody through %s",
  async (mode) => {
    await withOpenClawTestState({ label: "agent-exec-broker", applyEnv: true }, async (state) => {
      const stalled = mode === "stalled" || mode === "stalled-interrupt";
      const unblock = createDeferredCore();
      const closing = createDeferredCore();
      const exitGates = vi.spyOn(exitBarrier, "registerSignalExitGate");
      let ownerFinished: Promise<void> | undefined;
      const createSignalBridge = signalBridge.createProcessSignalBridge;
      const signals = vi.spyOn(signalBridge, "createProcessSignalBridge");
      if (mode === "stalled-interrupt") {
        signals.mockImplementation(() => ({
          ...createSignalBridge(),
          getReceivedSignal: () => "SIGINT",
        }));
      }
      let root: string | undefined;
      let generation = "";
      let journalAtRelease = false;
      let generationGone = false;
      let ownedIdentity: Awaited<ReturnType<typeof fs.lstat>> | undefined;
      const original = path.join(state.root, "original");
      let admittedBroker: ChildProcess | undefined;
      let joinedAtOutput = false;
      const childJoins = vi.spyOn(brokerCompletion, "waitForBrokerChildCompletion");
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {
        joinedAtOutput = admittedBroker?.exitCode === 0 && !admittedBroker.connected;
      });
      const stderr = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      agent.mockImplementationOnce(async () => {
        root = process.env.OPENCLAW_STATE_DIR;
        if (!root || root === state.stateDir) {
          throw new Error("Missing command-owned temporary state");
        }
        ownedIdentity = await fs.lstat(root);
        const resources = getCliPluginInvocationResources();
        if (!resources) {
          throw new Error("Missing command resource owner");
        }
        if (stalled) {
          // Real admitted work keeps the CLI resource owner live after the command returns.
          resources.register(() => unblock.promise);
          vi.stubEnv("OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS", "250");
        }
        const native = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
        const owner = await createPluginCaptureOwner(native);
        let sourceCreated = false;
        resources.adopt({
          async release() {
            journalAtRelease =
              generation !== "" &&
              (
                await fs.lstat(path.join(generation, "owner.sqlite-journal")).catch(() => undefined)
              )?.isFile() === true;
            await settleWithCleanup(
              sourceCreated ? owner.releaseSource(0) : Promise.resolve(),
              () => owner.close(),
              "Broker capture and owner retirement failed",
            );
            if (!sourceCreated) {
              return;
            }
            await expect(fs.lstat(generation)).rejects.toMatchObject({ code: "ENOENT" });
            generationGone = true;
            if (mode === "failed-retirement") {
              throw new Error("case-owned retirement refusal");
            }
            if (mode === "replaced-root") {
              await fs.rename(root!, original);
              await fs.mkdir(root!);
              ownedIdentity = await fs.lstat(root!);
              await fs.writeFile(path.join(root!, "sentinel"), "replacement");
            }
          },
        });
        const capture = await owner.createSource(
          0,
          { stateDir: root, placement: "state" },
          "openclaw-model-catalog-",
        );
        sourceCreated = true;
        const live = childJoins.mock.calls
          .map(([child]) => child)
          .filter(
            (child) => child.connected && child.exitCode === null && child.signalCode === null,
          );
        expect(live).toHaveLength(1);
        [admittedBroker] = live;
        generation = path.dirname(path.dirname(capture.directory));
        const journal = path.join(generation, "owner.sqlite-journal");
        expect((await fs.lstat(journal)).isFile()).toBe(true);
        expect(await native.retireIdleBroker()).toBe(false);
        return {
          payloads: [{ text: "complete" }],
          meta: { finalAssistantVisibleText: "complete" },
        };
      });
      try {
        const program = new Command().enablePositionalOptions();
        registerAgentTurnCommand(program, { agentChannelOptions: "last" });
        const completion = withCliProcessScope(() =>
          withCliPluginInvocation(false, async (cleanup) => {
            ownerFinished = exitGates.mock.calls.at(-1)?.[0];
            const resources = cleanup!.pluginResources!;
            try {
              await resources.run(() =>
                program.parseAsync(
                  ["agent", "exec", "inspect", "--isolated", "--json", "--cwd", state.workspaceDir],
                  { from: "user" },
                ),
              );
            } finally {
              closing.resolve();
              await closeCliInvocationResources(cleanup, true);
            }
          }),
        );
        if (stalled) {
          try {
            expect(
              await settlesWithin(
                completion.catch(() => {}),
                10_000,
              ),
            ).toBe(true);
            await expect(completion).rejects.toMatchObject({
              code: mode === "stalled-interrupt" ? 130 : 1,
            });
            expect(ownerFinished).toBeDefined();
            expect(await settlesWithin(ownerFinished!, 1)).toBe(false);
            expect(admittedBroker?.connected).toBe(true);
            expect((await fs.lstat(path.join(generation, "owner.sqlite-journal"))).isFile()).toBe(
              true,
            );
            expect((await fs.lstat(root!)).isDirectory()).toBe(true);
            expect(stderr).toHaveBeenCalledWith(expect.stringContaining("CLI capture retirement"));
            if (mode === "stalled") {
              expect(output).toHaveBeenCalledWith(
                expect.objectContaining({
                  ok: false,
                  error: expect.objectContaining({ kind: "cleanup" }),
                }),
                expect.any(Number),
              );
            }
          } finally {
            unblock.resolve();
            if (ownerFinished) {
              expect(await settlesWithin(ownerFinished, 10_000)).toBe(true);
            }
          }
        } else if (mode === "release") {
          await completion;
        } else {
          await expect(completion).rejects.toBeInstanceOf(ExitError);
        }
        expect(agent).toHaveBeenCalledOnce();
        expect(journalAtRelease).toBe(true);
        expect(generationGone).toBe(true);
        if (!stalled) {
          expect(joinedAtOutput).toBe(true);
        }
        expect(root).toBeDefined();
        if (mode === "release") {
          await expect(fs.stat(root!)).rejects.toMatchObject({ code: "ENOENT" });
        } else if (mode === "replaced-root") {
          expect(await fs.readFile(path.join(root!, "sentinel"), "utf8")).toBe("replacement");
          expect((await fs.stat(original)).isDirectory()).toBe(true);
        } else {
          expect((await fs.stat(root!)).isDirectory()).toBe(true);
          if (!stalled) {
            expect(stderr).toHaveBeenCalledWith(
              expect.stringContaining("CLI resource failed to retire"),
            );
          }
        }
      } finally {
        unblock.resolve();
        exitGates.mockRestore();
        signals.mockRestore();
        if (stalled) {
          vi.unstubAllEnvs();
        }
        childJoins.mockRestore();
        output.mockRestore();
        stderr.mockRestore();
        agent.mockReset();
        if (root && generationGone) {
          const current = await fs.lstat(root).catch(() => undefined);
          if (
            current?.isDirectory() &&
            current.ino === ownedIdentity?.ino &&
            current.dev === ownedIdentity?.dev
          ) {
            await fs.rm(root, { recursive: true, force: true });
          }
        }
      }
    });
  },
  60_000,
);

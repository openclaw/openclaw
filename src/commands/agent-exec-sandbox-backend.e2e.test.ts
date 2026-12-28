import fs from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import { writeReply } from "../../test/helpers/fake-model-transports.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readRegistry } from "../agents/sandbox/registry.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  beginPhase,
  createAgentExecSandboxFixture,
} from "./agent-exec-sandbox-backend.e2e.test-support.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(() => {
    const finish = beginPhase("fixture removal");
    try {
      cleanup();
    } finally {
      finish();
    }
  }),
);

it("activates only the installed sandbox for a cold agent exec with no reviewer tools", async () => {
  const root = dirs.make("agent-exec-sandbox-");
  const { cwd, id, installProvider, launch, persistent, receipt, reviewArgs, temp } =
    await createAgentExecSandboxFixture(root);
  const requests: unknown[] = [];
  const prompt = 'Review without tools.\nPreserve "quotes" and spaces.';
  let receivedPrompt = false;
  let pendingModel: ReturnType<typeof createDeferredCore<void>> | undefined;
  let serverClosing: (() => void) | undefined;
  await withServer(
    (req, res) => {
      const finish = beginPhase("provider request");
      void text(req)
        .then((body) => {
          const request = JSON.parse(body);
          requests.push(request.tools ?? []);
          if (pendingModel) {
            pendingModel.resolve();
            return;
          }
          receivedPrompt ||= JSON.stringify(request.messages).includes(
            JSON.stringify(prompt).slice(1, -1),
          );
          writeReply(
            "openai-completions",
            res,
            { text: "restricted review complete" },
            requests.length,
          );
        })
        .catch((error: unknown) =>
          res.destroy(error instanceof Error ? error : new Error("Invalid fixture request")),
        )
        .finally(finish);
    },
    async (url) => {
      await installProvider(url);
      const review = (phase: string, ...args: string[]) => launch(phase, reviewArgs(...args));
      const { stdout } = await launch(
        "cold restricted CLI",
        ["agent", "exec", "--message-file", "-", "--cwd", cwd, "--json", "--code-mode", "direct"],
        prompt,
      );
      expect(receivedPrompt).toBe(true);
      expect(
        stdout,
        `reviewer returned empty stdout after ${requests.length} model requests`,
      ).not.toBe("");
      expect(JSON.parse(stdout)).toMatchObject({
        ok: true,
        status: "ok",
        final: "restricted review complete",
      });
      expect(requests).toEqual([[]]);
      const events = await fs.readFile(receipt, "utf8");
      expect(events).toContain("provisioned none\n");
      expect(events.trimEnd()).toMatch(/released$/);
      expect(events).not.toContain("gateway cleanup");
      async function declinedProcess(phase: string, ...args: string[]) {
        const failure = await review(phase, ...args).then(
          () => {
            throw new Error("Expected agent exec to refuse");
          },
          (error: unknown) => error,
        );
        expect(failure).toMatchObject({
          code: 1,
          stdout: expect.any(String),
          stderr: expect.any(String),
        });
        return failure as { stdout: string; stderr: string };
      }
      const declined = async (phase: string, ...args: string[]) =>
        JSON.parse((await declinedProcess(phase, ...args)).stdout);
      const override = (cfg: unknown) => ["--config-override", JSON.stringify(cfg)];
      for (const [phase, policy, message] of [
        ["denied backend", { plugins: { deny: [id] } }, /sandbox backend.*not registered/i],
        [
          "missing backend",
          { agents: { defaults: { sandbox: { backend: "missing-backend" } } } },
          /installed operator plugin/i,
        ],
      ] as const) {
        expect(await declined(phase, ...override(policy))).toMatchObject({
          status: "error",
          error: { message: expect.stringMatching(message) },
        });
        expect(await fs.readFile(receipt, "utf8")).toBe(events);
        expect(requests).toEqual([[]]);
      }
      const pluginConfig = (config: {
        durable?: boolean;
        failCleanup?: "error" | "falsy";
        failRegistration?: boolean;
        slowDisposal?: boolean;
        parkedDisposal?: boolean;
      }) => override({ plugins: { entries: { [id]: { config } } } });
      expect(
        await declined("temporary durable backend", ...pluginConfig({ durable: true })),
      ).toMatchObject({
        status: "error",
        error: { message: expect.stringMatching(/Update the installed .* plugin.*--state-dir/u) },
      });
      const durableEvents = await fs.readFile(receipt, "utf8");
      expect(durableEvents.slice(events.length)).toBe("activated\nreleased\n");
      expect(requests).toEqual([[]]);
      expect(
        await declined(
          "canonical manifest mismatch",
          "--state-dir",
          persistent,
          ...override({
            agents: { defaults: { sandbox: { backend: id.toLowerCase() } } },
            plugins: { entries: { [id]: { config: { durable: true } } } },
          }),
        ),
      ).toMatchObject({ error: { message: expect.stringContaining("exact same manifest ID") } });
      expect(await fs.readFile(receipt, "utf8")).toBe(durableEvents);
      expect(requests).toEqual([[]]);
      const plain = await launch("durable backend", [
        "agent",
        "exec",
        prompt,
        "--cwd",
        cwd,
        "--code-mode",
        "direct",
        "--state-dir",
        persistent,
        ...pluginConfig({ durable: true }),
      ]);
      expect(plain.stdout.trimEnd()).toBe("restricted review complete");
      expect((await fs.readFile(receipt, "utf8")).slice(durableEvents.length)).toContain(
        "reserved\nprovisioned none\n",
      );
      const inspectRetained = async (dir: string) => {
        const env = { OPENCLAW_STATE_DIR: dir };
        const finish = beginPhase("SQLite registry read");
        const registry = await readRegistry({
          path: resolveOpenClawStateSqlitePath(env),
          env,
        }).finally(finish);
        expect(registry.entries).toEqual([
          expect.objectContaining({ backendId: id, containerName: "fixture" }),
        ]);
      };
      await inspectRetained(persistent);
      for (const [mode, message] of [
        ["error", "fixture release failed"],
        ["falsy", "Plugin inspection disposal failed"],
      ] as const) {
        expect(
          await declined(`disposal ${mode}`, ...pluginConfig({ failCleanup: mode })),
        ).toMatchObject({
          final: "restricted review complete",
          status: "error",
          error: { kind: "cleanup", message: expect.stringContaining(message) },
        });
      }
      const retained = (await fs.readdir(temp)).filter((name) =>
        name.startsWith("openclaw-agent-exec-"),
      );
      const rejected = (await fs.readFile(receipt, "utf8")).match(/^rejected disposal (\d+)$/m);
      expect(rejected).toBeTruthy();
      expect(isPidDefinitelyDead(Number(rejected![1]))).toBe(true);
      expect(retained).toHaveLength(2);
      for (const name of retained) {
        await inspectRetained(path.join(temp, name));
      }
      expect(requests).toEqual([[], [], [], []]);
      const previousEvents = await fs.readFile(receipt, "utf8");
      const failedRegistration = await declinedProcess(
        "registration rollback",
        ...pluginConfig({ failRegistration: true }),
      );
      const childExitedAt = Date.now();
      expect(JSON.parse(failedRegistration.stdout)).toMatchObject({
        status: "error",
        error: { message: expect.stringContaining("fixture registration refused") },
      });
      const rollbackDirs = (await fs.readdir(temp)).filter(
        (name) => name.startsWith("openclaw-agent-exec-") && !retained.includes(name),
      );
      expect(rollbackDirs).toHaveLength(1);
      expect(failedRegistration.stderr).toContain(
        `Retained state: ${path.join(temp, rollbackDirs[0]!)}`,
      );
      const rollbackEvents = (await fs.readFile(receipt, "utf8")).slice(previousEvents.length);
      const started = rollbackEvents.match(/^registration rollback (\d+) (\d+)$/m);
      expect(started).toBeTruthy();
      expect(childExitedAt - Number(started![1])).toBeLessThan(15_000);
      expect(isPidDefinitelyDead(Number(started![2]))).toBe(true);
      expect(rollbackEvents).not.toContain("rollback finished");
      expect(rollbackEvents).not.toContain("provisioned");
      expect(requests).toEqual([[], [], [], []]);
      pendingModel = createDeferredCore();
      try {
        const timeout = await review("model timeout", "--timeout", "1").then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(timeout).toMatchObject({ code: 2, signal: null, stdout: expect.any(String) });
        expect(JSON.parse((timeout as { stdout: string }).stdout)).toMatchObject({
          status: "timeout",
        });
        // Node's Windows child.kill terminates a process without delivering a console signal.
        // Use native POSIX signal delivery here. Windows application cancellation is exercised by MXC.
        if (process.platform !== "win32") {
          for (const [signal, code] of [
            ["SIGINT", 130],
            ["SIGTERM", 143],
          ] as const) {
            pendingModel = createDeferredCore();
            const beforeSignal = await fs.readFile(receipt, "utf8");
            const beforeState = await fs.readdir(temp);
            const parked = signal === "SIGTERM";
            const running = launch(
              `interrupted review ${signal}`,
              reviewArgs(
                ...pluginConfig(parked ? { parkedDisposal: true } : { slowDisposal: true }),
              ),
              undefined,
              parked ? 5_000 : 30_000,
            );
            const result = running.then(
              () => undefined,
              (error: unknown) => error,
            );
            await Promise.race([
              pendingModel.promise,
              result.then(() => {
                throw new Error("CLI exited before model admission");
              }),
            ]);
            expect(running.child.kill(signal)).toBe(true);
            const finish = beginPhase(`shutdown ${signal}`);
            const outcome = await result.finally(finish);
            expect(outcome).toMatchObject({ code, signal: null, stderr: expect.any(String) });
            const afterSignal = (await fs.readFile(receipt, "utf8")).slice(beforeSignal.length);
            const worker = afterSignal.match(
              parked ? /^parked disposal (\d+)$/m : /^slow disposal complete (\d+)$/m,
            );
            expect(worker).toBeTruthy();
            expect(isPidDefinitelyDead(Number(worker![1]))).toBe(true);
            if (parked) {
              const remains = (await fs.readdir(temp)).filter(
                (name) => name.startsWith("openclaw-agent-exec-") && !beforeState.includes(name),
              );
              expect(remains).toHaveLength(1);
              const stderr = (outcome as { stderr: string }).stderr;
              expect(stderr.split(`Retained state: ${path.join(temp, remains[0]!)}`)).toHaveLength(
                2,
              );
            }
          }
        }
      } finally {
        pendingModel = undefined;
        serverClosing = beginPhase("provider shutdown");
      }
    },
  ).finally(() => serverClosing?.());
}, 180_000);

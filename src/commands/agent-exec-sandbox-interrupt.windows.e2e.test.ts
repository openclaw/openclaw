import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import {
  remainingInvocation,
  witnessInvocation,
} from "./agent-exec-cleanup-directory.test-support.js";
import { observeExecCleanup } from "./agent-exec-cleanup-qualification.js";
import {
  cli,
  createAgentExecSandboxFixture,
} from "./agent-exec-sandbox-backend.e2e.test-support.js";

async function within<T>(result: Promise<T>, ms: number, phase: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${phase}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

it.runIf(process.platform === "win32")(
  "waits for slow sandbox disposal after attached Ctrl+C on Windows",
  async ({ onTestFinished }) => {
    const dirs = createTempDirTracker();
    const root = dirs.make("agent-exec-ctrl-c-");
    let terminalOpen = false;
    onTestFinished(() => {
      // Preserve case-owned files if emergency closure could not be confirmed.
      if (!terminalOpen) {
        dirs.cleanup();
      }
    });
    const { cwd, env, id, installProvider, receipt, reviewArgs, temp } =
      await createAgentExecSandboxFixture(root);
    const admitted = createDeferredCore();
    let expectedModel = "";
    let requests = 0;
    const tempStates = async () =>
      (await fs.readdir(temp)).filter((name) => name.startsWith("openclaw-agent-exec-"));
    await withServer(
      (req, res) => {
        requests++;
        void text(req)
          .then((raw) => {
            const body = JSON.parse(raw);
            expect(req.method).toBe("POST");
            expect(req.url).toBe("/v1/chat/completions");
            expect(body.model).toBe(expectedModel);
            expect(JSON.stringify(body.messages)).toContain("Review without tools.");
            expect(body.tools ?? []).toEqual([]);
            // Leave the real provider request pending until the CLI handles Ctrl+C.
            admitted.resolve();
          })
          .catch((error: unknown) => {
            admitted.reject(error);
            res.destroy();
          });
      },
      async (url) => {
        const provider = await installProvider(url);
        expectedModel = provider.config.models[0]!.id;
        expect(await tempStates()).toEqual([]);
        const { spawn } = await import("@lydell/node-pty");
        const override = JSON.stringify({
          plugins: { entries: { [id]: { config: { slowDisposal: true } } } },
        });
        // WindowsTerminal defers input and close until conout delivers its first
        // data. JSON mode can remain silent at model admission, so prime that pipe.
        const marker = "agent-exec-conpty-ready";
        const nonce = randomBytes(6).toString("hex");
        const observed = observeExecCleanup(nonce);
        const preload = path.join(root, "console-ready.cjs");
        await fs.writeFile(
          preload,
          `if (process.argv[1] === ${JSON.stringify(cli)} && process.argv[2] === "agent") process.stderr.write(${JSON.stringify(marker + "\n")});\n`,
          { flag: "wx" },
        );
        const terminal = spawn(
          process.execPath,
          ["--require", preload, cli, ...reviewArgs("--config-override", override)],
          {
            cwd,
            env: Object.fromEntries(
              Object.entries({ ...env(30_000), OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT: nonce }).filter(
                ([, value]) => value !== undefined,
              ),
            ),
            cols: 100,
            rows: 30,
            name: "xterm-256color",
            useConpty: true,
            useConptyDll: true,
          },
        );
        const exit = createDeferredCore<{ exitCode: number; signal?: number }>();
        terminalOpen = true;
        const connected = createDeferredCore();
        const onExit = terminal.onExit((event) => {
          terminalOpen = false;
          exit.resolve(event);
        });
        let outputChars = 0;
        let markerTail = "";
        const onData = terminal.onData((chunk) => {
          outputChars += chunk.length;
          observed.consume(chunk);
          const data = markerTail + chunk;
          if (data.includes(marker)) {
            connected.resolve();
          }
          markerTail = data.slice(1 - marker.length);
        });
        try {
          await within(
            Promise.race([
              Promise.all([connected.promise, admitted.promise]),
              exit.promise.then(({ exitCode }) => {
                throw new Error(
                  `agent exec exited before model admission (code ${exitCode}, ${outputChars} output characters)`,
                );
              }),
            ]),
            60_000,
            "console output and model admission",
          );
          const before = await fs.readFile(receipt, "utf8");
          expect(before).toContain("provisioned none\n");
          const active = await tempStates();
          expect(active).toHaveLength(1);
          const witness = await witnessInvocation(temp, active[0]!).catch(() => undefined);
          const sent = performance.now();
          // A fresh, cooked ConPTY translates ETX to CTRL_C_EVENT for this attached CLI.
          terminal.write("\x03");
          const outcome = await within(exit.promise, 45_000, "natural Ctrl+C exit");
          expect(outcome.exitCode).toBe(130);
          expect(outcome.signal ?? 0).toBe(0);
          expect(performance.now() - sent).toBeGreaterThan(15_000);
          expect(requests).toBe(1);
          const events = await fs.readFile(receipt, "utf8");
          expect(events.startsWith(before)).toBe(true);
          const disposal = events.slice(before.length).trimEnd().split("\n");
          expect(disposal).toEqual([
            "released",
            expect.stringMatching(/^slow disposal complete [1-9]\d*$/),
          ]);
          const worker = Number(disposal[1]!.split(" ").at(-1));
          expect(worker).not.toBe(terminal.pid);
          expect(isPidDefinitelyDead(worker)).toBe(true);
          const state = fs.stat(path.join(temp, active[0]!));
          const missing = await state.then(
            () => false,
            (error: NodeJS.ErrnoException) => error.code === "ENOENT",
          );
          console.info(
            "[agent-exec-cleanup-receipt]",
            JSON.stringify({
              version: 1,
              ...observed.receipt(),
              remaining: missing ? { status: "absent" } : await remainingInvocation(witness),
            }),
          );
          await expect(state).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(await tempStates()).toEqual([]);
        } finally {
          try {
            if (terminalOpen) {
              // Only a failed assertion or deadline reaches handle-scoped emergency cleanup.
              terminal.kill();
              await within(
                exit.promise,
                10_000,
                "failed test terminal closure; fixture retained if unconfirmed",
              );
            }
          } finally {
            onData.dispose();
            onExit.dispose();
          }
        }
      },
    );
  },
  180_000,
);

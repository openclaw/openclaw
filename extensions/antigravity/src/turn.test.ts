import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  closeOwnedStdioProcess,
  createOwnedStdioProcess,
  OwnedStdioCleanupError,
} from "openclaw/plugin-sdk/process-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/sandbox";
import { describe, expect, it, vi } from "vitest";
import { runBoundAgyTurn, type AgySessionBinding, type OpenAgyBindingStore } from "./bound-turn.js";
import { managedNativeAgent } from "./native-policy.js";
import { runAgyTurn } from "./turn.js";

vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>();
  return { ...sdk, closeOwnedStdioProcess: vi.fn(sdk.closeOwnedStdioProcess) };
});

const expectedId = "8c3857ae-d629-42c3-896c-b1254237101e";
const replacementId = "6a32b160-a8cd-4dfd-9530-81542943f744";
const model = "gemini-3.8-flash-low";
const prompt = "Known private test prompt";
type CompareBinding = ReturnType<OpenAgyBindingStore>["compareAndApply"];

const fixture = String.raw`
const fs = require("node:fs");
const [mode, exact, other, model, agent] = process.argv.slice(1);
const id = mode === "replacement" ? other : exact;
const write = (object) => process.stdout.write(JSON.stringify(object) + "\n");
write({event: "init", conversation_id: id, init: {model: mode === "wrong-model" ? "wrong" : model, agent: mode === "wrong-agent" ? "default" : agent}});
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  fs.writeFileSync("received", "started");
  input += chunk;
});
process.stdin.on("end", () => {
  const expected = (mode === "context" ? "Retained context\n\n" : "") + "Known private test prompt";
  if (JSON.parse(input).message.content !== expected) process.exit(31);
  if (mode === "silent-tool") {
    const tool = require("node:child_process").spawn(process.execPath, ["-e",
      'process.send("started"); setTimeout(() => require("node:fs").writeFileSync("delayed", "should not run"), 1200);',
    ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    tool.once("message", () => write({event: "step_update", step_update: {
      conversation_id: exact, step_type: "agent_response", state: "ACTIVE", text_delta: "Tool started",
    }}));
    return;
  }
  if (mode === "account-disabled" || mode === "unclassified-denial") {
    const error = mode === "account-disabled"
      ? "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product."
      : "HTTP 403 PERMISSION_DENIED: This model is unavailable.";
    write({event: "result", result: {
      conversation_id: id, status: "ERROR", response: "",
      error: error + " Request debug data: https://example.invalid/?token=fixture-secret",
    }});
    process.exitCode = 3;
    return;
  }
  write({event: "step_update", step_update: {conversation_id: exact, step_type: "agent_response", state: "ACTIVE", text_delta: "Pong"}});
  write({event: "step_update", step_update: {conversation_id: exact, step_type: "agent_response", state: "DONE", text_delta: "!", usage: {input_tokens: 3, output_tokens: 1, cache_read_tokens: 8}}});
  if (mode === "no-result") return;
  const result = {event: "result", result: {conversation_id: exact, status: "SUCCESS", response: "Pong!", usage: {input_tokens: 1003}}};
  write(result);
  if (mode === "duplicate-result") write(result);
  if (mode === "nonzero") process.exitCode = 32;
});
`;

const readFixtureCheckpoint =
  (generation: string, compactionCount = 0, current = true) =>
  async () => ({
    generation,
    compactionCount,
    matches: () => current,
  });

async function withFixture(
  mode: string,
  body: (
    options: Parameters<typeof runAgyTurn>[0] & {
      readTranscriptCheckpoint: ReturnType<typeof readFixtureCheckpoint>;
    },
    cwd: string,
  ) => Promise<void>,
  conversationId = expectedId,
) {
  const cwd = await mkdtemp(join(resolvePreferredOpenClawTmpDir(), "openclaw-agy-test-"));
  try {
    await body(
      {
        open: async (signal, assertCurrent) => {
          const child = await createOwnedStdioProcess({
            argv: [
              process.execPath,
              "-e",
              fixture,
              mode,
              conversationId,
              replacementId,
              model,
              managedNativeAgent,
            ],
            cwd,
            env: {},
            exactEnv: true,
            terminateOnHostLoss: true,
            abortSignal: signal,
            assertCurrent,
            stdoutConsumption: "awaited",
          });
          return {
            consumeStdout: (consume) =>
              child.consumeStdout((chunk) => consume(Buffer.from(chunk, "utf8"))),
            async writePrompt(message) {
              const stdin = child.stdin;
              if (!stdin) {
                throw new Error("Missing fixture agent stdin");
              }
              await new Promise<void>((resolve, reject) => {
                stdin.write(message, (error) => (error ? reject(error) : resolve()));
              });
              stdin.end();
            },
            async waitForSuccess() {
              const exit = await child.wait();
              return exit.code === 0 && !exit.signal;
            },
            cancel: () => child.kill("SIGKILL"),
            close: async (force) => {
              await closeOwnedStdioProcess(child, { force });
            },
          };
        },
        requestedModel: model,
        readTranscriptCheckpoint: readFixtureCheckpoint("unchanged-transcript"),
        expectedConversationId: conversationId,
        signal: AbortSignal.timeout(10_000),
        assertCurrent() {},
        bindConversation() {},
        prompt,
      },
      cwd,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

describe("Antigravity native turn", () => {
  it("checks init before stdin and reports streamed text and non-cumulative turn usage", async () => {
    await withFixture("valid", async (options, cwd) => {
      const partial: string[] = [];
      const result = await runAgyTurn({
        ...options,
        bindConversation: async (init) => {
          expect(init.conversationId).toBe(expectedId);
          expect(await readdir(cwd)).toEqual([]);
        },
        onDelta: (text) => {
          partial.push(text);
        },
      });
      expect(await readdir(cwd)).toEqual(["received"]);
      expect(partial).toEqual(["Pong", "!"]);
      expect(result).toEqual({
        conversationId: expectedId,
        acknowledgedModel: model,
        text: "Pong!",
        turnUsage: { input: 3, output: 1, cacheRead: 8 },
      });
    });
  });

  it.each([
    ["replacement", /exact conversation/],
    ["wrong-model", /requested model/],
    ["wrong-agent", /managed agent/],
  ])("never sends stdin on %s", async (mode, error) => {
    await withFixture(mode, async (options, cwd) => {
      await expect(runAgyTurn({ ...options, expectedAgent: managedNativeAgent })).rejects.toThrow(
        error,
      );
      expect(await readdir(cwd)).toEqual([]);
    });
  });

  it("does not send a prompt when host session admission is lost during binding", async () => {
    await withFixture("valid", async (options, cwd) => {
      let active = true;
      await expect(
        runAgyTurn({
          ...options,
          bindConversation: () => {
            active = false;
          },
          assertCurrent: () => {
            if (!active) {
              throw new Error("Stale host session");
            }
          },
        }),
      ).rejects.toThrow("Stale host session");
      expect(await readdir(cwd)).toEqual([]);
    });
  });

  it.each([
    ["no-result", /complete native result/],
    ["duplicate-result", /after the terminal result/],
    ["nonzero", /successfully/],
  ])("fails closed on %s", async (mode, error) => {
    await withFixture(mode, async (options) => {
      await expect(runAgyTurn(options)).rejects.toThrow(error);
    });
  });

  it.each([
    [
      "account-disabled",
      "OpenClaw couldn’t access Antigravity with this account. Check whether you can start a chat directly in Antigravity.",
    ],
    ["unclassified-denial", "Antigravity did not complete the native turn successfully."],
  ])("reports a safe message for %s", async (mode, message) => {
    await withFixture(mode, async (options) => {
      await expect(runAgyTurn(options)).rejects.toHaveProperty("message", message);
    });
  });

  it("stops a silent native tool before it can produce a delayed effect", async () => {
    await withFixture("silent-tool", async (options, cwd) => {
      const stop = new AbortController();
      await expect(
        runAgyTurn({
          ...options,
          signal: AbortSignal.any([options.signal, stop.signal]),
          onDelta: () => stop.abort(new Error("Stop requested")),
        }),
      ).rejects.toThrow("Stop requested");
      expect(await readdir(cwd)).toEqual(["received"]);
    });
  });

  it("accepts a successful turn after the owner confirms forced relay retirement", async () => {
    const close = vi.mocked(closeOwnedStdioProcess);
    const actual = close.getMockImplementation()!;
    close.mockImplementationOnce(async (...args) => {
      await actual(...args);
      return {
        reason: "forced-relay-exit",
        signalRequested: "SIGKILL",
        exit: { code: null, signal: "SIGKILL" },
        durationMs: 5,
        escalationAfterMs: 1,
      };
    });
    await withFixture("valid", async (options) => {
      await expect(runAgyTurn(options)).resolves.toMatchObject({ text: "Pong!" });
    });
  });

  it("fails closed if the process owner cannot confirm descendant extinction", async () => {
    const close = vi.mocked(closeOwnedStdioProcess);
    const actual = close.getMockImplementation()!;
    const failure = new OwnedStdioCleanupError("Kernel descendant extinction is unconfirmed.");
    close.mockImplementationOnce(async (...args) => {
      await actual(...args);
      throw failure;
    });
    await withFixture("valid", async (options) => {
      await expect(runAgyTurn(options)).rejects.toBe(failure);
    });
  });
});

it("registers a fresh binding before stdin and resumes without rewriting it", async () => {
  await withFixture("valid", async (wire, cwd) => {
    const route = { backend: "account", agentId: "main", profile: "profile-a", model } as const;
    let saved: AgySessionBinding | undefined;
    const store = {
      observe: async () => ({ value: saved, comparison: "fixture" }),
      compareAndApply: vi.fn<CompareBinding>(async (_id, _comparison, intent) => {
        expect(await readdir(cwd)).toEqual([]);
        if (intent.action !== "set") {
          throw new Error("Expected a new binding");
        }
        saved = intent.value;
        return { status: "applied" as const };
      }),
    };
    const preparePlacement = vi.fn(async () => ({
      open: wire.open,
      [Symbol.asyncDispose]: async () => {},
    }));
    const restoreContext = vi.fn(async () => "");
    const options = {
      ...wire,
      sessionId: "host-session",
      workspace: cwd,
      route,
      catalog: { ...route, models: [{ id: model, label: "Flash Low" }] },
      store,
      restoreContext,
      preparePlacement,
    };
    await expect(runBoundAgyTurn(options)).resolves.toMatchObject({ conversationId: expectedId });
    await expect(runBoundAgyTurn(options)).resolves.toMatchObject({ conversationId: expectedId });
    expect(preparePlacement.mock.calls).toEqual([[undefined], [expectedId]]);
    expect(store.compareAndApply).toHaveBeenCalledTimes(1);
    // The bound conversation already holds the retained history.
    expect(restoreContext).toHaveBeenCalledOnce();
  });
});

it.for([
  { cause: "rewind", generation: "after-rewind", compactionCount: 0, sameBranch: false },
  { cause: "compaction", generation: "original", compactionCount: 1, sameBranch: false },
  {
    cause: "unverified native tool scope",
    generation: "original",
    compactionCount: 0,
    sameBranch: true,
  },
])(
  "seeds a new native cursor after $cause",
  async ({ generation, compactionCount, sameBranch }) => {
    await withFixture("context", async (wire, cwd) => {
      const route = { backend: "account", agentId: "main", profile: "profile-a", model } as const;
      const saved: AgySessionBinding = {
        version: 2,
        route,
        workspace: cwd,
        conversationId: replacementId,
        transcriptGeneration: "original",
        ...(!sameBranch && { nativeToolProfile: managedNativeAgent }),
      };
      let binding = saved;
      const preparePlacement = vi.fn(async () => ({
        open: wire.open,
        [Symbol.asyncDispose]: async () => {},
      }));
      const restoreContext = vi.fn(async () => "Retained context");
      const compareAndApply = vi.fn<CompareBinding>(async (_id, _comparison, intent) => {
        if (intent.action !== "set") {
          throw new Error("Expected a new binding");
        }
        binding = intent.value;
        return { status: "applied" };
      });
      await expect(
        runBoundAgyTurn({
          ...wire,
          sessionId: "host-session",
          readTranscriptCheckpoint: readFixtureCheckpoint(generation, compactionCount, sameBranch),
          workspace: cwd,
          route,
          catalog: { ...route, models: [{ id: model, label: "Flash Low" }] },
          store: {
            observe: async () => ({ value: binding, comparison: "observed" }),
            compareAndApply,
          },
          restoreContext,
          preparePlacement,
        }),
      ).resolves.toMatchObject({ conversationId: expectedId, text: "Pong!" });
      expect(preparePlacement).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(restoreContext).toHaveBeenCalledOnce();
      expect(compareAndApply).toHaveBeenCalledTimes(2);
      expect(compareAndApply).toHaveBeenLastCalledWith("host-session", "observed", {
        operation: "update",
        action: "set",
        value: expect.objectContaining({
          conversationId: expectedId,
          transcriptGeneration: generation,
          compactionCount,
          nativeToolProfile: managedNativeAgent,
        }),
      });
    });
  },
);

it("never writes a prompt when a fresh launch acknowledges the retired native conversation", async () => {
  await withFixture("context", async (wire, cwd) => {
    const route = { backend: "account", agentId: "main", profile: "profile-a", model } as const;
    const saved: AgySessionBinding = {
      version: 2,
      route,
      workspace: cwd,
      conversationId: expectedId,
    };
    const compareAndApply = vi.fn();
    await expect(
      runBoundAgyTurn({
        ...wire,
        sessionId: "host-session",
        workspace: cwd,
        route,
        catalog: { ...route, models: [{ id: model, label: "Flash Low" }] },
        store: { observe: async () => ({ value: saved, comparison: "observed" }), compareAndApply },
        restoreContext: async () => "Retained context",
        preparePlacement: async (id) => {
          expect(id).toBeUndefined();
          return { open: wire.open, [Symbol.asyncDispose]: async () => {} };
        },
      }),
    ).rejects.toThrow("reopened the old native conversation");
    expect(compareAndApply).not.toHaveBeenCalled();
    expect(await readdir(cwd)).toEqual([]);
  });
});

it("restores retained history again when a replacement lost stdin before sending it", async () => {
  await withFixture("context", async (wire, cwd) => {
    const route = { backend: "account", agentId: "main", profile: "profile-a", model } as const;
    let binding: AgySessionBinding = {
      version: 2,
      route,
      workspace: cwd,
      conversationId: "f8331ee6-0af4-4bad-ba39-4aab658c6d2b",
    };
    const options = {
      ...wire,
      sessionId: "host-session",
      workspace: cwd,
      route,
      catalog: { ...route, models: [{ id: model, label: "Flash Low" }] },
      store: {
        observe: async () => ({ value: binding, comparison: "fixture" }),
        compareAndApply: (async (_id, _comparison, intent) => {
          if (intent.action !== "set") {
            throw new Error("Expected a new binding");
          }
          binding = intent.value;
          return { status: "applied" as const };
        }) satisfies CompareBinding,
      },
      restoreContext: async () => "Retained context",
    };
    await expect(
      runBoundAgyTurn({
        ...options,
        preparePlacement: async () => ({
          async open(signal, assertCurrent) {
            const child = await wire.open(signal, assertCurrent);
            return {
              ...child,
              async writePrompt() {
                throw new Error("Stdin closed before sending");
              },
            };
          },
          [Symbol.asyncDispose]: async () => {},
        }),
      }),
    ).rejects.toThrow("Stdin closed before sending");
    expect(await readdir(cwd)).toEqual([]);

    await withFixture(
      "context",
      async (retryWire) => {
        const preparePlacement = vi.fn(async () => ({
          open: retryWire.open,
          [Symbol.asyncDispose]: async () => {},
        }));
        await expect(runBoundAgyTurn({ ...options, preparePlacement })).resolves.toMatchObject({
          conversationId: replacementId,
          text: "Pong!",
        });
        expect(preparePlacement).toHaveBeenCalledExactlyOnceWith(undefined);
        expect(binding.nativeToolProfile).toBe(managedNativeAgent);
      },
      replacementId,
    );
  });
});

it("carries retained context into a fresh conversation and launches nothing without it", async () => {
  await withFixture("context", async (wire, cwd) => {
    const route = { backend: "account", agentId: "main", profile: "profile-a", model } as const;
    let saved: AgySessionBinding | undefined;
    const preparePlacement = vi.fn(async () => ({
      open: wire.open,
      [Symbol.asyncDispose]: async () => {},
    }));
    const options = {
      ...wire,
      sessionId: "host-session",
      workspace: cwd,
      route,
      catalog: { ...route, models: [{ id: model, label: "Flash Low" }] },
      store: {
        observe: async () => ({ value: saved, comparison: "fixture" }),
        compareAndApply: (async (_id, _comparison, intent) => {
          if (intent.action !== "set") {
            throw new Error("Expected a new binding");
          }
          saved = intent.value;
          return { status: "applied" as const };
        }) satisfies CompareBinding,
      },
      preparePlacement,
    };
    await expect(
      runBoundAgyTurn({
        ...options,
        restoreContext: async () => {
          throw new Error("Retained history unavailable");
        },
      }),
    ).rejects.toThrow("Retained history unavailable");
    expect(preparePlacement).not.toHaveBeenCalled();
    expect(saved).toBeUndefined();
    await expect(
      runBoundAgyTurn({ ...options, restoreContext: async () => "Retained context" }),
    ).resolves.toMatchObject({ conversationId: expectedId, text: "Pong!" });
    expect(saved?.conversationId).toBe(expectedId);
  });
});

it("refuses a mismatched catalog or cursor before launch", async () => {
  await withFixture("valid", async (wire, cwd) => {
    const route = { backend: "account", agentId: "main", profile: "profile-a", model } as const;
    const store = {
      observe: vi.fn<() => Promise<{ value: AgySessionBinding; comparison: string }>>(),
      compareAndApply: vi.fn(),
    };
    const preparePlacement = vi.fn(async () => ({
      open: wire.open,
      [Symbol.asyncDispose]: async () => {},
    }));
    const catalog = { ...route, models: [{ id: model, label: "Flash Low" }] };
    const opts = {
      ...wire,
      sessionId: "host-session",
      workspace: cwd,
      route,
      catalog,
      store,
      restoreContext: async () => "",
      preparePlacement,
    };
    await expect(
      runBoundAgyTurn({ ...opts, catalog: { ...catalog, backend: "gemini-key" } }),
    ).rejects.toThrow(/catalog/);
    await expect(
      runBoundAgyTurn({ ...opts, catalog: { ...catalog, profile: "other" } }),
    ).rejects.toThrow(/catalog/);
    await expect(
      runBoundAgyTurn({ ...opts, catalog: { ...catalog, agentId: "other-agent" } }),
    ).rejects.toThrow(/catalog/);
    await expect(runBoundAgyTurn({ ...opts, catalog: { ...catalog, models: [] } })).rejects.toThrow(
      /catalog/,
    );
    const binding: AgySessionBinding = {
      version: 2,
      route,
      workspace: cwd,
      conversationId: expectedId,
    };
    store.observe.mockResolvedValueOnce({
      value: { ...binding, workspace: join(cwd, "elsewhere") },
      comparison: "fixture",
    });
    await expect(runBoundAgyTurn(opts)).rejects.toThrow(/agent, workspace, profile, or model/);
    store.observe.mockResolvedValueOnce({
      value: { ...binding, route: { ...route, agentId: "other-agent" } },
      comparison: "fixture",
    });
    await expect(runBoundAgyTurn(opts)).rejects.toThrow(/agent, workspace, profile, or model/);
    store.observe.mockResolvedValueOnce({
      value: { ...binding, route: { ...route, profile: "new-enrollment" } },
      comparison: "fixture",
    });
    await expect(runBoundAgyTurn(opts)).rejects.toThrow(/agent, workspace, profile, or model/);
    expect(preparePlacement).not.toHaveBeenCalled();
    expect(await readdir(cwd)).toEqual([]);
  });
});

it("does not submit input if an existing binding wins the create-once write", async () => {
  await withFixture("valid", async (wire, cwd) => {
    const route = { backend: "gemini-key", agentId: "main", profile: "profile-k", model } as const;
    const opts = {
      ...wire,
      sessionId: "host-session",
      workspace: cwd,
      route,
      catalog: { ...route, models: [{ id: model, label: "Flash Low" }] },
      store: {
        observe: async () => ({ value: undefined, comparison: "fixture" }),
        compareAndApply: async () => ({
          status: "conflict" as const,
          current: { value: undefined, comparison: "raced" },
        }),
      },
      restoreContext: async () => "",
      preparePlacement: async () => ({
        open: wire.open,
        [Symbol.asyncDispose]: async () => {},
      }),
    };
    await expect(runBoundAgyTurn(opts)).rejects.toThrow(/another operation/);
    expect(await readdir(cwd)).toEqual([]);
  });
});

it.each(["stale-before-launch", "settled-child"] as const)(
  "does not release the bound turn before placement settlement: %s",
  async (mode) => {
    await withFixture("valid", async (wire, cwd) => {
      const route = {
        backend: "gemini-key",
        agentId: "main",
        profile: "profile-k",
        model,
      } as const;
      let active = true;
      let finishCleanup!: () => void;
      let enterCleanup!: () => void;
      const pendingCleanup = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      const cleanupEntered = new Promise<void>((resolve) => {
        enterCleanup = resolve;
      });
      const cleanup = vi.fn(async () => {
        enterCleanup();
        await pendingCleanup;
      });
      const attempt = runBoundAgyTurn({
        ...wire,
        sessionId: "host-session",
        workspace: cwd,
        route,
        catalog: { ...route, models: [{ id: model, label: "Flash Low" }] },
        store: {
          observe: async () => ({ value: undefined, comparison: "fixture" }),
          compareAndApply: async () => ({ status: "applied" as const }),
        },
        restoreContext: async () => "",
        preparePlacement: async () => {
          if (mode === "stale-before-launch") {
            active = false;
          }
          return { open: wire.open, [Symbol.asyncDispose]: cleanup };
        },
        assertCurrent() {
          if (!active) {
            throw new Error("Synthetic stale admission");
          }
        },
      });
      let resultObserved = false;
      const outcome = attempt.then(
        (result) => {
          resultObserved = true;
          return result;
        },
        (error: unknown) => {
          resultObserved = true;
          return error;
        },
      );
      try {
        await cleanupEntered;
        expect(resultObserved).toBe(false);
        expect(await readdir(cwd)).toEqual(mode === "settled-child" ? ["received"] : []);
      } finally {
        finishCleanup();
      }
      expect(await outcome).toMatchObject(
        mode === "settled-child" ? { text: "Pong!" } : { message: "Synthetic stale admission" },
      );
      expect(cleanup).toHaveBeenCalledOnce();
    });
  },
);

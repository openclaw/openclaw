import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TurnOutcome } from "@muse-code/sdk";
import {
  onAgentEvent,
  type AgentHarnessAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { AuthStorage, ModelRegistry, SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import type * as ExecApprovalsRuntime from "openclaw/plugin-sdk/exec-approvals-runtime";
import {
  createAgentHarnessHostCapabilitiesForTest,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type * as TranscriptRuntime from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMuseAgentHarness, type MuseSessionBinding } from "./harness.js";
import { MusePool, type MuseRuntime } from "./src/runtime.js";

vi.mock(import("@muse-code/sdk"), async (importOriginal) => {
  const sdk = await importOriginal();
  return {
    ...sdk,
    spawnMspConnection: (options) =>
      sdk.spawnMspConnection({ ...options, args: [fixture, ...(options.args ?? [])] }),
  };
});

const writes = vi.hoisted(() => ({
  append: vi.fn<TranscriptRuntime.SessionTurnHistory["append"]>(async (messages) => {
    await writes.saved();
    return messages.map((message) => ({ message, messageId: "saved", appended: true }));
  }),
  saved: vi.fn(async (): Promise<void> => undefined),
}));
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof TranscriptRuntime>()),
  createSessionTurnHistory: () => ({ append: writes.append, user: async () => {} }),
}));
vi.mock("openclaw/plugin-sdk/exec-approvals-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof ExecApprovalsRuntime>()),
  loadExecApprovalsReadOnlyAsync: async () => ({ version: 1, agents: {} }),
}));

type SourceRange = Extract<TurnOutcome, { kind: "completed" }>["params"]["sourceRange"];

type PeerReceipt =
  | { method: string; params?: { cursor: string; limit: number } }
  | {
      kind: "source-provenance";
      carrier: "live" | "page";
      viewCursor: string;
      sourceRange: SourceRange;
    };

const fixture = fileURLToPath(new URL("./src/test-support/gap-muse.mjs", import.meta.url));
const warning =
  "Muse finished this turn, but OpenClaw could not recover part of its activity history. Some tool activity may be missing. Verify the task's result before repeating it.";
let workspace: string;
let runtime: MuseRuntime | undefined;
let harness: ReturnType<typeof createMuseAgentHarness>;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "muse-gap-"));
  runtime = undefined;
  writes.append.mockClear();
  writes.saved.mockReset();
  vi.stubEnv("OPENCLAW_STATE_DIR", join(workspace, "state"));
  vi.stubEnv("MUSE_GAP_RECEIPT", join(workspace, "receipt.jsonl"));
  vi.spyOn(SessionManager, "openModelContextAsync").mockResolvedValue(SessionManager.inMemory());
  const acquire = vi.spyOn(MusePool.prototype, "acquire");
  acquire.mockImplementationOnce(async function (this: MusePool, ...args) {
    acquire.mockRestore();
    const lease = await this.acquire(...args);
    runtime = lease.runtime;
    return lease;
  });
});

afterEach(async () => {
  try {
    await harness?.dispose?.();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
  }
});

it.each([
  "no-tool",
  "recovered",
  "page-failed",
  "failed",
  "cancelled",
  "prior-unsafe",
  "model-revoked",
  "interrupted-publish",
  "host-revoked",
])(
  "reports an incomplete native view without rewriting completion (%s)",
  async (mode) => {
    const bindings = new Map<string, MuseSessionBinding>();
    const events: Array<{ stream: string; data: Record<string, unknown> }> = [];
    const warnings: string[] = [];
    const order: string[] = [];
    const modelRevoked = mode === "model-revoked" || mode === "interrupted-publish";
    const revoked = modelRevoked || mode === "host-revoked";
    harness = createMuseAgentHarness({
      binaryPath: process.versions.bun ? "node" : process.execPath,
      sessionStore: {
        lookup: async (key) => bindings.get(key),
        register: async (key, value) => void bindings.set(key, value),
        delete: async (key) => bindings.delete(key),
      },
      logger: {
        warn: (message) => {
          warnings.push(message);
          order.push("log");
        },
      },
    });
    const authStorage = AuthStorage.inMemory();
    const params: AgentHarnessAttemptParamsV2 = {
      runId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      sessionKey: "agent:main:muse-gap-test",
      workspaceDir: workspace,
      agentDir: workspace,
      sessionFile: join(workspace, "session.jsonl"),
      sessionTarget: {
        sessionId: "transcript-id",
        sessionKey: "agent:main:muse-gap-test",
        storePath: join(workspace, "sessions.json"),
      },
      provider: "meta",
      modelId: "muse-spark-1.3",
      model: {
        id: "muse-spark-1.3",
        name: "Muse Spark",
        provider: "meta",
        api: "openai-responses",
        baseUrl: "https://api.meta.ai/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8192,
      },
      authStorage,
      authProfileStore: { version: 1, profiles: {} },
      modelRegistry: ModelRegistry.inMemory(authStorage),
      thinkLevel: "off",
      timeoutMs: 10_000,
      prompt: `gap-case:${revoked ? "page-failed" : mode === "prior-unsafe" ? "no-tool" : mode}`,
      ...(mode === "prior-unsafe"
        ? { initialReplayState: { replayInvalid: true, hadPotentialSideEffects: true } }
        : {}),
      onAgentEvent: (event) => {
        events.push(event);
        order.push(event.stream === "notice" ? "notice" : String(event.data.phase));
      },
      hostCapabilities: {
        kind: "agent-harness-host-capability",
        version: 1,
        assertActive: () => undefined,
        bindToolSurface: (tools) => tools,
        runBeforeToolCall: async (request) => ({ blocked: false, params: request.params }),
        requestApproval: async () => ({ decision: "deny" }),
        waitForApproval: async () => undefined,
      },
    };
    let host: Awaited<ReturnType<typeof createAgentHarnessHostCapabilitiesForTest>> | undefined;
    if (modelRevoked) {
      const model = new AbortController();
      params.hostCapabilities = {
        ...params.hostCapabilities,
        bindModelExecution: () => ({
          signal: model.signal,
          assertCurrent: () => model.signal.throwIfAborted(),
          release: () => undefined,
        }),
      };
      writes.saved.mockImplementation(async () => {
        model.abort();
        if (mode === "interrupted-publish") {
          model.signal.throwIfAborted();
        }
      });
    } else if (mode === "host-revoked") {
      host = await createAgentHarnessHostCapabilitiesForTest({ attempt: params, pluginId: "muse" });
      params.hostCapabilities = host.capabilities;
      writes.saved.mockImplementation(async () => host?.close());
    }
    const notices: Array<{ runId: string; sessionKey?: string; data: Record<string, unknown> }> =
      [];
    const unsubscribe = onAgentEvent((event) => {
      if (event.stream === "notice") {
        notices.push(event);
      }
    });
    try {
      const run = (attempt: AgentHarnessAttemptParamsV2) =>
        runInHarnessToolAuthorityForTest(attempt, "muse", (bound) => harness.runAttempt(bound));
      const result = await run(params);
      const receipt = join(workspace, "receipt.jsonl");
      const requests: PeerReceipt[] = (await readFile(receipt, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const methods = requests.filter((row) => "method" in row);
      const effects = await readFile(`${receipt}.effect`, "utf8").catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return "";
        }
        throw error;
      });
      const noTool = mode === "no-tool" || mode === "prior-unsafe";
      const recovered = mode === "recovered";
      const incomplete = !noTool && !recovered;
      const session = [...runtime!.sessions.values()][0]!;
      expect(session.fold.current).toBe(!incomplete);
      expect(methods.filter((row) => row.method === "turn/start")).toHaveLength(1);
      const pages = methods.filter((row) => row.method === "view/page");
      expect(pages).toHaveLength(noTool ? 0 : 1);
      if (!noTool) {
        expect(pages[0]!.params).toMatchObject({ cursor: "1:before-hole", limit: 200 });
      }
      const provenance = requests.filter((row) => "kind" in row);
      const positions: Record<string, [string, number]> = {
        "1:before-hole": ["1:synthetic-turn-start-record", 1],
        "1:missing-tool": ["1:synthetic-tool-record", 2],
        "1:after-hole": ["1:synthetic-answer-record", 3],
        "1:terminal": ["1:synthetic-terminal-record", 4],
        "1:cancel-terminal": ["1:synthetic-cancel-record", 5],
      };
      expect(provenance.length).toBeGreaterThanOrEqual(3);
      for (const row of provenance) {
        const [id, sequence] = positions[row.viewCursor]!;
        expect(row.sourceRange).toEqual({
          first: { id, sequence },
          last: { id, sequence },
          stream: { id: session.sessionId, kind: "session" },
        });
      }
      if (recovered) {
        const answer = provenance.filter((row) => row.viewCursor === "1:after-hole");
        expect(answer.map((row) => row.carrier)).toEqual(["live", "page"]);
        expect(answer[0]!.sourceRange).toEqual(answer[1]!.sourceRange);
      }
      expect(
        effects
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      ).toEqual(
        noTool
          ? []
          : [{ operation: "append", value: "synthetic-write", turnId: expect.any(String) }],
      );
      expect(
        result.messagesSnapshot.filter((message) => message.role === "toolResult"),
      ).toHaveLength(recovered ? 1 : 0);
      expect(writes.append).toHaveBeenCalledTimes(recovered ? 2 : 1);
      expect(writes.saved).toHaveBeenCalledTimes(recovered ? 2 : 1);
      expect(result.assistantTexts).toEqual(
        mode === "interrupted-publish" ? [] : ["The synthetic task finished."],
      );
      expect(result.replayMetadata).toEqual({
        replaySafe: noTool && mode !== "prior-unsafe",
        hadPotentialSideEffects: !noTool || mode === "prior-unsafe",
      });
      if (!("terminal" in result)) {
        throw new Error("Muse must return its canonical terminal.");
      }
      expect(result.terminal.kind).toBe(
        mode === "failed" || mode === "host-revoked"
          ? "failed"
          : mode === "cancelled" || modelRevoked
            ? "aborted"
            : "ok",
      );
      const expectWarning = (runId: string, expected: boolean) => {
        const data = { phase: "warning", message: warning };
        expect(events.filter((event) => event.stream === "notice")).toEqual(
          expected ? [{ stream: "notice", data }] : [],
        );
        expect(warnings.filter((message) => message === warning)).toEqual(
          expected ? [warning] : [],
        );
        expect(notices).toMatchObject(
          expected ? [{ runId, sessionKey: params.sessionKey, data }] : [],
        );
      };
      expectWarning(params.runId, mode === "page-failed");
      if (mode === "page-failed") {
        expect(order.indexOf("log")).toBeLessThan(order.indexOf("end"));
        expect(order.indexOf("notice")).toBeLessThan(order.indexOf("end"));
        for (const followUp of ["page-failed", "no-tool"]) {
          const runId = crypto.randomUUID();
          const failed = followUp === "page-failed";
          events.length = 0;
          warnings.length = 0;
          notices.length = 0;
          const next = await run({ ...params, runId, prompt: `gap-case:${followUp}` });
          expect(session.fold.turns()).toHaveLength(failed ? 2 : 3);
          expect(session.fold.pendingGap?.next).toBe("2:after-hole");
          expect(next).toMatchObject({
            terminal: { kind: "ok" },
            assistantTexts: ["The synthetic task finished."],
            replayMetadata: { replaySafe: !failed, hadPotentialSideEffects: failed },
          });
          expectWarning(runId, failed);
        }
      }
      expect(runtime!.closing).toBe(false);
      if (mode !== "failed" && !revoked) {
        expect(methods.filter((row) => row.method === "turn/interrupt")).toHaveLength(0);
      }
    } finally {
      unsubscribe();
      host?.close();
    }
  },
  15_000,
);

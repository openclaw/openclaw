import { afterEach, expect, it, vi } from "vitest";
import * as artifacts from "../../plugins/public-surface-loader.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { runCliControlOperation } from "./compact-fork.js";
import * as history from "./session-history.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["missing", "append-pin", "snapshot-end"],
  ["retained", "remapped-pin", "source-end"],
  ["stale", "remapped-pin", undefined],
] as const)("pairs the %s native pin with its canonical cutoff", async (kind, pin, entryId) => {
  const target = {
    agentId: "main",
    sessionKey: "agent:main:fork",
    sessionId: "fork",
    storePath: "unused",
  };
  const context = buildPreparedCliRunContext({ sessionTarget: target });
  const save = vi.fn<NonNullable<typeof context.params.persistCliSessionForkSuccessor>>();
  const checkpointId = kind === "stale" ? "older-pin" : "source-pin";
  context.params.cliSessionBinding = {
    sessionId: "parent",
    resumeCheckpointId: "source-pin",
    compactionAnchor: { checkpointId, entryId: "source-end" },
  };
  context.params.controlOperation = "compact";
  context.params.forkCliSessionOnResume = true;
  context.params.claimCliSessionFork = async () => true;
  context.params.persistCliSessionForkSuccessor = save.mockResolvedValue(undefined);
  context.reusableCliSession = { mode: "reuse", sessionId: "parent" };
  context.cliHistoryAdmission = { replaysHistory: true, bindsNativeLogin: false, target };
  const native = { sessionId: "child", resumeCheckpointId: "remapped-pin" };
  vi.spyOn(artifacts, "loadBundledPluginPublicArtifactModuleSync").mockReturnValue({
    forkClaudeSessionAtCheckpoint: async () => (kind === "missing" ? undefined : native),
  });
  vi.spyOn(history, "loadCliSessionPromptContext").mockResolvedValue({
    reseedMessages: [{ role: "user", content: "copied history" }],
    transcriptCursor: { localSessionId: "fork", runId: "restore", entryId: "snapshot-end" },
    durableContext: undefined,
    sessionGapContext: undefined,
    resumeContext: undefined,
  });
  await runCliControlOperation(
    context,
    async () => ({ compacted: false }),
    async ({ params }) => {
      expect(kind).toBe("missing");
      expect(params.prompt).toContain("copied history");
      return { sessionId: "child", resumeCheckpointId: "append-pin", text: "" };
    },
  );
  const [child, receipt] = save.mock.calls[0] ?? [];
  expect(child).toBe("child");
  expect(receipt?.resumeCheckpointId).toBe(pin);
  expect(receipt?.compactionAnchor).toEqual(entryId ? { checkpointId: pin, entryId } : undefined);
});

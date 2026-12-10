// Real WebSocket coverage for failures returned before any agent runtime lifecycle exists.
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { git, initializeGitFixture } from "../agents/worktrees/git-fixture.test-support.js";
import { buildKnownAgentRunFailureReplyPayload } from "../auto-reply/reply/agent-runner-failure-reply.js";
import { clearConfigCache } from "../config/config.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import * as gitExec from "../infra/git-exec.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { releaseGatewaySessionStoreFixture } from "./test/server-sessions-resources.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const temporaryDirectories = useAutoCleanupTempDirTracker(afterEach);
let gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

beforeAll(async () => {
  gateway = await createGatewaySuiteHarness();
});

afterAll(async () => {
  await gateway.close();
});

afterEach(async () => {
  for (const dir of temporaryDirectories.dirs) {
    await releaseGatewaySessionStoreFixture(dir);
  }
  dispatchInboundMessageMock.mockReset();
  testState.sessionStorePath = undefined;
  clearConfigCache();
});

// Memory flush/preflight compaction failed during preparation: the runner returns
// its failure payload without ever starting a runtime lifecycle.
const failure = expectDefined(
  buildKnownAgentRunFailureReplyPayload({
    err: new Error("Preflight compaction required but failed: Aborted"),
    sessionCtx: {},
    resolvedVerboseLevel: "off",
  }),
  "preflight failure payload",
);
const notice = expectDefined(failure.text, "preflight failure notice");

test.each(["direct", "queued"] as const)(
  "retains a %s failure returned before the agent run started",
  async (path_) => {
    const storePath = path.join(
      temporaryDirectories.make(`openclaw-chat-preparation-failure-${path_}-`),
      "sessions.json",
    );
    testState.sessionStorePath = storePath;
    const sessionId = `preparation-failure-${path_}`;
    await writeSessionStore({ entries: { main: { sessionId, updatedAt: Date.now() } } });
    const scope = { storePath, agentId: "main", sessionKey: "agent:main:main", sessionId };
    const runId = `preparation-failure-${path_}-run`;
    dispatchInboundMessageMock.mockImplementationOnce(async ({ dispatcher, replyOptions }) => {
      if (path_ === "direct") {
        await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
        dispatcher.sendFinalReply(failure);
        await dispatcher.waitForIdle();
        return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
      }
      // The queued runner reports its rejected preparation through the batch completion.
      expect(replyOptions?.turnAdoptionLifecycle?.onDeferred?.()).toBe(true);
      await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      await replyOptions?.onQueuedFollowupReplyBatch?.({
        kind: "queued-followup",
        runId: `${runId}-followup`,
        originatingChannel: "webchat",
        payloads: [],
        completion: { kind: "failed", error: notice, notice },
      });
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    });
    const socket = await gateway.openWs();
    let settled: Promise<void> | undefined;
    try {
      await connectOk(socket);
      const terminal = onceMessage(
        socket,
        (frame) =>
          frame.event === "chat" &&
          frame.payload?.runId === runId &&
          frame.payload?.state === "error",
      );
      // Observe early rejection while the RPC settles; the await below still checks it.
      void terminal.catch(() => undefined);
      const started = await rpcReq(socket, "chat.send", {
        sessionKey: scope.sessionKey,
        message: "Land it.",
        idempotencyKey: runId,
      });
      expect(started.payload).toMatchObject({ runId, status: "started" });
      settled = captureSessionControllerSettlement({
        scope: storePath,
        identities: [scope.sessionKey, sessionId],
      });
      expect((await terminal).payload?.errorMessage).toBe(notice);
      await settled;
    } finally {
      await settled;
      socket.close();
    }
    // A client that missed the live broadcast still sees what failed and the next step.
    const reader = await gateway.openWs();
    try {
      await connectOk(reader);
      const history = await rpcReq<{ messages: unknown[] }>(reader, "chat.history", {
        sessionKey: scope.sessionKey,
      });
      expect(history.payload?.messages).toEqual([
        expect.objectContaining({ role: "user", content: "Land it." }),
        expect.objectContaining({
          role: "custom",
          customType: "run-failed-before-reply",
          content: notice,
        }),
      ]);
    } finally {
      reader.close();
    }
    expect(loadSessionEntry(scope)).toMatchObject({ status: "failed", lastRunId: runId });
  },
);

test.each(["clean", "ownership failure"] as const)(
  "prepares the same session's Worktree with %s",
  async (scenario) => {
    const root = await fs.realpath(temporaryDirectories.make("openclaw-chat-worktree-retry-"));
    const workspace = await initializeGitFixture(root, "repo", "README.md", "seed\n");
    const baseCommit = await git(workspace, "rev-parse", "HEAD");
    const name = "chat-worktree-retry";
    const branch = `openclaw/${name}`;
    const storePath = path.join(root, "sessions.json");
    testState.sessionStorePath = storePath;
    const sessionId = scenario === "clean" ? "worktree-clean-session" : "worktree-retry-session";
    const sessionKey = `agent:main:${sessionId}`;
    await writeSessionStore({
      entries: {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          pendingWorktree: { name, workspace, baseRef: "HEAD", baseCommit, titleSource: "" },
        },
      },
    });
    const execute = gitExec.executeGitCommand;
    let checkout: string | undefined;
    using probe = vi
      .spyOn(gitExec, "executeGitCommand")
      .mockImplementation(async (cwd, args, options) => {
        if (path.basename(cwd) === name && args.join(" ") === "rev-parse --git-path .") {
          checkout = cwd;
          return await execute(cwd, args, {
            ...options,
            env: {
              ...options?.env,
              GIT_CONFIG_GLOBAL: path.join(root, "empty.gitconfig"),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
            },
          });
        }
        return await execute(cwd, args, options);
      });
    if (scenario === "clean") {
      probe.mockRestore();
    }
    dispatchInboundMessageMock.mockImplementationOnce(async ({ dispatcher, replyOptions }) => {
      await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      dispatcher.sendFinalReply({ text: "Workspace is ready." });
      await dispatcher.waitForIdle();
      return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
    });
    const socket = await gateway.openWs();
    try {
      await connectOk(socket);
      const send = async (sequence: number) => {
        const runId = `${sessionId}-${sequence}`;
        const terminal = onceMessage(
          socket,
          (frame) =>
            frame.event === "chat" &&
            frame.payload?.runId === runId &&
            ["error", "final"].includes(frame.payload?.state),
        );
        void terminal.catch(() => undefined);
        const started = await rpcReq(socket, "chat.send", {
          sessionKey,
          message: "Read the workspace.",
          idempotencyKey: runId,
        });
        expect(started.payload).toMatchObject({ runId, status: "started" });
        const settled = captureSessionControllerSettlement({
          scope: storePath,
          identities: [sessionKey, sessionId],
        });
        try {
          return (await terminal).payload;
        } finally {
          await settled;
        }
      };
      const first = await send(1);
      if (scenario === "ownership failure") {
        expect(first).toMatchObject({
          state: "error",
          errorMessage: expect.stringContaining("detected dubious ownership"),
        });
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        const history = await rpcReq<{ messages: unknown[] }>(socket, "chat.history", {
          sessionKey,
        });
        const content =
          "Git blocked workspace setup because of repository ownership. Ask your Gateway admin to check ownership on the Gateway host, then try again.";
        expect.soft(history.payload?.messages).toContainEqual(
          expect.objectContaining({
            customType: "run-failed-before-reply",
            content,
            openclawRunError: expect.objectContaining({ summary: content }),
          }),
        );
        expect.soft(await git(workspace, "branch", "--list", branch)).toBe("");
        await expect.soft(fs.access(checkout!)).rejects.toMatchObject({ code: "ENOENT" });
        probe.mockRestore();
        expect(await send(2)).toMatchObject({ state: "final" });
      } else {
        expect(first).toMatchObject({ state: "final" });
      }
      expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
      const entry = loadSessionEntry({ agentId: "main", sessionKey, storePath });
      expect(entry).toMatchObject({ sessionId, worktree: { branch } });
      expect(entry?.pendingWorktree).toBeUndefined();
      expect(await fs.readFile(path.join(entry!.spawnedCwd!, "README.md"), "utf8")).toBe("seed\n");
      expect(await git(entry!.spawnedCwd!, "status", "--porcelain")).toBe("");
    } finally {
      socket.close();
    }
  },
);

import "../config/sessions/session-entry-patch-delivery.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { makeTextToolResult } from "../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import {
  getSession,
  listExecSessionsForCancellation,
  waitForExecScope,
} from "../agents/bash-process-registry.js";
import { createExecTool } from "../agents/bash-tools.exec-run.js";
import {
  fullGatewayExec,
  nodeCommand,
  runningSession,
} from "../agents/bash-tools.lifecycle.test-support.js";
import { createProcessTool } from "../agents/bash-tools.process.js";
import { truncateOversizedToolResultsInSessionManager } from "../agents/embedded-agent-runner/tool-result-transcript-truncation.test-support.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.types.js";
import { execEmptySandboxContainerInventory } from "../agents/sandbox/container-engine.inventory.test-support.js";
import * as containerEngine from "../agents/sandbox/container-engine.js";
import * as sandboxContext from "../agents/sandbox/context.js";
import { mockStoppedWorkspaceContainer } from "../agents/sandbox/mount-plan.test-helpers.js";
import { createSandboxTestContext } from "../agents/sandbox/test-fixtures.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { requireGit } from "../agents/worktrees/git.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { projectPublicSessionEntry } from "../config/sessions/session-entry-projection.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as admission from "../infra/sqlite-worker-operation-admission.js";
import { registerProjectRegistry } from "../projects/project-registry.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as integration from "./github-pr-workspace-integration.js";
import { performSessionGitHubPreparation } from "./github-pr-workspace-preparation.js";
import { gitHubPublicApi } from "./github-public-api.js";
import * as availability from "./github-publication-availability.js";
import * as inspect from "./github-publication-inspect.js";
import * as preflight from "./github-publication-pr-preflight.js";
import * as requester from "./github-publication-requester.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import { SESSION_READ_SCOPE, SESSION_WRITE_SCOPE } from "./operator-scopes.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { startExactAuthorizationRequest } from "./server-methods.authorization.test-support.js";
import { sessionsFilesHandlers } from "./server-methods/sessions-files.js";
import type { GatewayClient } from "./server-methods/types.js";
import { createOperatorWsClient } from "./server/ws-connection/authenticated-request-dispatch.test-support.js";
import { prepareGatewayConnectOperatorAccess } from "./server/ws-connection/connect-operator-access.js";
import { adoptUnboundPullRequestWorkspace } from "./session-pr-workspace-adoption.js";
import * as allocation from "./session-worktree-preparation.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const { getSessionEntryPatchDelivery } =
  await import("../config/sessions/session-entry-patch-delivery.test-support.js");

async function requestSessionFile(
  context: ReturnType<typeof createDirectChatContext>,
  sessionKey: string,
  params: Record<string, unknown>,
  client: GatewayClient | null = null,
) {
  const { request, respond } = startExactAuthorizationRequest(
    "sessions.files.get",
    { sessionKey, path: "notes.md", ...params },
    { client, context, extraHandlers: sessionsFilesHandlers },
  );
  await request;
  expect(respond).toHaveBeenCalledOnce();
  return respond.mock.calls[0]!;
}

const hostPathLayouts = process.platform === "win32" ? ["separate"] : ["separate", "overlapping"];

it.each(hostPathLayouts)("restores chat files with %s sandbox paths", async (layout) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    vi.spyOn(containerEngine, "execContainer").mockImplementation(
      execEmptySandboxContainerInventory,
    );
    const root = state.path("sandboxes");
    const shared = path.join(root, "shared-a4d26868");
    const checkout = state.path("checkout");
    const workdir = layout === "overlapping" ? path.dirname(root) : "/workspace";
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          sandbox: {
            mode: "all",
            scope: "shared",
            workspaceAccess: "none",
            workspaceRoot: root,
            docker: { workdir },
          },
        },
        entries: { main: { workspace: state.workspaceDir } },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:moved-shared",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      sessionId: "moved-shared",
    };
    const entry = { sessionId: target.sessionId, updatedAt: 1, sessionRoot: state.workspaceDir };
    await upsertSessionEntryCore(target, entry);
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    const messageEntryId = await manager.appendMessageAsync(makeUserMessage("Open notes.md", 1));
    assert(messageEntryId);
    const oldNotes = path.join(root, "notes.md");
    const privateFile = path.join(root, "workspace-private", "secret.txt");
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "edit", name: "edit", arguments: { path: oldNotes } },
          { type: "toolCall", id: "read", name: "read", arguments: { path: "notes.md" } },
          { type: "toolCall", id: "private", name: "read", arguments: { path: privateFile } },
        ],
      }),
    );
    const { watermark } = await readSessionTranscriptAnchorsAsync(target, {
      entryIds: [],
      includeWatermark: true,
    });
    assert(watermark);
    await fs.mkdir(shared, { recursive: true });
    await fs.mkdir(checkout);
    await fs.mkdir(path.dirname(privateFile));
    await fs.writeFile(privateFile, "private workspace");
    await fs.writeFile(path.join(root, "notes.md"), "old shared file");
    await fs.writeFile(path.join(shared, "notes.md"), "restored shared file");
    await fs.writeFile(path.join(checkout, "notes.md"), "current project file");
    if (layout === "overlapping") {
      await fs.mkdir(path.join(shared, "sandboxes"));
      await fs.writeFile(path.join(shared, "sandboxes", "notes.md"), "nested shared file");
      await mockStoppedWorkspaceContainer(shared, workdir);
      const mockEngine = vi.mocked(containerEngine.execContainer);
      const inspectContainer = mockEngine.getMockImplementation()!;
      mockEngine.mockImplementation((engine, args, options) =>
        args[0] === "inspect"
          ? inspectContainer(engine, args, options)
          : execEmptySandboxContainerInventory(engine, args),
      );
    }
    const moved = {
      ...entry,
      sessionRoot: checkout,
      spawnedCwd: checkout,
      spawnedWorkspaceDir: checkout,
      worktree: { id: "moved-worktree", branch: "moved", repoRoot: checkout },
      priorWorkspace: {
        sessionId: target.sessionId,
        worktreeId: "moved-worktree",
        workspaceDir: state.workspaceDir,
        fileRoot: root,
        through: watermark,
      },
    };
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
    const read = (file: string) =>
      requestSessionFile(context, target.sessionKey, { messageEntryId, path: file });
    const ordinary = await read(path.join(root, "notes.md"));
    expect(ordinary[0]).toBe(true);
    expect(ordinary[1].file.content).toBe("restored shared file");
    const { request, respond } = startExactAuthorizationRequest(
      "sessions.files.list",
      { sessionKey: target.sessionKey },
      { client: null, context, extraHandlers: sessionsFilesHandlers },
    );
    await request;
    expect(respond.mock.calls[0]).toMatchObject([
      true,
      {
        files: expect.arrayContaining([
          expect.objectContaining({
            path: oldNotes,
            workspacePath: "notes.md",
            kind: "modified",
            missing: false,
          }),
          expect.objectContaining({ path: privateFile, missing: true }),
        ]),
        browser: {
          entries: expect.arrayContaining([
            expect.objectContaining({ path: "notes.md", sessionKind: "modified" }),
          ]),
        },
      },
    ]);
    expect(ordinary[1].file.kind).toBe("modified");
    expect((await read("notes.md"))[1].file.kind).toBe("modified");
    if (layout === "overlapping") {
      expect((await read("sandboxes/notes.md"))[1].file.content).toBe("nested shared file");
    }
    expect((await read(privateFile))[0]).toBe(false);
    await upsertSessionEntryCore(target, moved);
    for (const file of ["notes.md", path.join(root, "notes.md"), path.join(shared, "notes.md")]) {
      const result = await read(file);
      expect(result[2]).toBeUndefined();
      expect(result[0]).toBe(true);
      expect(result[1].file.content).toBe("restored shared file");
      expect(result[1].file.hash).toBeUndefined();
    }
    for (const file of [
      privateFile,
      "../workspace-private/secret.txt",
      path.join(checkout, "notes.md"),
    ]) {
      expect((await read(file))[0]).toBe(false);
    }
    await upsertSessionEntryCore(target, {
      ...moved,
      priorWorkspace: { ...moved.priorWorkspace, fileRoot: shared },
    });
    const movedAfterUpgrade = await read(path.join(root, "notes.md"));
    expect(movedAfterUpgrade[0]).toBe(true);
    expect(movedAfterUpgrade[1].file.content).toBe("restored shared file");
    await upsertSessionEntryCore(target, {
      ...moved,
      priorWorkspace: { ...moved.priorWorkspace, fileRoot: state.workspaceDir },
    });
    const denied = await read("notes.md");
    expect(denied[0]).toBe(false);
    expect(denied[2]?.message).toContain("original file source is no longer admitted");
  });
});

it("adopts one empty owner and keeps original message files separate from same-name current files", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = { agents: { entries: { main: { workspace: state.workspaceDir } } } };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:adopt",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const entry = {
      sessionId: "adopt",
      updatedAt: 1,
      sessionRoot: state.workspaceDir,
      skillsSnapshot: {
        prompt: "",
        skills: [],
        librarySelections: [
          {
            skillId: "11111111-1111-4111-8111-111111111111",
            revision: "a".repeat(64),
            name: "notes",
            ownerProfileId: "adopt-owner",
          },
        ],
      },
    };
    const sibling = { ...target, sessionKey: "agent:main:sibling" };
    await upsertSessionEntryCore(target, entry);
    await upsertSessionEntryCore(sibling, { ...entry, sessionId: "sibling" });
    const siblingBefore = loadSessionEntryReadOnly(sibling);
    const manager = await SessionManager.openAsync(
      { ...target, sessionId: entry.sessionId },
      state.workspaceDir,
    );
    const oldMessage = await manager.appendMessageAsync(makeUserMessage("Open notes.md", 1));
    const boundaryMessage = await manager.appendMessageAsync(makeUserMessage("Prepare my PR", 2));
    assert(oldMessage && boundaryMessage, "Original transcript messages must be persisted");
    await fs.writeFile(path.join(state.workspaceDir, "notes.md"), "same original bytes\n");
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
    const request = async (
      operation: "get" | "set" | "assets",
      params: Record<string, unknown> = {},
    ) => {
      const method = `sessions.files.${operation}`;
      const { request: pending, respond } = startExactAuthorizationRequest(
        method,
        { sessionKey: target.sessionKey, path: "notes.md", ...params },
        { client: null, context, extraHandlers: sessionsFilesHandlers },
      );
      await pending;
      expect(respond).toHaveBeenCalledOnce();
      return respond.mock.calls[0]!;
    };
    const before = await request("get");
    expect(before[0]).toBe(true);
    const oldHash = before[1].file.hash;
    const sandbox = createSandboxTestContext({
      overrides: {
        sessionKey: target.sessionKey,
        workspaceDir: state.workspaceDir,
        workspaceSource: undefined,
      },
    });
    const handlerEntry = loadSessionEntryReadOnly(target);
    assert(handlerEntry, "The adoption fixture must read the conversation");
    const input = {
      context,
      target,
      entry: handlerEntry,
      sandbox,
      assertCurrent() {},
      async verifyBeforeBinding() {},
    };
    const beforeUnsupported = loadSessionEntryReadOnly(target);
    await expect(
      adoptUnboundPullRequestWorkspace({
        ...input,
        sandbox: { ...sandbox, backendId: "ssh" },
      }),
    ).rejects.toThrow("require a local Docker or Podman sandbox");
    expect(loadSessionEntryReadOnly(target)).toEqual(beforeUnsupported);
    expect(await managedWorktrees.findLiveByOwner("session", target.sessionKey)).toBeUndefined();
    const exec = createExecTool({
      ...fullGatewayExec,
      config: cfg,
      agentId: "main",
      sessionKey: target.sessionKey,
      scopeKey: target.sessionKey,
      allowBackground: true,
      notifyOnExit: false,
    });
    const background = runningSession(
      (
        await exec.execute("background", {
          command: nodeCommand(
            `require("node:fs").watch(${JSON.stringify(state.workspaceDir)}, () => {})`,
          ),
          background: true,
        })
      ).details,
    );
    const process = createProcessTool({ scopeKey: target.sessionKey });
    try {
      await expect(adoptUnboundPullRequestWorkspace(input)).rejects.toThrow(
        `background exec ${background.sessionId} is still running`,
      );
      expect(getSession(background.sessionId)?.exited).toBe(false);
      expect(loadSessionEntryReadOnly(target)?.worktree).toBeUndefined();
    } finally {
      await process.execute("stop-fixture", { action: "kill", sessionId: background.sessionId });
      await waitForExecScope(target.sessionKey);
    }
    const stopped = listExecSessionsForCancellation().find(
      (candidate) => candidate.id === background.sessionId,
    );
    expect(stopped).toMatchObject({ exited: true, backgrounded: true });
    expect(stopped?.terminalPollObserved).not.toBe(true);
    const queued = reserveSessionControllerSource(target.sessionKey, {
      policy: { mode: "followup" },
      target: captureSessionTarget({
        ...target,
        storeScope: target.storePath,
        incarnation: entry.sessionId,
      }),
    });
    onTestFinished(async () => {
      retireSessionControllerInput(queued);
      await queued.settlement.promise;
    });
    let committing: admission.SqliteWorkerOperationAdmission | undefined;
    const createAdmission = admission.createSqliteWorkerOperationAdmission;
    const captureAdmission = vi
      .spyOn(admission, "createSqliteWorkerOperationAdmission")
      .mockImplementation((callback, attachment) => {
        const owned = createAdmission((admissionRequest, grant) => {
          if (admissionRequest.stage === "commit") {
            committing = owned;
          }
          callback(admissionRequest, grant);
        }, attachment);
        return owned;
      });
    const restoreSettlement: Array<() => void> = [];
    const lostCommit = vi.fn(() => {
      expect(committing?.committed?.facts).toMatchObject({
        kind: "session-entry-patch-committed",
      });
      if (!committing) {
        throw new Error("Workspace binding did not reach native commit admission");
      }
      const settlement = vi
        .spyOn(committing, "settlement", "get")
        .mockReturnValue({ kind: "unknown" });
      restoreSettlement.push(() => settlement.mockRestore());
      throw new Error("Lost source-commit acknowledgement");
    });
    getSessionEntryPatchDelivery().afterCommit = lostCommit;
    try {
      await expect(adoptUnboundPullRequestWorkspace(input)).rejects.toMatchObject({
        code: "outcome-unknown",
      });
      expect(lostCommit).toHaveBeenCalledOnce();
      expect(loadSessionEntryReadOnly(target)?.worktree?.id).toBeDefined();
    } finally {
      getSessionEntryPatchDelivery().afterCommit = undefined;
      restoreSettlement.forEach((restore) => restore());
      captureAdmission.mockRestore();
    }
    const adopted = await adoptUnboundPullRequestWorkspace({
      context,
      target,
      entry: loadSessionEntryReadOnly(target)!,
      sandbox,
      assertCurrent() {},
      async verifyBeforeBinding() {},
    });
    expect(queued.phase).toBe("preparing");
    const worktree = await managedWorktrees.findLiveByOwner("session", target.sessionKey);
    expect(worktree).toBeDefined();
    try {
      expect(adopted.sessionId).toBe(entry.sessionId);
      expect(projectPublicSessionEntry(adopted)).not.toHaveProperty("priorWorkspace");
      expect(adopted.priorWorkspace).toMatchObject({
        sessionId: "adopt",
        fileRoot: state.workspaceDir,
      });
      expect(await fs.readdir(worktree!.path)).toEqual([".git"]);
      expect(loadSessionEntryReadOnly(sibling)).toEqual(siblingBefore);
      await fs.writeFile(path.join(worktree!.path, "notes.md"), "same original bytes\n");
      const nextMessage = await manager.appendMessageAsync(
        makeUserMessage("Open the new notes.md", 2),
      );
      assert(nextMessage, "Current-source message must be persisted");
      for (const expectedSource of [
        undefined,
        { workspaceId: "another-workspace", root: worktree!.path, fileRoot: worktree!.path },
      ]) {
        const rejected = await request("set", {
          content: "stale draft",
          expectedHash: oldHash,
          ...(expectedSource ? { expectedSource } : {}),
        });
        expect(rejected[0]).toBe(false);
        expect(rejected[2]).toMatchObject({ details: { type: "session_file_source_changed" } });
      }
      expect(await fs.readFile(path.join(worktree!.path, "notes.md"), "utf8")).toBe(
        "same original bytes\n",
      );
      const current = await request("get", { messageEntryId: nextMessage });
      expect(current[0]).toBe(true);
      expect(current[1]).toMatchObject({
        source: { workspaceId: worktree!.id },
        file: { hash: oldHash },
      });
      const saved = await request("set", {
        content: "current source edit\n",
        expectedHash: oldHash,
        expectedSource: current[1].source,
      });
      expect(saved[0]).toBe(true);
      const historical = await request("get", { messageEntryId: oldMessage });
      expect(historical[0]).toBe(true);
      expect(historical[1].file.content).toBe("same original bytes\n");
      expect(historical[1].file.hash).toBeUndefined();
      expect(historical[1].source).toBeUndefined();
      const assistant = makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "text", text: "Imported the PR" }],
      });
      const assistantId = await manager.appendMessageAsync(assistant);
      assert(assistantId, "Assistant rewrite target must be persisted");
      const scope = { ...target, sessionId: entry.sessionId };
      const beforeRewrite = await readSessionTranscriptAnchorsAsync(scope, {
        entryIds: [assistantId],
        includeWatermark: true,
      });
      await rewritePreparedTranscriptMessageAtAnchor(beforeRewrite.anchors[0]!, () => ({
        ...assistant,
        content: [{ type: "text" as const, text: "Imported the PR with an attachment" }],
      }));
      const rewritten = await readSessionTranscriptAnchorsAsync(scope, {
        entryIds: [oldMessage],
        includeWatermark: true,
      });
      expect(rewritten.watermark?.generation).not.toBe(beforeRewrite.watermark?.generation);
      const afterMedia = await request("get", { messageEntryId: oldMessage });
      expect(afterMedia[1].file).toMatchObject({ content: "same original bytes\n" });
      expect(afterMedia[1].file.hash).toBeUndefined();
      expect((await request("get", { messageEntryId: nextMessage }))[1].file.content).toBe(
        "current source edit\n",
      );
      const refreshed = await SessionManager.openAsync(scope, state.workspaceDir);
      expect(
        await refreshed.removeTrailingEntriesAsync((message) => message.id === boundaryMessage, {
          preserveTrailing: (message) => message.id === nextMessage || message.id === assistantId,
        }),
      ).toBe(1);
      expect(refreshed.getEntry(nextMessage)?.parentId).toBe(oldMessage);
      expect(refreshed.getEntry(assistantId)?.parentId).toBe(nextMessage);
      const afterSuffix = await request("get", { messageEntryId: oldMessage });
      expect(afterSuffix[1].file).toMatchObject({ content: "same original bytes\n" });
      expect(afterSuffix[1].file.hash).toBeUndefined();
      expect((await request("get", { messageEntryId: nextMessage }))[0]).toBe(false);
      await refreshed.branchAsync(assistantId);
      const resumedMessage = await refreshed.appendMessageAsync(
        makeUserMessage("Continue the retained PR branch", 3),
      );
      assert(resumedMessage, "Resumed branch message must be persisted");
      await waitForSessionTranscriptProjection(scope);
      const resumedAnchors = await readSessionTranscriptAnchorsAsync(scope, {
        entryIds: [oldMessage, nextMessage, assistantId, resumedMessage],
      });
      expect(resumedAnchors.anchors.map((anchor) => anchor.entryId)).toEqual([
        oldMessage,
        nextMessage,
        assistantId,
        resumedMessage,
      ]);
      const originalAfterBranch = await request("get", { messageEntryId: oldMessage });
      expect(originalAfterBranch).toMatchObject([
        true,
        { file: { content: "same original bytes\n" } },
      ]);
      expect(originalAfterBranch[1].file.hash).toBeUndefined();
      expect(originalAfterBranch[1].source).toBeUndefined();
      const currentAfterBranch = await request("get", { messageEntryId: nextMessage });
      expect(currentAfterBranch).toMatchObject([
        true,
        { file: { content: "current source edit\n" } },
      ]);
      expect((await request("get", { messageEntryId: boundaryMessage }))[0]).toBe(false);
      expect((await request("get", { messageEntryId: "forged-message" }))[0]).toBe(false);
      await fs.writeFile(
        path.join(state.workspaceDir, "index.html"),
        '<link rel="stylesheet" href="style.css">',
      );
      await fs.writeFile(path.join(state.workspaceDir, "style.css"), "body { color: blue; }");
      await fs.writeFile(path.join(worktree!.path, "style.css"), "body { color: red; }");
      const assets = await request("assets", {
        path: "index.html",
        refs: ["style.css"],
        messageEntryId: oldMessage,
      });
      expect(assets[0]).toBe(true);
      expect(Buffer.from(assets[1].assets[0].content, "base64").toString()).toBe(
        "body { color: blue; }",
      );
      const repeated = await adoptUnboundPullRequestWorkspace({
        context,
        target,
        entry: loadSessionEntryReadOnly(target)!,
        sandbox,
        assertCurrent() {},
        async verifyBeforeBinding() {},
      });
      expect(repeated.worktree?.id).toBe(worktree!.id);
      expect(await fs.readFile(path.join(worktree!.path, "notes.md"), "utf8")).toBe(
        "current source edit\n",
      );
      expect(await fs.readFile(path.join(state.workspaceDir, "notes.md"), "utf8")).toBe(
        "same original bytes\n",
      );
      expect(loadSessionEntryReadOnly(sibling)).toEqual(siblingBefore);
    } finally {
      if (worktree) {
        await managedWorktrees.remove({
          id: worktree.id,
          reason: "test-cleanup",
          allowSnapshotLoss: true,
        });
      }
    }
  });
});

it("keeps earlier message files original after a maintenance rewrite re-appends them", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = { agents: { entries: { main: { workspace: state.workspaceDir } } } };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:adopt-rewrite",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const scope = { ...target, sessionId: "adopt-rewrite" };
    await upsertSessionEntryCore(target, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      sessionRoot: state.workspaceDir,
    });
    const manager = await SessionManager.openAsync(scope, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage("Write notes.md", 1));
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "call-notes", name: "write", arguments: { path: "notes.md" } },
        ],
      }),
    );
    await manager.appendMessageAsync(
      makeTextToolResult("call-notes", "write", "x".repeat(40_000), false, 2),
    );
    const earlier = await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "text", text: "Saved notes.md" }],
      }),
    );
    assert(earlier, "The earlier message must be persisted");
    await fs.writeFile(path.join(state.workspaceDir, "notes.md"), "original notes\n");
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
    const sandbox = createSandboxTestContext({
      overrides: {
        sessionKey: target.sessionKey,
        workspaceDir: state.workspaceDir,
        workspaceSource: undefined,
      },
    });
    await adoptUnboundPullRequestWorkspace({
      context,
      target,
      entry: loadSessionEntryReadOnly(target)!,
      sandbox,
      assertCurrent() {},
      async verifyBeforeBinding() {},
    });
    const worktree = await managedWorktrees.findLiveByOwner("session", target.sessionKey);
    assert(worktree, "Adoption must bind a managed workspace");
    try {
      await fs.writeFile(path.join(worktree.path, "notes.md"), "PR notes\n");
      await manager.appendMessageAsync(makeUserMessage("Open the PR notes.md", 3));
      const truncated = await truncateOversizedToolResultsInSessionManager({
        sessionManager: await SessionManager.openAsync(scope, state.workspaceDir),
        contextWindowTokens: 1_000,
      });
      expect(truncated).toMatchObject({ truncated: true, truncatedCount: 1 });
      await waitForSessionTranscriptProjection(scope);
      const branch = (await SessionManager.openAsync(scope, state.workspaceDir)).getBranch();
      const copyOf = (text: string) => {
        const entry = branch.find(
          (item) => item.type === "message" && JSON.stringify(item.message).includes(text),
        );
        assert(entry && entry.id !== earlier, `The rewrite must re-append "${text}"`);
        return entry.id;
      };
      expect(
        await requestSessionFile(context, target.sessionKey, { messageEntryId: earlier }),
      ).toMatchObject([false, undefined, { message: expect.stringContaining("reload") }]);
      const original = await requestSessionFile(context, target.sessionKey, {
        messageEntryId: copyOf("Saved notes.md"),
      });
      expect(original).toMatchObject([true, { file: { content: "original notes\n" } }]);
      expect(original[1].file.hash).toBeUndefined();
      expect(original[1].source).toBeUndefined();
      const current = await requestSessionFile(context, target.sessionKey, {
        messageEntryId: copyOf("Open the PR notes.md"),
      });
      expect(current).toMatchObject([
        true,
        { file: { content: "PR notes\n" }, source: { workspaceId: worktree.id } },
      ]);
      expect(current[1].file.hash).toBeDefined();
    } finally {
      await managedWorktrees.remove({
        id: worktree.id,
        reason: "test-cleanup",
        allowSnapshotLoss: true,
      });
    }
  });
});

const pullRequest = {
  url: "https://github.com/example/repo/pull/1",
  host: "github.com",
  number: 1,
  base: { repository: "example/repo", repositoryId: 1, branch: "main", commit: "b".repeat(40) },
  head: { repository: "guest/repo", repositoryId: 2, branch: "topic", commit: "a".repeat(40) },
};

function stubPullRequestPreparation(sessionKey: string) {
  const author = { accountId: 9, login: "guest" };
  const identity: PreparedGitHubPublicationIdentity = {
    source: "system-detected",
    host: pullRequest.host,
    account: { ...author, avatarUrl: null },
    env: {},
  };
  vi.spyOn(inspect, "inspectOwnGitHubPullRequest").mockImplementation(
    async ({ assertCurrent }) => ({
      result: { ...pullRequest, author, state: "open" },
      details: {},
      identity,
      assertCurrent,
      ownPublication: false,
      requirePublicRepositories: false,
    }),
  );
  vi.spyOn(availability, "prepareCurrentGitHubPublicationIdentity").mockResolvedValue(identity);
  vi.spyOn(availability, "matchesCurrentGitHubPublicationIdentity").mockReturnValue(true);
  vi.spyOn(preflight, "assertExistingPullRequestWriteAccess").mockResolvedValue(undefined);
  vi.spyOn(sandboxContext, "resolveSandboxContext").mockImplementation(
    async (params) =>
      ({
        ...createSandboxTestContext({
          overrides: {
            sessionKey,
            workspaceDir: params.workspaceDir,
            workspaceSource: "managed-worktree",
          },
        }),
        [Symbol.dispose]() {},
      }) as never,
  );
  const integrate = vi
    .spyOn(integration, "prepareWorkspacePullRequest")
    .mockImplementation(async (workspace, _params, input) => {
      await integration.writeBinding(workspace, {
        ...structuredClone(pullRequest),
        ...(input.origin ? { origin: input.origin } : {}),
        preparedHeadCommit: pullRequest.head.commit,
      });
      return {
        status: "prepared",
        url: pullRequest.url,
        headCommit: pullRequest.head.commit,
        headChanged: false,
        changedPaths: ["pr.txt"],
        conflictPaths: [],
        review: { mode: "local", base: "b".repeat(40) },
      };
    });
  return { integrate };
}

function createPreparationContext(cfg: OpenClawConfig) {
  return Object.assign(createDirectChatContext({ getRuntimeConfig: () => cfg }), {
    workerSessionPlacementService: {
      withWorkspaceExclusion: async () => {
        throw new Error("An unbound conversation reserves a new local workspace");
      },
      withLocalWorkspaceReservation: async (
        _session: unknown,
        run: (assertOwned: () => void) => Promise<unknown>,
      ) => await run(() => {}),
    },
  });
}

async function preparePullRequest(params: {
  context: ReturnType<typeof createPreparationContext>;
  sessionKey: string;
  sessionId: string;
  workspaceDir: string;
  client: GatewayClient | null;
}) {
  const sandbox = createSandboxTestContext({
    overrides: {
      sessionKey: params.sessionKey,
      workspaceDir: params.workspaceDir,
      workspaceSource: undefined,
      backend: { id: "docker" } as never,
    },
  });
  const respond = vi.fn();
  await withGatewayToolCallerIdentity(
    {
      agentId: "main",
      sessionKey: params.sessionKey,
      workspaceBaseRefreshSandbox: sandbox,
      workspacePrAdoptionSessionId: params.sessionId,
    },
    () =>
      performSessionGitHubPreparation({
        req: { type: "req", id: "prepare", method: "sessions.github.action" },
        params: {
          sessionKey: params.sessionKey,
          action: "prepare_pr",
          pullRequestUrl: pullRequest.url,
        },
        context: params.context,
        client: params.client,
        isWebchatConnect: () => false,
        respond,
      } as never),
  );
  return respond;
}

async function removeOwnedWorktree(sessionKey: string) {
  const worktree = await managedWorktrees.findLiveByOwner("session", sessionKey);
  if (worktree) {
    await managedWorktrees.remove({
      id: worktree.id,
      reason: "test-cleanup",
      allowSnapshotLoss: true,
    });
  }
}

it("prepares an own PR in an ordinary sandboxed chat through the registered handler", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = { agents: { entries: { main: { workspace: state.workspaceDir } } } };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:adopt-handler",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const skillsSnapshot = {
      prompt: "",
      skills: [],
      librarySelections: [
        {
          skillId: "22222222-2222-4222-8222-222222222222",
          revision: "b".repeat(64),
          name: "handler-notes",
          ownerProfileId: "handler-owner",
        },
      ],
    };
    await upsertSessionEntryCore(target, {
      sessionId: "adopt-handler",
      updatedAt: 1,
      sessionRoot: state.workspaceDir,
      skillsSnapshot,
    });
    const manager = await SessionManager.openAsync(
      { ...target, sessionId: "adopt-handler" },
      state.workspaceDir,
    );
    const earlier = await manager.appendMessageAsync(makeUserMessage("Open notes.md", 1));
    assert(earlier, "The earlier message must be persisted");
    await fs.writeFile(path.join(state.workspaceDir, "notes.md"), "original notes\n");
    vi.spyOn(requester, "admitGitHubPublicationRequester").mockResolvedValue({
      requester: {
        snapshot: {
          actor: { kind: "system" },
          scopes: [SESSION_READ_SCOPE, SESSION_WRITE_SCOPE],
        },
        assertCurrent() {},
      },
      release() {},
    } as never);
    stubPullRequestPreparation(target.sessionKey);
    const context = createPreparationContext(cfg);
    const prepareWorktree = vi.spyOn(allocation, "prepareSessionWorktree");
    try {
      const respond = await preparePullRequest({
        context,
        sessionKey: target.sessionKey,
        sessionId: "adopt-handler",
        workspaceDir: state.workspaceDir,
        client: null,
      });
      const worktreePreparation = prepareWorktree.mock.calls[0]?.[0];
      assert(worktreePreparation, "PR preparation must allocate a managed workspace");
      expect(worktreePreparation.target.entry?.skillsSnapshot).toEqual(skillsSnapshot);
      const worktree = await managedWorktrees.findLiveByOwner("session", target.sessionKey);
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ status: "prepared", headCommit: "a".repeat(40) }),
      );
      const bound = loadSessionEntryReadOnly(target);
      expect(bound?.worktree?.id).toBe(worktree?.id);
      expect(bound?.worktree?.githubPullRequest).toMatchObject({
        number: 1,
        preparedHeadCommit: "a".repeat(40),
      });
      expect(bound?.priorWorkspace?.fileRoot).toBe(state.workspaceDir);
      const read = await requestSessionFile(context, target.sessionKey, {
        messageEntryId: earlier,
      });
      expect(read[0]).toBe(true);
      expect(read[1].file.content).toBe("original notes\n");
      expect(read[1].file.hash).toBeUndefined();
      expect(read[1].source).toBeUndefined();
    } finally {
      await removeOwnedWorktree(target.sessionKey);
    }
  });
});

it("admits registered PR-base source for its authorized guest and finishes after a role change", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const scopes = [SESSION_READ_SCOPE, SESSION_WRITE_SCOPE];
      const cfg: OpenClawConfig = {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        gateway: {
          roles: {
            default: "guest",
            definitions: {
              guest: { sessions: { others: "view" }, agents: ["main"], scopes },
              admin: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
              revoked: { sessions: { others: "none" }, agents: [], scopes: [] },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const guest = (await ensureCanonicalUserProfileForEmail("adoption-guest@example.test")).id;
      const other = (await ensureCanonicalUserProfileForEmail("adoption-other@example.test")).id;
      const admin = (await ensureCanonicalUserProfileForEmail("adoption-admin@example.test")).id;
      await setCanonicalUserProfileRole(admin, "admin");
      invalidateOperatorRolePolicy(admin);
      const setGuestRole = async (role: "guest" | "revoked") => {
        await setCanonicalUserProfileRole(guest, role);
        invalidateOperatorRolePolicy(guest);
      };
      const connect = (profileId: string, clientScopes: string[] = scopes) => {
        const client = createOperatorWsClient({ connId: profileId, scopes: clientScopes });
        client.authenticatedUserProfile = {
          profileId,
          displayName: null,
          avatarRevision: "fixture",
          hasAvatar: false,
          updatedAt: 1,
        };
        prepareGatewayConnectOperatorAccess(client);
        return client;
      };
      const guestClient = connect(guest);
      const otherClient = connect(other);
      const adminClient = connect(admin, ["operator.admin"]);
      const repoRoot = path.join(state.root, "project");
      await fs.mkdir(repoRoot);
      await requireGit(repoRoot, ["init", "-b", "main"]);
      await fs.writeFile(path.join(repoRoot, "source.txt"), "registered project contents\n");
      await requireGit(repoRoot, ["add", "source.txt"]);
      await requireGit(repoRoot, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        "Project base",
      ]);
      const origin = "https://github.com/example/repo.git";
      await requireGit(repoRoot, ["remote", "add", "origin", origin]);
      const gitConfig = path.join(state.root, "transport.gitconfig");
      await requireGit(repoRoot, [
        "config",
        "--file",
        gitConfig,
        `url.${pathToFileURL(repoRoot).href}.insteadOf`,
        origin,
      ]);
      await withEnvAsync({ GIT_CONFIG_GLOBAL: gitConfig, GIT_ALLOW_PROTOCOL: "file" }, async () => {
        const project = await registerProjectRegistry({ path: repoRoot });
        const visibility = vi
          .spyOn(gitHubPublicApi, "fetchGitHubJson")
          .mockResolvedValue({ visibility: "private" });
        const context = createPreparationContext(cfg);
        const privateTarget = {
          agentId: "main",
          sessionKey: "agent:main:adopt-private-source",
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        };
        await upsertSessionEntryCore(privateTarget, {
          sessionId: "adopt-private-source",
          updatedAt: 1,
          sessionRoot: state.workspaceDir,
          createdActor: { type: "human", source: "profile", id: guest },
        });
        const privateManager = await SessionManager.openAsync(
          { ...privateTarget, sessionId: "adopt-private-source" },
          state.workspaceDir,
        );
        await privateManager.appendMessageAsync(makeUserMessage("Prepare my fork PR", 1));
        stubPullRequestPreparation(privateTarget.sessionKey);
        try {
          await preparePullRequest({
            context,
            sessionKey: privateTarget.sessionKey,
            sessionId: "adopt-private-source",
            workspaceDir: state.workspaceDir,
            client: guestClient,
          });
          const denied = loadSessionEntryReadOnly(privateTarget);
          const empty = await managedWorktrees.findLiveByOwner("session", privateTarget.sessionKey);
          assert(empty, "Inaccessible local projects retain the ordinary empty-source import path");
          expect(denied?.projectId).toBeUndefined();
          expect(empty.repoRoot).not.toBe(project.repoRoot);
          expect(
            await requireGit(empty.path, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ]),
          ).not.toBe(path.join(project.repoRoot, ".git"));
          await expect(fs.readFile(path.join(empty.path, "source.txt"))).rejects.toMatchObject({
            code: "ENOENT",
          });
          await expect(
            fs.readFile(path.join(empty.repoRoot, ".git/objects/info/alternates")),
          ).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          await removeOwnedWorktree(privateTarget.sessionKey);
        }
        visibility.mockResolvedValue({ visibility: "public" });
        const target = {
          agentId: "main",
          sessionKey: "agent:main:adopt-authority",
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        };
        const sessionId = "adopt-authority";
        await upsertSessionEntryCore(target, {
          sessionId,
          updatedAt: 1,
          sessionRoot: state.workspaceDir,
          createdActor: { type: "human", source: "profile", id: guest },
        });
        const manager = await SessionManager.openAsync(
          { ...target, sessionId },
          state.workspaceDir,
        );
        const earlier = await manager.appendMessageAsync(makeUserMessage("Open notes.md", 1));
        assert(earlier, "The earlier message must be persisted");
        await fs.writeFile(path.join(state.workspaceDir, "notes.md"), "original notes\n");
        const { integrate } = stubPullRequestPreparation(target.sessionKey);
        integrate.mockClear();
        const prepare = (client: GatewayClient) =>
          preparePullRequest({
            context,
            sessionKey: target.sessionKey,
            sessionId,
            workspaceDir: state.workspaceDir,
            client,
          });
        const unbound = () => {
          const entry = loadSessionEntryReadOnly(target);
          expect(entry?.worktree).toBeUndefined();
          expect(entry?.priorWorkspace).toBeUndefined();
        };
        const allocate = vi.spyOn(allocation, "prepareSessionWorktree");
        try {
          await expect(prepare(otherClient)).rejects.toThrow("not authorized to publish");
          expect(allocate).not.toHaveBeenCalled();
          unbound();

          visibility.mockImplementationOnce(async () => {
            await setGuestRole("revoked");
            return { visibility: "public" };
          });
          expect(await prepare(guestClient)).toHaveBeenCalledWith(
            true,
            expect.objectContaining({ status: "prepared" }),
          );
          await setGuestRole("guest");
          expect(integrate).toHaveBeenCalledOnce();
          const readEarlier = (client: GatewayClient) =>
            requestSessionFile(context, target.sessionKey, { messageEntryId: earlier }, client);
          expect(await readEarlier(guestClient)).toMatchObject([
            true,
            { file: { content: "original notes\n" } },
          ]);
          const worktree = await managedWorktrees.findLiveByOwner("session", target.sessionKey);
          assert(worktree, "Preparation must bind the PR workspace");
          expect(loadSessionEntryReadOnly(target)?.projectId).toBe(project.id);
          expect(worktree.repoRoot).toBe(project.repoRoot);
          expect(
            await requireGit(worktree.path, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ]),
          ).toBe(path.join(project.repoRoot, ".git"));
          expect(await fs.readFile(path.join(worktree.path, "source.txt"), "utf8")).toBe(
            "registered project contents\n",
          );
          expect(loadSessionEntryReadOnly(target)?.priorWorkspace?.fileRoot).toBe(
            state.workspaceDir,
          );
          await fs.writeFile(path.join(worktree.path, "notes.md"), "PR notes\n");
          const refused = [false, undefined];
          for (const client of [otherClient, adminClient]) {
            expect(await requestSessionFile(context, target.sessionKey, {}, client)).toMatchObject([
              true,
              { file: { content: "PR notes\n" } },
            ]);
            expect((await readEarlier(client)).slice(0, 2)).toEqual(refused);
          }
          await setGuestRole("revoked");
          expect((await readEarlier(guestClient)).slice(0, 2)).toEqual(refused);
        } finally {
          await removeOwnedWorktree(target.sessionKey);
        }
      });
    },
  );
});

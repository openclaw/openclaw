import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { forkSessionEntryFromParent } from "../../auto-reply/reply/session-fork.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { getSessionColdStorageStatus } from "../../config/sessions/session-cold-storage-status.js";
import { runSessionColdStorageMaintenance } from "../../config/sessions/session-cold-storage.js";
import { setTranscriptActivity } from "../../config/sessions/session-cold-storage.test-support.js";
import * as transcriptAnchors from "../../config/sessions/session-transcript-anchor-read.js";
import {
  attachManagedOutgoingMediaToMessage,
  createManagedOutgoingMediaBlocks,
} from "../../gateway/managed-image-attachments.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { prepareParticipationTestRun } from "../participation-ceiling.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { prepareHarnessContextMedia } from "./context-media-runtime.js";
import { bindHarnessMedia } from "./host-media.js";

const extractionSignals = vi.hoisted(() => [] as Array<AbortSignal | undefined>);
// mock-isolation: Records the cancellation handed to the real document extractor.
vi.mock("../../media/input-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../media/input-files.js")>();
  return {
    ...actual,
    extractFileContentFromBuffer: (
      params: Parameters<typeof actual.extractFileContentFromBuffer>[0],
    ) => {
      extractionSignals.push(params.signal);
      return actual.extractFileContentFromBuffer(params);
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("prepareHarnessContextMedia", () => {
  it("restores saved assistant images for their owning reply and verified forks", () =>
    withOpenClawTestState({ label: "assistant-context-media" }, async (state) => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:images",
        sessionId: "saved-image-session",
        storePath: state.statePath("sessions.sqlite"),
      };
      const config = {
        session: { store: target.storePath, maintenance: { coldStorage: { afterDays: 1 } } },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
      const pngs = [
        createSolidPngBuffer(2, 2, { r: 34, g: 51, b: 68 }),
        createSolidPngBuffer(2, 2, { r: 85, g: 102, b: 119 }),
      ];
      const blocks = await createManagedOutgoingMediaBlocks({
        ...target,
        items: pngs.map((png) => ({
          url: `data:image/png;base64,${png.toString("base64")}`,
          trustedLocal: false,
        })),
      });
      expect(blocks).toHaveLength(2);
      const message = {
        ...makeAssistantMessageFixture({
          content: [{ type: "text", text: "Your saved badge." }],
          stopReason: "stop",
          errorMessage: undefined,
        }),
        idempotencyKey: "saved-badge-answer",
        openclawDisplayContent: blocks,
      };
      const manager = await SessionManager.openAsync(target, state.workspaceDir);
      const fork = async (sessionKey: string, parentSessionKey = target.sessionKey) => {
        const result = await forkSessionEntryFromParent({
          ...target,
          parentSessionKey,
          sessionKey,
          fallbackEntry: { sessionId: sessionKey, updatedAt: 1 },
        });
        if (result.status !== "forked") {
          throw new Error(`Fork failed: ${result.status}`);
        }
        return { sessionKey, sessionId: result.fork.sessionId };
      };
      const questionId = await manager.appendMessageAsync({
        role: "user",
        content: "Make a badge.",
        timestamp: 1,
      });
      const earlierFork = await fork("agent:main:subagent:earlier");
      const messageId = await manager.appendMessageAsync(message);
      expect(messageId).toBeTruthy();
      expect(await attachManagedOutgoingMediaToMessage({ messageId: messageId!, blocks })).toBe(
        true,
      );
      const saved = await SessionManager.readSessionContextAsync(target, (items) =>
        [...items].at(-1),
      );
      expect(saved?.role).toBe("assistant");
      if (!saved) {
        throw new Error("Saved assistant answer was not reloaded");
      }
      const source = JSON.stringify(saved);
      let active = true;
      const bind = (
        overrides: { agentId?: string; sessionKey?: string; sessionId?: string } = {},
        image = true,
      ) =>
        bindHarnessMedia({
          attempt: {
            ...target,
            ...overrides,
            workspaceDir: state.workspaceDir,
            model: makeProviderModelFixture({
              id: "context-model",
              provider: "fixture",
              api: "openai-responses",
              baseUrl: "https://model.example/v1",
              input: image ? ["text", "image"] : ["text"],
            }),
          },
          config,
          signal: new AbortController().signal,
          assertActive: () => {
            if (!active) {
              throw new Error("host closed");
            }
          },
        }).capabilities.prepareContextMedia!;
      const request = { message: saved, maxChars: 10_000 };
      const prepare = bind();
      const restored = await prepare(request);
      expect(restored.images).toEqual(
        pngs.map((png) => ({
          type: "image",
          mimeType: "image/png",
          data: png.toString("base64"),
        })),
      );
      expect((await bind(earlierFork)(request)).images).toEqual([]);
      await manager.appendMessageAsync({ role: "user", content: "Describe it.", timestamp: 2 });
      const inherited = await fork("agent:main:subagent:inherited");
      expect((await bind(inherited)(request)).images).toEqual(restored.images);
      const child = await SessionManager.openAsync({ ...target, ...inherited }, state.workspaceDir);
      await child.appendLeafControlAsync({ targetId: messageId!, appendParentId: messageId! });
      const nested = await fork("agent:main:subagent:nested", inherited.sessionKey);
      await child.appendLeafControlAsync({ targetId: questionId!, appendParentId: questionId! });
      expect((await bind(inherited)(request)).images).toEqual([]);
      const middle = { ...target, ...inherited };
      const twoDaysAgo = Date.now() - 2 * 86_400_000;
      replaceSessionEntrySync(middle, {
        ...loadSessionEntry(middle)!,
        updatedAt: twoDaysAgo,
        lastActivityAt: twoDaysAgo,
        lastInteractionAt: twoDaysAgo,
      });
      setTranscriptActivity(
        { agentId: target.agentId, path: target.storePath },
        middle.sessionId,
        twoDaysAgo,
      );
      expect((await runSessionColdStorageMaintenance({ config })).archivedTranscripts).toBe(1);
      expect((await bind(nested)(request)).images).toEqual(restored.images);
      expect(await getSessionColdStorageStatus(config)).toMatchObject([{ coldTranscripts: 1 }]);
      const { db } = openOpenClawAgentDatabase({ agentId: target.agentId, path: target.storePath });
      const coldDir = state.statePath("cold");
      await fs.rename(coldDir, `${coldDir}.offline`);
      try {
        expect((await bind(nested)(request)).images).toEqual(restored.images);
        db.prepare("DELETE FROM transcript_events WHERE session_id = ?").run(middle.sessionId);
        db.prepare("DELETE FROM session_transcript_index_state WHERE session_id = ?").run(
          middle.sessionId,
        );
        expect(await bind(nested)(request)).toMatchObject({
          text: "[2 referenced images not included in this context]",
          images: [],
        });
      } finally {
        await fs.rename(`${coldDir}.offline`, coldDir);
      }
      {
        using reads = vi.spyOn(transcriptAnchors, "readSessionTranscriptAnchorsAsync");
        expect((await bind(nested)(request)).images).toEqual(restored.images);
        expect(
          reads.mock.calls.filter(
            ([, selection]) => selection.inheritedMessage?.sessionId === middle.sessionId,
          ),
        ).toHaveLength(1);
      }
      expect(await getSessionColdStorageStatus(config)).toMatchObject([{ coldTranscripts: 1 }]);
      db.exec(
        "ALTER TABLE session_transcript_cold_archive_chunks RENAME COLUMN first_seq TO offline_first_seq",
      );
      try {
        await expect(bind(nested)(request)).rejects.toThrow(/no such column: "?first_seq"?/i);
      } finally {
        db.exec(
          "ALTER TABLE session_transcript_cold_archive_chunks RENAME COLUMN offline_first_seq TO first_seq",
        );
      }
      for (const overrides of [
        { sessionId: "different-physical-session" },
        { sessionKey: "agent:main:other" },
        { agentId: "other" },
      ]) {
        expect((await bind(overrides)(request)).images).toEqual([]);
      }
      const anotherSource = { ...message, idempotencyKey: "another-answer" };
      expect((await prepare({ ...request, message: anotherSource })).images).toEqual([]);
      const { idempotencyKey: _, ...unkeyed } = message;
      for (const unavailable of [
        unkeyed,
        { ...message, provider: "openclaw", model: "delivery-mirror" },
        {
          ...message,
          openclawDisplayContent: [{ type: "image", url: "https://image.example/foreign.png" }],
        },
      ]) {
        expect((await prepare({ ...request, message: unavailable })).images).toEqual([]);
      }
      expect(await bind({}, false)(request)).toMatchObject({
        images: [],
        text: "[Attachment images omitted: this model does not support image input]",
      });
      await manager.appendLeafControlAsync({ targetId: questionId!, appendParentId: questionId! });
      expect((await bind(nested)(request)).images).toEqual([]);
      expect(JSON.stringify(saved)).toBe(source);
      active = false;
      await expect(prepare(request)).rejects.toThrow("host closed");
    }));

  it("hands the run's cancellation to retained document extraction", async () => {
    const workspaceDir = tempDirs.make("openclaw-context-document-");
    const notePath = path.join(workspaceDir, "notes.txt");
    await fs.writeFile(notePath, "retained document body");
    const run = new AbortController();
    const prepare = bindHarnessMedia({
      attempt: {
        workspaceDir,
        abortSignal: run.signal,
        model: makeProviderModelFixture({
          id: "context-model",
          provider: "fixture",
          api: "openai-responses",
          baseUrl: "https://model.example/v1",
          input: ["text"],
        }),
      },
      signal: new AbortController().signal,
      assertActive: () => {},
    }).capabilities.prepareContextMedia!;
    extractionSignals.length = 0;

    const result = await prepare({
      message: {
        role: "user",
        content: "summarize",
        timestamp: 1,
        __openclaw: { media: [{ path: notePath, contentType: "text/plain" }] },
      } as never,
      maxChars: 10_000,
    });

    expect(result.text).toContain("retained document body");
    expect(extractionSignals).toEqual([run.signal]);
  });

  it("marks an unrestorable historical image neutrally instead of asking for a resend", async () => {
    const workspaceDir = tempDirs.make("openclaw-context-media-");
    const message = {
      role: "user" as const,
      content: "what is this?",
      timestamp: 1,
      __openclaw: {
        media: [{ path: path.join(workspaceDir, "gone.png"), contentType: "image/png" }],
      },
    };

    const result = await prepareHarnessContextMedia({
      message,
      maxChars: 10_000,
      workspaceDir,
      modelInput: ["text", "image"],
      workspaceOnly: false,
      assertCurrent: () => {},
    });

    expect(result.images).toEqual([]);
    expect(result.text?.split("\n\n").at(-1)).toBe(
      "[1 referenced image not included in this context]",
    );
  });

  describe("retained images for a session running in a worktree", () => {
    const png = createSolidPngBuffer(2, 2, { r: 12, g: 34, b: 56 });
    const notIncluded = "[1 referenced image not included in this context]";
    const image = { type: "image", mimeType: "image/png", data: png.toString("base64") };
    const loaded = { images: [image], refused: false };
    const refused = { images: [], refused: true };

    // The agent's canonical workspace is the shared state workspace by default, or a configured one.
    const makeWorld = (state: { root: string; stateDir: string }, configured: boolean) => {
      const canonicalWorkspace = configured
        ? path.join(state.root, "agent-home")
        : path.join(state.stateDir, "workspace");
      const config = { agents: { entries: { main: { workspace: canonicalWorkspace } } } };
      const worktreesParent = path.join(state.stateDir, "worktrees", "repo-fingerprint");
      return {
        stateDir: state.stateDir,
        canonicalWorkspace,
        worktree: path.join(worktreesParent, "session-a"),
        siblingWorktree: path.join(worktreesParent, "session-b"),
        worktreesParent,
        stage: async (dir: string, name: string) => {
          const file = path.join(dir, "media", "inbound", name);
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, png);
          return file;
        },
        // A later turn rebuilds the retained fact exactly as staging recorded it.
        replay: async (params: {
          workspaceDir: string;
          imagePath: string;
          factWorkspaceDir: string;
          policy?: Pick<EmbeddedRunAttemptParams, "permissionMode" | "requireWorkspaceOnly">;
          configWorkspaceOnly?: true;
          admittedRunContext?: EmbeddedRunAttemptParams["admittedRunContext"];
        }) => {
          const prepare = bindHarnessMedia({
            attempt: {
              agentId: "main",
              workspaceDir: params.workspaceDir,
              ...params.policy,
              ...(params.admittedRunContext
                ? { admittedRunContext: params.admittedRunContext }
                : {}),
              model: makeProviderModelFixture({
                id: "context-model",
                provider: "fixture",
                api: "openai-responses",
                baseUrl: "https://model.example/v1",
                input: ["text", "image"],
              }),
            },
            config: params.configWorkspaceOnly
              ? { ...config, tools: { fs: { workspaceOnly: true } } }
              : config,
            signal: new AbortController().signal,
            assertActive: () => {},
          }).capabilities.prepareContextMedia!;
          const fact = {
            path: params.imagePath,
            url: `media://inbound/${path.basename(params.imagePath)}`,
            contentType: "image/png",
            workspaceDir: params.factWorkspaceDir,
            staged: true,
          };
          const message = { role: "user", content: "what is this?", timestamp: 1 };
          const result = await prepare({
            message: { ...message, __openclaw: { media: [fact] } } as never,
            maxChars: 10_000,
          });
          return { images: result.images, refused: result.text?.includes(notIncluded) ?? false };
        },
      };
    };
    const withWorktreeWorld = (
      configured: boolean,
      run: (world: ReturnType<typeof makeWorld>) => Promise<void>,
    ) =>
      withOpenClawTestState({ label: "context-media-worktree" }, (state) =>
        run(makeWorld(state, configured)),
      );

    it.each([false, true])(
      "keeps canonical-workspace history after the session moves into a worktree (configured=%s)",
      (configured) =>
        withWorktreeWorld(configured, async ({ canonicalWorkspace, worktree, stage, replay }) => {
          const imagePath = await stage(canonicalWorkspace, "before-worktree.png");
          const factWorkspaceDir = canonicalWorkspace;
          expect(await replay({ workspaceDir: worktree, imagePath, factWorkspaceDir })).toEqual(
            loaded,
          );
        }),
    );

    it("widens a worktree attempt with Full permission like an unset mode", () =>
      withWorktreeWorld(false, async ({ canonicalWorkspace, worktree, stage, replay }) => {
        const imagePath = await stage(canonicalWorkspace, "before-worktree.png");
        const read = { workspaceDir: worktree, imagePath, factWorkspaceDir: canonicalWorkspace };
        expect(await replay({ ...read, policy: { permissionMode: "full" } })).toEqual(loaded);
      }));

    it.each([
      ["a required workspace", { policy: { requireWorkspaceOnly: true } }],
      ["tools.fs.workspaceOnly", { configWorkspaceOnly: true }],
      ["the workspace permission mode", { policy: { permissionMode: "workspace" } }],
      ["the guarded permission mode", { policy: { permissionMode: "guarded" } }],
      ["the read-only permission mode", { policy: { permissionMode: "read-only" } }],
    ] as const)("keeps a worktree attempt with %s on its own workspace", (_, narrowing) =>
      withWorktreeWorld(false, async ({ canonicalWorkspace, worktree, stage, replay }) => {
        const canonical = await stage(canonicalWorkspace, "before-worktree.png");
        const own = await stage(worktree, "own.png");
        const read = (imagePath: string, factWorkspaceDir: string) =>
          replay({ workspaceDir: worktree, imagePath, factWorkspaceDir, ...narrowing });
        expect(await read(canonical, canonicalWorkspace)).toEqual(refused);
        expect(await read(own, worktree)).toEqual(loaded);
      }),
    );

    it.each(["guarded", "full"] as const)(
      "keeps a worktree attempt under a %s participation ceiling on its session roots",
      (permission) =>
        withWorktreeWorld(false, async ({ canonicalWorkspace, worktree, stage, replay }) => {
          const canonical = await stage(canonicalWorkspace, "before-worktree.png");
          const own = await stage(worktree, "own.png");
          const read = (
            imagePath: string,
            factWorkspaceDir: string,
            admittedRunContext: EmbeddedRunAttemptParams["admittedRunContext"],
          ) => replay({ workspaceDir: worktree, imagePath, factWorkspaceDir, admittedRunContext });
          // Control: the same admitted operator path without a ceiling widens.
          const operator = createTestOperatorAuthority({ profileId: "guest", scopes: [] });
          const open = prepareSystemAgentRunAdmission(
            {},
            "media",
            "main",
            "test",
            undefined,
            operator,
          );
          onTestFinished(open.close);
          const uncapped = await open.admit("plugin-harness", "fixture");
          expect(await read(canonical, canonicalWorkspace, uncapped)).toEqual(loaded);
          const capped = await prepareParticipationTestRun({
            kind: "send",
            profileId: "guest",
            sessionKey: "agent:main:guest",
            permission,
          }).preparedRunAdmission.admit("plugin-harness", "fixture");
          expect(await read(canonical, canonicalWorkspace, capped)).toEqual(refused);
          expect(await read(own, worktree, capped)).toEqual(loaded);
        }),
    );

    it.each(["sibling worktree", "shared worktrees parent", "worktrees root", "../ path"] as const)(
      "refuses a %s even when the retained fact names it",
      (where) =>
        withWorktreeWorld(false, async (world) => {
          const { stateDir, worktree, siblingWorktree, worktreesParent, stage, replay } = world;
          const foreign =
            where === "sibling worktree" || where === "../ path"
              ? await stage(siblingWorktree, "foreign.png")
              : path.join(
                  where === "worktrees root" ? path.join(stateDir, "worktrees") : worktreesParent,
                  "foreign.png",
                );
          await fs.mkdir(path.dirname(foreign), { recursive: true });
          await fs.writeFile(foreign, png);
          // The ../ form is relative to the session's own worktree.
          const imagePath = where === "../ path" ? path.relative(worktree, foreign) : foreign;
          const factWorkspaceDir = where === "sibling worktree" ? siblingWorktree : worktree;
          expect(await replay({ workspaceDir: worktree, imagePath, factWorkspaceDir })).toEqual(
            refused,
          );
        }),
    );
  });
});

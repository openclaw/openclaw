import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  attachManagedOutgoingMediaToMessage,
  createManagedOutgoingMediaBlocks,
} from "../../gateway/managed-image-attachments.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { prepareParticipationTestRun } from "../participation-ceiling.test-support.js";
import type { SandboxContext } from "../sandbox/types.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { createUnsafeMountedSandbox } from "../test-helpers/unsafe-mounted-sandbox.js";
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
  it("restores a cold assistant image only for its owning source and image-capable host", () =>
    withOpenClawTestState({ label: "assistant-context-media" }, async (state) => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:images",
        sessionId: "saved-image-session",
        storePath: state.statePath("sessions.sqlite"),
      };
      const config = { session: { store: target.storePath } };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
      const png = createSolidPngBuffer(2, 2, { r: 34, g: 51, b: 68 });
      const blocks = await createManagedOutgoingMediaBlocks({
        ...target,
        items: [{ url: `data:image/png;base64,${png.toString("base64")}`, trustedLocal: false }],
      });
      expect(blocks).toHaveLength(1);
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
      const messageId = await manager.appendMessageAsync(message);
      expect(messageId).toBeTruthy();
      expect(await attachManagedOutgoingMediaToMessage({ messageId: messageId!, blocks })).toBe(
        true,
      );
      const [saved] = await SessionManager.readSessionContextAsync(target, (items) => [...items]);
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
      expect(restored.images).toEqual([
        { type: "image", mimeType: "image/png", data: png.toString("base64") },
      ]);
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
          sandbox?: SandboxContext;
          policy?: Pick<EmbeddedRunAttemptParams, "permissionMode" | "requireWorkspaceOnly">;
          configWorkspaceOnly?: true;
          admittedRunContext?: EmbeddedRunAttemptParams["admittedRunContext"];
        }) => {
          const prepare = bindHarnessMedia({
            attempt: {
              agentId: "main",
              workspaceDir: params.workspaceDir,
              ...(params.sandbox ? { sandbox: params.sandbox } : {}),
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

    it.each([
      ["workspace", { permissionMode: "workspace" }],
      ["guarded", { permissionMode: "guarded" }],
      ["read-only", { permissionMode: "read-only" }],
      ["required-workspace", { permissionMode: "full", requireWorkspaceOnly: true }],
    ] as const)("keeps a %s attempt in a worktree on its session roots", (_, policy) =>
      withWorktreeWorld(false, async ({ canonicalWorkspace, worktree, stage, replay }) => {
        const imagePath = await stage(canonicalWorkspace, "before-worktree.png");
        const factWorkspaceDir = canonicalWorkspace;
        expect(
          await replay({ workspaceDir: worktree, imagePath, factWorkspaceDir, policy }),
        ).toEqual(refused);
        const own = await stage(worktree, "own.png");
        expect(
          await replay({
            workspaceDir: worktree,
            imagePath: own,
            factWorkspaceDir: worktree,
            policy,
          }),
        ).toEqual(loaded);
      }),
    );

    // An unset mode has no session permission policy: it is the unrestricted default.
    it.each([
      ["an unset permission mode", {}],
      ["Full permission", { permissionMode: "full" }],
    ] as const)(
      "widens a worktree attempt with %s only while config leaves it unrestricted",
      (_, policy) =>
        withWorktreeWorld(false, async ({ canonicalWorkspace, worktree, stage, replay }) => {
          const imagePath = await stage(canonicalWorkspace, "before-worktree.png");
          const factWorkspaceDir = canonicalWorkspace;
          const read = { workspaceDir: worktree, imagePath, factWorkspaceDir, policy };
          expect(await replay(read)).toEqual(loaded);
          expect(await replay({ ...read, configWorkspaceOnly: true })).toEqual(refused);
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

    it("loads the session's own worktree media and the canonical session's media (controls)", () =>
      withWorktreeWorld(false, async ({ canonicalWorkspace, worktree, stage, replay }) => {
        for (const workspaceDir of [worktree, canonicalWorkspace]) {
          const imagePath = await stage(workspaceDir, "own.png");
          const factWorkspaceDir = workspaceDir;
          expect(await replay({ workspaceDir, imagePath, factWorkspaceDir })).toEqual(loaded);
        }
      }));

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

    it("keeps a sandbox session without a bridge on its own sandbox roots", () =>
      withWorktreeWorld(false, async ({ stateDir, canonicalWorkspace, stage, replay }) => {
        const sandboxRoot = path.join(stateDir, "sandboxes", "session-a");
        const sandbox = {
          ...createUnsafeMountedSandbox({ sandboxRoot, agentRoot: canonicalWorkspace }),
          fsBridge: undefined,
        };
        const read = async (imagePath: string, factWorkspaceDir: string) =>
          await replay({ workspaceDir: canonicalWorkspace, imagePath, factWorkspaceDir, sandbox });
        const own = await stage(sandboxRoot, "sandboxed.png");
        expect(await read(own, sandboxRoot)).toEqual(loaded);
        const shared = await stage(canonicalWorkspace, "shared.png");
        expect(await read(shared, canonicalWorkspace)).toEqual(refused);
      }));
  });
});

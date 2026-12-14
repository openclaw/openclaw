import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import * as sandboxWorkspace from "../../agents/sandbox/context.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import * as workspace from "../../agents/workspace.js";
import { initializeGitFixture } from "../../agents/worktrees/git-fixture.test-support.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { insertRegistryWorktree, updateRegistryWorktree } from "../../agents/worktrees/registry.js";
import { makeWorktreeRecord } from "../../agents/worktrees/service.test-support.js";
import * as staging from "../../auto-reply/reply/stage-sandbox-media.js";
import type { MsgContext, TemplateContext } from "../../auto-reply/templating.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../../infra/device-identity-async.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { abortChatRunById } from "../chat-abort.js";
import * as attachments from "../chat-attachments.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import * as workspaceStore from "../worker-environments/local-workspace-store.js";
import { readLocalWorkspaceProjection } from "../worker-environments/local-workspace-store.test-support.js";
import { prepareChatSendAttachments } from "./chat-send-attachments.js";
import {
  attachmentConfig,
  attachmentParams,
  prepareAttachmentFixture,
} from "./chat-send-attachments.test-support.js";
import { prepareAndAdmitChatSend } from "./chat-send-setup.js";
import type { RespondFn } from "./types.js";

vi.mock("../../agents/sandbox/container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sandbox/container-engine.js")>()),
  execContainer: (await import("../../agents/sandbox/container-engine.inventory.test-support.js"))
    .execEmptySandboxContainerInventory,
}));

const it = test.extend<{ state: OpenClawTestState }>({
  state: async ({ task }, use) => {
    await withOpenClawTestState({ label: task.name }, async (state) => {
      await loadOrCreateProcessDeviceIdentityAsync();
      await use(state);
    });
  },
});

async function createUpload(
  state: OpenClawTestState,
  cfg: OpenClawConfig,
  params: ReturnType<typeof attachmentParams>,
  respond = vi.fn<RespondFn>(),
) {
  await state.writeConfig(cfg);
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  const setup = await prepareAndAdmitChatSend({
    client: null,
    context,
    respond,
    params,
    req: { type: "req", id: "upload", method: "chat.send" },
    isWebchatConnect: () => false,
  });
  assert(setup, "chat admission failed");
  const { admission } = setup;
  let prepared: Awaited<ReturnType<typeof prepareChatSendAttachments>> | undefined;
  return {
    ...setup,
    context,
    respond,
    get prepared() {
      return prepared;
    },
    prepare: () =>
      prepareChatSendAttachments({ ...setup, respond, context }).then((result) => {
        prepared = result;
        return result;
      }),
    async cleanup() {
      admission.cleanupAdmittedRun();
      clearAgentRunContext(params.idempotencyKey, admission.lifecycleGeneration);
      if (prepared?.ok) {
        await attachments.discardPreparedInboundMedia(prepared.value.offloadedRefs);
      }
    },
  };
}

async function unexpectedWorkspaceAccess(): Promise<never> {
  throw new Error("unexpected workspace access");
}

it("stages a non-PDF upload above 50 MiB when mediaMaxMb admits it", async ({ state }) => {
  const cfg = attachmentConfig(state, { mediaMaxMb: 51 });
  const size = 50 * 1024 * 1024 + 1;
  const { result, respond } = await prepareAttachmentFixture({
    params: attachmentParams("large-upload", "large.txt", Buffer.alloc(size, "x")),
    session: { cfg },
    abortCleanup: vi.fn(),
  });

  expect(respond.mock.calls).toEqual([]);
  assert(result.ok, "admitted attachment was not staged");
  const ctx: MsgContext = { media: result.value.mediaPathOffloads };
  await staging.stageSandboxMedia({
    ctx,
    sessionCtx: ctx as TemplateContext,
    cfg,
    agentId: "main",
    sessionKey: "agent:main:main",
    workspaceDir: state.workspaceDir,
  });
  const media = ctx.media![0]!;
  expect(media.path).toMatch(/^media\/inbound\/openclaw-staged-/u);
  await expect(fs.stat(path.resolve(media.workspaceDir!, media.path!))).resolves.toMatchObject({
    size,
  });
});

it.for(["off", "all"] as const)(
  "prepares both owners' global attachments with sandbox %s",
  async (mode, { state }) => {
    const cfg = attachmentConfig(state, { mode, global: true });
    const preparation = vi.spyOn(workspace, "ensureSandboxWorkspace");
    const paths: string[] = [];
    for (const agentId of ["main", "work"]) {
      preparation.mockClear();
      const bytes = `${agentId} attachment contents`;
      const fileName = "notes café 雪 🦞.txt";
      const { result, respond } = await prepareAttachmentFixture({
        params: attachmentParams(`media-${agentId}`, fileName, bytes, {
          agentId,
          sessionKey: "global",
        }),
        session: { cfg, sessionKey: "global", agentId },
      });
      expect(respond.mock.calls).toEqual([]);
      assert(result.ok, "attachment preparation failed");
      expect(preparation).not.toHaveBeenCalled();
      const ctx: MsgContext = { media: result.value.mediaPathOffloads };
      await staging.stageSandboxMedia({
        ctx,
        sessionCtx: ctx as TemplateContext,
        cfg,
        agentId,
        sessionKey: "global",
        workspaceDir: state.path(agentId),
      });
      const media = ctx.media![0]!;
      expect(media.fileName).toBe(fileName);
      const file = path.resolve(media.workspaceDir!, media.path!);
      expect(await fs.readFile(file, "utf8")).toBe(bytes);
      expect(preparation).toHaveBeenCalledTimes(mode === "all" ? 1 : 0);
      paths.push(file);
      if (mode === "all") {
        expect(file.startsWith(state.path("sandboxes"))).toBe(true);
      }
    }
    expect(paths[0]).not.toBe(paths[1]);
  },
);

it("stages managed session follow-ups in their projection and rejects unrelated workspaces", async ({
  state,
  signal: testSignal,
}) => {
  const repository = await initializeGitFixture(state.root, "repository", "README.md", "base");
  const checkout = state.path("checkout");
  await requireGit(repository, ["worktree", "add", "--quiet", "-b", "openclaw/guest", checkout]);
  const sessionKey = "agent:main:dashboard:managed-attachment";
  const worktree = makeWorktreeRecord(repository, "00000000-0000-4000-8000-000000000001", {
    name: "guest",
    repoFingerprint: "synthetic-attachment-repository",
    path: checkout,
    branch: "openclaw/guest",
    baseRef: "main",
    ownerId: sessionKey,
  });
  await insertRegistryWorktree(process.env, worktree);
  const cfg = {
    worktreeAcceleration: false,
    agents: {
      entries: { main: { workspace: state.workspaceDir } },
      defaults: {
        skipBootstrap: true,
        sandbox: { mode: "off", backend: "docker", workspaceAccess: "none" },
      },
    },
  } satisfies OpenClawConfig;
  setRuntimeConfigSnapshot(cfg);
  const entry = {
    sessionId: "managed-attachment-session",
    updatedAt: 1,
    sandbox: "required" as const,
    spawnedCwd: checkout,
    worktree: { id: worktree.id, branch: worktree.branch, repoRoot: repository },
  };
  await upsertSessionEntryCore({ agentId: "main", sessionKey }, entry);
  for (const selection of [
    "cwd",
    "workspace",
    "cancelled",
    "unrelated",
    "revoked",
    "removed",
  ] as const) {
    if (selection === "removed") {
      await updateRegistryWorktree(process.env, worktree.id, { removedAt: 2 });
    }
    const selectedEntry = {
      ...entry,
      spawnedCwd:
        selection === "unrelated" || selection === "workspace" ? state.workspaceDir : checkout,
      ...(selection === "workspace"
        ? { spawnedBy: "agent:main:parent", spawnedWorkspaceDir: checkout }
        : {}),
    };
    const projectionBefore = await readLocalWorkspaceProjection(worktree.id);
    const filesBefore =
      selection === "revoked" && projectionBefore
        ? await fs.readdir(path.join(projectionBefore.projection_path, "media", "inbound"))
        : undefined;
    const prepare = sandboxWorkspace.prepareSandboxWorkspaceForSession;
    const revokePreparation =
      selection === "revoked"
        ? vi
            .spyOn(sandboxWorkspace, "prepareSandboxWorkspaceForSession")
            .mockImplementationOnce(async (...args) => {
              const prepared = await prepare(...args);
              await updateRegistryWorktree(process.env, worktree.id, { removedAt: 2 });
              return prepared;
            })
        : undefined;
    const { result, respond } = await prepareAttachmentFixture({
      params: attachmentParams(`managed-${selection}`, "comment.txt", "Comment", { sessionKey }),
      session: {
        cfg,
        sessionKey,
        agentId: "main",
        entry: { ...entry, spawnedCwd: state.workspaceDir },
      },
      admission: { admittedSessionEntry: selectedEntry },
      abortCleanup() {},
      context: { logGateway: createSubsystemLogger("test/managed-media") },
    });
    expect(respond.mock.calls).toEqual([]);
    assert(result.ok, "managed attachment offload failed");
    const ctx: MsgContext = { media: result.value.mediaPathOffloads };
    const stage = (abortSignal?: AbortSignal) =>
      staging.stageSandboxMedia({
        ctx,
        sessionCtx: ctx as TemplateContext,
        cfg,
        agentId: "main",
        sessionKey,
        workspaceDir: selectedEntry.spawnedWorkspaceDir ?? selectedEntry.spawnedCwd,
        abortSignal,
      });
    if (selection === "cancelled") {
      const acquired = createDeferred();
      const release = createDeferred();
      const custody = workspaceStore.withLocalWorkspaceStore(
        { worktreeId: worktree.id },
        async () => {
          acquired.resolve();
          await release.promise;
        },
      );
      await acquired.promise;
      const queued = createDeferred();
      const withStore = workspaceStore.withLocalWorkspaceStore;
      const spy = vi
        .spyOn(workspaceStore, "withLocalWorkspaceStore")
        .mockImplementation((params, run) => {
          const pendingStore = withStore(params, run);
          queued.resolve();
          return pendingStore;
        });
      const controller = new AbortController();
      const reason = createAgentRunDirectAbortError("rpc");
      const pending = stage(controller.signal);
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            queued.promise,
            pending,
            "staging bypassed reconciliation custody",
          ),
          testSignal,
        );
        controller.abort(reason);
        await withinTest(
          expect(pending).rejects.toSatisfy(
            (error: unknown) =>
              error === reason || (error instanceof Error && error.cause === reason),
          ),
          testSignal,
        );
        expect(ctx.media![0]!.path).toBe(result.value.offloadedRefs[0]!.path);
      } finally {
        release.resolve();
        await Promise.allSettled([custody, pending]);
        spy.mockRestore();
      }
      continue;
    }
    try {
      if (selection === "revoked" || selection === "unrelated" || selection === "removed") {
        await expect(stage()).rejects.toThrow(
          selection === "revoked" ? undefined : /Local sandbox managed workspace owner changed/,
        );
        if (selection === "revoked") {
          expect(
            (
              await fs.readdir(path.join(projectionBefore!.projection_path, "media", "inbound"))
            ).toSorted(),
          ).toEqual(filesBefore?.toSorted());
        }
        continue;
      }
      await stage();
    } finally {
      revokePreparation?.mockRestore();
    }
    const media = ctx.media![0]!;
    const projection = await readLocalWorkspaceProjection(worktree.id);
    expect(projection?.session_key).toBe(sessionKey);
    expect(media.workspaceDir).toBe(projection?.projection_path);
    expect(media.workspaceDir).not.toBe(state.workspaceDir);
    expect(media.workspaceDir).not.toBe(checkout);
    expect(await fs.readFile(path.resolve(media.workspaceDir!, media.path!), "utf8")).toBe(
      "Comment",
    );
    await expect(fs.stat(path.resolve(checkout, media.path!))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
});

it("accepts device-folder images inline and refuses uploads that need a staged file", async ({
  state,
}) => {
  const cfg = attachmentConfig(state);
  const session = { cfg, entry: { deviceFolder: { deviceId: "device-1", path: "/srv/project" } } };
  const png = createSolidPngBuffer(2, 2, { r: 0, g: 0, b: 255 });
  const image = { fileName: "shot.png", mimeType: "image/png", content: png.toString("base64") };
  const file = attachmentParams("device-folder", "notes.txt", "notes").attachments[0]!;
  const abortCleanup = vi.fn();
  const prepare = (id: string, uploads: (typeof image)[], input: ModelCatalogEntry["input"]) =>
    prepareAttachmentFixture({
      params: { ...attachmentParams(id, "shot.png", png), attachments: uploads },
      session,
      abortCleanup,
      context: {
        logGateway: createSubsystemLogger("test/device-folder"),
        loadGatewayModelCatalog: async () => [
          { id: "fixture", name: "Fixture", provider: "fixture", input },
        ],
      },
    });

  const untyped = { ...image, fileName: "shot", mimeType: "application/octet-stream" };
  const accepted = await prepare("device-folder-image", [image, untyped], ["text", "image"]);
  expect(accepted.respond).not.toHaveBeenCalled();
  assert(accepted.result.ok, "device-folder image was refused");
  expect(accepted.result.value.parsedImages).toHaveLength(2);
  expect(accepted.result.value.mediaPathOffloads).toEqual([]);

  const refusals: [string, (typeof image)[], ModelCatalogEntry["input"]][] = [
    ["device-folder-file", [file], ["text", "image"]],
    ["device-folder-mixed", [image, file], ["text", "image"]],
    ["device-folder-text-only", [image], ["text"]],
    [
      "device-folder-named-image",
      [{ ...file, fileName: "shot.png", mimeType: "application/octet-stream" }],
      ["text", "image"],
    ],
  ];
  for (const [id, uploads, input] of refusals) {
    const refused = await prepare(id, uploads, input);
    expect(refused.result.ok).toBe(false);
    expect(refused.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("accept only images") }),
    );
  }
  expect(abortCleanup).toHaveBeenCalledTimes(4);
});

it.for([
  { canTransfer: true, stopped: false },
  { canTransfer: false, stopped: false },
  { canTransfer: false, stopped: true },
  { canTransfer: true, stopped: true },
])("routes chat uploads: %j", async ({ canTransfer, stopped }, { state }) => {
  const cfg = attachmentConfig(state, { sandboxRoot: "sandbox" });
  const runId = "remote-attachment";
  const upload = await createUpload(
    state,
    cfg,
    attachmentParams(runId, "input.txt", "original upload", { agentId: "main" }),
  );
  const { respond } = upload;
  const release = registerAgentWorkspaceAccess(state.workspaceDir, {
    ...(canTransfer ? { prepareTurnAttachments: vi.fn(async () => undefined) } : {}),
    bridge: {
      readFile: unexpectedWorkspaceAccess,
      writeFile: unexpectedWorkspaceAccess,
      stat: unexpectedWorkspaceAccess,
    },
  });
  if (stopped) {
    release();
  }
  const sandboxSpy = vi.spyOn(sandboxWorkspace, "prepareSandboxWorkspaceForSession");
  try {
    const prepared = await upload.prepare();
    assert(prepared.ok, "attachment preparation failed");
    const source = prepared.value.offloadedRefs[0]!.path;
    const media = prepared.value.mediaPathOffloads[0]!;
    expect(await fs.readFile(source, "utf8")).toBe("original upload");
    expect(media).toMatchObject({ path: source, fileName: "input.txt" });
    expect(media.workspaceDir).toBeUndefined();
    expect(sandboxSpy).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  } finally {
    release();
    sandboxSpy.mockRestore();
    await upload.cleanup();
  }
});

it.for(["signal", "rpc"] as const)(
  "retains admission until abandoned offloads are deleted after %s cancellation",
  async (interruption, { state }) => {
    const cfg = attachmentConfig(state);
    const runId = "attachment-cancellation";
    let inboundPath: string | undefined;
    const filesPresentAtResponse: boolean[] = [];
    const respond = vi.fn<RespondFn>(() => {
      filesPresentAtResponse.push(inboundPath !== undefined && existsSync(inboundPath));
    });
    const upload = await createUpload(
      state,
      cfg,
      attachmentParams(runId, "notes.txt", "synthetic attachment"),
      respond,
    );
    const { admission, context } = upload;
    const preparationEntered = createDeferred();
    const parseRelease = createDeferred();
    const cleanupEntered = createDeferred();
    const cleanupRelease = createDeferred();
    const parse = attachments.parseMessageWithAttachments;
    const parseSpy = vi
      .spyOn(attachments, "parseMessageWithAttachments")
      .mockImplementation(async (...args) => {
        const result = await parse(...args);
        inboundPath = result.offloadedRefs[0]?.path;
        preparationEntered.resolve();
        await parseRelease.promise;
        return result;
      });
    const discard = attachments.discardPreparedInboundMedia;
    const discardSpy = vi
      .spyOn(attachments, "discardPreparedInboundMedia")
      .mockImplementation(async (...args) => {
        cleanupEntered.resolve();
        await cleanupRelease.promise;
        await discard(...args);
      });
    const preparing = upload.prepare();
    try {
      await awaitGateBeforeSettlement(
        preparationEntered.promise,
        preparing,
        "offload did not reach the held boundary",
      );
      assert(inboundPath, "the real attachment parser did not create an inbound file");
      if (interruption === "rpc") {
        expect(
          abortChatRunById(createChatAbortOps(context), {
            diagnosticReason: "rpc",
            runId,
            stopReason: "rpc",
          }),
        ).toEqual({ aborted: true });
      } else {
        admission.activeRunAbort.controller.abort(createAgentRunDirectAbortError("rpc"));
      }
      parseRelease.resolve();
      await awaitGateBeforeSettlement(
        cleanupEntered.promise,
        preparing,
        "cancellation bypassed media cleanup",
      );
      expect(upload.prepared).toBeUndefined();
      expect(admission.gatewayWorkAdmission.isActive()).toBe(true);
      expect(respond).not.toHaveBeenCalled();
      expect(existsSync(inboundPath)).toBe(true);
      cleanupRelease.resolve();
      expect(await preparing).toEqual({ ok: false });
      expect(admission.gatewayWorkAdmission.isActive()).toBe(false);
      expect(filesPresentAtResponse).toEqual([false]);
      expect(respond).toHaveBeenCalledExactlyOnceWith(
        true,
        expect.objectContaining({
          runId,
          status: "timeout",
          summary: "aborted",
          stopReason: "rpc",
        }),
        undefined,
        { runId },
      );
    } finally {
      parseRelease.resolve();
      cleanupRelease.resolve();
      try {
        await preparing;
      } finally {
        parseSpy.mockRestore();
        discardSpy.mockRestore();
        await upload.cleanup();
      }
    }
  },
);

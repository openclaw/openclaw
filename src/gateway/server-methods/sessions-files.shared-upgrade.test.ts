import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { execContainer } from "../../agents/sandbox/container-engine.js";
import { updateRegistry } from "../../agents/sandbox/registry.js";
import { acquireSandboxGatewayOwner } from "../../agents/sandbox/registry.test-support.js";
import { inspectSharedSandboxWorkspaceFileRecovery } from "../../agents/sandbox/workspace-layout.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createMcpAppWorkspaceUploadProvider } from "../mcp-app-form-resources.js";
import { prepareMcpAppHostFile } from "../mcp-app-host-files.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { execOpenPath } from "./open-path.js";
import { sessionsFilesHandlers } from "./sessions-files.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../agents/sandbox/container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sandbox/container-engine.js")>()),
  execContainer: vi.fn(),
}));
vi.mock("../../agents/sandbox/docker-mount-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sandbox/docker-mount-source.js")>()),
  resolveDockerSourceNamespace: async () => undefined,
}));
vi.mock("./open-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./open-path.js")>()),
  execOpenPath: vi.fn(),
}));

afterEach(() => vi.unstubAllEnvs());

function mockSharedUpgradeEngine() {
  vi.stubEnv("DOCKER_HOST", "unix:///tmp/openclaw-files-upgrade-test.sock");
  vi.stubEnv("DOCKER_CONTEXT", "");
  vi.mocked(execContainer)
    .mockReset()
    .mockImplementation(async (_engine, args) => {
      if (args[0] === "info") {
        return { stdout: "files-upgrade-daemon", stderr: "", code: 0 };
      }
      if (args[0] === "ps") {
        return { stdout: "", stderr: "", code: 0 };
      }
      throw new Error(`Unexpected container command: ${args[0]}`);
    });
}

it.each(["list", "get", "reveal", "app", "upload"] as const)(
  "moves legacy shared files before the first workspace %s request",
  async (first) => {
    const testState = { scenario: "minimal" as const, prepareProfileCatalog: first === "get" };
    await withOpenClawTestState(testState, async (state) => {
      using owner = acquireSandboxGatewayOwner(state.stateDir);
      owner.assertCurrent();
      mockSharedUpgradeEngine();
      const workspaceRoot = state.statePath("sandboxes");
      vi.mocked(execOpenPath)
        .mockReset()
        .mockImplementation(async (command) => {
          expect(command.args).toEqual([path.join(workspaceRoot, "shared-a4d26868")]);
          expect(await fs.readFile(path.join(command.args[0]!, "notes.txt"), "utf8")).toBe(
            "existing shared work",
          );
        });
      await fs.mkdir(workspaceRoot);
      await fs.writeFile(path.join(workspaceRoot, "notes.txt"), "existing shared work");
      const originalFile = await fs.stat(path.join(workspaceRoot, "notes.txt"));
      const cfg: OpenClawConfig = {
        ...(first === "get" ? rolePolicyConfig() : {}),
        agents: {
          defaults: {
            sandbox: { mode: "all", scope: "shared", workspaceAccess: "none", workspaceRoot },
          },
        },
      };
      if (first === "get") {
        cfg.gateway!.roles!.definitions!.view!.scopes = ["operator.sessions.read"];
        cfg.gateway!.roles!.definitions!.write!.scopes = ["operator.admin"];
      }
      setRuntimeConfigSnapshot(cfg);
      const sessionKey = "agent:main:shared-files-upgrade";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: "shared-files-upgrade", updatedAt: 1, visibility: "shared" },
      );
      const request = async (
        operation: "list" | "get" | "reveal",
        client: GatewayRequestHandlerOptions["client"] = null,
      ) => {
        const method = `sessions.files.${operation}`;
        const respond = vi.fn();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: method,
            method,
            params: {
              ...(operation === "reveal" ? { key: sessionKey } : { sessionKey }),
              ...(operation === "get" ? { path: "notes.txt" } : {}),
            },
          },
          client,
          context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
          respond,
          isWebchatConnect: () => false,
          extraHandlers: sessionsFilesHandlers,
        });
        expect(respond).toHaveBeenCalledOnce();
        expect(respond.mock.calls[0]?.[2]).toBeUndefined();
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1];
      };
      const appOptions: GatewayRequestHandlerOptions = {
        req: { type: "req", id: "app-file", method: "mcp.app.view", params: {} },
        params: {},
        client: null,
        context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
        respond: vi.fn(),
        isWebchatConnect: () => false,
      };
      const initial =
        first === "app"
          ? await prepareMcpAppHostFile(appOptions, {
              sessionKey,
              agentId: "main",
              path: "notes.txt",
            })
          : first === "upload"
            ? await createMcpAppWorkspaceUploadProvider({
                workspaceDir: path.join(workspaceRoot, "shared-a4d26868"),
                sessionKey,
                agentId: "main",
                assertCurrent: owner.assertCurrent,
              })({
                options: appOptions,
                kind: "file",
                files: [{ name: "new.txt", mimeType: "text/plain", data: Buffer.from("new work") }],
                assertCurrent: owner.assertCurrent,
              })
            : await request(first);
      if (first === "reveal") {
        expect(initial).toEqual({ ok: true, path: path.join(workspaceRoot, "shared-a4d26868") });
        expect(execOpenPath).toHaveBeenCalledOnce();
      }
      expect(
        await fs.readFile(path.join(workspaceRoot, "shared-a4d26868", "notes.txt"), "utf8"),
      ).toBe("existing shared work");
      expect(await request("get")).toMatchObject({ file: { content: "existing shared work" } });
      expect(await fs.stat(path.join(workspaceRoot, "shared-a4d26868", "notes.txt"))).toMatchObject(
        {
          dev: originalFile.dev,
          ino: originalFile.ino,
        },
      );
      await expect(fs.stat(path.join(workspaceRoot, "notes.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(
        vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps"),
      ).toHaveLength(1);
      if (first === "get") {
        const reader = roleClient("view", "workspace-reader");
        reader.connect.scopes = ["operator.sessions.read"];
        reader.connId = "workspace-reader";
        reader.connectionSignal = new AbortController().signal;
        expect(await request("get", reader)).toMatchObject({
          file: { content: "existing shared work" },
        });
        const id = "b".repeat(64);
        await updateRegistry({
          containerName: "legacy-private",
          sessionKey: "agent:private:main",
          workspaceDir: state.statePath("disjoint"),
          backendId: "docker",
          createdAtMs: 1,
          lastUsedAtMs: 1,
          image: "test",
        });
        const previous = vi.mocked(execContainer).getMockImplementation()!;
        vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
          if (args[0] === "ps") {
            return { stdout: `${id}\tlegacy-private\n`, stderr: "", code: 0 };
          }
          if (args[0] === "inspect") {
            return {
              stdout: JSON.stringify({
                Id: id,
                State: { Running: true, Paused: false },
                Labels: { "openclaw.sessionKey": "agent:another:main" },
                ReadonlyRootfs: true,
                Mounts: [
                  { Type: "bind", Source: workspaceRoot, Destination: "/workspace", RW: true },
                ],
              }),
              stderr: "",
              code: 0,
            };
          }
          return previous(engine, args, options);
        });
        const error: unknown = await request("get", reader).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        expect(formatErrorMessage(error)).toBe(
          "Workspace preparation needs attention. A Gateway administrator can open Files for recovery details or run openclaw doctor.",
        );
        expect(error).not.toHaveProperty("cause");
        const administrator = roleClient("write", "workspace-administrator");
        administrator.connect.scopes = ["operator.admin"];
        administrator.connId = "workspace-administrator";
        administrator.connectionSignal = new AbortController().signal;
        const diagnostic: unknown = await request("get", administrator).catch(
          (cause: unknown) => cause,
        );
        expect(formatErrorMessage(diagnostic)).toContain(
          `exposes managed workspace root ${workspaceRoot}`,
        );
        expect(formatErrorMessage(diagnostic)).toContain(id);
        expect(vi.mocked(execContainer).mock.calls.some(([, args]) => args[0] === "inspect")).toBe(
          true,
        );
      }
    });
  },
);

it.each([
  { workspaceAccess: "none", root: "checkout" },
  { workspaceAccess: "ro", root: "checkout" },
  { workspaceAccess: "none", root: "state" },
] as const)(
  "preserves the configured $root directory when shared Files first opens ($workspaceAccess)",
  async ({ workspaceAccess, root }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      using owner = acquireSandboxGatewayOwner(state.stateDir);
      owner.assertCurrent();
      mockSharedUpgradeEngine();
      const workspaceRoot = root === "state" ? state.stateDir : state.path("agent-checkout");
      const secureWorkspace = path.join(workspaceRoot, "shared-a4d26868");
      await fs.mkdir(workspaceRoot, { recursive: true });
      await fs.writeFile(path.join(workspaceRoot, "notes.txt"), "checkout work");
      const original = await fs.stat(path.join(workspaceRoot, "notes.txt"));
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            workspace: root === "state" ? state.workspaceDir : workspaceRoot,
            skipBootstrap: true,
            sandbox: { mode: "all", scope: "shared", workspaceAccess, workspaceRoot },
          },
        },
      };
      await fs.writeFile(state.configPath, JSON.stringify(cfg));
      setRuntimeConfigSnapshot(cfg);
      const sessionKey = "agent:main:shared-checkout-upgrade";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: "shared-checkout-upgrade", updatedAt: 1 },
      );
      const respond = vi.fn();
      await handleGatewayRequest({
        req: {
          type: "req",
          id: "checkout-files",
          method: "sessions.files.list",
          params: { sessionKey },
        },
        client: null,
        context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
        respond,
        isWebchatConnect: () => false,
        extraHandlers: sessionsFilesHandlers,
      });
      expect(await fs.readFile(state.configPath, "utf8")).toBe(JSON.stringify(cfg));
      expect((await fs.stat(state.statePath("state", "openclaw.sqlite"))).isFile()).toBe(true);
      expect(respond).toHaveBeenCalledOnce();
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect(respond.mock.calls[0]?.[2]).toBeUndefined();
      expect(respond.mock.calls[0]?.[1]).toMatchObject({
        root: workspaceAccess === "ro" ? workspaceRoot : secureWorkspace,
        browser: {
          entries: workspaceAccess === "ro" ? [expect.objectContaining({ path: "notes.txt" })] : [],
        },
      });
      expect(await fs.stat(path.join(workspaceRoot, "notes.txt"))).toMatchObject({
        dev: original.dev,
        ino: original.ino,
      });
      expect(await fs.readFile(path.join(workspaceRoot, "notes.txt"), "utf8")).toBe(
        "checkout work",
      );
      await expect(fs.stat(path.join(secureWorkspace, "notes.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      if (workspaceAccess === "ro") {
        await expect(fs.stat(secureWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await inspectSharedSandboxWorkspaceFileRecovery(cfg)).toEqual([]);
        expect(vi.mocked(execContainer)).not.toHaveBeenCalled();
      } else {
        expect(await inspectSharedSandboxWorkspaceFileRecovery(cfg)).toEqual([
          expect.stringContaining(
            `Recover any files needed by shared sandboxes into ${await fs.realpath(secureWorkspace)}`,
          ),
        ]);
      }
    });
  },
);

it("preserves released historical file links without reopening the shared parent", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    using owner = acquireSandboxGatewayOwner(state.stateDir);
    owner.assertCurrent();
    mockSharedUpgradeEngine();
    const workspaceRoot = state.statePath("sandboxes");
    const projectRoot = state.path("project-checkout");
    const privateRoot = path.join(workspaceRoot, "agent-private-12345678");
    const sharedRoot = path.join(workspaceRoot, "shared-a4d26868");
    await fs.mkdir(privateRoot, { recursive: true });
    const retainedNames = Array.from(
      { length: 12 },
      (_, index) => `agent-history-${index}-12345678`,
    );
    await Promise.all(retainedNames.map((name) => fs.mkdir(path.join(workspaceRoot, name))));
    await fs.mkdir(sharedRoot);
    const casefoldDestination = process.env.OPENCLAW_TEST_SANDBOX_CASEFOLD_DESTINATION === "1";
    if (casefoldDestination) {
      await promisify(execFile)("chattr", ["+F", sharedRoot]);
    }
    await fs.chmod(sharedRoot, (await fs.stat(workspaceRoot)).mode & 0o7777);
    await fs.mkdir(projectRoot);
    await fs.writeFile(path.join(workspaceRoot, "notes.txt"), "existing shared work");
    const unicodeName = "résumé.txt";
    await fs.writeFile(path.join(workspaceRoot, unicodeName), "shared résumé");
    const originalFile = await fs.stat(path.join(workspaceRoot, "notes.txt"));
    await fs.writeFile(path.join(privateRoot, "secret.txt"), "private work");
    await fs.writeFile(path.join(projectRoot, "notes.txt"), "current project work");
    await fs.writeFile(path.join(workspaceRoot, "collision.css"), "original {}");
    await fs.writeFile(path.join(sharedRoot, "collision.css"), "other {}");
    if (casefoldDestination) {
      await expect(fs.stat(path.join(workspaceRoot, "COLLISION.CSS"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await fs.readFile(path.join(sharedRoot, "COLLISION.CSS"), "utf8")).toBe("other {}");
      expect(await fs.readFile(path.join(sharedRoot, "col\u00ADlision.css"), "utf8")).toBe(
        "other {}",
      );
    }
    const caseVariant =
      !casefoldDestination &&
      (await fs
        .writeFile(path.join(workspaceRoot, "Collision.css"), "moved {}", { flag: "wx" })
        .then(
          () => true,
          (error: unknown) => {
            if (hasErrnoCode(error, "EEXIST")) {
              return false;
            }
            throw error;
          },
        ));
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          sandbox: { mode: "all", scope: "shared", workspaceAccess: "none", workspaceRoot },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:historical-files-upgrade",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const sessionId = "historical-files-upgrade";
    await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync({ ...target, sessionId }, state.workspaceDir);
    const earlier = await manager.appendMessageAsync(makeUserMessage("Read notes.txt", 1));
    if (!earlier) {
      throw new Error("Historical message is missing");
    }
    const { watermark } = await readSessionTranscriptAnchorsAsync(
      { ...target, sessionId },
      { entryIds: [], includeWatermark: true },
    );
    if (!watermark) {
      throw new Error("Historical transcript watermark is missing");
    }
    const priorWorkspace = {
      sessionId,
      worktreeId: "project-worktree",
      workspaceDir: state.workspaceDir,
      fileRoot: workspaceRoot,
      through: watermark,
    };
    const moved: InternalSessionEntry = {
      sessionId,
      updatedAt: 2,
      spawnedCwd: projectRoot,
      spawnedWorkspaceDir: projectRoot,
      worktree: { id: priorWorkspace.worktreeId, branch: "main", repoRoot: projectRoot },
      priorWorkspace,
    };
    await upsertSessionEntryCore(target, moved);
    const later = await manager.appendMessageAsync(makeUserMessage("Read project notes.txt", 2));
    if (!later) {
      throw new Error("Current message is missing");
    }
    const request = async (method: string, params: Record<string, unknown>) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: {
          type: "req",
          id: "historical-file",
          method: `sessions.files.${method}`,
          params: { sessionKey: target.sessionKey, ...params },
        },
        client: null,
        context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
        respond,
        isWebchatConnect: () => false,
        extraHandlers: sessionsFilesHandlers,
      });
      expect(respond).toHaveBeenCalledOnce();
      return respond.mock.calls[0]!;
    };
    const read = (filePath: string, messageEntryId: string | undefined) =>
      request("get", { path: filePath, messageEntryId });
    const historical = await read("notes.txt", earlier);
    expect(historical).toMatchObject([true, { file: { content: "existing shared work" } }]);
    expect(historical[1].source).toBeUndefined();
    expect(historical[1].file.hash).toBeUndefined();
    expect(await read("notes.txt", later)).toMatchObject([
      true,
      {
        source: { workspaceId: priorWorkspace.worktreeId },
        file: { content: "current project work" },
      },
    ]);
    for (const method of ["get", "download", "preview"]) {
      expect(
        await request(method, {
          path: "collision.css",
          messageEntryId: earlier,
          ...(method === "preview" ? { html: "<p>old preview</p>" } : {}),
        }),
      ).toMatchObject([false, undefined, { details: { reason: "outside_session_boundary" } }]);
    }
    expect(await read("Collision.css", earlier)).toMatchObject(
      caseVariant
        ? [true, { file: { content: "moved {}" } }]
        : [false, undefined, { details: { reason: "outside_session_boundary" } }],
    );
    if (casefoldDestination) {
      expect(await read("col\u00ADlision.css", earlier)).toMatchObject([
        false,
        undefined,
        { details: { reason: "outside_session_boundary" } },
      ]);
    }
    expect(
      await request("assets", {
        path: "notes.txt",
        messageEntryId: earlier,
        refs: ["collision.css"],
      }),
    ).toMatchObject([
      true,
      { assets: [{ ref: "collision.css", error: "outside_session_boundary" }] },
    ]);
    expect(
      await request("stat", {
        files: [
          { path: "./collision.css", messageEntryId: earlier },
          { path: "notes.txt", messageEntryId: earlier },
        ],
      }),
    ).toMatchObject([
      true,
      {
        files: [
          { path: "./collision.css", status: "missing" },
          { path: "notes.txt", status: "file" },
        ],
      },
    ]);
    expect(await fs.readFile(path.join(workspaceRoot, "collision.css"), "utf8")).toBe(
      "original {}",
    );
    expect(await fs.readFile(path.join(sharedRoot, "collision.css"), "utf8")).toBe("other {}");
    await fs.unlink(path.join(workspaceRoot, "collision.css"));
    expect(await read("Collision.css", earlier)).toMatchObject(
      caseVariant
        ? [true, { file: { content: "moved {}" } }]
        : [false, undefined, { details: { reason: "outside_session_boundary" } }],
    );
    const denied = await read("agent-private-12345678/secret.txt", earlier);
    expect(denied[1]?.file?.content).not.toBe("private work");
    await expect(
      fs.stat(path.join(workspaceRoot, "shared-a4d26868", "agent-private-12345678")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const syncReads = vi.spyOn(fsSync, "lstatSync");
    const asyncReads = vi.spyOn(fs, "lstat");
    try {
      expect(await read(unicodeName, earlier)).toMatchObject([
        true,
        { file: { content: "shared résumé" } },
      ]);
      const retained = new Set(retainedNames.map((name) => path.join(sharedRoot, name)));
      expect(syncReads.mock.calls.filter(([value]) => retained.has(String(value)))).toHaveLength(0);
      const originalReads = asyncReads.mock.calls.filter(
        ([value]) => value === path.join(workspaceRoot, unicodeName),
      );
      expect(originalReads.length).toBeGreaterThan(0);
      expect(originalReads.length).toBeLessThanOrEqual(2);
    } finally {
      syncReads.mockRestore();
      asyncReads.mockRestore();
    }
    await upsertSessionEntryCore(target, {
      ...moved,
      priorWorkspace: { ...priorWorkspace, fileRoot: privateRoot },
    });
    expect(await read("notes.txt", earlier)).toMatchObject([
      false,
      undefined,
      { message: "The original file source is no longer admitted by this conversation's policy." },
    ]);
    expect(await fs.stat(path.join(workspaceRoot, "shared-a4d26868", "notes.txt"))).toMatchObject({
      dev: originalFile.dev,
      ino: originalFile.ino,
    });
    await expect(fs.stat(path.join(workspaceRoot, "notes.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps")).toHaveLength(
      1,
    );
  });
});

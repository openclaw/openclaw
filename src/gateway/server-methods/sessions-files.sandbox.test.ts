import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createEnteredGate, createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import * as sandboxConfigModule from "../../agents/sandbox/config.js";
import { execEmptySandboxContainerInventory } from "../../agents/sandbox/container-engine.inventory.test-support.js";
import * as engine from "../../agents/sandbox/container-engine.js";
import { ensureSandboxWorkspaceForSession } from "../../agents/sandbox/context.js";
import * as sourceNamespace from "../../agents/sandbox/docker-mount-source.js";
import { hashTextSha256 } from "../../agents/sandbox/hash.js";
import { mockStoppedWorkspaceContainer } from "../../agents/sandbox/mount-plan.test-helpers.js";
import {
  prepareSandboxRegistryClose,
  prepareSandboxWorkspaceAdmission,
} from "../../agents/sandbox/registry-lifecycle.js";
import { removeRegistryEntry, updateRegistry } from "../../agents/sandbox/registry.js";
import { expectSandboxWorkspaceRecovery } from "../../agents/sandbox/registry.test-support.js";
import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../../agents/sandbox/shared.js";
import { resolveSubagentSessionAttachmentRootDir } from "../../agents/subagents/subagent-attachment-paths.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { ManagedWorktreeService } from "../../agents/worktrees/service.js";
import { initializeManagedWorktreeTestRepository } from "../../agents/worktrees/service.test-support.js";
import { captureRuntimeConfigWithSource } from "../../config/runtime-config-capture-state.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../../config/runtime-source-projection.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.native.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as safeFs from "../../infra/fs-safe.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import * as checkoutDiff from "../../sessions/session-diff.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { errorShapeFromError } from "../error-shape.js";
import { prepareMcpAppHostFile } from "../mcp-app-host-files.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { startExactAuthorizationRequest } from "../server-methods.authorization.test-support.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { sessionsDiffHandlers } from "./sessions-diff.js";
import { sessionsFilesHandlers } from "./sessions-files.js";
import {
  expectError,
  expectOkPayload,
  openSessionFileDownload,
} from "./sessions-files.test-support.js";

it("keeps real guest file requests in their session's private sandbox", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      using inventory = vi
        .spyOn(engine, "execContainer")
        .mockImplementation(execEmptySandboxContainerInventory);
      let cfg: OpenClawConfig = {
        ...rolePolicyConfig(),
        agents: {
          defaults: { sandbox: { workspaceRoot: state.path("sandboxes") } },
          entries: { main: { workspace: state.workspaceDir } },
        },
      };
      for (const name of ["none", "view"] as const) {
        const role = cfg.gateway!.roles!.definitions![name]!;
        role.scopes = ["operator.sessions.write"];
        role.sandbox = "required";
      }
      cfg.gateway!.roles!.definitions!.write!.scopes = ["operator.admin"];
      setRuntimeConfigSnapshot(cfg);
      const connection = new AbortController();
      let gateway: ReturnType<typeof prepareSandboxRegistryClose> | undefined;
      const owner = roleClient("none", "files-owner");
      owner.connect.scopes = ["operator.sessions.write"];
      owner.connId = "files-owner";
      owner.connectionSignal = connection.signal;
      const viewer = roleClient("view", "files-viewer");
      viewer.connect.scopes = ["operator.sessions.write"];
      const admin = roleClient("write", "files-admin");
      admin.connect.scopes = ["operator.admin"];
      const createdBy = (client: typeof owner) => ({
        type: "human" as const,
        source: "profile" as const,
        id: client.authenticatedUserProfile!.profileId,
      });
      const save = (sessionKey: string, value: InternalSessionEntry) =>
        upsertSessionEntryCore({ agentId: "main", sessionKey }, value);
      const write = (root: string, file: string, content: string) =>
        fs.writeFile(path.join(root, file), content);
      const key = "agent:main:dashboard:sandbox-files";
      const entry: InternalSessionEntry = {
        sessionId: "sandbox-files-session",
        updatedAt: 1,
        visibility: "shared",
        createdVia: "operator",
        createdActor: createdBy(owner),
        sandbox: "required",
        sessionRoot: state.workspaceDir,
      };
      await save(key, entry);
      const layoutFor = (sessionKey: string, selected?: InternalSessionEntry) => {
        const runtime =
          selected &&
          resolveSandboxRuntimeStatus({
            cfg,
            agentId: "main",
            sessionKey: key,
            preparedSessionEntry: selected,
          });
        const sandbox = sandboxConfigModule.resolveSandboxConfigForAgent(cfg, "main");
        return resolveSandboxWorkspaceLayoutPaths({
          cfg: runtime?.sandboxRequired
            ? { ...sandbox, scope: "agent", workspaceAccess: runtime.workspaceAccess }
            : sandbox,
          rawSessionKey: key,
          agentId: "main",
          isolationSubject: runtime?.isolationSubject ?? { kind: "session", sessionKey },
          workspaceDir: state.workspaceDir,
        });
      };
      const layout = layoutFor(key, entry);
      const foreign = layoutFor(key, {
        ...entry,
        createdActor: createdBy(viewer),
      });
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      const request = async (
        operation: "list" | "get" | "download" | "assets" | "diff" | "stat" | "set",
        params: Record<string, unknown> = {},
        client = owner,
        onHandlerStart?: () => void,
      ) => {
        const method = operation === "diff" ? "sessions.diff" : `sessions.files.${operation}`;
        const { request: pending, respond } = startExactAuthorizationRequest(
          method,
          { sessionKey: key, ...params },
          {
            client,
            context,
            onHandlerStart,
            extraHandlers: { ...sessionsFilesHandlers, ...sessionsDiffHandlers },
          },
        );
        await pending;
        return respond.mock.calls.map(([ok, payload, error]) => ({ ok, payload, error }));
      };
      const ok = async (...args: Parameters<typeof request>) => {
        const calls = await request(...args);
        expect(calls[0]?.error).toBeUndefined();
        return expectOkPayload(calls);
      };
      const error = async (...args: Parameters<typeof request>) =>
        expectError(await request(...args));
      const expectStorageFailure = async (
        pending: Promise<unknown>,
        code: string,
        retryable: boolean,
      ) => {
        const cause: unknown = await pending.catch((failure: unknown) => failure);
        const wire = JSON.stringify(errorShapeFromError("UNAVAILABLE", cause, { retryable: true }));
        expect(JSON.parse(wire)).toMatchObject({ details: { code }, retryable });
        expect(wire).not.toContain("private database path");
      };
      const expectContent = async (
        file: string,
        content: string,
        client = owner,
        sessionKey = key,
      ) => expect((await ok("get", { sessionKey, path: file }, client)).file.content).toBe(content);
      async function expectSandboxRequired(
        sessionKey: string,
        file: string,
        operations: Parameters<typeof request>[0][],
      ) {
        for (const operation of operations) {
          const denied = await error(
            operation,
            {
              sessionKey,
              ...(!["list", "diff"].includes(operation) ? { path: file } : {}),
              ...(operation === "assets" ? { refs: ["style.css"] } : {}),
            },
            viewer,
          );
          expect(denied).toMatchObject({
            code: "FORBIDDEN",
            message:
              "Your operator role requires a sandboxed session. You cannot read this session's host workspace files. Ask the owner to download and share the file, then attach it to your own session.",
          });
        }
      }
      try {
        const hostFile = path.join(state.workspaceDir, "host-only.txt");
        await fs.writeFile(hostFile, "host private bytes");
        const recovery = `Sandbox recovery for ${"long-directory/".repeat(20)} requires the original engine.`;
        vi.mocked(engine.execContainer).mockRejectedValueOnce(new Error(recovery));
        await expect(request("list", {}, admin)).rejects.toMatchObject({
          code: "sandbox_provisioning",
          message: expect.stringContaining(recovery),
        });
        vi.mocked(engine.execContainer).mockRejectedValueOnce(new Error(recovery));
        await expect(
          request(
            "list",
            {},
            {
              ...admin,
              internal: {
                ...admin.internal,
                operatorRunAuthority: createTestOperatorAuthority({
                  profileId: admin.authenticatedUserProfile!.profileId,
                  scopes: ["operator.sessions.write"],
                  readCurrentRoleFacts: () => ({ assignedRole: "write" }),
                }),
              },
            },
          ),
        ).rejects.toThrow(
          "Ask a Gateway administrator to check Files or the Gateway log for recovery details.",
        );
        vi.mocked(engine.execContainer).mockRejectedValueOnce(new Error(recovery));
        await expect(request("list")).rejects.toThrow(
          "Ask a Gateway administrator to check Files or the Gateway log for recovery details.",
        );
        vi.mocked(engine.execContainer).mockRejectedValueOnce(
          new SqliteWorkerError("private database path", "outcome-unknown"),
        );
        await expectStorageFailure(request("list"), "session_actor_reconciliation", false);
        vi.mocked(engine.execContainer).mockRejectedValueOnce(new Error(recovery));
        try {
          await expect(
            request("list", {}, owner, () => {
              owner.connect.scopes = ["operator.admin"];
            }),
          ).rejects.toThrow(
            "Ask a Gateway administrator to check Files or the Gateway log for recovery details.",
          );
        } finally {
          owner.connect.scopes = ["operator.sessions.write"];
        }
        {
          using openedRoots = vi.spyOn(safeFs, "root");
          const cold = await ok("list");
          expect(cold.root).toBe(layout.workspaceDir);
          expect(cold.browser).toBeUndefined();
          await error("get", { path: "host-only.txt" });
          expect(
            openedRoots.mock.calls.filter(([file]) => file === layout.workspaceDir),
          ).toHaveLength(0);
        }
        await fs.mkdir(layout.workspaceDir, { recursive: true });
        await fs.mkdir(foreign.workspaceDir, { recursive: true });
        await write(layout.workspaceDir, "guest.txt", "guest work");
        await write(layout.workspaceDir, "index.html", '<link rel="stylesheet" href="style.css">');
        await write(layout.workspaceDir, "style.css", "body { color: blue; }");
        const foreignFile = path.join(foreign.workspaceDir, "foreign.txt");
        await fs.writeFile(foreignFile, "other guest private bytes");
        await fs.symlink(hostFile, path.join(layout.workspaceDir, "host-link.txt"));
        await fs.link(hostFile, path.join(layout.workspaceDir, "host-hardlink.txt"));
        for (const client of [owner, viewer, admin]) {
          const listed = await ok("list", {}, client);
          expect(listed.root).toBe(layout.workspaceDir);
          expect(JSON.stringify(listed)).not.toContain("host-only.txt");
          const searched = await ok("list", { search: "guest.txt" }, client);
          expect(searched.browser.entries).toEqual([
            expect.objectContaining({ path: "guest.txt" }),
          ]);
          await expectContent("guest.txt", "guest work", client);
          for (const file of [
            hostFile,
            "host-only.txt",
            foreignFile,
            "../host-only.txt",
            "host-link.txt",
            "host-hardlink.txt",
          ]) {
            await error("get", { path: file }, client);
          }
        }
        const assets = await ok("assets", {
          path: "index.html",
          refs: ["style.css", "../host-only.txt"],
        });
        expect(assets.assets).toEqual(
          expect.arrayContaining([expect.objectContaining({ ref: "style.css" })]),
        );
        expect(JSON.stringify(assets)).not.toContain("host private bytes");
        const download = await ok("download", { path: "guest.txt" });
        const bytes = await openSessionFileDownload(owner, download.url);
        expect(bytes.status).toBe(200);
        expect(await bytes.text()).toBe("guest work");
        for (const file of [hostFile, foreignFile, "host-link.txt"]) {
          await error("download", { path: file });
        }
        await expect(request("download", { path: "host-hardlink.txt" })).rejects.toThrow(
          "hardlinked path not allowed",
        );
        {
          const sandboxConfig = cfg.agents!.defaults!.sandbox!;
          sandboxConfig.docker = { workdir: "/task/work" };
          const commands = inventory.mockClear().mockRejectedValue(new Error("No runtime"));
          using _ = vi.spyOn(sourceNamespace, "resolveDockerSourceNamespace");
          const mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }> =
            [];
          const alias = "/task/work/guest.txt";
          await error("get", { path: alias });
          expect(commands.mock.calls.map(([, args]) => args)).toEqual([]);
          await mockStoppedWorkspaceContainer(layout.workspaceDir, "/task/work", mounts);
          const relative = await ok("get", { path: "guest.txt" });
          expect((await ok("get", { path: alias })).file).toMatchObject({
            content: "guest work",
            hash: relative.file.hash,
            workspacePath: "guest.txt",
          });
          await expectContent(path.join(layout.workspaceDir, "guest.txt"), "guest work");
          const absoluteDownload = await ok("download", { path: alias });
          const downloaded = await openSessionFileDownload(owner, absoluteDownload.url);
          expect(downloaded.status).toBe(200);
          expect(await downloaded.text()).toBe("guest work");
          const absoluteAssets = await ok("assets", {
            path: "/task/work/index.html",
            refs: ["style.css"],
          });
          expect(absoluteAssets.assets).toEqual([
            {
              ref: "style.css",
              mimeType: "text/css",
              content: Buffer.from("body { color: blue; }").toString("base64"),
            },
          ]);
          for (const denied of [
            "/task/work/../host-only.txt",
            "/task/work/host-link.txt",
            "/task/work/host-hardlink.txt",
            "/foreign/guest.txt",
          ]) {
            await error("get", { path: denied });
          }
          await fs.unlink(path.join(layout.workspaceDir, "host-hardlink.txt"));
          mounts.push({ Type: "bind", Source: hostFile, Destination: alias, RW: true });
          await error("get", { path: alias });
          await expectContent("guest.txt", "guest work");
          mounts.length = 0;
          sandboxConfig.workspaceAccess = "ro";
          mounts.push({
            Type: "bind",
            Source: state.workspaceDir,
            Destination: "/agent",
            RW: false,
          });
          await expectContent("/agent/host-only.txt", "host private bytes");
          await error("get", { path: alias });
          sandboxConfig.workspaceAccess = "none";
          mounts.length = 0;
          await expectContent(alias, "guest work", viewer);
          const inspect = commands.getMockImplementation();
          if (!inspect) {
            throw new Error("Expected the container inspection fixture");
          }
          const beforeRevocation = commands.mock.calls.length;
          commands.mockImplementationOnce(async (...args) => {
            const result = await inspect(...args);
            await upsertSessionEntryCore(
              { agentId: "main", sessionKey: key },
              { visibility: "draft" },
            );
            return result;
          });
          try {
            await error("get", { path: alias }, viewer);
            expect(commands.mock.calls).toHaveLength(beforeRevocation + 1);
          } finally {
            await upsertSessionEntryCore(
              { agentId: "main", sessionKey: key },
              { visibility: "shared" },
            );
          }
          const renamed = await ok("download", { path: alias });
          sandboxConfig.docker.workdir = "/other";
          expect((await openSessionFileDownload(owner, renamed.url)).status).toBe(404);
          sandboxConfig.docker.workdir = "/task/work";
          const retired = await ok("download", { path: alias });
          await removeRegistryEntry("media-fixture");
          expect((await openSessionFileDownload(owner, retired.url)).status).toBe(404);
          await expectContent("guest.txt", "guest work");
          sandboxConfig.docker = undefined;
          commands.mockImplementation(execEmptySandboxContainerInventory);
        }
        const externalRepo = await initializeManagedWorktreeTestRepository(
          state.path("external-diff-source"),
        );
        await write(externalRepo, "outside-private.txt", "SYNTHETIC_HOST_DIFF_BYTES\n");
        await requireGit(externalRepo, ["add", "outside-private.txt"]);
        await requireGit(externalRepo, ["commit", "-m", "synthetic external content"]);
        const gitPointer = path.join(layout.workspaceDir, ".git");
        await fs.writeFile(gitPointer, `gitdir: ${path.join(externalRepo, ".git")}\n`);
        const hostDiff = vi.spyOn(checkoutDiff, "loadCheckoutDiff");
        try {
          const diff = await ok("diff", { scope: "uncommitted" });
          expect(diff).toMatchObject({ unavailableReason: "not_git", files: [] });
          expect(JSON.stringify(diff)).not.toContain("SYNTHETIC_HOST_DIFF_BYTES");
          expect(hostDiff).not.toHaveBeenCalled();
        } finally {
          hostDiff.mockRestore();
          await fs.unlink(gitPointer);
        }
        const reconnect = { ...owner, connId: "files-owner-reconnected" };
        await expectContent("guest.txt", "guest work", reconnect);
        const pending = await ok("download", { path: "guest.txt" });
        cfg.agents!.defaults!.sandbox!.workspaceRoot = state.path("replacement-sandboxes");
        expect((await openSessionFileDownload(owner, pending.url)).status).toBe(404);
        await error("get", { path: "guest.txt" });
        await error("get", { path: "host-only.txt" });
        cfg.agents!.defaults!.sandbox!.workspaceRoot = state.path("sandboxes");
        const attachmentRoot = resolveSubagentSessionAttachmentRootDir({
          agentId: "main",
          childSessionKey: key,
        });
        await fs.mkdir(attachmentRoot, { recursive: true });
        const childLayout = layoutFor(key);
        await fs.mkdir(childLayout.workspaceDir, { recursive: true });
        await write(childLayout.workspaceDir, "child.txt", "child work");
        await expectContent("child.txt", "child work");
        await error("get", { path: "guest.txt" });
        const librarySelections = [
          {
            skillId: "11111111-1111-4111-8111-111111111111",
            revision: "a".repeat(64),
            name: "notes",
            ownerProfileId: owner.authenticatedUserProfile!.profileId,
          },
        ];
        const libraryEntry = {
          ...entry,
          skillsSnapshot: { prompt: "", skills: [], librarySelections },
        };
        await save(key, libraryEntry);
        const libraryLayout = layoutFor(
          `${key}:skills:${hashTextSha256(JSON.stringify(librarySelections))}`,
        );
        await fs.mkdir(libraryLayout.workspaceDir, { recursive: true });
        await write(libraryLayout.workspaceDir, "library.txt", "library session work");
        await expectContent("library.txt", "library session work");
        await error("get", { path: "child.txt" });
        const libraryDownload = await ok("download", { path: "library.txt" });
        await save(key, { ...libraryEntry, updatedAt: 2, displayName: "Renamed library session" });
        const sameLibrary = await openSessionFileDownload(owner, libraryDownload.url);
        expect(sameLibrary.status).toBe(200);
        expect(await sameLibrary.text()).toBe("library session work");
        await save(key, {
          ...libraryEntry,
          updatedAt: 3,
          skillsSnapshot: {
            ...libraryEntry.skillsSnapshot,
            librarySelections: [{ ...librarySelections[0]!, revision: "b".repeat(64) }],
          },
        });
        expect((await openSessionFileDownload(owner, libraryDownload.url)).status).toBe(404);
        await error("get", { path: "library.txt" });
        for (const workspaceAccess of ["ro", "rw"] as const) {
          cfg.agents!.defaults!.sandbox!.workspaceAccess = workspaceAccess;
          await expectContent("host-only.txt", "host private bytes");
        }
        cfg.agents!.defaults!.sandbox!.workspaceAccess = "none";
        const adminKey = "agent:main:dashboard:admin-files";
        const adminEntry: InternalSessionEntry = {
          sessionId: "admin-files-session",
          updatedAt: 1,
          visibility: "shared",
          createdActor: createdBy(admin),
          sessionRoot: state.workspaceDir,
        };
        await save(adminKey, adminEntry);
        await expectContent("host-only.txt", "host private bytes", admin, adminKey);
        const hostFileHash = (
          await ok("get", { sessionKey: adminKey, path: "host-only.txt" }, admin)
        ).file.hash;
        {
          const defaults = cfg.agents!.defaults!;
          const previous = defaults.sandbox!;
          defaults.sandbox = { ...previous, mode: "all", backend: "ssh", workspaceAccess: "ro" };
          setRuntimeConfigSnapshot(cfg);
          const remoteKey = "agent:main:dashboard:remote-files";
          const remoteRoot = state.path("remote-files");
          await save(remoteKey, {
            ...adminEntry,
            sessionId: "remote-files",
            spawnedCwd: remoteRoot,
          });
          const remoteFile = Buffer.from("remote bytes");
          const remoteAccess = {
            bridge: {
              readFile: async () => remoteFile,
              writeFile: vi.fn(),
              stat: async () => ({ type: "file" as const, size: remoteFile.length, mtimeMs: 1 }),
            },
          };
          const release = registerAgentWorkspaceAccess(remoteRoot, remoteAccess);
          const prior = "previous-shared";
          let previousVisible = true;
          inventory.mockImplementation(async (selected, args) => {
            if (selected.id === "docker" && args[0] === "ps" && previousVisible) {
              return { code: 0, stdout: `${"a".repeat(64)}\t${prior}\tprevious\n`, stderr: "" };
            }
            if (selected.id === "docker" && args[0] === "inspect" && args.at(-1) === prior) {
              return { code: 1, stdout: "", stderr: `No such container: ${prior}` };
            }
            return execEmptySandboxContainerInventory(selected, args);
          });
          try {
            await updateRegistry({
              containerName: prior,
              backendId: "docker",
              sessionKey: "shared",
              workspaceDir: previous.workspaceRoot,
              image: "fixture",
              createdAtMs: 1,
              lastUsedAtMs: 1,
            });
            gateway = prepareSandboxRegistryClose();
            await expect(
              request("get", { sessionKey: adminKey, path: "host-only.txt" }, admin),
            ).rejects.toThrow(/previous-shared/u);
            await expect(request("diff", { sessionKey: adminKey }, admin)).rejects.toThrow(
              /previous-shared/u,
            );
            await save(adminKey, { ...adminEntry, execNode: "build-mac" });
            await expect(
              request("get", { sessionKey: adminKey, path: "host-only.txt" }, admin),
            ).rejects.toThrow(/previous-shared/u);
            await expectContent("remote.txt", "remote bytes", admin, remoteKey);
            await expect(request("diff", { sessionKey: remoteKey }, admin)).rejects.toThrow(
              /previous-shared/u,
            );
            for (const backend of ["docker", "podman"] as const) {
              defaults.sandbox.backend = backend;
              const calls = inventory.mock.calls.length;
              await expectContent("remote.txt", "remote bytes", admin, remoteKey);
              expect(inventory.mock.calls).toHaveLength(calls);
            }
            defaults.sandbox.backend = "docker";
            await expect(request("diff", { sessionKey: remoteKey }, admin)).rejects.toThrow(
              /previous-shared/u,
            );
            await save(adminKey, { ...adminEntry, execNode: undefined });
            defaults.sandbox.backend = "ssh";
            previousVisible = false;
            await expect(
              request("get", { sessionKey: adminKey, path: "host-only.txt" }, admin),
            ).rejects.toThrow(/previous-shared/u);
            await expect(request("diff", { sessionKey: adminKey }, admin)).rejects.toThrow(
              /previous-shared/u,
            );
            const saveHostFile = () =>
              request(
                "set",
                {
                  sessionKey: adminKey,
                  path: "host-only.txt",
                  content: "updated private bytes",
                  expectedHash: hostFileHash,
                },
                admin,
              );
            await expect(saveHostFile()).rejects.toThrow(/previous-shared/u);
            await expect(fs.readFile(hostFile, "utf8")).resolves.toBe("host private bytes");
            defaults.sandbox.scope = "shared";
            await expect(
              request("get", { sessionKey: adminKey, path: "host-only.txt" }, admin),
            ).rejects.toThrow(/previous-shared/u);
            await expect(request("diff", { sessionKey: adminKey }, admin)).rejects.toThrow(
              /previous-shared/u,
            );
            defaults.sandbox.scope = "session";
            defaults.sandbox.workspaceAccess = "none";
            expect((await ok("list", { sessionKey: adminKey }, admin)).root).toBeUndefined();
            defaults.sandbox.workspaceAccess = "ro";
            await removeRegistryEntry(prior);
            await expectContent("host-only.txt", "host private bytes", admin, adminKey);
            expectOkPayload(await saveHostFile());
            await expectContent("host-only.txt", "updated private bytes", admin, adminKey);
            await fs.writeFile(hostFile, "host private bytes");
            defaults.sandbox.backend = "docker";
            defaults.sandbox.scope = "shared";
            defaults.sandbox.workspaceAccess = "none";
            defaults.sandbox.workspaceRoot = state.path("adapter-sandbox-root");
            const managed = resolveSandboxWorkspaceLayoutPaths({
              cfg: sandboxConfigModule.resolveSandboxConfigForAgent(cfg, "main"),
              rawSessionKey: adminKey,
              agentId: "main",
              workspaceDir: state.workspaceDir,
            }).sandboxWorkspaceDir;
            const agent = cfg.agents!.entries!.main!;
            const originalWorkspace = agent.workspace;
            agent.workspace = managed;
            setRuntimeConfigSnapshot(cfg);
            const releaseManaged = registerAgentWorkspaceAccess(managed, remoteAccess);
            try {
              await expect(
                request("get", { sessionKey: adminKey, path: "remote.txt" }, admin),
              ).rejects.toThrow(/overlaps an agent workspace/u);
            } finally {
              releaseManaged();
              agent.workspace = originalWorkspace;
            }
          } finally {
            inventory.mockImplementation(execEmptySandboxContainerInventory);
            release();
            await removeRegistryEntry(prior);
            await gateway?.drain();
            gateway = undefined;
            defaults.sandbox = previous;
            setRuntimeConfigSnapshot(cfg);
          }
        }
        {
          const defaults = cfg.agents!.defaults!;
          const previous = defaults.sandbox!;
          defaults.sandbox = { ...previous, mode: "all", scope: "shared", workspaceAccess: "ro" };
          const otherKey = "agent:other:dashboard:admin-files";
          const otherWorkspace = state.path("other-workspace");
          await fs.mkdir(otherWorkspace, { recursive: true });
          cfg.agents!.entries!.other = { workspace: otherWorkspace };
          setRuntimeConfigSnapshot(cfg);
          await upsertSessionEntryCore(
            { agentId: "other", sessionKey: otherKey },
            { ...adminEntry, sessionId: "other-admin-files", sessionRoot: otherWorkspace },
          );
          const shared = resolveSandboxWorkspaceLayoutPaths({
            cfg: sandboxConfigModule.resolveSandboxConfigForAgent(cfg, "main"),
            rawSessionKey: adminKey,
            agentId: "main",
            workspaceDir: state.workspaceDir,
          });
          await fs.mkdir(shared.sandboxWorkspaceDir, { recursive: true });
          gateway = prepareSandboxRegistryClose();
          using openedRoots = vi.spyOn(safeFs, "root");
          {
            const originalConfig = cfg;
            const lateSelection = createEnteredGate();
            const pendingInventory = createEnteredGate();
            const currentInventory = createEnteredGate();
            const canceled = createTestCheckpoint();
            const currentCanceled = createTestCheckpoint();
            const attachment = resolveSubagentSessionAttachmentRootDir({
              agentId: "main",
              childSessionKey: adminKey,
            });
            const stat = fs.stat.bind(fs);
            let delayed = false;
            using attachmentStat = vi.spyOn(fs, "stat");
            attachmentStat.mockImplementation(async (...args) => {
              if (!delayed && args[0] === attachment) {
                delayed = true;
                await lateSelection.hold();
              }
              return stat(...args);
            });
            let lists = 0;
            inventory.mockImplementation(async (selected, args, options) => {
              if (args[0] === "ps") {
                lists++;
                if (lists === 1) {
                  options?.signal?.addEventListener("abort", () => canceled.resolve(), {
                    once: true,
                  });
                  await pendingInventory.hold();
                } else if (lists === 2) {
                  options?.signal?.addEventListener("abort", () => currentCanceled.resolve(), {
                    once: true,
                  });
                  await currentInventory.hold();
                }
              }
              return execEmptySandboxContainerInventory(selected, args);
            });
            const late = request("list", { sessionKey: adminKey }, admin);
            const requests: Promise<unknown>[] = [late];
            try {
              await lateSelection.waitForEntry(late, "the delayed Files request did not start");
              const first = request("list", { sessionKey: adminKey }, admin);
              requests.push(first);
              await pendingInventory.waitForEntry(
                first,
                "the first Files request did not start inventory",
              );
              cfg = structuredClone(cfg);
              const sandbox = cfg.agents!.defaults!.sandbox!;
              sandbox.docker = { ...sandbox.docker, containerPrefix: "fresh-" };
              setRuntimeConfigSnapshot(cfg);
              const fresh = ok("list", { sessionKey: adminKey }, admin);
              requests.push(fresh);
              const settled = Promise.allSettled([first, fresh]);
              await canceled.waitBefore(
                fresh,
                "the new Files request did not cancel the previous inventory",
              );
              const whileDraining = prepareSandboxWorkspaceAdmission(
                sandboxConfigModule.resolveSandboxWorkspaceAdmissionConfig(
                  originalConfig,
                  "docker",
                ),
                () => {},
              ).catch((failure: unknown) => failure);
              requests.push(whileDraining);
              pendingInventory.release();
              await currentInventory.waitForEntry(fresh, "current Files did not start inventory");
              expect(await whileDraining).toMatchObject({ name: "AbortError" });
              lateSelection.release();
              const delayedResult = await Promise.race([
                late.then(
                  () => "fulfilled",
                  () => "rejected",
                ),
                currentCanceled.promise.then(() => "current inventory canceled"),
              ]);
              expect(delayedResult).toBe("rejected");
              const captured = captureRuntimeConfig(originalConfig);
              const staleRun = ensureSandboxWorkspaceForSession({
                config: captureRuntimeConfigWithSource(captured, captured),
                agentId: "main",
                sessionKey: adminKey,
                workspaceDir: state.workspaceDir,
              });
              requests.push(staleRun);
              const staleResult = await Promise.race([
                staleRun.then(
                  () => "fulfilled",
                  (failure: unknown) => failure,
                ),
                currentCanceled.promise.then(() => "current inventory canceled"),
              ]);
              expect(staleResult).toMatchObject({
                name: "AbortError",
                message: "This operation was aborted",
              });
              const projectedParams = {
                config: captureRuntimeConfigWithSource(
                  { ...originalConfig, agents: { ...originalConfig.agents } },
                  originalConfig,
                ),
                agentId: "main",
                sessionKey: adminKey,
                workspaceDir: state.workspaceDir,
              };
              const projected = ensureSandboxWorkspaceForSession(projectedParams);
              requests.push(projected);
              const projectedResult = await Promise.race([
                projected.then(
                  () => "fulfilled",
                  (failure: unknown) => failure,
                ),
                currentCanceled.promise.then(() => "current inventory canceled"),
              ]);
              expect(projectedResult).toMatchObject({ name: "AbortError" });
              currentInventory.release();
              const [superseded, current] = await settled;
              expect(superseded.status).toBe("rejected");
              expect(current.status).toBe("fulfilled");
              await expect(
                ensureSandboxWorkspaceForSession(projectedParams),
              ).resolves.toBeDefined();
              expect(lists).toBe(3);
              expect(
                openedRoots.mock.calls.filter(([file]) => file === shared.sandboxWorkspaceDir),
              ).toHaveLength(0);
            } finally {
              lateSelection.release();
              pendingInventory.release();
              currentInventory.release();
              await Promise.allSettled(requests);
              inventory.mockImplementation(execEmptySandboxContainerInventory);
              cfg = originalConfig;
              setRuntimeConfigSnapshot(cfg);
            }
          }
          const stat = fs.stat.bind(fs);
          let ownerChanged = true;
          const workspaceOwnerStat = vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
            const result = await stat(...args);
            if (
              ownerChanged &&
              args[0] === shared.workspaceRoot &&
              result &&
              typeof result.uid === "number"
            ) {
              Reflect.set(result, "uid", result.uid + 1);
            }
            return result;
          });
          try {
            await expectContent("host-only.txt", "host private bytes", admin, adminKey);
            defaults.sandbox.workspaceAccess = "none";
            await expect(request("list", { sessionKey: adminKey }, admin)).rejects.toThrow(
              /would change the container user.*agents\.defaults\.sandbox\.docker\.user/u,
            );
            ownerChanged = false;
            await ok("list", { sessionKey: adminKey }, admin);
            ownerChanged = true;
            await ok("list", { sessionKey: adminKey }, admin);
            await expect(
              ensureSandboxWorkspaceForSession({
                config: cfg,
                agentId: "main",
                sessionKey: adminKey,
                workspaceDir: state.workspaceDir,
              }),
            ).rejects.toThrow(/This sandbox workspace needs attention/u);
            await expect(request("list", { sessionKey: adminKey }, admin)).rejects.toThrow(
              /would change the container user/u,
            );
          } finally {
            workspaceOwnerStat.mockRestore();
          }
          try {
            await write(shared.sandboxWorkspaceDir, "shared.txt", "shared bytes");
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            await expectContent("shared.txt", "shared bytes", admin, otherKey);
            await save(key, libraryEntry);
            await expectContent("library.txt", "library session work");
            const reservedSibling = path.join(
              path.dirname(await fs.realpath(shared.workspaceRoot)),
              "shared-a4d26868",
            );
            using layoutRead = vi.spyOn(fs, "lstat");
            using parentRead = vi.spyOn(fs, "stat");
            using resolvedPaths = vi.spyOn(safeFs, "resolveAbsolutePathForRead");
            using completeSandboxConfig = vi.spyOn(
              sandboxConfigModule,
              "resolveSandboxConfigForAgent",
            );
            layoutRead.mockClear();
            openedRoots.mockClear();
            await ok("list", { sessionKey: adminKey }, admin);
            completeSandboxConfig.mockClear();
            await expectContent("library.txt", "library session work");
            expect(completeSandboxConfig).toHaveBeenCalledTimes(1);
            defaults.sandbox.workspaceAccess = "ro";
            await expectContent("host-only.txt", "host private bytes", admin, adminKey);
            defaults.sandbox.workspaceAccess = "none";
            await expectContent("shared.txt", "shared bytes", admin, otherKey);
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            await expectContent("library.txt", "library session work");
            expect(layoutRead.mock.calls.filter(([file]) => file === reservedSibling)).toHaveLength(
              0,
            );
            expect(
              layoutRead.mock.calls.filter(
                ([file, options]) => file === shared.sandboxWorkspaceDir && !options,
              ),
            ).toHaveLength(0);
            expect(
              parentRead.mock.calls.filter(
                ([file, options]) => file === shared.workspaceRoot && !options,
              ),
            ).toHaveLength(0);
            {
              using syncLstat = vi.spyOn(syncFs, "lstatSync");
              using syncRealpath = vi.spyOn(syncFs.realpathSync, "native");
              const availability = await ok(
                "stat",
                { sessionKey: adminKey, files: [{ path: "shared.txt" }] },
                admin,
              );
              expect(availability.files).toEqual([{ path: "shared.txt", status: "file" }]);
              for (const managed of [shared.sandboxWorkspaceDir, libraryLayout.workspaceDir]) {
                expect(openedRoots.mock.calls.filter(([file]) => file === managed)).toHaveLength(0);
                expect(resolvedPaths.mock.calls.filter(([file]) => file === managed)).toHaveLength(
                  0,
                );
              }
              if (process.platform !== "win32") {
                for (const calls of [syncLstat.mock.calls, syncRealpath.mock.calls]) {
                  expect(
                    calls.filter(([file]) => file === shared.sandboxWorkspaceDir),
                  ).toHaveLength(0);
                }
              }
            }
            const openAppFile = async (filePath: string) => {
              const absolutePath = path.join(shared.sandboxWorkspaceDir, filePath);
              const { request: opening, respond } = startExactAuthorizationRequest(
                "mcp.app.openFile",
                {
                  sessionKey: adminKey,
                  viewId: "fixture-view",
                  path: absolutePath,
                },
                {
                  client: admin,
                  context,
                  extraHandlers: {
                    "mcp.app.openFile": async (options) => {
                      const file = await prepareMcpAppHostFile(options, {
                        sessionKey: adminKey,
                        agentId: "main",
                        path: absolutePath,
                      });
                      options.respond(true, { name: file.name });
                    },
                  },
                },
              );
              await opening;
              expect(respond.mock.calls[0]?.[2]).toBeUndefined();
              return respond.mock.calls[0]?.[1];
            };
            expect(await openAppFile("shared.txt")).toEqual({ name: "shared.txt" });
            expect(
              openedRoots.mock.calls.filter(([file]) => file === shared.sandboxWorkspaceDir),
            ).toHaveLength(0);
            const alternate = structuredClone(cfg);
            alternate.agents!.defaults!.sandbox!.docker = { containerPrefix: "sdk-" };
            const prepareSdk = () =>
              ensureSandboxWorkspaceForSession({
                config: alternate,
                agentId: "main",
                sessionKey: adminKey,
                workspaceDir: state.workspaceDir,
              });
            await prepareSdk();
            inventory.mockClear();
            openedRoots.mockClear();
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            await prepareSdk();
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            expect(inventory.mock.calls.map(([, args]) => args[0])).toEqual([]);
            expect(
              openedRoots.mock.calls.filter(([file]) => file === shared.sandboxWorkspaceDir),
            ).toHaveLength(0);
            const legacyNames = ["blocked-sdk-shared"];
            inventory.mockImplementation(async (selected, args) => {
              const result = await execEmptySandboxContainerInventory(selected, args);
              if (args[0] === "ps") {
                result.stdout = legacyNames
                  .map((name, index) => `${String(index + 1).repeat(64)}\t${name}\tlegacy`)
                  .join("\n");
              }
              return result;
            });
            alternate.agents!.defaults!.sandbox!.docker!.containerPrefix = "blocked-sdk-";
            await expectSandboxWorkspaceRecovery(prepareSdk(), /blocked-sdk-shared/u);
            inventory.mockClear();
            openedRoots.mockClear();
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            expect(inventory.mock.calls.map(([, args]) => args[0])).toEqual([]);
            expect(
              openedRoots.mock.calls.filter(([file]) => file === shared.sandboxWorkspaceDir),
            ).toHaveLength(0);
            legacyNames.push("openclaw-sbx-shared");
            await expectSandboxWorkspaceRecovery(
              prepareSdk(),
              /blocked-sdk-shared|openclaw-sbx-shared/u,
            );
            await expect(request("list", { sessionKey: adminKey }, admin)).rejects.toThrow(
              /openclaw-sbx-shared/u,
            );
            inventory.mockImplementation(execEmptySandboxContainerInventory);
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            alternate.agents!.defaults!.sandbox!.backend = "podman";
            inventory.mockImplementation(async (selected, args) => {
              if (selected.id === "podman") {
                if (args[0] !== "info") {
                  expect(args.slice(0, 3)).toEqual(["system", "connection", "list"]);
                }
                return {
                  code: 0,
                  stderr: "",
                  stdout: args[0] === "info" ? "false\ttrue\t\t5.0.0" : "{",
                };
              }
              return execEmptySandboxContainerInventory(selected, args);
            });
            await expectSandboxWorkspaceRecovery(
              prepareSdk(),
              /Podman returned invalid connection metadata/u,
            );
            inventory.mockClear();
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            expect(inventory.mock.calls.map(([, args]) => args[0])).toEqual([]);
            inventory.mockImplementation(execEmptySandboxContainerInventory);
            const saved = `${shared.sandboxWorkspaceDir}-saved`;
            await fs.rename(shared.sandboxWorkspaceDir, saved);
            try {
              await fs.mkdir(shared.sandboxWorkspaceDir);
              await write(shared.sandboxWorkspaceDir, "replacement.txt", "replacement bytes");
              const replacement = await ok(
                "stat",
                { sessionKey: adminKey, files: [{ path: "./replacement.txt" }] },
                admin,
              );
              expect(replacement.files).toEqual([{ path: "./replacement.txt", status: "missing" }]);
              await fs.rm(shared.sandboxWorkspaceDir, { recursive: true });
              await fs.symlink(state.workspaceDir, shared.sandboxWorkspaceDir, "dir");
              await expect(openAppFile("host-only.txt")).rejects.toThrow(
                "File is missing, unsafe, or too large",
              );
              expect(
                await error("get", { sessionKey: adminKey, path: "host-only.txt" }, admin),
              ).toMatchObject({ details: { type: "session_file_not_found" } });
              const availability = await ok(
                "stat",
                { sessionKey: adminKey, files: [{ path: "host-only.txt" }] },
                admin,
              );
              expect(availability.files).toEqual([{ path: "host-only.txt", status: "unknown" }]);
              await gateway.drain();
              gateway = prepareSandboxRegistryClose();
              await expect(
                request("get", { sessionKey: adminKey, path: "host-only.txt" }, admin),
              ).rejects.toThrow(/must be a real directory/u);
            } finally {
              await fs.rm(shared.sandboxWorkspaceDir, { recursive: true, force: true });
              await fs.rename(saved, shared.sandboxWorkspaceDir);
            }
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            const checkout = state.path("alternate-checkout");
            await fs.symlink(state.workspaceDir, checkout, "dir");
            const sharedCheckout = path.join(shared.sandboxWorkspaceDir, "agent-checkout");
            await fs.symlink(state.workspaceDir, sharedCheckout, "dir");
            const sharedCaseCheckout = path.join(
              path.dirname(shared.sandboxWorkspaceDir),
              "SHARED-A4D26868",
              "agent-checkout",
            );
            const sharedWorkspaces = [shared.sandboxWorkspaceDir, sharedCheckout];
            if (syncFs.existsSync(sharedCaseCheckout)) {
              sharedWorkspaces.push(sharedCaseCheckout);
            }
            for (const workspace of sharedWorkspaces) {
              cfg.agents!.entries!.other = { workspace };
              setRuntimeConfigSnapshot(cfg);
              await expect(request("list", { sessionKey: adminKey }, admin)).rejects.toThrow(
                /overlaps an agent workspace/u,
              );
            }
            cfg.agents!.entries!.other.workspace = checkout;
            setRuntimeConfigSnapshot(cfg);
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
            await gateway.drain();
            await fs.unlink(checkout);
            await fs.symlink(shared.sandboxWorkspaceDir, checkout, "dir");
            gateway = prepareSandboxRegistryClose();
            await expect(request("list", { sessionKey: adminKey }, admin)).rejects.toThrow(
              /overlaps an agent workspace/u,
            );
            delete cfg.agents!.entries!.other;
            setRuntimeConfigSnapshot(cfg);
            await expectContent("shared.txt", "shared bytes", admin, adminKey);
          } finally {
            defaults.sandbox = previous;
          }
        }
        await expectSandboxRequired(adminKey, "host-only.txt", [
          "list",
          "get",
          "download",
          "assets",
          "diff",
        ]);
        const readOnlyRole = cfg.gateway!.roles!.definitions!.suggest!;
        readOnlyRole.scopes = ["operator.read"];
        const readOnly = roleClient("suggest", "files-read-only");
        readOnly.connect.scopes = ["operator.read"];
        readOnly.connId = "files-read-only";
        readOnly.connectionSignal = connection.signal;
        await expectContent("host-only.txt", "host private bytes", readOnly, adminKey);
        const readableDownload = await ok(
          "download",
          { sessionKey: adminKey, path: "host-only.txt" },
          readOnly,
        );
        const repo = await initializeManagedWorktreeTestRepository(state.path("managed-source"));
        await write(repo, ".gitignore", ".env.local\n");
        await write(repo, ".worktreeinclude", ".env.local\n");
        await requireGit(repo, ["add", ".gitignore", ".worktreeinclude"]);
        await requireGit(repo, ["commit", "-m", "configure synthetic provisioning"]);
        await write(repo, ".env.local", "SYNTHETIC_VALUE=host-only\n");
        const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
        const provision = (name: string, provisionIgnoredFiles: boolean) =>
          service.create({ repoRoot: repo, name, baseRef: "HEAD", provisionIgnoredFiles });
        const managed = await provision("admin-files", true);
        const managedKey = "agent:main:dashboard:managed-admin-files";
        const managedEntry: InternalSessionEntry = {
          sessionId: "managed-admin-files",
          updatedAt: 1,
          visibility: "shared",
          createdActor: createdBy(admin),
          spawnedCwd: managed.path,
          worktree: { id: managed.id, branch: managed.branch, repoRoot: repo },
        };
        await save(managedKey, managedEntry);
        for (const client of [admin, readOnly]) {
          await expectContent(".env.local", "SYNTHETIC_VALUE=host-only\n", client, managedKey);
        }
        await expectSandboxRequired(managedKey, ".env.local", ["list", "get", "download", "diff"]);
        cfg.agents!.defaults!.sandbox!.mode = "all";
        for (const workspaceAccess of ["none", "ro"] as const) {
          cfg.agents!.defaults!.sandbox!.workspaceAccess = workspaceAccess;
          await expectSandboxRequired(managedKey, ".env.local", ["get"]);
          await expectContent(".env.local", "SYNTHETIC_VALUE=host-only\n", readOnly, managedKey);
        }
        cfg.agents!.defaults!.sandbox!.mode = "off";
        cfg.agents!.defaults!.sandbox!.workspaceAccess = "none";
        const guestManaged = await provision("guest-files", false);
        const guestManagedKey = "agent:main:dashboard:managed-guest-files";
        const guestManagedSessionId = "managed-guest-files-session";
        await save(guestManagedKey, {
          ...managedEntry,
          sessionId: guestManagedSessionId,
          sandbox: "required",
          createdActor: entry.createdActor,
          spawnedCwd: guestManaged.path,
          worktree: { id: guestManaged.id, branch: guestManaged.branch, repoRoot: repo },
        });
        await withEnvAsync({ DOCKER_HOST: "unix:///tmp/sandbox-diff-recovery.sock" }, async () => {
          inventory.mockRejectedValueOnce(new Error(recovery));
          await expect(
            request("diff", { sessionKey: guestManagedKey }, admin),
          ).rejects.toMatchObject({
            code: "sandbox_provisioning",
            message: expect.stringContaining(recovery),
          });
          inventory.mockRejectedValueOnce(new Error(recovery));
          await expect(request("diff", { sessionKey: guestManagedKey }, viewer)).rejects.toThrow(
            "Ask a Gateway administrator to check Files or the Gateway log for recovery details.",
          );
          inventory.mockRejectedValueOnce(
            new SqliteWorkerError("private database path", "unavailable"),
          );
          await expectStorageFailure(
            request("diff", { sessionKey: guestManagedKey }, viewer),
            "unavailable",
            true,
          );
        });
        await expectContent("README.md", "base\n", viewer, guestManagedKey);
        await error("get", { sessionKey: guestManagedKey, path: ".env.local" }, viewer);
        readOnlyRole.sandbox = "required";
        expect((await openSessionFileDownload(readOnly, readableDownload.url)).status).toBe(404);
      } finally {
        connection.abort();
        await gateway?.drain();
      }
    },
  );
});

it("lets opted-in sandbox-required members read only their invited owner's workspace", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const cfg: OpenClawConfig = {
        ...rolePolicyConfig(),
        agents: { entries: { main: { workspace: state.workspaceDir } } },
      };
      const role = cfg.gateway!.roles!.definitions.invited!;
      role.sessions.maxInvitedAccess = "send";
      role.scopes = ["operator.sessions.read"];
      role.sandbox = "required";
      setRuntimeConfigSnapshot(cfg);
      const client = roleClient("invited", "invited-file-reader");
      client.connect.scopes = role.scopes;
      const profileId = client.authenticatedUserProfile!.profileId;
      const scope = { agentId: "main", sessionKey: "agent:main:invited-host-files" };
      await upsertSessionEntryCore(scope, {
        sessionId: "invited-host-files",
        updatedAt: 1,
        sessionRoot: state.workspaceDir,
        createdActor: { type: "human", source: "profile", id: "owner" },
      });
      addSessionMember(scope, { identityId: profileId, addedBy: "owner", access: "read" });
      await fs.writeFile(path.join(state.workspaceDir, "invited.txt"), "invited workspace bytes");
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      const read = async (file: string) => {
        const { request, respond } = startExactAuthorizationRequest(
          "sessions.files.get",
          { ...scope, path: file },
          { client, context, extraHandlers: sessionsFilesHandlers },
          "invited-read",
        );
        await request;
        return respond.mock.calls.map(([ok, payload, error]) => ({ ok, payload, error }));
      };
      const result = await read("invited.txt");
      expect(result[0]?.error).toBeUndefined();
      expect(expectOkPayload(result).file.content).toBe("invited workspace bytes");
      expectError(await read("../outside.txt"));
      delete role.sessions.maxInvitedAccess;
      expect(expectError(await read("invited.txt"))).toMatchObject({ code: "FORBIDDEN" });
      role.sessions.maxInvitedAccess = "send";
      removeSessionMember(scope, profileId);
      expectError(await read("invited.txt"));
    },
  );
});

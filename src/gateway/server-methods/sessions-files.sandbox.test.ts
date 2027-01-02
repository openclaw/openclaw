import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import * as engine from "../../agents/sandbox/container-engine.js";
import * as sourceNamespace from "../../agents/sandbox/docker-mount-source.js";
import { hashTextSha256 } from "../../agents/sandbox/hash.js";
import { mockStoppedWorkspaceContainer } from "../../agents/sandbox/mount-plan.test-helpers.js";
import { removeRegistryEntry, updateRegistry } from "../../agents/sandbox/registry.js";
import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../../agents/sandbox/shared.js";
import { resolveSubagentSessionAttachmentRootDir } from "../../agents/subagents/subagent-attachment-paths.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { ManagedWorktreeService } from "../../agents/worktrees/service.js";
import { initializeManagedWorktreeTestRepository } from "../../agents/worktrees/service.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.native.js";
import * as transcriptAnchors from "../../config/sessions/session-transcript-anchor-read.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as checkoutDiff from "../../sessions/session-diff.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withMockedPlatform } from "../../test-utils/vitest-spies.js";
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
      const cfg: OpenClawConfig = {
        ...rolePolicyConfig(),
        agents: {
          defaults: { sandbox: { backend: "podman", workspaceRoot: state.path("sandboxes") } },
          entries: { main: { workspace: state.workspaceDir, sandbox: { backend: "docker" } } },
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
        const sandbox = resolveSandboxConfigForAgent(cfg, "main");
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
        operation: "list" | "get" | "download" | "assets" | "diff" | "stat",
        params: Record<string, unknown> = {},
        client = owner,
      ) => {
        const method = operation === "diff" ? "sessions.diff" : `sessions.files.${operation}`;
        const { request: pending, respond } = startExactAuthorizationRequest(
          method,
          { sessionKey: key, ...params },
          { client, context, extraHandlers: { ...sessionsFilesHandlers, ...sessionsDiffHandlers } },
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
        using discovery = vi
          .spyOn(
            await import("../../agents/sandbox/shared-workspace-transition.js"),
            "findSharedParent",
          )
          .mockResolvedValue(undefined);
        discovery.mockResolvedValueOnce("e".repeat(64));
        await expect(error("list")).resolves.toMatchObject({ code: "FORBIDDEN" });
        const cold = await ok("list");
        expect(new Set(discovery.mock.calls.map(([backend]) => backend))).toEqual(
          new Set(["docker"]),
        );
        delete cfg.agents!.defaults!.sandbox!.backend;
        expect(cold.root).toBe(layout.workspaceDir);
        expect(cold.browser).toBeUndefined();
        await error("get", { path: "host-only.txt" });
        await fs.mkdir(layout.workspaceDir, { recursive: true });
        await fs.mkdir(foreign.workspaceDir, { recursive: true });
        await write(layout.workspaceDir, "guest.txt", "guest work");
        const adminKey = "agent:main:dashboard:admin-files";
        await save(adminKey, {
          sessionId: "admin-files-session",
          updatedAt: 1,
          visibility: "shared",
          createdActor: createdBy(admin),
          sessionRoot: state.workspaceDir,
        });
        const sandbox = cfg.agents!.defaults!.sandbox!;
        sandbox.mode = "all";
        sandbox.scope = "shared";
        discovery.mockResolvedValueOnce("f".repeat(64));
        await expect(error("get", { path: "guest.txt" })).resolves.toMatchObject({
          code: "FORBIDDEN",
        });
        const shared = await ok("list", { sessionKey: adminKey }, admin);
        expect(path.dirname(shared.root)).toBe(state.path("sandboxes"));
        expect(shared.root).not.toBe(layout.workspaceDir);
        const external = state.path("guest-disk");
        await fs.rename(layout.workspaceDir, external);
        await fs.symlink(external, layout.workspaceDir, "junction");
        await expectContent("guest.txt", "guest work");
        await fs.unlink(layout.workspaceDir);
        await fs.mkdir(shared.root, { recursive: true });
        await fs.symlink(shared.root, layout.workspaceDir, "junction");
        await expect(error("list")).resolves.toMatchObject({ code: "FORBIDDEN" });
        await fs.unlink(layout.workspaceDir);
        await fs.rename(external, layout.workspaceDir);
        await fs.rmdir(shared.root);
        await updateRegistry({
          sessionKey: "shared",
          backendTarget: {
            key: "docker:original",
            globalArgs: ["--host", "unix:///tmp/fixture.sock"],
          },
          containerName: "previous-shared",
          image: "test",
          createdAtMs: 1,
          lastUsedAtMs: 1,
          workspaceDir: state.path("other"),
        });
        {
          using daemon = vi
            .spyOn(
              await import("../../agents/sandbox/docker-persistent-target.js"),
              "assertDockerPersistentTargetCurrent",
            )
            .mockResolvedValue(engine.DOCKER_SANDBOX_ENGINE);
          using namespace = vi
            .spyOn(sourceNamespace, "resolveDockerSourceNamespace")
            .mockResolvedValue(undefined);
          using inspect = vi.spyOn(engine, "execContainer");
          const mount = (id: string, source: string) =>
            inspect.mockResolvedValue({
              stdout: JSON.stringify({
                Id: id.repeat(64),
                State: { Running: true, Paused: false },
                Mounts: [{ Type: "bind", Source: source, Destination: "/workspace", RW: true }],
              }),
              stderr: "",
              code: 0,
            });
          mount("a", state.path("other"));
          await expectContent("guest.txt", "guest work");
          await expectContent("guest.txt", "guest work");
          mount("b", state.path("sandboxes"));
          await expect(error("get", { path: "guest.txt" })).resolves.toMatchObject({
            code: "FORBIDDEN",
          });
          expect(inspect).toHaveBeenCalledTimes(3);
          expect(daemon).toHaveBeenCalledTimes(6);
          expect(namespace).toHaveBeenCalled();

          mount("a", state.path("other"));
          daemon
            .mockResolvedValueOnce(engine.DOCKER_SANDBOX_ENGINE)
            .mockRejectedValueOnce(new Error("Docker daemon changed during inspection"));
          await expect(error("get", { path: "guest.txt" })).resolves.toMatchObject({
            code: "FORBIDDEN",
          });
          expect(inspect).toHaveBeenCalledTimes(4);
          await expectContent("guest.txt", "guest work");
        }
        await removeRegistryEntry("previous-shared");
        await fs.mkdir(state.path("archive"));
        await fs.symlink(state.path("archive"), shared.root, "junction");
        await expect(error("list", { sessionKey: adminKey }, admin)).resolves.toMatchObject({
          code: "FORBIDDEN",
        });
        await fs.unlink(shared.root);
        await fs.mkdir(shared.root, { recursive: true });
        const saved = state.path("sandboxes", "team.txt");
        await fs.writeFile(saved, "parent only");
        await error("get", { sessionKey: adminKey, path: saved }, admin);
        await write(shared.root, "team.txt", "team work");
        {
          const movedKey = "agent:main:dashboard:moved-files";
          const sessionId = "moved-files";
          const move = (fileRoot: string) =>
            save(movedKey, {
              sessionId,
              updatedAt: 1,
              createdActor: createdBy(admin),
              worktree: { id: "checkout", branch: "project", repoRoot: state.workspaceDir },
              priorWorkspace: {
                worktreeId: "checkout",
                workspaceDir: state.workspaceDir,
                sessionId,
                fileRoot,
                through: { generation: "before", maxSeq: 1 },
              },
            });
          using anchors = vi.spyOn(transcriptAnchors, "readSessionTranscriptAnchorsAsync");
          anchors.mockResolvedValue({
            anchors: [
              {
                agentId: "main",
                sessionKey: movedKey,
                sessionId,
                storePath: state.path("sessions.json"),
                entryId: "old",
                generation: "before",
                rawSeq: 1,
                effectiveParentId: null,
                activeMessagePosition: 0,
              },
            ],
          });
          const previous = { sessionKey: movedKey, path: saved, messageEntryId: "old" };
          await move(layout.workspaceDir);
          await expect(error("get", previous, admin)).resolves.toMatchObject({ code: "FORBIDDEN" });
          await move(path.dirname(saved));
          const nested = path.join(shared.root, "sandboxes");
          await fs.mkdir(nested);
          await write(nested, "team.txt", "different file");
          const docker = sandbox.docker;
          sandbox.docker = { ...docker, workdir: state.path(".") };
          try {
            await expectContent(saved, "team work", admin, adminKey);
            const restored = await ok("get", previous, admin);
            expect(restored.file.content).toBe("team work");
            await error(
              "get",
              { ...previous, path: path.join(layout.workspaceDir, "guest.txt") },
              admin,
            );
          } finally {
            sandbox.docker = docker;
          }
        }
        await expectContent(saved, "team work", admin, adminKey);
        expect(
          await ok("stat", { sessionKey: adminKey, files: [{ path: saved }] }, admin),
        ).toMatchObject({ files: [{ path: saved, status: "file" }] });
        await expectContent(path.join(shared.root, "team.txt"), "team work", admin, adminKey);
        await error(
          "get",
          { sessionKey: adminKey, path: path.join(layout.workspaceDir, "guest.txt") },
          admin,
        );
        await fs.symlink(saved, path.join(shared.root, "outside.txt"));
        await error(
          "get",
          { sessionKey: adminKey, path: state.path("sandboxes", "outside.txt") },
          admin,
        );
        expect(await fs.readFile(saved, "utf8")).toBe("parent only");
        await expectContent("team.txt", "team work", admin, adminKey);
        await expectContent("guest.txt", "guest work");
        const originalEntries = cfg.agents!.entries;
        sandbox.workspaceAccess = "ro";
        await expectContent("host-only.txt", "host private bytes", admin, adminKey);
        const folder = path.join(state.workspaceDir, "team", "private");
        await fs.mkdir(folder, { recursive: true });
        await write(folder, "personal.txt", "private");
        cfg.agents!.entries = {
          ...originalEntries,
          isolated: { sandbox: { scope: "session", workspaceRoot: folder } },
        };
        for (const operation of ["list", "get", "download"] as const) {
          await expect(
            error(
              operation,
              {
                sessionKey: adminKey,
                ...(operation === "list" ? {} : { path: "team/private/personal.txt" }),
              },
              admin,
            ),
          ).resolves.toMatchObject({ code: "FORBIDDEN" });
        }
        cfg.agents!.entries = originalEntries;
        await expectContent("host-only.txt", "host private bytes", admin, adminKey);
        sandbox.workspaceAccess = "none";
        const privateRoot = state.path("standalone");
        await fs.mkdir(privateRoot);
        cfg.agents!.entries = {
          ...originalEntries,
          isolated: { sandbox: { scope: "session", workspaceRoot: privateRoot } },
        };
        await withMockedPlatform("linux", async () => {
          const parent = await fs.realpath(path.dirname(shared.root));
          const other = await fs.realpath(privateRoot);
          const read = fsSync.readFileSync;
          let source = "/separate";
          using mounts = vi
            .spyOn(fsSync, "readFileSync")
            .mockImplementation((file, options) =>
              file === "/proc/self/mountinfo"
                ? [
                    "1 1 0:1 / / rw - overlay overlay rw",
                    "2 1 0:2 /team " + parent + " rw - ext4 device rw",
                    "3 1 0:2 " + source + " " + other + " rw - ext4 device rw",
                  ].join("\n")
                : read(file, options),
            );
          await expectContent("team.txt", "team work", admin, adminKey);
          source = "/team/" + path.basename(shared.root) + "/archive";
          await expect(
            error("get", { sessionKey: adminKey, path: "team.txt" }, admin),
          ).resolves.toMatchObject({ code: "FORBIDDEN" });
          expect(mounts).toHaveBeenCalledWith("/proc/self/mountinfo", "utf8");
        });
        cfg.agents!.entries = originalEntries;
        const nested = path.join(shared.root, "archive");
        const beforeEntries = cfg.agents!.entries;
        cfg.agents!.entries = { ...beforeEntries, isolated: { workspace: nested } };
        setRuntimeConfigSnapshot(cfg);
        await expect(error("list", { sessionKey: adminKey }, admin)).resolves.toMatchObject({
          code: "FORBIDDEN",
        });
        cfg.agents!.entries = {
          ...beforeEntries,
          isolated: { sandbox: { scope: "session", workspaceRoot: nested } },
        };
        setRuntimeConfigSnapshot(cfg);
        await expect(
          error("get", { sessionKey: adminKey, path: "team.txt" }, admin),
        ).resolves.toMatchObject({ code: "FORBIDDEN" });
        cfg.agents!.entries = beforeEntries;
        await updateRegistry({
          sessionKey: "agent:isolated:chat",
          containerName: "private-files",
          backendId: "docker",
          workspaceDir: path.join(nested, "workspace-" + "a".repeat(32)),
          image: "test",
          createdAtMs: 1,
          lastUsedAtMs: 1,
        });
        await expect(error("list", { sessionKey: adminKey }, admin)).resolves.toMatchObject({
          code: "FORBIDDEN",
        });
        await removeRegistryEntry("private-files");
        await expectContent("team.txt", "team work", admin, adminKey);
        {
          using commands = vi.spyOn(engine, "execContainer");
          using namespace = vi.spyOn(sourceNamespace, "resolveDockerSourceNamespace");
          await mockStoppedWorkspaceContainer(shared.root);
          await updateRegistry({
            sessionKey: "shared",
            containerName: "remote-peer",
            backendId: "openshell",
            workspaceDir: shared.root,
            configHash: "verified",
            image: "test",
            createdAtMs: 1,
            lastUsedAtMs: 1,
          });
          await expectContent("/workspace/team.txt", "team work", admin, adminKey);
          expect(commands).toHaveBeenCalled();
          expect(namespace).toHaveBeenCalled();
          await removeRegistryEntry("media-fixture");
          await error("get", { sessionKey: adminKey, path: "/workspace/team.txt" }, admin);
          await removeRegistryEntry("remote-peer");
        }
        sandbox.mode = "off";
        sandbox.scope = undefined;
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
          using commands = vi
            .spyOn(engine, "execContainer")
            .mockRejectedValue(new Error("No runtime"));
          using _ = vi.spyOn(sourceNamespace, "resolveDockerSourceNamespace");
          const mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }> =
            [];
          const alias = "/task/work/guest.txt";
          await error("get", { path: alias });
          expect(commands).not.toHaveBeenCalled();
          await mockStoppedWorkspaceContainer(layout.workspaceDir, "/task/work", mounts);
          await updateRegistry({
            sessionKey: "shared",
            containerName: "remote-seed",
            backendId: "ssh",
            workspaceDir: layout.workspaceDir,
            configHash: "verified",
            image: "test",
            createdAtMs: 1,
            lastUsedAtMs: 1,
          });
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
        await expectContent("host-only.txt", "host private bytes", admin, adminKey);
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
        await expectContent("README.md", "base\n", viewer, guestManagedKey);
        await error("get", { sessionKey: guestManagedKey, path: ".env.local" }, viewer);
        readOnlyRole.sandbox = "required";
        expect((await openSessionFileDownload(readOnly, readableDownload.url)).status).toBe(404);
      } finally {
        connection.abort();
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

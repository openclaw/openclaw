import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assert, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import { buildEmbeddedAttemptToolRunContext } from "../agents/embedded-agent-runner/run/attempt-tool-run-context.js";
import type { SandboxBackendHandle } from "../agents/sandbox/backend-handle.types.js";
import * as sandboxRuntime from "../agents/sandbox/context.js";
import { createSandboxTestContext } from "../agents/sandbox/test-fixtures.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createSessionProjectTool } from "../agents/tools/session-project-tool.js";
import { requireGit } from "../agents/worktrees/git.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { buildInboundMediaNoteProjection } from "../auto-reply/media-note.js";
import { createTestReplyOperation } from "../auto-reply/reply/reply-run-registry.test-helpers.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { stageSandboxMedia } from "../auto-reply/reply/stage-sandbox-media.js";
import type { RuntimeMsgContext, TemplateContext } from "../auto-reply/templating.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntryReadOnly,
  readLatestSessionTranscriptReport,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveInboundMediaReference } from "../media/media-reference.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { registerProjectRegistry } from "../projects/project-registry.js";
import { withSessionControllerOwner } from "../sessions/session-controller.context.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import {
  attachmentParams,
  prepareAttachmentFixture,
} from "./server-methods/chat-send-attachments.test-support.js";
import { withOperatorToolGatewayAuthority } from "./server-plugin-in-process-dispatch.js";
import { moveSessionIntoProject } from "./session-project-move.js";
import { listCarryCheckouts, type CarrySource } from "./session-workspace-carry.js";

const commit = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit"];

async function stageUploadFixture(
  cfg: OpenClawConfig,
  target: { agentId: string; sessionKey: string; workspaceDir: string },
  idempotencyKey: string,
  files: readonly [name: string, content: string][],
) {
  const owner = { agentId: target.agentId, sessionKey: target.sessionKey };
  const attachments = files.flatMap(
    ([name, content]) => attachmentParams(idempotencyKey, name, content, owner).attachments,
  );
  const { result } = await prepareAttachmentFixture({
    params: { ...attachmentParams(idempotencyKey, "x", "", owner), attachments },
    session: { cfg },
  });
  assert(result.ok);
  const ctx: RuntimeMsgContext = { media: result.value.mediaPathOffloads };
  await stageSandboxMedia({ ctx, sessionCtx: ctx as TemplateContext, cfg, ...target });
  return buildInboundMediaNoteProjection(ctx).media;
}

it.each([
  [{ session: { mainKey: "home" } }, "agent:qa:home"],
  [{ session: { mainKey: "home" } }, "main"],
  [{ session: { scope: "global" } }, "global"],
] as const)(
  "refuses a retained model move before yielding Home (%s, %s)",
  async (cfg, sessionKey) => {
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
    const caller = { agentId: "qa", sessionKey };
    await withPluginRuntimeGatewayRequestScope(
      { context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
      () =>
        withGatewayToolCallerIdentity(caller, () =>
          expect(
            createSessionProjectTool({ sessionId: "fixture" }).execute("retained-move", {
              action: "move",
              projectId: "fixture",
            }),
          ).rejects.toThrow("Home"),
        ),
    );
  },
);

it("refuses an SSH sandbox move before changing the stored conversation", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { sandbox: { mode: "all", backend: "ssh", workspaceAccess: "rw" } },
        entries: { main: { workspace: state.workspaceDir } },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const repoRoot = path.join(state.root, "project");
    await fs.mkdir(repoRoot);
    await requireGit(repoRoot, ["init", "-b", "main"]);
    await requireGit(repoRoot, [...commit, "--allow-empty", "-m", "Project base"]);
    const project = await registerProjectRegistry({ path: repoRoot, name: "project" });
    const target = {
      agentId: "main",
      sessionKey: "agent:main:chat:move",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const sessionId = "move";
    await upsertSessionEntryCore(target, {
      sessionId,
      updatedAt: 1,
      sessionRoot: state.workspaceDir,
    });
    const manager = await SessionManager.openAsync({ ...target, sessionId }, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage("Move into the project", 1));
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });

    await expect(
      moveSessionIntoProject({
        context,
        session: target,
        carrySource: { kind: "host", workspaceDir: state.workspaceDir },
        projectId: project.id,
        requester: { kind: "internal" },
        assertCurrent() {},
      }),
    ).rejects.toThrow("Docker or Podman");
    const entry = loadSessionEntryReadOnly(target);
    expect(entry).toMatchObject({ sessionId, sessionRoot: state.workspaceDir });
    expect(entry?.projectId).toBeUndefined();
    expect(entry?.pendingWorktree).toBeUndefined();
    expect(entry?.worktree).toBeUndefined();
  });
});

it.each([
  ["sandbox-upload", "operator.admin", false],
  ["sandbox", "operator.admin", false],
  ["sandbox", "operator.admin", true],
  ["host", "operator.admin", false],
  ["host", "operator.write", false],
] as const)(
  "handles an unbound %s conversation with %s (unavailable project: %s)",
  async (where, requesterScope, unavailableProject) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const withUpload = where === "sandbox-upload";
      const cfg: OpenClawConfig = {
        ...(withUpload ? { worktreeAcceleration: false } : {}),
        agents: {
          entries: { main: { workspace: state.workspaceDir } },
          defaults: withUpload
            ? { skipBootstrap: true, sandbox: { mode: "all", workspaceAccess: "rw" } }
            : undefined,
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const repoRoot = path.join(state.root, "project");
      await fs.mkdir(repoRoot);
      await requireGit(repoRoot, ["init", "-b", "main"]);
      await fs.writeFile(path.join(repoRoot, "kept.txt"), "kept\n");
      await fs.writeFile(path.join(repoRoot, "removed.txt"), "removed\n");
      await fs.mkdir(path.join(repoRoot, ".openclaw"));
      if (!withUpload) {
        await fs.writeFile(
          path.join(repoRoot, ".openclaw", "worktree-setup.sh"),
          '#!/bin/sh\nset -e\ntest "$(cat kept.txt)" = "edited, not saved"\ntest -f draft.txt\nprintf ready > setup-result\n',
          { mode: 0o755 },
        );
      }
      await requireGit(repoRoot, ["add", "."]);
      await requireGit(repoRoot, [...commit, "-m", "Project base"]);
      const origin = "https://github.com/example/carry.git";
      await requireGit(repoRoot, ["remote", "add", "origin", origin]);
      const gitConfig = path.join(state.root, "transport.gitconfig");
      await requireGit(repoRoot, [
        "config",
        "--file",
        gitConfig,
        `url.${pathToFileURL(repoRoot).href}.insteadOf`,
        origin,
      ]);
      const project = await registerProjectRegistry({ path: repoRoot, name: "carry" });

      const clone = path.join(state.workspaceDir, "work");
      await requireGit(state.workspaceDir, ["clone", "--quiet", repoRoot, clone]);
      await requireGit(clone, ["remote", "set-url", "origin", origin]);
      await requireGit(clone, ["switch", "-c", "conversation"]);
      await requireGit(repoRoot, [...commit, "--allow-empty", "-m", "Project advances"]);
      const projectTip = await requireGit(repoRoot, ["rev-parse", "HEAD"]);
      await requireGit(repoRoot, ["update-ref", "refs/remotes/origin/main", projectTip]);
      await expect(requireGit(clone, ["cat-file", "-e", projectTip])).rejects.toThrow();
      await fs.writeFile(path.join(clone, "feature.txt"), "committed work\n");
      await requireGit(clone, ["add", "feature.txt"]);
      const victim = path.join(state.root, "victim.txt");
      await fs.writeFile(victim, "host file\n");
      await fs.symlink(victim, path.join(clone, "link"));
      await requireGit(clone, ["add", "link"]);
      await requireGit(clone, [...commit, "-m", "Committed work"]);
      const carriedCommit = await requireGit(clone, ["rev-parse", "HEAD"]);
      await fs.rm(path.join(clone, "link"));
      await fs.writeFile(path.join(clone, "link"), "replaced, not saved\n");
      await fs.writeFile(path.join(clone, "kept.txt"), "edited, not saved\n");
      await fs.writeFile(path.join(clone, "draft.txt"), "new, not saved\n");
      await fs.rm(path.join(clone, "removed.txt"));
      const markers = ["clone", "project", "global"].map((scope) =>
        path.join(state.root, `filter-ran-${scope}`),
      );
      await requireGit(clone, ["config", "filter.carry.clean", `touch ${markers[0]}; cat`]);
      await requireGit(repoRoot, ["config", "filter.carry.smudge", `touch ${markers[1]}; cat`]);
      await requireGit(repoRoot, [
        "config",
        "--file",
        gitConfig,
        "filter.carry.smudge",
        `touch ${markers[2]}; cat`,
      ]);
      await fs.writeFile(path.join(clone, ".gitattributes"), "*.txt filter=carry\n");

      const target = {
        agentId: "main",
        sessionKey: "agent:main:carry",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      await upsertSessionEntryCore(target, {
        sessionId: "carry",
        updatedAt: 1,
        sessionRoot: state.workspaceDir,
      });
      const manager = await SessionManager.openAsync(
        { ...target, sessionId: "carry" },
        state.workspaceDir,
      );
      await manager.appendMessageAsync(makeUserMessage("Publish my work", 1));
      const sandboxGit = path.join(state.root, "sandbox.gitconfig");
      await fs.writeFile(sandboxGit, "");
      let turnActive = true;
      const sandboxWithAuthority = (assertCurrent: () => void) => {
        const runShellCommand: SandboxBackendHandle["runShellCommand"] = async (params) => {
          assertCurrent();
          const run = spawnSync("sh", ["-c", params.script, "carry", ...(params.args ?? [])], {
            input: params.stdin,
            maxBuffer: 64 * 1024 * 1024,
            env: { ...process.env, GIT_CONFIG_GLOBAL: sandboxGit },
          });
          return { stdout: run.stdout, stderr: run.stderr, code: run.status ?? 1 };
        };
        return createSandboxTestContext({
          overrides: {
            sessionKey: target.sessionKey,
            agentWorkspaceDir: state.workspaceDir,
            workspaceDir: state.workspaceDir,
            containerWorkdir: state.workspaceDir,
            backend: {
              id: "docker",
              runtimeId: "fixture",
              runtimeLabel: "fixture",
              workdir: state.workspaceDir,
              buildExecSpec: async () => {
                throw new Error("The carry fixture only accepts shell scripts");
              },
              runShellCommand,
            },
          },
        });
      };
      const sandbox = sandboxWithAuthority(() => {
        if (!turnActive) {
          throw new Error("Initiating turn's sandbox authority has ended");
        }
      });
      const source: CarrySource =
        where === "host"
          ? { kind: "host", workspaceDir: state.workspaceDir }
          : { kind: "sandbox", sandbox };
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      context.resolveGatewayContext = () => context;
      const move = (projectId = project.id) =>
        moveSessionIntoProject({
          context,
          session: target,
          carrySource: source,
          projectId,
          checkout: "work",
          requester: { kind: "operator", scopes: [requesterScope] },
          assertCurrent() {},
        });

      await withEnvAsync({ GIT_CONFIG_GLOBAL: gitConfig, GIT_ALLOW_PROTOCOL: "file" }, async () => {
        expect(await listCarryCheckouts(source)).toEqual([
          { path: "work", originUrl: origin, commit: carriedCommit, unsavedFiles: 5 },
        ]);
        let branch: string | undefined;
        if (where !== "host") {
          let earlierPath: string | undefined;
          let moveMedia: Awaited<ReturnType<typeof stageUploadFixture>> = [];
          if (withUpload) {
            const uploadTarget = { ...target, workspaceDir: state.workspaceDir };
            const [earlier] = await stageUploadFixture(cfg, uploadTarget, "move-earlier", [
              ["earlier.txt", "earlier turn"],
            ]);
            earlierPath = earlier?.path;
            const [firstUpload, secondUpload, quotedUpload] = await stageUploadFixture(
              cfg,
              uploadTarget,
              "move-input",
              [
                ["report.txt", "DUP_ONE"],
                ["report.txt", "DUP_TWO"],
                ["quoted.txt", "QUOTED_CURRENT"],
              ],
            );
            assert(firstUpload && secondUpload && quotedUpload);
            moveMedia = [
              firstUpload,
              secondUpload,
              { ...quotedUpload, source: "quote" as const },
              {
                staged: true,
                workspaceDir: firstUpload.workspaceDir,
                path: `${path.posix.dirname(firstUpload.path ?? "")}/outside.txt`,
                url: pathToFileURL(victim).href,
                fileName: "outside.txt",
              },
            ];
          }
          const runId = "move-handoff";
          const operation = createTestReplyOperation({
            sessionKey: target.sessionKey,
            sessionId: "carry",
            target: captureSessionTarget({
              storeScope: target.storePath,
              agentId: target.agentId,
              sessionKey: target.sessionKey,
              incarnation: "carry",
            }),
          });
          operation.setPhase("running");
          operation.attachBackend({ kind: "embedded", runId, cancel() {} });
          const settled = createDeferredCore();
          const resumed = createDeferredCore<string>();
          const acquire = vi
            .spyOn(sandboxRuntime, "resolveSandboxContext")
            .mockImplementation(async ({ assertCurrent }) => {
              assert(assertCurrent);
              return sandboxWithAuthority(assertCurrent);
            });
          const enqueue = vi
            .spyOn(sessionEvents, "enqueueSessionEventForHost")
            .mockImplementation((text) => {
              resumed.resolve(text);
              return {
                id: "carry-result",
                cancel: () => false,
                accepted: Promise.resolve({ ok: true }),
                settled: Promise.resolve({
                  status: "completed",
                  executionStarted: true,
                  delivered: false,
                }),
              };
            });
          try {
            await withPluginRuntimeGatewayRequestScope(
              { context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
              () =>
                withOperatorToolGatewayAuthority(
                  { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
                  () =>
                    withGatewayToolCallerIdentity(
                      {
                        ...target,
                        sessionEventToolsAllow: ["read", "session_project"],
                        sessionEventDelivery: false,
                      },
                      () =>
                        withSessionControllerOwner(operation, async () => {
                          const result = await createSessionProjectTool({
                            ...buildEmbeddedAttemptToolRunContext({
                              inputAttachmentMedia: withUpload ? moveMedia : undefined,
                            }),
                            sandbox,
                            sessionId: "carry",
                            runId,
                            onYield: () => operation.completeWithAfterClearBarrier(settled.promise),
                          }).execute("move-project", {
                            action: "move",
                            projectId: unavailableProject ? "unregistered" : project.id,
                            ...(withUpload ? {} : { checkout: "work" }),
                          });
                          expect(result.details).toMatchObject({ status: "started" });
                        }),
                    ),
                ),
            );
            turnActive = false;
            settled.resolve();
            const message = await resumed.promise;
            const completed = enqueue.mock.calls[0]?.[1].completedToolCall;
            expect(enqueue.mock.calls[0]?.[1].expectedTarget).toMatchObject({
              toolsAllow: ["read", "session_project"],
              deliver: false,
            });
            if (unavailableProject) {
              expect(message).toContain("Project unregistered is not available to you");
              expect(message).not.toContain('"status":"moved"');
              expect(completed).toBeUndefined();
              expect(loadSessionEntryReadOnly(target)?.sessionRoot).toBe(state.workspaceDir);
              return;
            }
            expect(message).toContain('"status":"moved"');
            expect(completed?.id).toBe("move-project");
            if (withUpload) {
              const parsed = JSON.parse(completed?.result ?? "null") as {
                attachments?: Array<{ fileName?: string; path: string; previousPath?: string }>;
                attachmentError?: string;
              };
              const [first, second, third] = moveMedia;
              const [att0, att1, att2] = parsed.attachments ?? [];
              assert(
                first?.path &&
                  first.workspaceDir &&
                  second?.path &&
                  third?.path &&
                  att0 &&
                  att1 &&
                  att2,
              );
              expect(parsed.attachmentError).toEqual(
                expect.stringContaining("Attach any missing files again"),
              );
              expect(parsed.attachments).toHaveLength(3);
              expect([att0.previousPath, att1.previousPath, att2.previousPath]).toEqual([
                first.path,
                second.path,
                third.path,
              ]);
              expect(att0.path).not.toBe(att1.path);
              const checkout = loadSessionEntryReadOnly(target)?.spawnedCwd;
              assert(checkout && earlierPath);
              await expect(fs.stat(path.join(checkout, att0.path))).rejects.toMatchObject({
                code: "ENOENT",
              });
              using next = await sandboxRuntime.prepareSandboxWorkspaceForSession({
                config: cfg,
                ...target,
                workspaceDir: checkout,
              });
              assert(next);
              expect(next.workspace.workspaceDir).not.toBe(first.workspaceDir);
              expect(await fs.readFile(path.join(first.workspaceDir, first.path), "utf8")).toBe(
                "DUP_ONE",
              );
              expect(
                await fs.readFile(path.join(next.workspace.workspaceDir, att0.path), "utf8"),
              ).toBe("DUP_ONE");
              expect(
                await fs.readFile(path.join(next.workspace.workspaceDir, att1.path), "utf8"),
              ).toBe("DUP_TWO");
              expect(
                await fs.readFile(path.join(next.workspace.workspaceDir, att2.path), "utf8"),
              ).toBe("QUOTED_CURRENT");
              for (const blocked of [earlierPath, `${path.posix.dirname(att0.path)}/outside.txt`]) {
                await expect(
                  fs.stat(path.join(next.workspace.workspaceDir, blocked)),
                ).rejects.toMatchObject({ code: "ENOENT" });
              }
              expect(await requireGit(checkout, ["check-ignore", "--", att0.path])).toBe(att0.path);
              return;
            }
            expect(message).toContain(`"commit":"${carriedCommit}"`);
            expect(JSON.parse(completed?.result ?? "null")).toMatchObject({
              status: "moved",
              projectId: project.id,
              carried: { commit: carriedCommit },
            });
          } finally {
            settled.resolve();
            operation.complete();
            acquire.mockRestore();
            enqueue.mockRestore();
          }
        } else {
          const moved = await move();
          expect(moved).toMatchObject({
            status: "moved",
            projectId: project.id,
            carried: { commit: carriedCommit, unsavedFiles: 5 },
          });
          branch = moved.branch;
        }
        await expect(move("another")).rejects.toThrow("moves into a project only once");
        const worktree = await managedWorktrees.findLiveByOwner("session", target.sessionKey);
        assert(worktree, "The move must open a managed project checkout");
        if (where === "host") {
          expect(branch).toBe(worktree.branch);
          const setup = fs.readFile(path.join(worktree.path, "setup-result"), "utf8");
          if (requesterScope === "operator.admin") {
            await expect(setup).resolves.toBe("ready");
          } else {
            await expect(setup).rejects.toMatchObject({ code: "ENOENT" });
          }
        }
        expect(loadSessionEntryReadOnly(target)).toMatchObject({
          projectId: project.id,
          sessionRoot: worktree.path,
          worktree: { id: worktree.id },
          priorWorkspace: { worktreeId: worktree.id, workspaceDir: state.workspaceDir },
        });
        expect(loadSessionEntryReadOnly(target)?.pendingWorktree).toBeUndefined();
        expect(
          await readLatestSessionTranscriptReport({ ...target, sessionId: "carry" }, [
            "openclaw.project-move",
          ]),
        ).toEqual({
          ok: true,
          value: {
            customType: "openclaw.project-move",
            content: "Moved to the carry project",
            details: { projectName: "carry" },
          },
        });
        expect(await requireGit(worktree.path, ["rev-parse", "HEAD"])).toBe(carriedCommit);
        for (const marker of where === "host" ? markers : markers.slice(1)) {
          await expect(fs.stat(marker), marker).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(await fs.readFile(victim, "utf8")).toBe("host file\n");
        for (const [file, text] of [
          ["link", "replaced, not saved\n"],
          ["kept.txt", "edited, not saved\n"],
          ["draft.txt", "new, not saved\n"],
        ]) {
          expect(await fs.readFile(path.join(worktree.path, file!), "utf8")).toBe(text);
        }
        await expect(fs.stat(path.join(worktree.path, "removed.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await requireGit(worktree.path, ["status", "--porcelain"])).toContain("draft.txt");
        for (const repo of [repoRoot, clone]) {
          expect(
            await requireGit(repo, ["for-each-ref", "--format=%(refname)", "refs/openclaw"]),
          ).toBe("");
        }
      });
    });
  },
);

it("re-stages host attachments to the moved worktree and preserves status=moved when an attachment expires", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace: state.workspaceDir } } },
    };
    setRuntimeConfigSnapshot(cfg);
    const repoRoot = path.join(state.root, "host-project");
    await fs.mkdir(repoRoot);
    await requireGit(repoRoot, ["init", "-b", "main"]);
    await requireGit(repoRoot, [...commit, "--allow-empty", "-m", "Project base"]);
    const project = await registerProjectRegistry({ path: repoRoot, name: "host-project" });
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });

    const runHostMove = async (
      name: string,
      files: [string, string][] = [["note.txt", `HOST_${name}`]],
      beforeMove?: (inputs: Awaited<ReturnType<typeof stageUploadFixture>>) => Promise<void>,
    ) => {
      const target = {
        agentId: "main",
        sessionKey: `agent:main:chat:${name}`,
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      await upsertSessionEntryCore(target, {
        sessionId: name,
        updatedAt: 1,
        sessionRoot: state.workspaceDir,
      });
      const manager = await SessionManager.openAsync(
        { ...target, sessionId: name },
        state.workspaceDir,
      );
      await manager.appendMessageAsync(makeUserMessage("Move with attachment", 1));
      const inputs = await stageUploadFixture(
        cfg,
        { ...target, workspaceDir: state.workspaceDir },
        name,
        files,
      );
      await beforeMove?.(inputs);
      return {
        target,
        moved: await moveSessionIntoProject({
          context,
          session: target,
          inputs,
          carrySource: { kind: "host", workspaceDir: state.workspaceDir },
          projectId: project.id,
          requester: { kind: "operator", scopes: ["operator.admin"] },
          assertCurrent() {},
        }),
      };
    };

    const { target, moved } = await runHostMove("host-ok");
    const worktree = await managedWorktrees.findLiveByOwner("session", target.sessionKey);
    assert(worktree);
    const [staged] = moved.attachments ?? [];
    assert(staged);
    expect(moved.status).toBe("moved");
    expect(staged.path.startsWith(worktree.path)).toBe(true);
    expect(await fs.readFile(staged.path, "utf8")).toBe("HOST_host-ok");

    const expired = await runHostMove("host-expired", undefined, async (inputs) => {
      const ref = await resolveInboundMediaReference(inputs[0]?.url ?? "");
      assert(ref);
      await fs.unlink(ref.physicalPath);
    });
    expect(expired.moved).toMatchObject({
      status: "moved",
      projectId: project.id,
      attachmentError: expect.stringContaining("Attach any missing files again"),
    });
    expect(expired.moved.attachments).toBeUndefined();

    const mixed = await runHostMove(
      "host-mixed",
      [
        ["report.txt", "VALID_REPORT"],
        ["notes.txt", "EXPIRED_NOTES"],
      ],
      async (inputs) => {
        const ref = await resolveInboundMediaReference(inputs[1]?.url ?? "");
        assert(ref);
        await fs.unlink(ref.physicalPath);
      },
    );
    const mixedWorktree = await managedWorktrees.findLiveByOwner(
      "session",
      mixed.target.sessionKey,
    );
    assert(mixedWorktree);
    expect(mixed.moved).toMatchObject({
      status: "moved",
      projectId: project.id,
      attachmentError: expect.stringContaining("Attach any missing files again"),
    });
    expect(mixed.moved.attachments).toHaveLength(1);
    const [kept] = mixed.moved.attachments ?? [];
    assert(kept);
    expect(kept.fileName).toBe("report.txt");
    expect(kept.path.startsWith(mixedWorktree.path)).toBe(true);
    expect(await fs.readFile(kept.path, "utf8")).toBe("VALID_REPORT");
  });
});

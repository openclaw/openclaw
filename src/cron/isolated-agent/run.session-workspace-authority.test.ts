import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveAdmittedRunActiveAssertion } from "../../agents/admitted-run-context.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { getRegistryWorktree } from "../../agents/worktrees/registry.test-support.js";
import { hasLiveWorktreeRunLease } from "../../agents/worktrees/run-lease.test-support.js";
import { managedWorktrees } from "../../agents/worktrees/service.js";
import {
  git,
  materializeManagedWorktreeFixture,
  useManagedWorktreeTestRepository,
} from "../../agents/worktrees/service.test-support.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  replaceSessionEntrySync,
  resetSessionEntryLifecycle,
} from "../../config/sessions/session-accessor.js";
import * as operatorAdmission from "../../gateway/operator-admission.js";
import { cronHandlers } from "../../gateway/server-methods/cron.js";
import {
  CREATOR,
  SESSION,
  SESSION_ID,
  stateDir,
  inRun,
  createCronFixture,
  createCreatorTransportTools,
  installRequesterCronAuthorityTestHooks,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import type { CronJobCreate } from "../types.js";
import {
  createAuthorityCronService,
  prepareAuthorityConfig,
  resetAuthorityRunHarness,
  withAuthorityTools,
} from "./run.authority.test-support.js";
import { realCronSession } from "./run.session.test-support.js";
import { loadRunCronIsolatedAgentTurn, runEmbeddedAgentMock } from "./run.test-harness.js";

const sessionRunner = vi.hoisted(() => ({
  runEmbedded: vi.fn<typeof import("../../agents/embedded-agent-runner/run.js").runEmbeddedAgent>(),
}));
// mock-isolation: Only model execution is synthetic; session admission and filesystem tools stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: sessionRunner.runEmbedded,
}));

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const realSession = await realCronSession();
await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);
function workspaceOwner() {
  return { ...CREATOR, id: ensureProfileForEmail("workspace-owner@example.test").id };
}
installRequesterCronAuthorityTestHooks(workspaceOwner);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const createRepo = useManagedWorktreeTestRepository();

beforeEach(() => {
  resetAuthorityRunHarness();
  realSession.install();
  sessionRunner.runEmbedded
    .mockReset()
    .mockImplementation((params) => runEmbeddedAgentMock(params));
});

it.each([
  "own",
  "foreign",
  "foreign-same-owner",
  "foreign-managed",
  "foreign-managed-removed",
  "foreign-unbound",
  "operator",
  "archived",
  "managed",
  "managed-removed-snapshot",
  "managed-removed-fresh",
  "managed-alias",
  "managed-escape",
  "managed-foreign-owner",
  "managed-manual-owner",
  "isolated-child",
  "isolated-child-managed",
  "isolated-child-reset",
] as const)("scheduled file access respects %s conversation workspace", async (scenario) => {
  const isolatedChild = scenario.startsWith("isolated-child");
  const foreignWorkspace = tempDirs.make("cron-foreign-workspace-");
  const foreignKey = "agent:main:dashboard:another-person";
  const foreignManaged = scenario.startsWith("foreign-managed");
  const foreign = scenario === "foreign" || scenario === "foreign-same-owner" || foreignManaged;
  const targetKey =
    foreign || scenario === "foreign-unbound" || scenario === "operator" ? foreignKey : SESSION;
  const config = await prepareAuthorityConfig({
    tools: { allow: [AUTOMATIONS_TOOL_NAME, "read", "write"], fs: { workspaceOnly: true } },
    gateway: {
      roles: {
        default: "workspace-operator",
        definitions: {
          "workspace-operator": {
            scopes: ["operator.admin"],
            agents: "*",
            sessions: { others: "write" },
          },
        },
      },
    },
  });
  await setCanonicalUserProfileRole(workspaceOwner().id, "workspace-operator");
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  const managedRoot = scenario.includes("managed")
    ? tempDirs.make("cron-managed-workspace-")
    : undefined;
  const removed = scenario.includes("managed-removed");
  const repoRoot = managedRoot ? await createRepo(managedRoot) : undefined;
  if (repoRoot && removed) {
    await fs.writeFile(path.join(repoRoot, "sentinel.txt"), "COMMITTED_WORKSPACE");
    await git(repoRoot, "add", "sentinel.txt");
    await git(repoRoot, "commit", "-m", "add sentinel");
  }
  const worktree =
    !managedRoot || !repoRoot
      ? undefined
      : removed
        ? await managedWorktrees.create({
            repoRoot,
            name: "scheduled-workspace",
            baseRef: "HEAD",
            ownerKind: "session",
            ownerId: foreignManaged ? foreignKey : SESSION,
          })
        : await materializeManagedWorktreeFixture({
            env: process.env,
            repoRoot,
            stateDir: managedRoot,
            name: "scheduled-workspace",
            ownerKind: scenario === "managed-manual-owner" ? "manual" : "session",
            ownerId: scenario === "managed-foreign-owner" || foreignManaged ? foreignKey : SESSION,
            now: Date.now(),
          });
  const ownWorkspace =
    (foreignManaged ? undefined : worktree?.path) ??
    (scenario === "isolated-child" || scenario === "isolated-child-reset"
      ? tempDirs.make("cron-parent-workspace-")
      : stateDir);
  await fs.writeFile(path.join(stateDir, "sentinel.txt"), "DEFAULT_WORKSPACE");
  await fs.writeFile(path.join(ownWorkspace, "sentinel.txt"), "OWN_WORKSPACE");
  await fs.writeFile(path.join(foreignWorkspace, "sentinel.txt"), "FOREIGN_WORKSPACE");
  let boundWorkspace = ownWorkspace;
  if (worktree && (scenario === "managed-alias" || scenario === "managed-escape")) {
    boundWorkspace =
      scenario === "managed-alias"
        ? path.join(expectDefined(managedRoot, "managed root"), "workspace-alias")
        : path.join(worktree.path, "escaped-workspace");
    await fs.symlink(
      scenario === "managed-alias" ? worktree.path : foreignWorkspace,
      boundWorkspace,
    );
  }
  const creatorEntry = {
    sessionId: SESSION_ID,
    updatedAt: Date.now(),
    sessionStartedAt: Date.now(),
    lastInteractionAt: Date.now(),
    lifecycleRevision: "original",
    createdActor: workspaceOwner(),
    spawnedCwd: boundWorkspace,
    worktree:
      worktree && !foreignManaged
        ? { id: worktree.id, branch: worktree.branch, repoRoot: worktree.repoRoot }
        : undefined,
  };
  replaceSessionEntrySync({ sessionKey: SESSION }, creatorEntry);
  replaceSessionEntrySync(
    { sessionKey: foreignKey },
    {
      ...creatorEntry,
      sessionId: "foreign-conversation",
      lifecycleRevision: "foreign",
      spawnedCwd: foreignManaged
        ? worktree?.path
        : scenario === "foreign-unbound"
          ? undefined
          : foreignWorkspace,
      createdActor:
        scenario === "foreign-same-owner" || foreignManaged
          ? creatorEntry.createdActor
          : { type: "human", source: "profile", id: "another-person" },
      worktree:
        foreignManaged && worktree
          ? { id: worktree.id, branch: worktree.branch, repoRoot: worktree.repoRoot }
          : undefined,
    },
  );
  const fixture = createCronFixture(undefined, config);
  const definition = {
    name: `Workspace authority ${scenario}`,
    enabled: false,
    wakeMode: "now",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: isolatedChild ? "isolated" : `session:${targetKey}`,
    payload: { kind: "agentTurn", message: "Read sentinel.txt", toolsAllow: ["read"] },
    delivery: { mode: "none" },
  } satisfies CronJobCreate;
  if (scenario === "operator") {
    const respond = vi.fn();
    const add = expectDefined(cronHandlers["cron.add"], "cron.add");
    await add({
      req: { type: "req", id: "operator-create", method: "cron.add", params: definition },
      params: definition,
      respond,
      context: fixture.context,
      client: createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] }),
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
  } else {
    await inRun("workspace-creator", undefined, async (_identity, admitted) => {
      bindGatewayContextResolver(admitted, () => fixture.context);
      try {
        const tools = await createCreatorTransportTools({
          transport: "embedded",
          config,
          admitted,
          senderIsOwner: true,
        });
        await expect(
          tools.invoke("read", { path: path.join(foreignWorkspace, "sentinel.txt") }),
        ).rejects.toThrow(/outside|sandbox root|escapes/i);
        if (foreign) {
          await expect(
            tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "add", job: definition }),
          ).rejects.toThrow(/can only use the workspace of the conversation that created it/);
          expect(await fixture.read()).toHaveLength(0);
          const legacy = await fixture.context.cron.add({
            ...definition,
            owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
          });
          for (const patch of [
            { enabled: true },
            { sessionTarget: `session:${targetKey}` },
            { payload: { kind: "agentTurn", message: "Changed instructions" } },
          ]) {
            await expect(
              tools.invoke(AUTOMATIONS_TOOL_NAME, {
                action: "update",
                jobId: legacy.id,
                job: patch,
              }),
            ).rejects.toThrow(/can only use the workspace of the conversation that created it/);
          }
          await tools.invoke(AUTOMATIONS_TOOL_NAME, {
            action: "update",
            jobId: legacy.id,
            job: { enabled: false },
          });
          await tools.invoke(AUTOMATIONS_TOOL_NAME, {
            action: "update",
            jobId: legacy.id,
            job: { name: "Paused legacy job" },
          });
        } else {
          await tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "add", job: definition });
        }
      } finally {
        clearGatewayContextResolver(admitted);
      }
    });
  }
  const job = expectDefined((await fixture.read())[0], "persisted job");
  if (scenario === "archived") {
    replaceSessionEntrySync({ sessionKey: SESSION }, { ...creatorEntry, archivedAt: Date.now() });
  }
  let resetRefusal = "";
  runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) =>
    withAuthorityTools(
      params,
      async (tools, admitted) => {
        params.onExecutionPhase?.({ phase: "model_call_started" });
        await params.onExecutionStarted?.();
        await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        const read = expectDefined(
          tools.find((tool) => tool.name === "read"),
          "read tool",
        );
        if (worktree) {
          expect(hasLiveWorktreeRunLease(process.env, worktree.id)).toBe(true);
        }
        if (scenario === "isolated-child-reset") {
          const assertRunActive = expectDefined(
            resolveAdmittedRunActiveAssertion(admitted),
            "admitted run assertion",
          );
          await resetSessionEntryLifecycle({
            storePath: resolveSessionStorePathCore(config.session?.store, { agentId: "main" }),
            target: { canonicalKey: SESSION, storeKeys: [SESSION] },
            buildNextEntry: () => ({
              ...creatorEntry,
              sessionId: "replacement-conversation",
              lifecycleRevision: "reset",
            }),
          });
          try {
            assertRunActive();
          } catch (error) {
            resetRefusal = String(error);
          }
          return { payloads: [{ text: "Read refused" }], meta: { agentMeta: {} } };
        }
        expect(
          JSON.stringify(await read.execute("scheduled-read", { path: "sentinel.txt" })),
        ).toContain(
          scenario === "operator"
            ? "FOREIGN_WORKSPACE"
            : scenario === "managed-removed-fresh"
              ? "COMMITTED_WORKSPACE"
              : "OWN_WORKSPACE",
        );
        expect(
          JSON.stringify([params.runtimeContextFragments, params.currentInboundContext]).includes(
            "workspace was recreated",
          ),
        ).toBe(scenario === "managed-removed-fresh");
        expect(params.prompt).not.toContain("workspace was recreated");
        if (worktree) {
          await expect(
            read.execute("outside", { path: path.join(foreignWorkspace, "sentinel.txt") }),
          ).rejects.toThrow(/outside|escapes sandbox root/i);
        }
        return { payloads: [{ text: "Read complete" }], meta: { agentMeta: {} } };
      },
      isolatedChild ? {} : { sessionKey: targetKey },
    ),
  );
  if (worktree && removed) {
    if (scenario !== "managed-removed-fresh") {
      await managedWorktrees.remove({ id: worktree.id, reason: "manual" });
    } else {
      await fs.rm(worktree.path, { recursive: true });
    }
    await expect(fs.access(worktree.path)).rejects.toThrow();
  }
  const execution = createAuthorityCronService(config, runCronIsolatedAgentTurn);
  await execution.start();
  using admissions = vi.spyOn(operatorAdmission, "admitScheduledRequesterGrant");
  try {
    await execution.run(job.id, "force");
    const result = execution.getJob(job.id)?.state;
    if (scenario === "archived") {
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(result?.lastRunStatus).toBe("skipped");
      expect(result?.lastError).toMatch(/it was archived/);
      expect(execution.getJob(job.id)?.enabled).toBe(false);
    } else if (
      foreign ||
      scenario === "managed-foreign-owner" ||
      scenario === "managed-manual-owner" ||
      scenario === "managed-escape"
    ) {
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(result?.lastRunStatus).toBe("error");
      expect(result?.lastError).toMatch(
        foreign
          ? /can only use the workspace of the conversation that created it/
          : scenario === "managed-escape"
            ? /workspace does not match its managed worktree/
            : /Session worktree owner changed/,
      );
    } else if (scenario !== "isolated-child-reset") {
      expect(result?.lastRunStatus, result?.lastError).toBe("ok");
      if (scenario !== "operator") {
        expect(admissions).toHaveBeenCalledOnce();
      }
      expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    } else {
      expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
      expect(resetRefusal).toMatch(/no longer active/);
    }
    if (worktree) {
      expect(hasLiveWorktreeRunLease(process.env, worktree.id)).toBe(false);
      if (scenario === "foreign-managed-removed") {
        await expect(fs.access(worktree.path)).rejects.toThrow();
        expect(getRegistryWorktree(process.env, worktree.id)?.removedAt).toBeDefined();
      }
    }
  } finally {
    execution.stop();
  }
});

import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { canReadSessionAccess } from "../../../config/sessions/session-access.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../../../config/sessions/session-accessor.sqlite-entry-store.js";
import * as sessionStorePaths from "../../../config/sessions/session-store-path.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import {
  bindInProcessSessionRun,
  takeInProcessFreshChildSession,
} from "../../../gateway/in-process-session-run.js";
import { initializeRepository } from "../../../gateway/server-methods/projects.test-support.js";
import * as sessionProjectSource from "../../../gateway/session-project-source.js";
import { registerProjectRegistry } from "../../../projects/project-registry.js";
import { openOpenClawAgentDatabase } from "../../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { resolveAgentWorkspaceDir } from "../../agent-scope-config.js";
import * as cliBackends from "../../cli-backends.js";
import { readLiveCliForkRequester } from "../../cli-fork-requester.js";
import { createOperationalRunInstanceRef } from "../../operational-run-instance.js";
import { createParticipationTestAuthority } from "../../participation-ceiling.test-support.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { prepareSubagentSessionContext } from "./subagent-spawn-context.js";
import { createInitialSubagentSession } from "./subagent-spawn-session-patch.js";
import * as spawnRuntime from "./subagent-spawn.runtime.js";

const readEntry = (storePath: string, sessionKey: string) =>
  loadSessionEntry({ agentId: "main", storePath, sessionKey });
const sessionKey = "agent:main:parent";
const childSessionKey = "agent:main:subagent:child";
type SpawnInput = Parameters<typeof createInitialSubagentSession>[0];
async function spawn(patch: Partial<SpawnInput> = {}) {
  const input = {
    cfg: {},
    projectRequester: { kind: "internal" as const },
    requesterAgentId: "main",
    targetAgentId: "main",
    childSessionKey,
    incognito: false,
    requesterInternalKey: sessionKey,
    creationPolicy: { actor: { type: "agent" as const, id: "main" } },
    completionOwnerSessionKey: sessionKey,
    modelPatch: {},
    collect: false,
    ...patch,
  };
  const parentTarget =
    input.parentTarget ??
    (await spawnRuntime.resolveGatewaySessionStoreTargetInWorker({
      cfg: input.cfg,
      key: input.requesterInternalKey,
      agentId: input.requesterAgentId,
      projection: "full",
    }));
  return createInitialSubagentSession({ ...input, parentTarget });
}

const INHERIT_REFUSAL = "The parent session's project is not available to this requester.";

it.each([
  { source: "an explicit private projectId", refusal: "unknown project id: org-private" },
  { source: "an inherited private project checkout", refusal: INHERIT_REFUSAL },
  { source: "an inherited agent-workspace worktree", refusal: undefined },
  { source: "an inherited role-granted private project checkout", refusal: undefined },
] as const)("bounds a guest background spawn of $source", async ({ source, refusal }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const repo = await initializeRepository(
      state.root,
      "org-private",
      "https://github.com/openclaw/openclaworg.git",
    );
    const project = await registerProjectRegistry({ path: repo, name: "Org private" });
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    await upsertSessionEntryCore(
      { agentId: "main", storePath, sessionKey },
      { sessionId: "project-parent", projectId: project.id, sessionRoot: repo, spawnedCwd: repo },
    );
    const workspaceWorktree = source.includes("agent-workspace");
    // The parent's checkout read itself is covered by the visible-spawn suite.
    using _ = vi.spyOn(sessionProjectSource, "resolveSpawnParentWorktreeSource").mockResolvedValue({
      kind: "worktree",
      workspace: workspaceWorktree ? resolveAgentWorkspaceDir({}, "main") : repo,
      ...(workspaceWorktree ? {} : { projectId: project.id }),
      source: { kind: "project", id: project.id },
      withCurrent: async () => {
        throw new Error("inherited source preparation reached");
      },
    });
    // GitHub reports the repository private; verified account 101 (login "guest") can read it.
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url).pathname;
      const body = pathname.endsWith("/user/101")
        ? { id: 101, login: "guest" }
        : pathname.endsWith("/collaborators/guest/permission")
          ? { permission: "read", user: { id: 101 } }
          : { visibility: "private" };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchImpl);
    vi.stubEnv("GH_TOKEN", "service-token");
    try {
      const result = await spawn({
        projectRequester: {
          kind: "operator",
          scopes: ["operator.sessions.write"],
          ...(source.includes("role-granted")
            ? { projects: [project.id], githubAccountIds: [101] }
            : {}),
        },
        worktree: {
          task: "Read README.md",
          ...(source.includes("explicit") ? { projectId: project.id } : {}),
        },
      });
      expect(readEntry(storePath, childSessionKey)).toBeUndefined();
      if (refusal) {
        expect(result).toEqual({
          status: "error",
          error: `child session patch failed: ${refusal}`,
        });
        expect(fetchImpl).toHaveBeenCalledOnce();
      } else {
        // Allowed: preparation proceeds to the inherited source instead of refusing it.
        expect(JSON.stringify(result)).not.toContain(INHERIT_REFUSAL);
        // A private GitHub grant also asks GitHub whether the person can read the repository.
        expect(fetchImpl.mock.calls.length > 0).toBe(source.includes("role-granted"));
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

it.each(["disabled", "disabled during preparation"])(
  "keeps an existing Draft usable without creating a child when Draft creation is %s",
  async (policy) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
      const parent = { agentId: "main", storePath, sessionKey };
      await upsertSessionEntryCore(parent, {
        sessionId: "draft-parent",
        visibility: "draft",
      });
      const before = readEntry(storePath, sessionKey);
      const cfg = { session: { sharing: { drafts: policy !== "disabled" } } };
      setRuntimeConfigSnapshot(cfg);
      const prepare = sessionStorePaths.preparePhysicalSessionStorePath;
      using prepared = vi
        .spyOn(sessionStorePaths, "preparePhysicalSessionStorePath")
        .mockImplementation(async (...args) => {
          const physical = await prepare(...args);
          setRuntimeConfigSnapshot({ session: { sharing: { drafts: false } } });
          return physical;
        });
      const result = await spawn({ cfg });
      expect(result).toMatchObject({
        status: "error",
        error: expect.stringContaining("session visibility is disabled: draft"),
      });
      expect(readEntry(storePath, childSessionKey)).toBeUndefined();
      expect(readEntry(storePath, sessionKey)).toEqual(before);
      expect(prepared).toHaveBeenCalledTimes(policy === "disabled" ? 0 : 1);
      await appendTranscriptMessage(
        { ...parent, sessionId: "draft-parent" },
        { message: { role: "user", content: "Continue this existing Draft." } },
      );
      expect(readEntry(storePath, sessionKey)?.visibility).toBe("draft");
      expect(await loadTranscriptEvents({ ...parent, sessionId: "draft-parent" })).toContainEqual(
        expect.objectContaining({
          message: { role: "user", content: "Continue this existing Draft." },
        }),
      );
    });
  },
);

it.each(["creation", "fork"] as const)(
  "keeps the selected physical store when its alias changes before child %s",
  async (operation) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const agentId = "main";
      const openDatabase = (name: string) =>
        openOpenClawAgentDatabase({
          agentId,
          path: state.statePath(name, "store.sqlite"),
        });
      const original = openDatabase("original");
      const successor = openDatabase("successor");
      // mock-isolation: This physical-store fixture supplies the native backend's fork capability.
      using _ =
        operation === "fork"
          ? vi
              .spyOn(cliBackends, "cliBackendSupportsSessionFork")
              .mockImplementation((provider) => provider === "claude-cli")
          : undefined;
      for (const [database, source] of [
        [original, "original"],
        [successor, "successor"],
      ] as const) {
        const sessionId = `${source}-parent`;
        writeSessionEntry(database, sessionKey, {
          sessionId,
          updatedAt: 1,
          cliSessionBindings: {
            "claude-cli": { sessionId: "native-parent", resumeCheckpointId: "reply" },
          },
        });
        if (operation === "fork") {
          for (const message of [
            { role: "user", content: `${source} context` },
            {
              role: "assistant",
              content: [{ type: "text", text: `${source} reply` }],
              stopReason: "stop",
            },
          ]) {
            await appendTranscriptMessage(
              { agentId, sessionKey, sessionId, storePath: database.path },
              { message, eventId: message.role === "user" ? "opener" : "reply" },
            );
          }
        }
      }
      if (operation === "fork") {
        writeSessionEntry(original, childSessionKey, { sessionId: "original-child", updatedAt: 1 });
      }
      const alias = state.statePath("selected");
      const heldAlias = state.statePath("selected-before");
      const linkType = process.platform === "win32" ? "junction" : "dir";
      await fs.symlink(path.dirname(original.path), alias, linkType);
      const cfg = { session: { store: path.join(alias, "store.sqlite") } };
      const resolveTarget = spawnRuntime.resolveGatewaySessionStoreTargetInWorker;
      let aliasMoved = false;
      const moveAlias = async () => {
        await fs.rename(alias, heldAlias);
        aliasMoved = true;
        await fs.symlink(path.dirname(successor.path), alias, linkType);
      };
      const preparePhysical = sessionStorePaths.preparePhysicalSessionStorePath;
      const selected =
        operation === "creation"
          ? vi
              .spyOn(sessionStorePaths, "preparePhysicalSessionStorePath")
              .mockImplementation(async (...args) => {
                const physical = await preparePhysical(...args);
                if (args[0].sessionKey === childSessionKey) {
                  expect(physical).toBe(original.path);
                  await moveAlias();
                }
                return physical;
              })
          : vi
              .spyOn(spawnRuntime, "resolveGatewaySessionStoreTargetInWorker")
              .mockImplementation(async (params) => {
                const target = await resolveTarget(params);
                if (params.key === sessionKey) {
                  expect(target.readSource?.path).toBe(original.path);
                  await moveAlias();
                }
                return target;
              });
      try {
        const result =
          operation === "creation"
            ? await spawn({ cfg })
            : await withGatewayToolCallerIdentity(
                {
                  agentId,
                  sessionKey,
                  userTurnEntryId: "opener",
                  operationalRunInstance: createOperationalRunInstanceRef("original-run"),
                },
                () =>
                  prepareSubagentSessionContext({
                    cfg,
                    contextMode: "fork",
                    requesterAgentId: agentId,
                    targetAgentId: agentId,
                    requesterInternalKey: sessionKey,
                    childSessionKey,
                  }),
              );
        const originalChild = readEntry(original.path, childSessionKey);
        expect([
          result,
          aliasMoved,
          originalChild?.sessionId,
          readEntry(successor.path, childSessionKey)?.sessionId,
        ]).toEqual([
          expect.objectContaining({ status: "ok" }),
          true,
          expect.any(String),
          undefined,
        ]);
        if (operation === "fork") {
          expect(result).toMatchObject({ mode: "fork" });
          const child = {
            agentId,
            sessionId: originalChild!.sessionId,
            sessionKey: childSessionKey,
          };
          expect(
            readLiveCliForkRequester({ ...child, storePath: original.path }, "claude-cli", "opener")
              ?.runId,
          ).toBe("original-run");
          expect(
            readLiveCliForkRequester(
              { ...child, storePath: successor.path },
              "claude-cli",
              "opener",
            ),
          ).toBeUndefined();
          expect(
            await loadTranscriptEvents({
              agentId,
              sessionKey: childSessionKey,
              sessionId: originalChild!.sessionId,
              storePath: original.path,
            }),
          ).toContainEqual(
            expect.objectContaining({
              type: "message",
              message: { role: "user", content: "original context" },
            }),
          );
        }
      } finally {
        selected.mockRestore();
        if (aliasMoved) {
          await fs.rm(alias, { recursive: true, force: true });
          await fs.rename(heldAlias, alias);
        }
      }
    });
  },
);
it("rejects replaced parent incarnations and never retains a reused child grant", async () => {
  await withOpenClawTestState({ label: "spawn-parent-identity" }, async () => {
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const scope = { storePath, sessionKey };
    const child = () => readEntry(storePath, childSessionKey);
    await upsertSessionEntryCore(scope, {
      sessionId: "parent-first",
      lifecycleRevision: "first",
      updatedAt: 1,
    });
    expect(
      await spawn({ expectedParentSessionId: "parent-old", senderIsOwner: true }),
    ).toMatchObject({ status: "error", error: expect.stringContaining("Parent session changed") });
    expect(child()).toBeUndefined();
    expect(
      await spawn({ expectedParentSessionId: "parent-first", senderIsOwner: true }),
    ).toMatchObject({ status: "ok" });
    expect(child()).toMatchObject({
      spawnedBySessionId: "parent-first",
      parentSessionLifecycleRevision: "first",
      spawnedBySenderIsOwner: true,
    });
    expect(await spawn({ senderIsOwner: false })).toMatchObject({ status: "ok" });
    expect(child()).toMatchObject({ spawnedBySenderIsOwner: false });
  });
});

it("inherits admitted skill pins without overwriting a parent refresh", async () => {
  await withOpenClawTestState({ label: "spawn-parent-skill-refresh" }, async () => {
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const scope = { storePath, sessionKey };
    const skillLibrarySelections = [
      {
        skillId: "spawn-skill",
        revision: "revision-one",
        name: "spawn-skill",
        ownerProfileId: null,
      },
    ];
    await upsertSessionEntryCore(scope, {
      sessionId: "parent-first",
      lifecycleRevision: "first",
      updatedAt: 1,
      skillLibrarySelections,
    });
    let refreshedParent: SessionEntry | null = null;
    const preparePhysical = sessionStorePaths.preparePhysicalSessionStorePath;
    using _ = vi
      .spyOn(sessionStorePaths, "preparePhysicalSessionStorePath")
      .mockImplementation(async (...args) => {
        if (args[0].sessionKey === childSessionKey) {
          refreshedParent = await upsertSessionEntryCore(scope, {
            updatedAt: 2,
            totalTokens: 10,
            skillLibrarySelections: [],
          });
        }
        return preparePhysical(...args);
      });

    const result = await spawn({
      expectedParentSessionId: "parent-first",
      senderIsOwner: true,
    });
    expect(result).toMatchObject({ status: "ok" });
    const child = readEntry(storePath, childSessionKey);
    expect(child).toMatchObject({
      spawnedBySessionId: "parent-first",
      spawnedBySenderIsOwner: true,
      skillLibrarySelections,
    });
    expect(refreshedParent).toMatchObject({
      totalTokens: 10,
      skillLibrarySelections: [],
    });
    expect(loadSessionEntry(scope)).toEqual(refreshedParent);
  });
});

it("spawns from a parent without a stored row, as before lineage receipts", async () => {
  await withOpenClawTestState({ label: "spawn-rowless-parent" }, async () => {
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    expect(
      await spawn({
        expectedParentSessionId: "turn-session",
        senderIsOwner: true,
      }),
    ).toMatchObject({ status: "ok" });
    expect(readEntry(storePath, childSessionKey)).toMatchObject({
      spawnedBy: sessionKey,
      spawnedBySenderIsOwner: false,
    });
  });
});

it.each(["sqlite", "json"] as const)(
  "creates the child in its configured %s store independently of the parent's history",
  async (extension) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const historical = state.statePath("history", "store.sqlite");
      const configured = state.statePath("current", `store.${extension}`);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath: historical },
        { sessionId: "historical-parent", updatedAt: 1 },
      );
      const parentTarget = await spawnRuntime.resolveGatewaySessionStoreTargetInWorker({
        cfg: { session: { store: historical } },
        key: sessionKey,
        agentId: "main",
        projection: "full",
      });
      // A legacy JSON selector must keep the registered suffix owner's routing.
      if (extension === "json") {
        openOpenClawAgentDatabase({
          agentId: "other",
          path: state.statePath("current", "store.sqlite"),
        });
      }
      const result = await spawn({
        senderIsOwner: true,
        cfg: { session: { store: configured } },
        parentTarget,
        firstAdmission: { group: {} },
      });
      expect(result).toMatchObject({ status: "ok", freshChild: { storePath: configured } });
      expect(
        readEntry(
          state.statePath("current", extension === "json" ? "store.main.sqlite" : "store.sqlite"),
          childSessionKey,
        ),
      ).toMatchObject({ spawnedBy: sessionKey, sessionId: expect.any(String) });
      expect(readEntry(historical, childSessionKey)).toBeUndefined();
      expect(readEntry(historical, sessionKey)).toMatchObject({ sessionId: "historical-parent" });
    });
  },
);

it("commits group and delivery facts with creation for one host-bound admission", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const groupSessionKey = "agent:main:discord:channel:group-one";
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const group = { groupId: "group-one", groupChannel: "discord", space: "workspace-one" };
    const context = { channel: "discord", to: "channel:group-one", accountId: "default" };
    await upsertSessionEntryCore(
      { storePath, sessionKey: groupSessionKey },
      { sessionId: "parent", ...group },
    );
    const result = await spawn({
      requesterInternalKey: groupSessionKey,
      completionOwnerSessionKey: groupSessionKey,
      senderIsOwner: true,
      firstAdmission: {
        delivery: context,
        group: { groupId: group.groupId },
      },
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok" || !result.freshChild) {
      throw new Error("Fresh child creation did not return its committed entry");
    }
    const { entry } = result.freshChild;
    expect(readEntry(storePath, childSessionKey)).toMatchObject({
      sessionId: entry.sessionId,
      createdVia: "spawn",
      parentSessionKey: groupSessionKey,
      ...group,
      sessionStartedAt: expect.any(Number),
      lastInteractionAt: expect.any(Number),
      delivery: { kind: "external", context },
    });
    const request = bindInProcessSessionRun(
      { sessionKey: childSessionKey, idempotencyKey: "first-run" },
      {
        sessionKey: childSessionKey,
        sessionId: entry.sessionId,
        lifecycleRevision: entry.lifecycleRevision ?? null,
        runId: "first-run",
        freshChild: result.freshChild,
      },
    );
    expect(takeInProcessFreshChildSession({ ...request })).toBeUndefined();
    expect(takeInProcessFreshChildSession(request)).toEqual(result.freshChild);
    expect(takeInProcessFreshChildSession(request)).toBeUndefined();
  });
});

it("persists the entire admitted delegated source and keeps ordinary children unbound", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const participationCeiling = {
      kind: "send" as const,
      profileId: "participant",
      sessionKey,
      permission: "guarded" as const,
      tools: ["read", "exec"],
      toolConstraints: [["read"]],
      execPolicy: {
        security: "allowlist" as const,
        ask: "always" as const,
        denyMisses: true as const,
      },
      source: {
        agentId: "main",
        sessionId: "parent",
        lifecycleRevision: null,
        creatorProfileId: "creator",
        root: "/synthetic/root",
      },
    };
    const operatorAuthority = createParticipationTestAuthority(participationCeiling);
    const snapshot = operatorAuthority.recoverySnapshot;
    const constrained = await spawn({
      operatorAuthority,
      sessionPermissionPolicy: { root: "/synthetic/root", mode: "guarded" },
    });
    expect(constrained).toMatchObject({ status: "ok" });
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    expect(readEntry(storePath, childSessionKey)?.delegatedOperatorSource).toEqual({
      kind: "gateway",
      snapshot,
    });
    const ordinaryKey = "agent:main:subagent:ordinary";
    expect(await spawn({ childSessionKey: ordinaryKey })).toMatchObject({ status: "ok" });
    expect(readEntry(storePath, ordinaryKey)?.delegatedOperatorSource).toBeUndefined();
  });
});
it.each(["disabled", "source", "private parent"] as const)(
  "child confidentiality is opt-in for native spawn: %s",
  async (mode) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        {
          sessionId: "opt-in-parent",
          updatedAt: 1,
          visibility: "shared",
          ...(mode === "private parent"
            ? { access: { mode: "audience" as const, profileIds: ["selected"] } }
            : {}),
        },
      );
      const cfg =
        mode === "source"
          ? { session: { sharing: { accessPolicy: { default: "creator" as const } } } }
          : {};
      expect(await spawn({ cfg })).toMatchObject({ status: "ok" });
      const child = readEntry(storePath, childSessionKey);
      expect(child).toBeDefined();
      expect(child?.visibility ?? "shared").toBe("shared");
      expect(readEntry(storePath, sessionKey)).toMatchObject({ visibility: "shared" });
      expect(child?.access).toEqual(
        mode === "disabled" ? undefined : { mode: mode === "source" ? "source" : "creator" },
      );
      expect(canReadSessionAccess(cfg, childSessionKey, child!, () => false)).toBe(
        mode === "disabled",
      );
    });
  },
);
